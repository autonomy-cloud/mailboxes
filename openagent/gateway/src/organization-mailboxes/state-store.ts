import { createHash, randomUUID } from 'node:crypto';

import { Redis } from 'ioredis';

/**
 * Short-lived state shared by every gateway replica: send idempotency and
 * per-mailbox hourly send counts. In Valkey (any Redis-protocol server) when
 * `MAILBOX_STATE_REDIS_URL` is set, so three replicas count one mailbox once;
 * in this process otherwise (local runs and tests), where each replica counts
 * on its own.
 */
export interface MailboxStateStore {
  /**
   * Claims `key` for one request with this body `fingerprint`:
   * - `claimed`: first time; the caller sends and then calls `complete` or `release`.
   * - `replay`: done before with this body; `result` is the first answer.
   * - `in_flight`: another request holds it right now.
   * - `mismatch`: used before with another body.
   */
  claim(key: string, fingerprint: string): Promise<IdempotencyClaim>;
  /** Keeps `result` as the answer for `key` for the replay window. */
  complete(key: string, claim: string, result: unknown): Promise<void>;
  /** Frees `key` after a failed send, only if `claim` still holds it. */
  release(key: string, claim: string): Promise<void>;
  /** Counts one send against `limit` in the current clock hour. */
  takeHourly(key: string, limit: number): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }>;
  readonly shared: boolean;
  close(): Promise<void>;
}

export type IdempotencyClaim =
  | { kind: 'claimed'; claim: string }
  | { kind: 'replay'; result: unknown }
  | { kind: 'in_flight' }
  | { kind: 'mismatch' };

/** Replays are answered for a day (Town keeps a send key for 24 hours). */
export const REPLAY_TTL_SECONDS = 24 * 60 * 60;
/**
 * A claim whose holder died is freed after this long. A crash after the mail
 * server accepted the message but before `complete` can then send twice; this
 * is the only window where a replay is not exactly once.
 */
export const IN_FLIGHT_TTL_SECONDS = 120;
const HOUR_SECONDS = 3_600;

/** `result` is the first answer as JSON text. */
type Entry = { fingerprint: string; claim?: string; result?: string };

export function idempotencyFingerprint(body: unknown): string {
  return createHash('sha256').update(JSON.stringify(body), 'utf8').digest('base64url');
}

export class MemoryMailboxStateStore implements MailboxStateStore {
  readonly shared = false;
  readonly #entries = new Map<string, { entry: Entry; expiresAt: number }>();
  readonly #windows = new Map<string, { hour: number; count: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async claim(key: string, fingerprint: string): Promise<IdempotencyClaim> {
    const now = this.#now();
    if (this.#entries.size > 50_000) {
      for (const [entryKey, value] of this.#entries) if (value.expiresAt <= now) this.#entries.delete(entryKey);
    }
    const existing = this.#entries.get(key);
    if (existing && existing.expiresAt > now) return decide(existing.entry, fingerprint);
    const claim = randomUUID();
    this.#entries.set(key, { entry: { fingerprint, claim }, expiresAt: now + IN_FLIGHT_TTL_SECONDS * 1_000 });
    return { kind: 'claimed', claim };
  }

  async complete(key: string, claim: string, result: unknown): Promise<void> {
    const existing = this.#entries.get(key);
    if (existing?.entry.claim !== claim) return;
    this.#entries.set(key, {
      entry: { fingerprint: existing.entry.fingerprint, result: JSON.stringify(result) },
      expiresAt: this.#now() + REPLAY_TTL_SECONDS * 1_000,
    });
  }

  async release(key: string, claim: string): Promise<void> {
    if (this.#entries.get(key)?.entry.claim === claim) this.#entries.delete(key);
  }

  async takeHourly(key: string, limit: number): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }> {
    const now = this.#now();
    const hour = Math.floor(now / (HOUR_SECONDS * 1_000));
    if (this.#windows.size > 50_000) {
      for (const [windowKey, window] of this.#windows) if (window.hour !== hour) this.#windows.delete(windowKey);
    }
    const window = this.#windows.get(key);
    const count = window?.hour === hour ? window.count : 0;
    if (count >= limit) return { ok: false, retryAfterSeconds: secondsToNextHour(now) };
    this.#windows.set(key, { hour, count: count + 1 });
    return { ok: true };
  }

  async close(): Promise<void> {}
}

/**
 * The same contract in Valkey. Every operation is one key and one round trip
 * (a script where it must be atomic), so it also works behind a cluster proxy.
 */
export class RedisMailboxStateStore implements MailboxStateStore {
  readonly shared = true;
  readonly #redis: Redis;
  readonly #prefix: string;
  readonly #now: () => number;

  constructor(redis: Redis, prefix = 'mail-gateway:', now: () => number = Date.now) {
    this.#redis = redis;
    this.#prefix = prefix;
    this.#now = now;
  }

  static fromUrl(url: string, prefix?: string): RedisMailboxStateStore {
    return new RedisMailboxStateStore(new Redis(url, {
      lazyConnect: false,
      maxRetriesPerRequest: 2,
      connectTimeout: 5_000,
      commandTimeout: 3_000,
      enableOfflineQueue: true,
    }), prefix);
  }

  async claim(key: string, fingerprint: string): Promise<IdempotencyClaim> {
    const claim = randomUUID();
    const value = JSON.stringify({ fingerprint, claim } satisfies Entry);
    const set = await this.#redis.set(this.#key('idem', key), value, 'EX', IN_FLIGHT_TTL_SECONDS, 'NX');
    if (set === 'OK') return { kind: 'claimed', claim };
    const existing = await this.#redis.get(this.#key('idem', key));
    if (existing === null) {
      // Expired between the two calls: claim again once.
      const retry = await this.#redis.set(this.#key('idem', key), value, 'EX', IN_FLIGHT_TTL_SECONDS, 'NX');
      return retry === 'OK' ? { kind: 'claimed', claim } : { kind: 'in_flight' };
    }
    return decide(JSON.parse(existing) as Entry, fingerprint);
  }

  async complete(key: string, claim: string, result: unknown): Promise<void> {
    // The answer is kept as JSON text inside the entry, so the script never re-encodes it.
    await this.#redis.eval(
      `local current = redis.call('GET', KEYS[1])
       if not current then return 0 end
       local entry = cjson.decode(current)
       if entry.claim ~= ARGV[1] then return 0 end
       redis.call('SET', KEYS[1], cjson.encode({ fingerprint = entry.fingerprint, result = ARGV[2] }), 'EX', ARGV[3])
       return 1`,
      1,
      this.#key('idem', key),
      claim,
      JSON.stringify(result),
      String(REPLAY_TTL_SECONDS),
    );
  }

  async release(key: string, claim: string): Promise<void> {
    await this.#redis.eval(
      `local current = redis.call('GET', KEYS[1])
       if not current then return 0 end
       if cjson.decode(current).claim ~= ARGV[1] then return 0 end
       return redis.call('DEL', KEYS[1])`,
      1,
      this.#key('idem', key),
      claim,
    );
  }

  async takeHourly(key: string, limit: number): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }> {
    const now = this.#now();
    const hour = Math.floor(now / (HOUR_SECONDS * 1_000));
    // Count only when under the limit, so refused attempts do not extend the wait.
    const counted = await this.#redis.eval(
      `local count = tonumber(redis.call('GET', KEYS[1]) or '0')
       if count >= tonumber(ARGV[1]) then return -1 end
       count = redis.call('INCR', KEYS[1])
       if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
       return count`,
      1,
      this.#key('rate', `${key}:${hour}`),
      String(limit),
      String(HOUR_SECONDS + 60),
    );
    return Number(counted) < 0 ? { ok: false, retryAfterSeconds: secondsToNextHour(now) } : { ok: true };
  }

  async close(): Promise<void> {
    await this.#redis.quit().catch(() => undefined);
  }

  /** Callers' keys are hashed, so no caller text reaches a key name. */
  #key(kind: 'idem' | 'rate', key: string): string {
    return `${this.#prefix}${kind}:${createHash('sha256').update(key, 'utf8').digest('base64url')}`;
  }
}

function decide(entry: Entry, fingerprint: string): IdempotencyClaim {
  if (entry.fingerprint !== fingerprint) return { kind: 'mismatch' };
  if (entry.claim !== undefined) return { kind: 'in_flight' };
  return { kind: 'replay', result: entry.result === undefined ? undefined : JSON.parse(entry.result) };
}

function secondsToNextHour(now: number): number {
  const hourMs = HOUR_SECONDS * 1_000;
  return Math.max(1, Math.ceil((hourMs - (now % hourMs)) / 1_000));
}
