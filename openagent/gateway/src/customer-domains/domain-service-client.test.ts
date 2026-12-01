import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { cacheLifetimeMs, DomainServiceClient, verifyDomainEventSignature } from './domain-service-client.js';

const secret = 'a-domain-events-secret-of-32-characters!';

function sign(body: string, timestamp: number, key = secret): string {
  return `t=${timestamp},v1=${createHmac('sha256', key).update(`${timestamp}.${body}`).digest('hex')}`;
}

describe('verifyDomainEventSignature', () => {
  const body = '{"id":"evt_1"}';
  it('accepts a fresh, correctly signed body', () => {
    expect(verifyDomainEventSignature(sign(body, 1_000), Buffer.from(body), secret, 1_100)).toBe(true);
  });
  it.each([
    ['stale', sign(body, 1_000), body, 1_400],
    ['future', sign(body, 2_000), body, 1_000],
    ['tampered', sign(body, 1_000), '{"id":"evt_2"}', 1_000],
    ['wrong secret', sign(body, 1_000, 'another-secret-of-thirty-two-characters'), body, 1_000],
    ['missing', undefined, body, 1_000],
    ['garbage', 't=1000,v1=zz', body, 1_000],
  ])('rejects %s signatures', (_name, header, payload, now) => {
    expect(verifyDomainEventSignature(header, Buffer.from(payload), secret, now)).toBe(false);
  });
});

describe('DomainServiceClient', () => {
  it('uses a client-credentials token, caches answers and treats 404 as not active', async () => {
    let now = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://id.visca.ai/oidc/token') {
        expect(String(init?.body)).toContain('grant_type=client_credentials');
        expect(String(init?.body)).toContain('scope=domains%3Aresolve');
        expect(String(init?.body)).toContain('resource=https%3A%2F%2Fapi.visca.ai');
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
      }
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
      if (target.endsWith('/hostnames/send.acme.com')) {
        return new Response(JSON.stringify({
          hostname: 'send.acme.com', organization_id: 'org_acme', product: 'mail',
          purpose: 'system_mail', kind: 'custom', status: 'active',
        }));
      }
      return new Response('{}', { status: 404 });
    });
    const client = new DomainServiceClient({
      baseUrl: 'https://api.visca.ai/v1',
      tokenUrl: 'https://id.visca.ai/oidc/token',
      clientId: 'mail',
      clientSecret: 'secret-secret-secret',
      resource: 'https://api.visca.ai',
      scope: 'domains:resolve',
    }, fetchMock as unknown as typeof fetch, () => now);
    expect((await client.resolve('send.acme.com'))?.organization_id).toBe('org_acme');
    expect(await client.resolve('send.acme.com')).toBeDefined();
    expect(await client.resolve('send.unknown.com')).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    now += 61_000;
    await client.resolve('send.acme.com');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    client.invalidate('send.acme.com');
    await client.resolve('send.acme.com');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('refuses an answer for a different hostname', async () => {
    const fetchMock = vi.fn(async (url: string | URL) => String(url).endsWith('/token')
      ? new Response(JSON.stringify({ access_token: 'tok' }))
      : new Response(JSON.stringify({
          hostname: 'send.other.com', organization_id: 'o', purpose: 'system_mail', status: 'active',
        })));
    const client = new DomainServiceClient({
      baseUrl: 'https://api.visca.ai/v1', tokenUrl: 'https://id.visca.ai/token', clientId: 'c',
      clientSecret: 'secret-secret-secret', scope: 'domains:resolve',
    }, fetchMock as unknown as typeof fetch);
    await expect(client.resolve('send.acme.com')).rejects.toThrow('invalid hostname resolution');
  });
});

describe('event secret rotation', () => {
  it('accepts a signature from any configured secret and none from others', () => {
    const body = '{"id":"evt_2"}';
    const next = 'n'.repeat(40);
    expect(verifyDomainEventSignature(sign(body, 1_000), Buffer.from(body), [next, secret], 1_000)).toBe(true);
    expect(verifyDomainEventSignature(sign(body, 1_000, next), Buffer.from(body), [next, secret], 1_000)).toBe(true);
    expect(verifyDomainEventSignature(sign(body, 1_000, 'o'.repeat(40)), Buffer.from(body), [next, secret], 1_000))
      .toBe(false);
    expect(verifyDomainEventSignature(sign(body, 1_000), Buffer.from(body), [], 1_000)).toBe(false);
  });
});

describe('resolve cache lifetime', () => {
  it('honours max-age capped per answer kind', () => {
    expect(cacheLifetimeMs('public, max-age=10', 30_000)).toBe(10_000);
    expect(cacheLifetimeMs('max-age=600', 30_000)).toBe(30_000);
    expect(cacheLifetimeMs('public, max-age=60', 60_000)).toBe(60_000);
    expect(cacheLifetimeMs(null, 30_000)).toBe(30_000);
    expect(cacheLifetimeMs('no-store, max-age=10', 30_000)).toBe(0);
    expect(cacheLifetimeMs('s-maxage=5', 30_000)).toBe(30_000);
  });

  it('re-asks about an unknown hostname after the 404 max-age', async () => {
    let now = 0;
    const fetchMock = vi.fn(async (url: string | URL) => String(url).endsWith('/token')
      ? new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }))
      : new Response('{}', { status: 404, headers: { 'Cache-Control': 'max-age=10' } }));
    const client = new DomainServiceClient({
      baseUrl: 'https://api.visca.ai/v1', tokenUrl: 'https://id.visca.ai/token', clientId: 'c',
      clientSecret: 'secret-secret-secret', scope: 'domains:resolve',
    }, fetchMock as unknown as typeof fetch, () => now);
    await client.resolve('send.new.com');
    now += 9_000;
    await client.resolve('send.new.com');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    now += 2_000;
    await client.resolve('send.new.com');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
