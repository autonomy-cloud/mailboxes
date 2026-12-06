import { z } from 'zod';

import type { Owner } from '../customer-domains/hostnames.js';
import type { Product } from '../customer-domains/templates.js';
import type { MailboxStateStore } from './state-store.js';

/**
 * Outside mail of organization mailboxes: who paused it, and the bounce and
 * complaint events that pause it on their own.
 *
 * A pause is a flag on the mailbox or on the organization, one per source:
 * a product (its kill switch) or `feedback` (bounces and complaints). Any
 * flag stops outside mail; a product clears only its own flag, and the
 * automatic one only when it says so. Pauses never expire.
 *
 * Every outside send is remembered by its Message-ID for 14 days, so a
 * provider event (which carries that header) finds its mailbox.
 */
export type PauseSource = Product | 'feedback';

export type Pause = { source: PauseSource; reason: string; paused_at: string };

export type PauseScope = { owner: Owner; mailboxId?: string | undefined };

export class ExternalMailPausedError extends Error {
  constructor(readonly scope: 'mailbox' | 'organization', readonly sources: readonly PauseSource[]) {
    super(scope === 'mailbox'
      ? 'Outside mail is paused for this mailbox'
      : 'Outside mail is paused for this organization');
  }
}

export type FeedbackThresholds = {
  /** Permanent bounces / complaints in 24 hours that pause one mailbox. */
  mailboxBounces: number;
  mailboxComplaints: number;
  /** The same for the whole organization (every mailbox together). */
  organizationBounces: number;
  organizationComplaints: number;
};

export const DEFAULT_FEEDBACK_THRESHOLDS: FeedbackThresholds = {
  mailboxBounces: 5,
  mailboxComplaints: 2,
  organizationBounces: 20,
  organizationComplaints: 5,
};

const FEEDBACK_WINDOW_SECONDS = 24 * 60 * 60;
export const SENT_MEMORY_SECONDS = 14 * 24 * 60 * 60;
const EVENT_MEMORY_SECONDS = 7 * 24 * 60 * 60;

const headerMessageId = z.string().trim().min(3).max(998).regex(/^<[^<>\s]+>$/u);

/** One provider-neutral bounce or complaint event (`POST /internal/mail-feedback-events`). */
export const feedbackEventSchema = z.object({
  id: z.string().regex(/^[\x21-\x7e]{1,256}$/u),
  type: z.enum(['bounce', 'complaint']),
  // Only permanent bounces count; transient ones are accepted and ignored.
  bounce_type: z.enum(['permanent', 'transient', 'undetermined']).optional(),
  // The Message-ID header of the sent message, `<id@host>`.
  message_id: headerMessageId,
  occurred_at: z.string().datetime({ offset: true }).optional(),
}).strict();

export const feedbackEventsSchema = z.object({
  events: z.array(feedbackEventSchema).min(1).max(100),
}).strict();

export type FeedbackEvent = z.infer<typeof feedbackEventSchema>;

type SentRef = { t: string; o: string; m: string };

export type FeedbackResult = {
  accepted: number;
  duplicates: number;
  unmatched: number;
  paused: Array<{ scope: 'mailbox' | 'organization'; tenant_id: string; organization_id: string; mailbox_id?: string }>;
};

export class ExternalMailControls {
  readonly #state: MailboxStateStore;
  readonly #thresholds: FeedbackThresholds;
  readonly #now: () => number;

  constructor(input: { state: MailboxStateStore; thresholds?: FeedbackThresholds; now?: () => number }) {
    this.#state = input.state;
    this.#thresholds = input.thresholds ?? DEFAULT_FEEDBACK_THRESHOLDS;
    this.#now = input.now ?? Date.now;
  }

  /** The pauses on the organization and, when named, the mailbox. */
  async pauses(scope: PauseScope): Promise<{ organization: Pause[]; mailbox?: Pause[] }> {
    const keys = [organizationKey(scope.owner), ...(scope.mailboxId ? [mailboxKey(scope.owner, scope.mailboxId)] : [])];
    const [organization = {}, mailbox] = await this.#state.flags(keys);
    return {
      organization: decodePauses(organization),
      ...(mailbox ? { mailbox: decodePauses(mailbox) } : {}),
    };
  }

  /** Refuses with `ExternalMailPausedError` when the mailbox or its organization is paused. */
  async assertNotPaused(owner: Owner, mailboxId: string): Promise<void> {
    const { organization, mailbox = [] } = await this.pauses({ owner, mailboxId });
    if (mailbox.length > 0) throw new ExternalMailPausedError('mailbox', mailbox.map((pause) => pause.source));
    if (organization.length > 0) throw new ExternalMailPausedError('organization', organization.map((pause) => pause.source));
  }

  async pause(scope: PauseScope, source: PauseSource, reason: string): Promise<Pause[]> {
    const pause = { reason, paused_at: new Date(this.#now()).toISOString() };
    await this.#state.setFlag(scopeKey(scope), source, JSON.stringify(pause));
    return this.#scopePauses(scope);
  }

  /** Clears `source`'s own pause (`feedback` only through the admin route). */
  async resume(scope: PauseScope, source: PauseSource): Promise<Pause[]> {
    await this.#state.clearFlag(scopeKey(scope), source);
    return this.#scopePauses(scope);
  }

  /** Remembers an outside send so its bounces and complaints find the mailbox. */
  async recordSent(messageId: string, owner: Owner, mailboxId: string): Promise<void> {
    const ref: SentRef = { t: owner.tenantId, o: owner.organizationId, m: mailboxId };
    await this.#state.remember(sentKey(messageId), JSON.stringify(ref), SENT_MEMORY_SECONDS);
  }

  /**
   * Counts each new event against its mailbox and organization over 24
   * hours; past a threshold, pauses that scope (`source: feedback`). An event
   * id is counted once; an event for a message this gateway did not send
   * outside is accepted and not counted.
   */
  async ingest(events: readonly FeedbackEvent[]): Promise<FeedbackResult> {
    const result: FeedbackResult = { accepted: 0, duplicates: 0, unmatched: 0, paused: [] };
    for (const event of events) {
      // Remembered only once counted, so a failure part-way is counted on retry.
      if (await this.#state.recall(eventKey(event.id))) {
        result.duplicates += 1;
        continue;
      }
      const stored = await this.#state.recall(sentKey(event.message_id));
      if (!stored) {
        result.unmatched += 1;
        await this.#state.remember(eventKey(event.id), '1', EVENT_MEMORY_SECONDS);
        continue;
      }
      result.accepted += 1;
      if (event.type === 'bounce' && event.bounce_type !== 'permanent') {
        await this.#state.remember(eventKey(event.id), '1', EVENT_MEMORY_SECONDS);
        continue;
      }
      const ref = JSON.parse(stored) as SentRef;
      const owner: Owner = { tenantId: ref.t, organizationId: ref.o };
      const kind = event.type === 'bounce' ? 'bounces' : 'complaints';
      const mailboxLimit = kind === 'bounces' ? this.#thresholds.mailboxBounces : this.#thresholds.mailboxComplaints;
      const organizationLimit = kind === 'bounces' ? this.#thresholds.organizationBounces : this.#thresholds.organizationComplaints;
      const mailboxCount = await this.#state.countWindow(`${kind}\n${mailboxKey(owner, ref.m)}`, FEEDBACK_WINDOW_SECONDS, 1);
      const organizationCount = await this.#state.countWindow(`${kind}\n${organizationKey(owner)}`, FEEDBACK_WINDOW_SECONDS, 1);
      // Written when the count reaches the threshold; a product that resumed
      // is paused again only by the next event past it.
      if (mailboxCount >= mailboxLimit) {
        await this.pause({ owner, mailboxId: ref.m }, 'feedback', `${mailboxCount} ${kind} in 24 hours`);
        result.paused.push({ scope: 'mailbox', tenant_id: ref.t, organization_id: ref.o, mailbox_id: ref.m });
      }
      if (organizationCount >= organizationLimit) {
        await this.pause({ owner }, 'feedback', `${organizationCount} ${kind} in 24 hours`);
        result.paused.push({ scope: 'organization', tenant_id: ref.t, organization_id: ref.o });
      }
      await this.#state.remember(eventKey(event.id), '1', EVENT_MEMORY_SECONDS);
    }
    return result;
  }

  async #scopePauses(scope: PauseScope): Promise<Pause[]> {
    const [flags = {}] = await this.#state.flags([scopeKey(scope)]);
    return decodePauses(flags);
  }
}

function decodePauses(flags: Record<string, string>): Pause[] {
  return Object.entries(flags)
    .map(([source, value]) => {
      let parsed: { reason?: unknown; paused_at?: unknown } = {};
      try {
        parsed = JSON.parse(value) as typeof parsed;
      } catch {
        // A flag that cannot be read still pauses.
      }
      return {
        source: source as PauseSource,
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
        paused_at: typeof parsed.paused_at === 'string' ? parsed.paused_at : '',
      };
    })
    .sort((left, right) => left.source.localeCompare(right.source));
}

function organizationKey(owner: Owner): string {
  return `external-pause\norganization\n${owner.tenantId}\n${owner.organizationId}`;
}

function mailboxKey(owner: Owner, mailboxId: string): string {
  return `external-pause\nmailbox\n${owner.tenantId}\n${owner.organizationId}\n${mailboxId}`;
}

function scopeKey(scope: PauseScope): string {
  return scope.mailboxId ? mailboxKey(scope.owner, scope.mailboxId) : organizationKey(scope.owner);
}

function sentKey(messageId: string): string {
  return `external-sent\n${messageId.toLowerCase()}`;
}

function eventKey(id: string): string {
  return `feedback-event\n${id}`;
}
