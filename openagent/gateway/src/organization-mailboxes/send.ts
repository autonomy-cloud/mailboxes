import type { RecipientScope } from '../config.js';
import type { Owner } from '../customer-domains/hostnames.js';
import type { Product } from '../customer-domains/templates.js';
import type { OrganizationMailboxSendContent, SentCastMailboxMessage, StalwartClient } from '../stalwart-client.js';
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

/** An outside recipient without the caller's approval, or outside the trusted domains it named. */
export class ExternalApprovalRequiredError extends Error {
  constructor(readonly recipients: readonly string[] = []) {
    super(recipients.length > 0
      ? 'An outside recipient is not in the approved trusted domains'
      : 'Mail to an outside recipient needs external_approval');
  }
}

/**
 * The caller's record that a person approved this outside send, or that
 * every outside recipient is in a domain its organization trusts.
 */
export type ExternalApproval =
  | { approval_id: string; approved_by: string }
  | { auto: 'trusted_domain'; domains: string[] };

export type OrganizationMailboxSend = OrganizationMailboxSendContent & {
  owner: Owner;
  mailboxId: string;
  product: Product;
  external_approval?: ExternalApproval | undefined;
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
 * - Outside recipients need public delivery, the product's switch, the
 *   caller's `external_approval`, no pause on the mailbox or organization and
 *   room in the outside hourly caps; each outside send is logged for audit.
 */
export class OrganizationMailboxSender {
  readonly #client: Pick<StalwartClient, 'sendOrganizationMailbox'>;
  readonly #state: MailboxStateStore;
  readonly #limits: SendLimits;
  readonly #controls: ExternalMailControls;
  readonly #log: (entry: Record<string, unknown>) => void;

  constructor(input: {
    client: Pick<StalwartClient, 'sendOrganizationMailbox'>;
    state: MailboxStateStore;
    limits: SendLimits;
    controls?: ExternalMailControls;
    log?: (entry: Record<string, unknown>) => void;
  }) {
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
    const { owner, mailboxId, product, external_approval: approval, ...content } = request;
    const mailbox = `${owner.tenantId}\n${owner.organizationId}\n${mailboxId}`;
    const organization = `${owner.tenantId}\n${owner.organizationId}`;
    let externalDomains: string[] = [];
    const result = await this.#client.sendOrganizationMailbox({ ...content, owner, mailboxId, product }, {
      recipientScope: this.#limits.recipientScopes[product],
      maxRecipients: this.#limits.maxRecipients,
      externalAllowed: this.#limits.externalProducts.has(product),
      // Only a send that passed every sender and recipient check is counted.
      beforeSubmit: async (marker, recipientCount, externalRecipients) => {
        const external = externalRecipients.length;
        if (external > 0) {
          assertApproved(approval, externalRecipients);
          await this.#controls.assertNotPaused(owner, mailboxId);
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
    if (result.externalRecipientCount > 0 && approval) {
      // The audit record of every outside send: who approved it, never the addresses.
      this.#log({
        level: 'info',
        event: 'organization_mailbox.external_send',
        product,
        tenantId: owner.tenantId,
        organizationId: owner.organizationId,
        mailboxId,
        ...('auto' in approval
          ? { approval: 'trusted_domain' }
          : { approval: 'person', approvalId: approval.approval_id, approvedBy: approval.approved_by }),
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

function assertApproved(approval: ExternalApproval | undefined, externalRecipients: readonly string[]): void {
  if (!approval) throw new ExternalApprovalRequiredError();
  if (!('auto' in approval)) return;
  const trusted = new Set(approval.domains.map((domain) => domain.toLowerCase()));
  const refused = externalRecipients.filter((recipient) => !trusted.has(recipient.slice(recipient.lastIndexOf('@') + 1)));
  if (refused.length > 0) throw new ExternalApprovalRequiredError(refused);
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
};
