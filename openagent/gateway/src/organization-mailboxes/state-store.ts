import { createHash, randomUUID } from 'node:crypto';

import { Redis } from 'ioredis';

/**
 * State shared by every gateway replica: send idempotency, per-mailbox
 * hourly send counts, outside-mail pauses (kept until cleared), the sent
 * outside messages that bounce and complaint events are matched to, and the
 * bounce and complaint counts. In Valkey (any Redis-protocol server) when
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
  /**
   * Counts `weight` against every bucket's `limit` in the current clock hour,
   * all or none: when any bucket would pass its limit, nothing is counted.
   */
  takeHourly(buckets: readonly HourlyBucket[]): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number; key: string }>;
  /**
   * Named flags on `key` that never expire (outside-mail pauses): `setFlag`
   * writes one field, `clearFlag` removes one, `flags` reads every field of
   * each key in one call.
   */
  setFlag(key: string, field: string, value: string): Promise<void>;
  clearFlag(key: string, field: string): Promise<void>;
  flags(keys: readonly string[]): Promise<Array<Record<string, string>>>;
  /** Keeps `value` under `key` for `ttlSeconds` unless the key is already held; true when written. */
  remember(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  recall(key: string): Promise<string | undefined>;
  forget(key: string): Promise<void>;
  /** Adds `weight` to `key` in the current fixed window of `windowSeconds`; the window's new total. */
  countWindow(key: string, windowSeconds: number, weight: number): Promise<number>;
  readonly shared: boolean;
  close(): Promise<void>;
}

export type HourlyBucket = { key: string; limit: number; weight: number };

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
  readonly shared: boolean;
  readonly #entries = new Map<string, { entry: Entry; expiresAt: number }>();
  readonly #windows = new Map<string, { hour: number; count: number }>();
  readonly #flags = new Map<string, Map<string, string>>();
  readonly #remembered = new Map<string, { value: string; expiresAt: number }>();
  readonly #counts = new Map<string, { window: number; count: number }>();
  readonly #now: () => number;

  /** `shared` is for tests that stand in for Valkey; a real process never sets it. */
  constructor(now: () => number = Date.now, shared = false) {
    this.#now = now;
    this.shared = shared;
  }

  async setFlag(key: string, field: string, value: string): Promise<void> {
    const fields = this.#flags.get(key) ?? new Map<string, string>();
    fields.set(field, value);
    this.#flags.set(key, fields);
  }

  async clearFlag(key: string, field: string): Promise<void> {
    const fields = this.#flags.get(key);
    fields?.delete(field);
    if (fields?.size === 0) this.#flags.delete(key);
  }

  async flags(keys: readonly string[]): Promise<Array<Record<string, string>>> {
    return keys.map((key) => Object.fromEntries(this.#flags.get(key) ?? []));
  }

  async remember(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    const now = this.#now();
    if (this.#remembered.size > 50_000) {
      for (const [entryKey, entry] of this.#remembered) if (entry.expiresAt <= now) this.#remembered.delete(entryKey);
    }
    const existing = this.#remembered.get(key);
    if (existing && existing.expiresAt > now) return false;
    this.#remembered.set(key, { value, expiresAt: now + ttlSeconds * 1_000 });
    return true;
  }

  async forget(key: string): Promise<void> {
    this.#remembered.delete(key);
  }

  async recall(key: string): Promise<string | undefined> {
    const existing = this.#remembered.get(key);
    return existing && existing.expiresAt > this.#now() ? existing.value : undefined;
  }

  async countWindow(key: string, windowSeconds: number, weight: number): Promise<number> {
    const window = Math.floor(this.#now() / (windowSeconds * 1_000));
    const name = `${windowSeconds}\n${key}`;
    const current = this.#counts.get(name);
    const count = (current?.window === window ? current.count : 0) + weight;
    this.#counts.set(name, { window, count });
    return count;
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

  async takeHourly(buckets: readonly HourlyBucket[]): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number; key: string }> {
    const now = this.#now();
    const hour = Math.floor(now / (HOUR_SECONDS * 1_000));
    if (this.#windows.size > 50_000) {
      for (const [windowKey, window] of this.#windows) if (window.hour !== hour) this.#windows.delete(windowKey);
    }
    const counted = (key: string) => {
      const window = this.#windows.get(key);
      return window?.hour === hour ? window.count : 0;
    };
    const full = buckets.find((bucket) => counted(bucket.key) + bucket.weight > bucket.limit);
    if (full) return { ok: false, retryAfterSeconds: secondsToNextHour(now), key: full.key };
    for (const bucket of buckets) this.#windows.set(bucket.key, { hour, count: counted(bucket.key) + bucket.weight });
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
    const redis = new Redis(url, {
      lazyConnect: false,
      maxRetriesPerRequest: 2,
      connectTimeout: 5_000,
      commandTimeout: 3_000,
      enableOfflineQueue: true,
    });
    // Without a listener a connection error is an unhandled 'error' event and
    // ends the process; commands still fail on their own and are answered 5xx.
    redis.on('error', (error: Error) => {
      console.warn(JSON.stringify({ level: 'warn', event: 'mailbox_state.redis_error', message: error.message }));
    });
    return new RedisMailboxStateStore(redis, prefix);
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

  async takeHourly(buckets: readonly HourlyBucket[]): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number; key: string }> {
    const now = this.#now();
    const hour = Math.floor(now / (HOUR_SECONDS * 1_000));
    // All or none, in one script: refused attempts count nothing.
    const full = await this.#redis.eval(
      `for i, key in ipairs(KEYS) do
         local count = tonumber(redis.call('GET', key) or '0')
         if count + tonumber(ARGV[i * 2]) > tonumber(ARGV[i * 2 - 1]) then return i end
       end
       for i, key in ipairs(KEYS) do
         redis.call('INCRBY', key, ARGV[i * 2])
         redis.call('EXPIRE', key, ARGV[#ARGV])
       end
       return 0`,
      buckets.length,
      ...buckets.map((bucket) => this.#key('rate', `${bucket.key}:${hour}`)),
      ...buckets.flatMap((bucket) => [String(bucket.limit), String(bucket.weight)]),
      String(HOUR_SECONDS + 60),
    );
    const index = Number(full);
    const bucket = index > 0 ? buckets[index - 1] : undefined;
    return bucket ? { ok: false, retryAfterSeconds: secondsToNextHour(now), key: bucket.key } : { ok: true };
  }

  async setFlag(key: string, field: string, value: string): Promise<void> {
    await this.#redis.hset(this.#key('flag', key), field, value);
  }

  async clearFlag(key: string, field: string): Promise<void> {
    await this.#redis.hdel(this.#key('flag', key), field);
  }

  async flags(keys: readonly string[]): Promise<Array<Record<string, string>>> {
    // One key per call, so this works behind a cluster proxy too.
    return Promise.all(keys.map((key) => this.#redis.hgetall(this.#key('flag', key))));
  }

  async remember(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    return (await this.#redis.set(this.#key('mark', key), value, 'EX', ttlSeconds, 'NX')) === 'OK';
  }

  async recall(key: string): Promise<string | undefined> {
    return (await this.#redis.get(this.#key('mark', key))) ?? undefined;
  }

  async forget(key: string): Promise<void> {
    await this.#redis.del(this.#key('mark', key));
  }

  async countWindow(key: string, windowSeconds: number, weight: number): Promise<number> {
    const window = Math.floor(this.#now() / (windowSeconds * 1_000));
    const count = await this.#redis.eval(
      `local count = redis.call('INCRBY', KEYS[1], ARGV[1])
       redis.call('EXPIRE', KEYS[1], ARGV[2])
       return count`,
      1,
      this.#key('count', `${windowSeconds}\n${key}:${window}`),
      String(weight),
      String(windowSeconds + 60),
    );
    return Number(count);
  }

  async close(): Promise<void> {
    await this.#redis.quit().catch(() => undefined);
  }

  /** Callers' keys are hashed, so no caller text reaches a key name. */
  #key(kind: 'idem' | 'rate' | 'flag' | 'mark' | 'count', key: string): string {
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
