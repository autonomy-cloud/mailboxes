import type { Owner } from '../customer-domains/hostnames.js';
import type { Product } from '../customer-domains/templates.js';
import type { OrganizationMailboxSendContent, SentCastMailboxMessage, StalwartClient } from '../stalwart-client.js';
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

export type OrganizationMailboxSend = OrganizationMailboxSendContent & { owner: Owner; mailboxId: string; product: Product };

/**
 * Sends from an organization mailbox, at most once per `Idempotency-Key`
 * and within the mailbox's hourly limit.
 *
 * - The key is scoped to (product, organization, mailbox). For 24 hours the
 *   first answer is given again; another body under it is refused; while the
 *   first request is still running, a repeat is told to retry. A failed send
 *   frees the key.
 * - The limit is the mailbox's own (`send-limit`) or the default, counted
 *   per clock hour in the shared store. Replays are not counted.
 */
export class OrganizationMailboxSender {
  readonly #client: Pick<StalwartClient, 'sendOrganizationMailbox'>;
  readonly #state: MailboxStateStore;
  readonly #defaultSendsPerHour: number;

  constructor(input: {
    client: Pick<StalwartClient, 'sendOrganizationMailbox'>;
    state: MailboxStateStore;
    defaultSendsPerHour: number;
  }) {
    this.#client = input.client;
    this.#state = input.state;
    this.#defaultSendsPerHour = input.defaultSendsPerHour;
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
    const { owner, mailboxId } = request;
    return this.#client.sendOrganizationMailbox(request, {
      beforeSubmit: async (marker) => {
        const limit = marker.sendsPerHour ?? this.#defaultSendsPerHour;
        const taken = await this.#state.takeHourly(`${owner.tenantId}\n${owner.organizationId}\n${mailboxId}`, limit);
        if (!taken.ok) throw new MailboxSendLimitError(taken.retryAfterSeconds);
      },
    });
  }
}
