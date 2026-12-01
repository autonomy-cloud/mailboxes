import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { ServiceJwtVerifier } from './service-jwt.js';

const settings = {
  issuer: 'https://id.visca.ai/oidc',
  jwksUrl: 'https://id.visca.ai/oidc/jwks',
  audience: 'https://mail.visca.ai',
  scope: 'mail:domain-uses',
  clientId: 'domains-service',
};

const ec = generateKeyPairSync('ec', { namedCurve: 'P-384' });
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('ec', { namedCurve: 'P-384' });

function jwks() {
  return {
    keys: [
      { ...ec.publicKey.export({ format: 'jwk' }), kid: 'ec1', alg: 'ES384' },
      { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rsa1', alg: 'RS256' },
    ],
  };
}

function token(claims: Record<string, unknown>, options: { alg?: 'ES384' | 'RS256'; kid?: string; key?: KeyObject } = {}) {
  const alg = options.alg ?? 'ES384';
  const header = Buffer.from(JSON.stringify({ alg, kid: options.kid ?? (alg === 'ES384' ? 'ec1' : 'rsa1') })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const key = options.key ?? (alg === 'ES384' ? ec.privateKey : rsa.privateKey);
  const signature = alg === 'ES384'
    ? sign('sha384', Buffer.from(`${header}.${payload}`), { key, dsaEncoding: 'ieee-p1363' })
    : sign('sha256', Buffer.from(`${header}.${payload}`), key);
  return `${header}.${payload}.${signature.toString('base64url')}`;
}

const now = 1_800_000_000;
const valid = {
  iss: settings.issuer,
  aud: settings.audience,
  exp: now + 300,
  scope: 'mail:domain-uses other',
  client_id: 'domains-service',
  sub: 'domains-service',
};

function verifier() {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(jwks())));
  return { fetchMock, verifier: new ServiceJwtVerifier(settings, fetchMock as unknown as typeof fetch, () => now * 1_000) };
}

describe('ServiceJwtVerifier', () => {
  it('accepts ES384 and RS256 tokens from the issuer for this audience and scope', async () => {
    const { verifier: subject, fetchMock } = verifier();
    expect(await subject.verify(token(valid))).toBe(true);
    expect(await subject.verify(token(valid, { alg: 'RS256' }))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another issuer', { ...valid, iss: 'https://evil.example' }],
    ['another audience', { ...valid, aud: 'https://api.visca.ai' }],
    ['missing scope', { ...valid, scope: 'domains:resolve' }],
    ['another client', { ...valid, client_id: 'town', sub: 'town' }],
    ['expired', { ...valid, exp: now - 120 }],
    ['not yet valid', { ...valid, nbf: now + 600 }],
  ])('rejects %s', async (_name, claims) => {
    expect(await verifier().verifier.verify(token(claims))).toBe(false);
  });

  it('rejects forged, unsigned and malformed tokens', async () => {
    const { verifier: subject } = verifier();
    expect(await subject.verify(token(valid, { key: other.privateKey }))).toBe(false);
    expect(await subject.verify(token(valid, { kid: 'unknown' }))).toBe(false);
    const [header, payload] = token(valid).split('.');
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', kid: 'ec1' })).toString('base64url')}.${payload}.`;
    expect(await subject.verify(none)).toBe(false);
    expect(await subject.verify(`${header}.${payload}`)).toBe(false);
    expect(await subject.verify(undefined)).toBe(false);
    expect(await subject.verify('x'.repeat(40))).toBe(false);
  });
});
