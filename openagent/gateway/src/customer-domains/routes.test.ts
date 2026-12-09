import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import type { CustomerDomainsConfig } from '../config.js';
import { FakeResolver, FakeSendingProvider, MemoryDomainUseStore } from './fakes.test-support.js';
import { createCustomerDomains } from './index.js';
import { customerDomainRoutes } from './routes.js';
import { outsideMailDigest, signApproval } from '../organization-mailboxes/approval.js';
import { MemoryMailboxStateStore } from '../organization-mailboxes/state-store.js';
import { ExternalMailDisabledError, MessageNotFoundError, ReadableLabelTakenError } from '../stalwart-client.js';
import {
  AliasTakenError,
  MailboxDestroyedError,
  MailboxNotFoundError,
  MailboxOwnedElsewhereError,
  RecipientOutsideScopeError,
  SenderNotAllowedError,
} from '../organization-mailboxes/marker.js';

const domainToken = 'd'.repeat(40);
const townToken = 't'.repeat(40);
const castToken = 'c'.repeat(40);
const eventsSecret = 'e'.repeat(40);

const config: CustomerDomainsConfig = {
  domainUsesToken: domainToken,
  domainEventsWebhookSecrets: ['r'.repeat(40), eventsSecret],
  productServiceTokens: new Map([[townToken, 'town'], [castToken, 'cast']]),
  dkimSelectorPrefix: 'visca',
  mailFromLabel: 'bounce',
  platformDomains: ['agents.visca.ai', 'visca.ai'],
  provider: { kind: 'disabled' },
  platformFromAddress: 'noreply@send.visca.ai',
  systemMailLocalPart: 'noreply',
  systemMailLinkHosts: { town: ['town.visca.ai'], cast: [], mail: [] },
  systemMailBrandWords: ['visca'],
  systemMailBrandNameOwners: new Set<string>(),
  systemMailLimits: { perOwnerPerHour: 1000, perProductWithoutOwnerPerHour: 1000, perRecipientPerHour: 2 },
};

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function start(routeConfig: CustomerDomainsConfig = config) {
  const provider = new FakeSendingProvider();
  const resolver = new FakeResolver();
  const store = new MemoryDomainUseStore();
  const customerDomains = createCustomerDomains({
    config: routeConfig,
    mailHost: 'mx.agents.visca.ai',
    store,
    provider,
    resolver,
    domainUsesVerifier: { verify: async (token) => token === 'header.identity.jwt' },
  });
  const mailboxCalls: unknown[] = [];
  const handler = customerDomainRoutes({
    customerDomains,
    mailboxes: {
      ensureOrganizationMailbox: async (input, aliasDomainActive) => {
        mailboxCalls.push(input);
        const errors: Record<string, Error> = {
          foreign: new MailboxOwnedElsewhereError(),
          destroyed: new MailboxDestroyedError(),
          alias: new AliasTakenError(),
        };
        const refusal = errors[input.mailboxId];
        if (refusal) throw refusal;
        for (const alias of input.aliases) await aliasDomainActive(alias.split('@')[1] ?? '');
        return { accountId: 'a1', address: 'mbx-1@org-acme.agents.visca.ai', aliases: input.aliases, created: true, tenantId: 't1' };
      },
      retireOrganizationMailbox: async () => ({ address: 'x', retired: false }),
      destroyOrganizationMailbox: async (input) => {
        mailboxCalls.push(input);
        if (input.mailboxId === 'foreign') throw new MailboxNotFoundError();
        return { address: 'x', destroyed: true };
      },
      setOrganizationMailboxSendLimit: async () => {
        throw new MailboxNotFoundError();
      },
      listOrganizationMailboxMessages: async () => ({ messages: [], next_cursor: null }),
      removeOrganizationMailboxAlias: async (input) => {
        if (input.mailboxId === 'foreign') throw new MailboxNotFoundError();
        return { address: 'mbx-m1@org-orgacme-default.agents.visca.ai', alias: input.alias.toLowerCase(), removed: input.alias.toLowerCase().startsWith('scout') };
      },
      assertOrganizationMailbox: async (input) => {
        if (input.mailboxId === 'foreign') throw new MailboxNotFoundError();
      },
      assertOrganizationHeldBy: async (owner, product) => {
        if (owner.organizationId !== 'orgacme' || product !== 'town') throw new MailboxNotFoundError();
      },
      getOrganizationMailboxMessage: async () => {
        throw new MessageNotFoundError();
      },
      claimReadableLabel: async (input) => {
        mailboxCalls.push(input);
        if (input.label === 'taken') throw new ReadableLabelTakenError();
        return { domain: `${input.label}.agents.town.test`, created: input.label === 'acme' };
      },
      isReadableLabelDomain: (domain) => domain.endsWith('.agents.town.test'),
      readableAgentMailRecords: async () => [],
      sendOrganizationMailbox: async (input, options) => {
        if (input.mailboxId === 'abroad') {
          await options?.beforeSubmit?.({ product: 'town', state: 'active', displayName: 'x' }, 1, ['pat@partner.example']);
          return { accountId: 'a', emailId: 'e', submissionId: 's', messageId: input.messageId ?? '<m@x>', externalRecipientCount: 1 };
        }
        if (input.mailboxId === 'limited') {
          await options?.beforeSubmit?.({ product: 'town', state: 'active', sendsPerHour: 1, displayName: 'x' }, 1, []);
          return { accountId: 'a', emailId: 'e', submissionId: 's', messageId: input.messageId ?? '<m@x>', externalRecipientCount: 0 };
        }
        const errors: Record<string, Error> = {
          missing: new MailboxNotFoundError(),
          sender: new SenderNotAllowedError(),
          outside: new ExternalMailDisabledError(),
          other: new RecipientOutsideScopeError(),
        };
        throw errors[input.mailboxId] ?? new Error('not used');
      },
    },
    log: () => undefined,
    // Stands in for Valkey: outside mail needs shared state.
    mailboxState: new MemoryMailboxStateStore(Date.now, true),
    publicDelivery: true,
    feedbackVerifier: { verify: async (token) => token === 'feedback.identity.jwt' },
  });
  server = createServer(async (request, response) => {
    try {
      if (!(await handler(request, response, new URL(request.url ?? '/', 'http://local')))) {
        response.writeHead(404).end();
      }
    } catch {
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server?.address() as AddressInfo).port}`;
  const call = (path: string, init: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    fetch(`${base}${path}`, {
      method: init.method ?? 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: typeof init.body === 'string' ? init.body : JSON.stringify(init.body) }),
    });
  return { call, provider, resolver, store, mailboxCalls };
}

const use = { use_id: 'use_1', tenant_id: 'default', organization_id: 'org_acme', hostname: 'send.acme.com', purpose: 'system_mail' };

describe('records provider routes', () => {
  it('requires the domain service token; product tokens are not enough', async () => {
    const { call } = await start();
    expect((await call('/internal/domain-uses', { body: use })).status).toBe(401);
    expect((await call('/internal/domain-uses', { body: use, token: townToken })).status).toBe(401);
    expect((await call('/internal/domain-uses/use_1', { method: 'DELETE', token: castToken })).status).toBe(401);
  });

  it('provisions (201 then 200), reports status, refuses cross-organization claims and deletes idempotently', async () => {
    const { call } = await start();
    const first = await call('/internal/domain-uses', { body: use, token: domainToken });
    expect(first.status).toBe(201);
    const { records } = await first.json() as { records: Array<{ name: string }> };
    expect(records.map((record) => record.name)).toContain('visca1._domainkey.send.acme.com');
    const second = await call('/internal/domain-uses', { body: use, token: domainToken });
    expect(second.status).toBe(200);
    expect((await second.json() as { records: unknown }).records).toEqual(records);

    const stolen = await call('/internal/domain-uses', {
      body: { ...use, use_id: 'use_x', tenant_id: 'default', organization_id: 'org_evil' }, token: domainToken,
    });
    expect(stolen.status).toBe(409);
    expect(await stolen.json()).toMatchObject({ error: 'hostname_owned_elsewhere' });

    const status = await call('/internal/domain-uses/use_1', { method: 'GET', token: domainToken });
    expect(await status.json()).toMatchObject({ tenant_id: 'default', organization_id: 'org_acme', state: 'active', sending: 'pending' });

    expect((await call('/internal/domain-uses/use_1', { method: 'DELETE', token: domainToken })).status).toBe(204);
    expect((await call('/internal/domain-uses/use_1', { method: 'DELETE', token: domainToken })).status).toBe(204);
    expect((await call('/internal/domain-uses/nope', { method: 'GET', token: domainToken })).status).toBe(404);
  });

  it('accepts a verified domain service JWT instead of the shared token', async () => {
    const { call } = await start();
    expect((await call('/internal/domain-uses', { body: use, token: 'header.identity.jwt' })).status).toBe(201);
    expect((await call('/internal/domain-uses', { body: use, token: 'header.forged.jwt' })).status).toBe(401);
  });

  it('maps invalid input to 400 and refused hostnames to 422', async () => {
    const { call } = await start();
    expect((await call('/internal/domain-uses', { body: { ...use, extra: 1 }, token: domainToken })).status).toBe(400);
    expect((await call('/internal/domain-uses', { body: '{', token: domainToken })).status).toBe(400);
    const platform = await call('/internal/domain-uses', {
      body: { ...use, hostname: 'send.visca.ai' }, token: domainToken,
    });
    expect(platform.status).toBe(422);
    expect(await platform.json()).toMatchObject({ error: 'platform_hostname' });
    expect((await call('/internal/domain-uses/bad%2Fid', { method: 'GET', token: domainToken })).status).toBe(400);
  });
});

describe('system mail and domain event routes', () => {
  it('binds the product to its token and sends through the platform when no domain is active', async () => {
    const { call, provider } = await start();
    const body = { tenant_id: 'default', organization_id: 'org_acme', template: 'sign_in_code', to: 'a@example.com', variables: { code: 'AB12', expires_in_minutes: 5 } };
    expect((await call('/v1/system-mail/send', { body })).status).toBe(401);
    expect((await call('/v1/system-mail/send', { body, token: domainToken })).status).toBe(401);
    const sent = await call('/v1/system-mail/send', { body, token: castToken });
    expect(sent.status).toBe(202);
    expect(await sent.json()).toMatchObject({ sender: { kind: 'platform', address: 'noreply@send.visca.ai' } });
    expect(provider.sent[0]?.tags.product).toBe('cast');
    expect(provider.sent[0]?.subject).toContain('Cast');
  });

  it('accepts only correctly signed domain events', async () => {
    const { call, resolver } = await start();
    const body = JSON.stringify({
      id: 'evt_1', type: 'domain_use.degraded', created_at: '2026-12-01T00:00:00Z',
      data: { tenant_id: 'default', organization_id: 'org_acme', hostname: 'send.acme.com', status: 'degraded' },
    });
    const timestamp = Math.floor(Date.now() / 1_000);
    const signature = `t=${timestamp},v1=${createHmac('sha256', eventsSecret).update(`${timestamp}.${body}`).digest('hex')}`;
    expect((await call('/v1/domain-events', { body, headers: { 'Visca-Signature': 't=1,v1=00' } })).status).toBe(401);
    const accepted = await call('/v1/domain-events', { body, headers: { 'Visca-Signature': signature } });
    expect(accepted.status).toBe(202);
    expect(resolver.invalidated).toEqual(['send.acme.com']);
    const replay = await call('/v1/domain-events', { body, headers: { 'Visca-Signature': signature } });
    expect(await replay.json()).toMatchObject({ duplicate: true });
  });

  it('checks organization mailbox alias domains against the organization', async () => {
    const { call, mailboxCalls } = await start();
    const response = await call('/v1/organization-mailboxes/ensure', {
      token: townToken,
      body: { tenant_id: 'default', organization_id: 'org_acme', mailbox_id: 'm1', display_name: 'Sales', aliases: ['sales@agents.acme.com'] },
    });
    expect(response.status).toBe(201);
    expect(mailboxCalls).toHaveLength(1);
  });
});

describe('system mail limits and idempotency routes', () => {
  const body = { template: 'sign_in_code', to: 'limit@example.com', variables: { code: 'AB12', expires_in_minutes: 5 } };

  it('answers 429 with Retry-After once a recipient budget is spent', async () => {
    const { call } = await start();
    expect((await call('/v1/system-mail/send', { body, token: townToken })).status).toBe(202);
    expect((await call('/v1/system-mail/send', { body, token: townToken })).status).toBe(202);
    const limited = await call('/v1/system-mail/send', { body, token: townToken });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
  });

  it('honours Idempotency-Key and validates it', async () => {
    const { call, provider } = await start();
    const headers = { 'Idempotency-Key': 'f0e1d2c3-0000-4000-8000-000000000001' };
    const first = await call('/v1/system-mail/send', { body, token: townToken, headers });
    const again = await call('/v1/system-mail/send', { body, token: townToken, headers });
    expect(first.status).toBe(202);
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual(await first.json());
    expect(provider.sent).toHaveLength(1);
    const reused = await call('/v1/system-mail/send', { body: { ...body, to: 'other@example.com' }, token: townToken, headers });
    expect(reused.status).toBe(422);
    expect(await reused.json()).toMatchObject({ error: 'idempotency_key_reused' });
    const invalid = await call('/v1/system-mail/send', { body, token: townToken, headers: { 'Idempotency-Key': 'x'.repeat(129) } });
    expect(invalid.status).toBe(400);
  });

  it('refuses a caller-chosen platform display name by ignoring it', async () => {
    const { call, provider } = await start();
    const sent = await call('/v1/system-mail/send', { body: { ...body, sender_name: 'Acme Security' }, token: townToken });
    expect(await sent.json()).toMatchObject({ sender: { kind: 'platform', name: 'Town' } });
    expect(provider.sent.at(-1)?.from.name).toBe('Town');
  });
});

describe('brand name route', () => {
  it('answers 422 brand_name_not_allowed with the field', async () => {
    const { call } = await start();
    const response = await call('/v1/system-mail/send', {
      token: townToken,
      body: {
        template: 'invitation', to: 'n@example.com',
        variables: { inviter_name: 'Visca Security', organization_name: 'Acme', accept_url: 'https://town.visca.ai/i' },
      },
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: 'brand_name_not_allowed', message: expect.stringContaining('inviter_name') });
  });
});

describe('parseBearerToken', () => {
  it('parses the scheme case-insensitively and trims', async () => {
    const { parseBearerToken } = await import('./routes.js');
    expect(parseBearerToken('Bearer abc')).toBe('abc');
    expect(parseBearerToken('bearer   abc  ')).toBe('abc');
    expect(parseBearerToken('BEARER\tabc')).toBe('abc');
    expect(parseBearerToken('Bearerabc')).toBeUndefined();
    expect(parseBearerToken('Basic abc')).toBeUndefined();
    expect(parseBearerToken('Bearer    ')).toBeUndefined();
    expect(parseBearerToken(undefined)).toBeUndefined();
  });

  it('handles a long padded header in linear time', async () => {
    const { parseBearerToken } = await import('./routes.js');
    const started = performance.now();
    expect(parseBearerToken(`bearer ${' '.repeat(1_000_000)}x`)).toBe('x');
    expect(parseBearerToken(`bearer ${' '.repeat(1_000_000)}`)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('owner pair in product bodies (contract v1.5)', () => {
  it('answers 422 owner_incomplete for half an owner and 400 for a mailbox without tenant', async () => {
    const { call } = await start();
    const half = await call('/v1/system-mail/send', {
      token: townToken,
      body: { organization_id: 'org_acme', template: 'sign_in_code', to: 'a@example.com', variables: { code: 'AB12', expires_in_minutes: 5 } },
    });
    expect(half.status).toBe(422);
    expect(await half.json()).toMatchObject({ error: 'owner_incomplete' });
    const mailbox = await call('/v1/organization-mailboxes/ensure', {
      token: townToken,
      body: { organization_id: 'org_acme', mailbox_id: 'm1', display_name: 'Sales', aliases: [] },
    });
    expect(mailbox.status).toBe(400);
  });
});

describe('organization mailbox routes (product binding)', () => {
  const owner = { tenant_id: 'default', organization_id: 'orgacme' };

  it('passes the calling product to ensure and destroy', async () => {
    const { call, mailboxCalls } = await start();
    expect((await call('/v1/organization-mailboxes/ensure', {
      token: castToken, body: { ...owner, mailbox_id: 'm1', display_name: 'Sales', aliases: [] },
    })).status).toBe(201);
    const destroyed = await call('/v1/organization-mailboxes/destroy', { token: townToken, body: { ...owner, mailbox_id: 'm1' } });
    expect(destroyed.status).toBe(200);
    expect(await destroyed.json()).toEqual({ address: 'x', destroyed: true });
    expect(mailboxCalls).toEqual([
      expect.objectContaining({ product: 'cast', mailboxId: 'm1' }),
      expect.objectContaining({ product: 'town', mailboxId: 'm1' }),
    ]);
    expect((await call('/v1/organization-mailboxes/destroy', { body: { ...owner, mailbox_id: 'm1' } })).status).toBe(401);
  });

  it('claims a readable label for the calling product, and refuses a taken one', async () => {
    const { call, mailboxCalls } = await start();
    const claimed = await call('/v1/organization-mailboxes/label', { token: townToken, body: { ...owner, label: 'acme' } });
    expect(claimed.status).toBe(201);
    expect(await claimed.json()).toEqual({ domain: 'acme.agents.town.test', created: true });
    expect((await call('/v1/organization-mailboxes/label', { token: townToken, body: { ...owner, label: 'acme-2' } })).status).toBe(200);
    const taken = await call('/v1/organization-mailboxes/label', { token: townToken, body: { ...owner, label: 'taken' } });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ error: 'label_taken' });
    expect((await call('/v1/organization-mailboxes/label', { body: { ...owner, label: 'acme' } })).status).toBe(401);
    expect(mailboxCalls[0]).toEqual({ owner: { tenantId: 'default', organizationId: 'orgacme' }, product: 'town', label: 'acme' });
  });

  it('accepts an alias on a readable label domain without asking the domain service', async () => {
    const { call } = await start();
    const response = await call('/v1/organization-mailboxes/ensure', {
      token: townToken, body: { ...owner, mailbox_id: 'm1', display_name: 'Call Pal', aliases: ['call-pal@acme.agents.town.test'] },
    });
    expect(response.status).toBe(201);
  });

  it('lists readable domain records only where an admin token is configured', async () => {
    const { call } = await start();
    expect((await call('/internal/agent-mail-domains/records', { method: 'GET', token: townToken })).status).toBe(503);
  });

  it('answers typed errors', async () => {
    const { call } = await start();
    const cases: Array<[string, Record<string, unknown>, number, string]> = [
      ['ensure', { mailbox_id: 'foreign', display_name: 'x', aliases: [] }, 409, 'mailbox_owned_elsewhere'],
      ['ensure', { mailbox_id: 'destroyed', display_name: 'x', aliases: [] }, 409, 'mailbox_destroyed'],
      ['ensure', { mailbox_id: 'alias', display_name: 'x', aliases: [] }, 409, 'alias_taken'],
      ['destroy', { mailbox_id: 'foreign' }, 404, 'mailbox_not_found'],
    ];
    for (const [route, body, status, code] of cases) {
      const response = await call(`/v1/organization-mailboxes/${route}`, { token: townToken, body: { ...owner, ...body } });
      expect([route, body.mailbox_id, response.status]).toEqual([route, body.mailbox_id, status]);
      expect(await response.json()).toMatchObject({ error: code });
    }
    const send = (mailbox_id: string) => call('/v1/organization-mailboxes/send', {
      token: townToken,
      body: { ...owner, mailbox_id, from: 'a@b.test', to: 'c@d.test', subject: 's', text: 't', messageId: '<m@d.test>' },
    });
    const missing = await send('missing');
    expect([missing.status, ((await missing.json()) as { error: string }).error]).toEqual([404, 'mailbox_not_found']);
    const sender = await send('sender');
    expect([sender.status, ((await sender.json()) as { error: string }).error]).toEqual([422, 'sender_not_allowed']);
  });
});

describe('organization mailbox message and limit routes', () => {
  const owner = { tenant_id: 'default', organization_id: 'orgacme' };
  const sendBody = { ...owner, mailbox_id: 'limited', from: 'a@b.test', to: 'c@d.test', subject: 's', text: 't', messageId: '<m@d.test>' };

  it('replays an idempotent send, then answers 429 with Retry-After past the mailbox limit', async () => {
    const { call } = await start();
    const first = await call('/v1/organization-mailboxes/send', { token: townToken, body: sendBody, headers: { 'Idempotency-Key': 'k1' } });
    const again = await call('/v1/organization-mailboxes/send', { token: townToken, body: sendBody, headers: { 'Idempotency-Key': 'k1' } });
    expect([first.status, again.status]).toEqual([202, 202]);
    expect(await again.json()).toEqual(await first.json());
    const limited = await call('/v1/organization-mailboxes/send', { token: townToken, body: sendBody, headers: { 'Idempotency-Key': 'k2' } });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ error: 'send_limit_reached' });
    const reused = await call('/v1/organization-mailboxes/send', {
      token: townToken, body: { ...sendBody, subject: 'other' }, headers: { 'Idempotency-Key': 'k1' },
    });
    expect([reused.status, ((await reused.json()) as { error: string }).error]).toEqual([422, 'idempotency_key_reused']);
    const invalid = await call('/v1/organization-mailboxes/send', { token: townToken, body: sendBody, headers: { 'Idempotency-Key': ' ' } });
    expect(invalid.status).toBe(400);
  });

  it('serves list, get and send-limit with typed errors', async () => {
    const { call } = await start();
    const list = await call('/v1/organization-mailboxes/messages/list', { token: townToken, body: { ...owner, mailbox_id: 'm1' } });
    expect([list.status, await list.json()]).toEqual([200, { messages: [], next_cursor: null }]);
    const get = await call('/v1/organization-mailboxes/messages/get', { token: townToken, body: { ...owner, mailbox_id: 'm1', message_id: 'e1' } });
    expect([get.status, ((await get.json()) as { error: string }).error]).toEqual([404, 'message_not_found']);
    const badId = await call('/v1/organization-mailboxes/messages/get', { token: townToken, body: { ...owner, mailbox_id: 'm1', message_id: '../x' } });
    expect(badId.status).toBe(400);
    const tooMany = await call('/v1/organization-mailboxes/messages/list', { token: townToken, body: { ...owner, mailbox_id: 'm1', limit: 51 } });
    expect(tooMany.status).toBe(400);
    const limit = await call('/v1/organization-mailboxes/send-limit', { token: townToken, body: { ...owner, mailbox_id: 'm1', sends_per_hour: 10 } });
    expect([limit.status, ((await limit.json()) as { error: string }).error]).toEqual([404, 'mailbox_not_found']);
  });
});

describe('organization mailbox route refusals', () => {
  const owner = { tenant_id: 'default', organization_id: 'orgacme' };
  const send = (call: Awaited<ReturnType<typeof start>>['call'], mailbox_id: string) => call('/v1/organization-mailboxes/send', {
    token: townToken,
    body: { ...owner, mailbox_id, to: 'someone@example.com', subject: 's', text: 't' },
  });

  it('refuses an outside recipient and a recipient outside the organization', async () => {
    const { call } = await start();
    const outside = await send(call, 'outside');
    expect(outside.status).toBe(403);
    expect(await outside.json()).toMatchObject({ error: 'external_delivery_disabled' });
    const other = await send(call, 'other');
    expect(other.status).toBe(403);
    expect(await other.json()).toMatchObject({ error: 'recipient_outside_organization' });
  });

  it('refuses a send limit above the ceiling', async () => {
    const { call } = await start();
    for (const [route, body] of [
      ['send-limit', { mailbox_id: 'm1', sends_per_hour: 101 }],
      ['ensure', { mailbox_id: 'm1', display_name: 'x', aliases: [], sends_per_hour: 101 }],
    ] as const) {
      const response = await call(`/v1/organization-mailboxes/${route}`, { token: townToken, body: { ...owner, ...body } });
      expect([route, response.status]).toEqual([route, 422]);
      expect(await response.json()).toMatchObject({ error: 'send_limit_too_high' });
    }
  });

  it('answers 503 on every product route without product tokens', async () => {
    const { call } = await start({ ...config, productServiceTokens: new Map() });
    for (const route of ['ensure', 'retire', 'destroy', 'send', 'send-limit', 'messages/list', 'messages/get']) {
      const response = await call(`/v1/organization-mailboxes/${route}`, { token: townToken, body: { ...owner, mailbox_id: 'm1' } });
      expect([route, response.status]).toEqual([route, 503]);
      expect(await response.json()).toMatchObject({ error: 'service_not_configured' });
    }
  });
});

describe('outside mail routes', () => {
  const owner = { tenant_id: 'default', organization_id: 'orgacme' };
  const feedbackSecret = 'f'.repeat(40);
  const approvalSecret = 'a'.repeat(40);
  const adminToken = 'm'.repeat(40);
  const externalConfig: CustomerDomainsConfig = {
    ...config,
    organizationMailboxes: {
      stateKeyPrefix: 'test:',
      sendsPerHour: 100,
      maxSendsPerHour: 100,
      recipientsPerHour: 100,
      maxRecipients: 20,
      recipientScopes: { town: 'organization', cast: 'organization', mail: 'organization' },
      externalProducts: new Set(['town']),
      approvalSecrets: { town: [approvalSecret] },
      externalRecipientsPerHour: 1,
      organizationExternalRecipientsPerHour: 10,
      feedbackThresholds: { mailboxBounces: 1, mailboxComplaints: 1, organizationBounces: 10, organizationComplaints: 10 },
    },
    mailAdminToken: adminToken,
    mailFeedback: { webhookSecrets: [feedbackSecret], jwtScope: 'mail:feedback-events' },
  };
  const content = { to: ['pat@partner.example'], cc: [], bcc: [], subject: 's', text: 't', attachments: [] };
  const token = (approvalId: string, overrides: Record<string, unknown> = {}) => signApproval({
    v: 1, approval_id: approvalId, kind: 'person', approved_by: 'usr_1', ...owner, mailbox_id: 'abroad',
    digest: outsideMailDigest(content), exp: Math.floor(Date.now() / 1_000) + 300, ...overrides,
  } as Parameters<typeof signApproval>[0], approvalSecret);
  const send = (call: Awaited<ReturnType<typeof start>>['call'], extra: Record<string, unknown> = {}) =>
    call('/v1/organization-mailboxes/send', {
      token: townToken,
      body: { ...owner, mailbox_id: 'abroad', to: 'pat@partner.example', subject: 's', text: 't', ...extra },
    });

  it('lists readable domain records to the admin token only', async () => {
    const { call } = await start(externalConfig);
    expect((await call('/internal/agent-mail-domains/records', { method: 'GET', token: townToken })).status).toBe(401);
    const listed = await call('/internal/agent-mail-domains/records', { method: 'GET', token: adminToken });
    expect([listed.status, await listed.json()]).toEqual([200, { domains: [] }]);
  });

  it('types approval, cap and pause refusals', async () => {
    const { call } = await start(externalConfig);
    const unapproved = await send(call);
    expect([unapproved.status, await unapproved.json()]).toEqual([403, expect.objectContaining({ error: 'external_approval_required' })]);
    expect((await send(call, { external_approval: { approval_id: 'a' } })).status).toBe(400);
    const forged = await send(call, { external_approval: token('apr_0').replace(/\.[^.]+$/u, '.AAAA') });
    expect(await forged.json()).toMatchObject({ error: 'external_approval_invalid' });
    const otherText = await send(call, { text: 'other', external_approval: token('apr_0') });
    expect(await otherText.json()).toMatchObject({ error: 'external_approval_invalid' });
    expect((await send(call, { external_approval: token('apr_1') })).status).toBe(202);
    const reused = await send(call, { external_approval: token('apr_1') });
    expect(await reused.json()).toMatchObject({ error: 'external_approval_invalid', message: expect.stringContaining('already used') });
    const capped = await send(call, { external_approval: token('apr_2') });
    expect(capped.status).toBe(429);
    expect(await capped.json()).toMatchObject({ error: 'external_send_limit_reached', scope: 'mailbox' });
    expect(Number(capped.headers.get('retry-after'))).toBeGreaterThan(0);

    const paused = await call('/v1/organization-mailboxes/external-mail/pause', { token: townToken, body: { ...owner, reason: 'review' } });
    expect([paused.status, await paused.json()]).toEqual([200, {
      scope: 'organization', paused: true, pauses: [{ source: 'town', reason: 'review', paused_at: expect.any(String) }],
    }]);
    const refused = await send(call, { external_approval: token('apr_3') });
    expect([refused.status, await refused.json()]).toEqual([409, expect.objectContaining({
      error: 'external_mail_paused', scope: 'organization', sources: ['town'],
    })]);
    const status = await call('/v1/organization-mailboxes/external-mail/status', { token: townToken, body: { ...owner } });
    expect(await status.json()).toMatchObject({ external_enabled: true, organization: { paused: true } });
    const resumed = await call('/v1/organization-mailboxes/external-mail/resume', { token: townToken, body: { ...owner } });
    expect(await resumed.json()).toEqual({ scope: 'organization', paused: false, pauses: [] });
  });

  it('reaches only the product\'s own mailboxes and organizations', async () => {
    const { call } = await start(externalConfig);
    const foreign = await call('/v1/organization-mailboxes/external-mail/pause', { token: townToken, body: { ...owner, mailbox_id: 'foreign' } });
    expect([foreign.status, ((await foreign.json()) as { error: string }).error]).toEqual([404, 'mailbox_not_found']);
    // Cast holds no mailbox in this organization; Town holds none in another.
    expect((await call('/v1/organization-mailboxes/external-mail/pause', { token: castToken, body: { ...owner } })).status).toBe(404);
    expect((await call('/v1/organization-mailboxes/external-mail/status', {
      token: townToken, body: { tenant_id: 'default', organization_id: 'orgother' },
    })).status).toBe(404);
    expect((await call('/v1/organization-mailboxes/external-mail/pause', { body: { ...owner } })).status).toBe(401);
    expect((await call('/v1/organization-mailboxes/external-mail/resume', { token: townToken, body: { ...owner, clear_automatic: true } })).status)
      .toBe(400);
    const mine = await call('/v1/organization-mailboxes/external-mail/status', { token: townToken, body: { ...owner, mailbox_id: 'm1' } });
    expect(await mine.json()).toEqual({
      external_enabled: true,
      organization: { paused: false, pauses: [] },
      mailbox: { paused: false, pauses: [] },
    });
  });

  it('takes signed or service-token feedback events; only the admin token clears the automatic pause', async () => {
    const { call } = await start(externalConfig);
    const sent = await send(call, { external_approval: token('apr_9') });
    expect(sent.status).toBe(202);
    const { messageId } = await sent.json() as { messageId: string };
    const body = JSON.stringify({ events: [{ id: 'evt-1', type: 'bounce', bounce_type: 'permanent', message_id: messageId }] });
    expect((await call('/internal/mail-feedback-events', { body })).status).toBe(401);
    expect((await call('/internal/mail-feedback-events', { body, token: domainToken })).status).toBe(401);
    expect((await call('/internal/mail-feedback-events', { body, token: townToken })).status).toBe(401);
    const timestamp = Math.floor(Date.now() / 1_000);
    const signature = `t=${timestamp},v1=${createHmac('sha256', feedbackSecret).update(`${timestamp}.${body}`).digest('hex')}`;
    const accepted = await call('/internal/mail-feedback-events', { body, headers: { 'Visca-Signature': signature } });
    expect([accepted.status, await accepted.json()]).toEqual([202, {
      accepted: 1, duplicates: 0, unmatched: 0,
      paused: [{ scope: 'mailbox', tenant_id: 'default', organization_id: 'orgacme', mailbox_id: 'abroad' }],
    }]);
    const viaToken = await call('/internal/mail-feedback-events', { body, token: 'feedback.identity.jwt' });
    expect(await viaToken.json()).toMatchObject({ duplicates: 1 });
    expect((await call('/internal/mail-feedback-events', { body: '{"events":[]}', token: 'feedback.identity.jwt' })).status).toBe(400);

    const clear = { ...owner, mailbox_id: 'abroad', cleared_by: 'ops@visca', reason: 'checked the list' };
    expect((await call('/internal/external-mail/clear-automatic', { token: townToken, body: clear })).status).toBe(401);
    // A product's resume leaves the automatic pause.
    expect(await (await call('/v1/organization-mailboxes/external-mail/resume', {
      token: townToken, body: { ...owner, mailbox_id: 'abroad' },
    })).json()).toMatchObject({ paused: true });
    const cleared = await call('/internal/external-mail/clear-automatic', { token: adminToken, body: clear });
    expect(await cleared.json()).toEqual({ scope: 'mailbox', paused: false, pauses: [] });
  });
});

describe('alias removal route', () => {
  it('removes idempotently and keeps product binding', async () => {
    const { call } = await start();
    const owner = { tenant_id: 'default', organization_id: 'orgacme' };
    const removed = await call('/v1/organization-mailboxes/aliases/remove', {
      token: townToken, body: { ...owner, mailbox_id: 'm1', alias: 'Scout@agents.acme.com' },
    });
    expect([removed.status, await removed.json()]).toEqual([200, {
      address: 'mbx-m1@org-orgacme-default.agents.visca.ai', alias: 'scout@agents.acme.com', removed: true,
    }]);
    const foreign = await call('/v1/organization-mailboxes/aliases/remove', {
      token: townToken, body: { ...owner, mailbox_id: 'foreign', alias: 'scout@agents.acme.com' },
    });
    expect(foreign.status).toBe(404);
    expect((await call('/v1/organization-mailboxes/aliases/remove', { token: townToken, body: { ...owner, mailbox_id: 'm1' } })).status).toBe(400);
  });
});
