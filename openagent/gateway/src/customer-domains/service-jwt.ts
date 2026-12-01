import { createPublicKey, verify as verifySignature, type JsonWebKey, type KeyObject } from 'node:crypto';

/**
 * Verifies Visca Identity client-credentials access tokens (JWS compact form)
 * for the records provider: signature from the issuer's JWKS, issuer,
 * audience (API resource), expiry, scope, and optionally the calling client.
 */
export type ServiceJwtSettings = {
  issuer: string;
  jwksUrl: string;
  audience: string;
  scope: string;
  clientId?: string;
};

const ALGORITHMS: Record<string, { hash: string; dsaEncoding?: 'ieee-p1363'; kty: string }> = {
  RS256: { hash: 'sha256', kty: 'RSA' },
  ES256: { hash: 'sha256', dsaEncoding: 'ieee-p1363', kty: 'EC' },
  ES384: { hash: 'sha384', dsaEncoding: 'ieee-p1363', kty: 'EC' },
};
const JWKS_TTL_MS = 10 * 60_000;
const JWKS_REFRESH_MIN_MS = 30_000;
const CLOCK_SKEW_SECONDS = 60;

export class ServiceJwtVerifier {
  readonly #settings: ServiceJwtSettings;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #keys = new Map<string, { key: KeyObject; kty: string }>();
  #fetchedAt = 0;

  constructor(settings: ServiceJwtSettings, fetchImplementation: typeof fetch = fetch, now: () => number = Date.now) {
    this.#settings = settings;
    this.#fetch = fetchImplementation;
    this.#now = now;
  }

  /** True only for a valid token; never throws for a bad token. */
  async verify(token: string | undefined): Promise<boolean> {
    try {
      return await this.#verify(token);
    } catch {
      return false;
    }
  }

  async #verify(token: string | undefined): Promise<boolean> {
    const parts = token?.split('.');
    if (!parts || parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/u.test(part))) return false;
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
    const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8')) as Record<string, unknown>;
    const algorithm = typeof header.alg === 'string' ? ALGORITHMS[header.alg] : undefined;
    if (!algorithm || typeof header.kid !== 'string') return false;
    const key = await this.#key(header.kid);
    if (!key || key.kty !== algorithm.kty) return false;
    const valid = verifySignature(
      algorithm.hash,
      Buffer.from(`${encodedHeader}.${encodedPayload}`, 'ascii'),
      algorithm.dsaEncoding ? { key: key.key, dsaEncoding: algorithm.dsaEncoding } : key.key,
      Buffer.from(encodedSignature, 'base64url'),
    );
    if (!valid) return false;

    const claims = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as Record<string, unknown>;
    const now = Math.floor(this.#now() / 1_000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const scopes = typeof claims.scope === 'string' ? claims.scope.split(' ') : [];
    return (
      claims.iss === this.#settings.issuer &&
      audiences.includes(this.#settings.audience) &&
      typeof claims.exp === 'number' && claims.exp + CLOCK_SKEW_SECONDS > now &&
      (typeof claims.nbf !== 'number' || claims.nbf - CLOCK_SKEW_SECONDS <= now) &&
      scopes.includes(this.#settings.scope) &&
      (!this.#settings.clientId ||
        claims.client_id === this.#settings.clientId || claims.sub === this.#settings.clientId)
    );
  }

  async #key(kid: string): Promise<{ key: KeyObject; kty: string } | undefined> {
    const age = this.#now() - this.#fetchedAt;
    if (age > JWKS_TTL_MS || (!this.#keys.has(kid) && age > JWKS_REFRESH_MIN_MS)) {
      const response = await this.#fetch(this.#settings.jwksUrl, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`JWKS fetch failed with HTTP ${response.status}`);
      const body = await response.json() as { keys?: Array<JsonWebKey & { kid?: string }> };
      const keys = new Map<string, { key: KeyObject; kty: string }>();
      for (const jwk of body.keys ?? []) {
        if (typeof jwk.kid !== 'string' || typeof jwk.kty !== 'string') continue;
        try {
          keys.set(jwk.kid, { key: createPublicKey({ key: jwk, format: 'jwk' }), kty: jwk.kty });
        } catch {
          // Skip keys this runtime cannot use.
        }
      }
      this.#keys = keys;
      this.#fetchedAt = this.#now();
    }
    return this.#keys.get(kid);
  }
}
