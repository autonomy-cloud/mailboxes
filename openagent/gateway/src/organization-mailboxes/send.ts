import type { RecipientScope } from '../config.js';
import type { Owner } from '../customer-domains/hostnames.js';
import type { Product } from '../customer-domains/templates.js';
import type { OrganizationMailboxSendContent, SentCastMailboxMessage, StalwartClient } from '../stalwart-client.js';
import { ExternalApprovalError, outsideMailDigest, verifyApproval, type ApprovalPayload } from './approval.js';
import { ExternalMailControls } from './external-mail.js';
import { idempotencyFingerprint, type MailboxStateStore } from './state-store.js';

export class MailboxSendLimitError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('This mailbox has reached its hourly send limit');
  }
}

export class IdempotencyKeyInFlightError extends Error {
  constructor() {
    super('A request with this Idempotency-Key is still being processed; retry shortly');
  }
}

export class MailboxIdempotencyKeyReusedError extends Error {
  constructor() {
    super('This Idempotency-Key was used for a different request');
  }
}

/** Outside recipients are past this many per hour, for the mailbox or for its whole organization. */
export class ExternalSendLimitError extends Error {
  constructor(readonly scope: 'mailbox' | 'organization', readonly retryAfterSeconds: number) {
    super(scope === 'mailbox'
      ? 'This mailbox has reached its hourly limit of outside recipients'
      : 'This organization has reached its hourly limit of outside recipients');
  }
}

export type OrganizationMailboxSend = OrganizationMailboxSendContent & {
  owner: Owner;
  mailboxId: string;
  product: Product;
  /** The product's signed approval token (`approval.ts`); required for outside recipients. */
  external_approval?: string | undefined;
};

/**
 * Sends from an organization mailbox, at most once per `Idempotency-Key`
 * and within the mailbox's hourly limit.
 *
 * - The key is scoped to (product, organization, mailbox). For 24 hours the
 *   first answer is given again; another body under it is refused; while the
 *   first request is still running, a repeat is told to retry. A failed send
 *   frees the key.
 * - The limits, counted per clock hour in the shared store and only for a
 *   send that passed every sender and recipient check: the mailbox's own
 *   messages per hour (`send-limit`, else the default) and the recipients it
 *   reaches per hour. Replays are not counted.
 * - Recipients are limited per message and, by product, to the sender's own
 *   organization unless the product's scope is `server`.
 * - Outside recipients need public delivery, the product's switch and
 *   approval secret, shared state, the product's signed single-use
 *   `external_approval` for this exact message, no pause on the mailbox or
 *   organization and room in the outside hourly caps. The gateway makes the
 *   Message-ID of outside mail itself. Each outside send is logged for audit.
 */
export class OrganizationMailboxSender {
  readonly #client: Pick<StalwartClient, 'sendOrganizationMailbox'>;
  readonly #state: MailboxStateStore;
  readonly #limits: SendLimits;
  readonly #controls: ExternalMailControls;
  readonly #log: (entry: Record<string, unknown>) => void;
  readonly #now: () => number;

  constructor(input: {
    client: Pick<StalwartClient, 'sendOrganizationMailbox'>;
    state: MailboxStateStore;
    limits: SendLimits;
    controls?: ExternalMailControls;
    log?: (entry: Record<string, unknown>) => void;
    now?: () => number;
  }) {
    this.#now = input.now ?? Date.now;
    this.#client = input.client;
    this.#state = input.state;
    this.#limits = input.limits;
    this.#controls = input.controls ?? new ExternalMailControls({ state: input.state });
    this.#log = input.log ?? ((entry) => console.info(JSON.stringify(entry)));
  }

  async send(request: OrganizationMailboxSend, idempotencyKey?: string): Promise<SentCastMailboxMessage> {
    if (!idempotencyKey) return this.#send(request);
    const { owner, mailboxId, product } = request;
    const key = [product, owner.tenantId, owner.organizationId, mailboxId, idempotencyKey].join('\n');
    const claim = await this.#state.claim(key, idempotencyFingerprint(request));
    switch (claim.kind) {
      case 'replay':
        return claim.result as SentCastMailboxMessage;
      case 'mismatch':
        throw new MailboxIdempotencyKeyReusedError();
      case 'in_flight':
        throw new IdempotencyKeyInFlightError();
      case 'claimed':
        break;
    }
    try {
      const result = await this.#send(request);
      await this.#state.complete(key, claim.claim, result);
      return result;
    } catch (error) {
      await this.#state.release(key, claim.claim).catch(() => undefined);
      throw error;
    }
  }

  async #send(request: OrganizationMailboxSend): Promise<SentCastMailboxMessage> {
    const { owner, mailboxId, product, external_approval: token, ...content } = request;
    const mailbox = `${owner.tenantId}\n${owner.organizationId}\n${mailboxId}`;
    const organization = `${owner.tenantId}\n${owner.organizationId}`;
    const secrets = this.#limits.approvalSecrets[product] ?? [];
    // Outside mail needs the product's switch, its approval secret and state
    // every replica shares (pauses, caps, single-use approvals).
    const externalAllowed = this.#limits.externalProducts.has(product) && secrets.length > 0 &&
      this.#state.shared;
    let approval: ApprovalPayload | undefined;
    let usedKey: string | undefined;
    let externalDomains: string[] = [];
    let result: SentCastMailboxMessage;
    try {
      result = await this.#client.sendOrganizationMailbox({ ...content, owner, mailboxId, product }, {
        recipientScope: this.#limits.recipientScopes[product],
        maxRecipients: this.#limits.maxRecipients,
        externalAllowed,
        // Only a send that passed every sender and recipient check is counted.
        beforeSubmit: async (marker, recipientCount, externalRecipients) => {
          const external = externalRecipients.length;
          if (external > 0) {
            approval = verifyApproval({
              token, secrets, owner, mailboxId, digest: outsideMailDigest(content), externalRecipients,
              nowSeconds: Math.floor(this.#now() / 1_000),
            });
            await this.#controls.assertNotPaused(owner, mailboxId);
            const key = `approval-used\n${product}\n${approval.approval_id}`;
            const ttl = Math.max(60, approval.exp - Math.floor(this.#now() / 1_000) + 120);
            if (!(await this.#state.remember(key, '1', ttl))) {
              throw new ExternalApprovalError('external_approval_invalid', 'external_approval was already used');
            }
            usedKey = key;
            externalDomains = [...new Set(externalRecipients.map((recipient) => recipient.slice(recipient.lastIndexOf('@') + 1)))].sort();
          }
          const taken = await this.#state.takeHourly([
            { key: `messages\n${mailbox}`, limit: marker.sendsPerHour ?? this.#limits.sendsPerHour, weight: 1 },
            { key: `recipients\n${mailbox}`, limit: this.#limits.recipientsPerHour, weight: recipientCount },
            ...(external > 0
              ? [
                  { key: `external-recipients\n${mailbox}`, limit: this.#limits.externalRecipientsPerHour, weight: external },
                  { key: `organization-external-recipients\n${organization}`, limit: this.#limits.organizationExternalRecipientsPerHour, weight: external },
                ]
              : []),
          ]);
          if (taken.ok) return;
          if (taken.key.startsWith('external-recipients\n')) throw new ExternalSendLimitError('mailbox', taken.retryAfterSeconds);
          if (taken.key.startsWith('organization-external-recipients\n')) {
            throw new ExternalSendLimitError('organization', taken.retryAfterSeconds);
          }
          throw new MailboxSendLimitError(taken.retryAfterSeconds);
        },
      });
    } catch (error) {
      // A send that did not go out does not use up its approval.
      if (usedKey) await this.#state.forget(usedKey).catch(() => undefined);
      throw error;
    }
    if (result.externalRecipientCount > 0 && approval) {
      // The audit record of every outside send: who approved it, never the addresses.
      this.#log({
        level: 'info',
        event: 'organization_mailbox.external_send',
        product,
        tenantId: owner.tenantId,
        organizationId: owner.organizationId,
        mailboxId,
        approval: approval.kind,
        approvalId: approval.approval_id,
        ...(approval.approved_by ? { approvedBy: approval.approved_by } : {}),
        externalRecipientCount: result.externalRecipientCount,
        externalDomains,
        messageId: result.messageId,
        submissionId: result.submissionId,
      });
      await this.#controls.recordSent(result.messageId, owner, mailboxId).catch((error: unknown) => {
        this.#log({
          level: 'warn',
          event: 'organization_mailbox.external_send_not_recorded',
          messageId: result.messageId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return result;
  }
}

/** The gateway's send limits for organization mailboxes (config `organizationMailboxes`). */
export type SendLimits = {
  /** Messages per hour for a mailbox without its own limit. */
  sendsPerHour: number;
  /** Recipients per hour, every mailbox. */
  recipientsPerHour: number;
  /** Recipients per message. */
  maxRecipients: number;
  recipientScopes: Readonly<Record<Product, RecipientScope>>;
  /** Products whose mailboxes may mail outside this server (when public delivery is on). */
  externalProducts: ReadonlySet<Product>;
  /** Outside recipients per hour, per mailbox and per organization. */
  externalRecipientsPerHour: number;
  organizationExternalRecipientsPerHour: number;
  /** Each product's approval signing secrets; a product without one cannot mail outside. */
  approvalSecrets: Readonly<Partial<Record<Product, readonly string[]>>>;
};
