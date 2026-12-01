import { createHmac, timingSafeEqual } from 'node:crypto';

export type ResolvedHostname = {
  hostname: string;
  /** Contract v1.5. An answer without it is treated as not active by every check. */
  tenant_id?: string;
  issuer?: string;
  organization_id: string;
  product: string;
  purpose: string;
  kind: 'platform' | 'custom';
  status: string;
  domain_id?: string;
  use_id?: string;
};

export interface HostnameResolver {
  /** `undefined` when the domain service says unknown or not active. Throws when it cannot be asked. */
  resolve(hostname: string): Promise<ResolvedHostname | undefined>;
  invalidate(hostname: string): void;
}

export type DomainServiceSettings = {
  baseUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  /** API resource indicator the token is issued for. */
  resource?: string;
  scope: string;
};

// Honour the answer's Cache-Control max-age, capped: 60 s for an answer, 30 s for a 404.
const POSITIVE_TTL_CAP_MS = 60_000;
const NEGATIVE_TTL_CAP_MS = 30_000;

export function cacheLifetimeMs(cacheControl: string | null, capMs: number): number {
  const match = cacheControl?.match(/(?:^|[\s,])max-age=(\d{1,10})(?:$|[\s,])/iu);
  if (!match || /(?:^|[\s,])(?:no-store|no-cache)(?:$|[\s,])/iu.test(cacheControl ?? '')) {
    return match ? 0 : capMs;
  }
  return Math.min(Number(match[1]) * 1_000, capMs);
}

/** `GET /hostnames/{hostname}` with a client-credentials service token (scope `domains:resolve`). */
export class DomainServiceClient implements HostnameResolver {
  readonly #settings: DomainServiceSettings;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #cache = new Map<string, { value: ResolvedHostname | undefined; expiresAt: number }>();
  #token: { value: string; expiresAt: number } | undefined;

  constructor(settings: DomainServiceSettings, fetchImplementation: typeof fetch = fetch, now: () => number = Date.now) {
    this.#settings = settings;
    this.#fetch = fetchImplementation;
    this.#now = now;
  }

  async resolve(hostname: string): Promise<ResolvedHostname | undefined> {
    const cached = this.#cache.get(hostname);
    if (cached && cached.expiresAt > this.#now()) return cached.value;
    const response = await this.#fetch(
      `${this.#settings.baseUrl}/hostnames/${encodeURIComponent(hostname)}`,
      {
        headers: { Authorization: `Bearer ${await this.#accessToken()}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (response.status === 401) this.#token = undefined;
    let value: ResolvedHostname | undefined;
    if (response.status === 404) {
      value = undefined;
    } else if (response.ok) {
      const body = await response.json() as Partial<ResolvedHostname>;
      if (
        typeof body.hostname !== 'string' || body.hostname.toLowerCase() !== hostname ||
        typeof body.organization_id !== 'string' || typeof body.purpose !== 'string' ||
        typeof body.status !== 'string'
      ) {
        throw new Error('Domain service returned an invalid hostname resolution');
      }
      value = body as ResolvedHostname;
    } else {
      throw new Error(`Domain service hostname lookup failed with HTTP ${response.status}`);
    }
    this.#cache.set(hostname, {
      value,
      expiresAt: this.#now() + cacheLifetimeMs(
        response.headers.get('cache-control'),
        value ? POSITIVE_TTL_CAP_MS : NEGATIVE_TTL_CAP_MS,
      ),
    });
    return value;
  }

  invalidate(hostname: string): void {
    this.#cache.delete(hostname);
  }

  async #accessToken(): Promise<string> {
    if (this.#token && this.#token.expiresAt > this.#now() + 30_000) return this.#token.value;
    const body = new URLSearchParams({ grant_type: 'client_credentials', scope: this.#settings.scope });
    if (this.#settings.resource) body.set('resource', this.#settings.resource);
    const response = await this.#fetch(this.#settings.tokenUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(
          `${encodeURIComponent(this.#settings.clientId)}:${encodeURIComponent(this.#settings.clientSecret)}`,
        ).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Service token request failed with HTTP ${response.status}`);
    const token = await response.json() as { access_token?: unknown; expires_in?: unknown };
    if (typeof token.access_token !== 'string') throw new Error('Service token response has no access_token');
    const lifetime = typeof token.expires_in === 'number' ? token.expires_in : 300;
    this.#token = { value: token.access_token, expiresAt: this.#now() + lifetime * 1_000 };
    return token.access_token;
  }
}

/**
 * Whether the domain service resolves `hostname` as an active custom hostname
 * of exactly this owner and purpose. A missing `tenant_id` never matches.
 */
export function resolvesActiveFor(
  resolved: ResolvedHostname | undefined,
  owner: { tenantId: string; organizationId: string },
  purpose: string,
): boolean {
  return Boolean(
    resolved &&
    typeof resolved.tenant_id === 'string' &&
    resolved.tenant_id === owner.tenantId &&
    resolved.organization_id === owner.organizationId &&
    resolved.purpose === purpose &&
    resolved.kind === 'custom' &&
    resolved.status === 'active',
  );
}

/** Resolver used when no domain service is configured: nothing is ever active. */
export class UnconfiguredHostnameResolver implements HostnameResolver {
  async resolve(): Promise<undefined> {
    return undefined;
  }

  invalidate(): void {}
}

export type DomainEvent = {
  id: string;
  type: string;
  created_at: string;
  data: {
    tenant_id?: string;
    organization_id: string;
    hostname: string;
    product?: string;
    purpose?: string;
    domain_id?: string;
    use_id?: string;
    status?: string;
  };
};

const SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * Verify `Visca-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + body)>`
 * with a 5-minute tolerance (contract: "Events").
 */
export function verifyDomainEventSignature(
  header: string | undefined,
  rawBody: Buffer,
  secrets: string | readonly string[],
  nowSeconds = Math.floor(Date.now() / 1_000),
): boolean {
  if (!header) return false;
  let timestamp: string | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't') timestamp = value;
    if (key === 'v1' && value) signatures.push(value);
  }
  if (!timestamp || !/^[0-9]{1,12}$/u.test(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  // Any accepted secret, so a rotation can add the new secret here first.
  const expected = (typeof secrets === 'string' ? [secrets] : secrets).map((secret) =>
    createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest());
  return signatures.some((signature) => {
    if (!/^[0-9a-f]{64}$/iu.test(signature)) return false;
    const supplied = Buffer.from(signature, 'hex');
    return expected.some((digest) => timingSafeEqual(supplied, digest));
  });
}

export function parseDomainEvent(payload: unknown): DomainEvent {
  const event = payload as DomainEvent;
  if (
    typeof event !== 'object' || event === null ||
    typeof event.id !== 'string' || typeof event.type !== 'string' ||
    typeof event.data !== 'object' || event.data === null ||
    typeof event.data.hostname !== 'string' || typeof event.data.organization_id !== 'string'
  ) {
    throw new Error('Domain event is invalid');
  }
  return event;
}
