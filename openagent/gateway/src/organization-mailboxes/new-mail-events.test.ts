import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { StalwartClient } from '../stalwart-client.js';
import { ingestMailEvents } from '../telemetry.js';
import {
  deliverNewMailNotice,
  NoticeRefusedError,
  organizationMailboxFromAddress,
  parseProductEventUrls,
  productEventEndpoints,
  signNotice,
} from './new-mail-events.js';

const SECRET = 's'.repeat(32);

describe('organization mailbox addresses', () => {
  it('reads the owner and mailbox id from the permanent address only', () => {
    expect(organizationMailboxFromAddress('mbx-0a1b2c', 'org-o1-t2.agents.visca.ai', 'agents.visca.ai'))
      .toEqual({ owner: { organizationId: 'o1', tenantId: 't2' }, mailboxId: '0a1b2c' });
    for (const [local, domain] of [
      ['call-pal', 'org-o1-t2.agents.visca.ai'],
      ['mbx-0a1b2c', 'org-o1-t2.example.com'],
      ['mbx-0a1b2c', 'wsp-o1.agents.visca.ai'],
      ['mbx-0a1b2c', 'org-o1-t2-x.agents.visca.ai'],
      ['mbx-0a1b2c', 'x.org-o1-t2.agents.visca.ai'],
    ] as const) {
      expect(organizationMailboxFromAddress(local, domain, 'agents.visca.ai')).toBeUndefined();
    }
  });
});

describe('configuration', () => {
  it('pairs each product URL with its secrets', () => {
    expect(productEventEndpoints(
      parseProductEventUrls('town=https://town.example/hook', 'X'),
      { town: [SECRET] },
    )).toEqual({ town: { url: 'https://town.example/hook', secrets: [SECRET] } });
  });

  it('refuses a URL without a secret, a bad product or a bad URL', () => {
    expect(() => productEventEndpoints({ town: 'https://town.example/hook' }, {})).toThrow(/no secret for town/u);
    expect(() => parseProductEventUrls('other=https://x', 'X')).toThrow();
    expect(() => parseProductEventUrls('town=not-a-url', 'X')).toThrow();
    expect(() => parseProductEventUrls('town=ftp://x/y', 'X')).toThrow();
  });

});

describe('delivering a notice', () => {
  const notice = {
    event: 'message.received' as const,
    event_id: 'mail:a1:e1',
    tenant_id: 't2',
    organization_id: 'o1',
    mailbox_id: '0a1b2c',
    message_id: 'e1',
  };

  it('signs "<timestamp>.<body>" with the first secret', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    await deliverNewMailNotice(fetchMock as unknown as typeof fetch, {
      url: 'https://town.example/hook',
      secrets: [SECRET, 'n'.repeat(32)],
    }, notice, new Date(1_800_000_000_000));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://town.example/hook');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Visca-Mail-Timestamp']).toBe('1800000000');
    const expected = createHmac('sha256', SECRET).update(`1800000000.${String(init.body)}`).digest('hex');
    expect(headers['X-Visca-Mail-Signature']).toBe(`sha256=${expected}`);
    expect(signNotice(SECRET, 1_800_000_000, String(init.body))).toBe(`sha256=${expected}`);
    expect(JSON.parse(String(init.body))).toEqual(notice);
  });

  it('throws on a non-2xx answer: a 4xx is permanent, a 5xx, 408 or 429 is not', async () => {
    const deliver = (status: number) => deliverNewMailNotice(
      vi.fn().mockResolvedValue(new Response('no', { status })) as unknown as typeof fetch,
      { url: 'https://town.example/hook', secrets: [SECRET] },
      notice,
    );
    for (const status of [400, 401, 403, 404, 410]) {
      await expect(deliver(status)).rejects.toBeInstanceOf(NoticeRefusedError);
    }
    for (const status of [408, 429, 500, 503]) {
      const failure = await deliver(status).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(NoticeRefusedError);
      expect(String(failure)).toMatch(new RegExp(`HTTP ${status}`, 'u'));
    }
  });

  it('treats a network error as transient', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const failure = await deliverNewMailNotice(fetchMock as unknown as typeof fetch, {
      url: 'https://town.example/hook', secrets: [SECRET],
    }, notice).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TypeError);
  });
});

describe('the ingest event for an organization mailbox', () => {
  const session = {
    apiUrl: 'http://stalwart:8080/jmap',
    downloadUrl: 'http://stalwart:8080/jmap/download/{accountId}/{blobId}/{name}?type={type}',
    primaryAccounts: { 'urn:ietf:params:jmap:core': 'admin', 'urn:stalwart:jmap': 'admin' },
    accounts: { admin: {} },
    capabilities: {},
  };
  const registry = (method: string, payload: Record<string, unknown>) => new Response(JSON.stringify({
    methodResponses: [[method, { accountId: 'admin', ...payload }, 'openagent']],
  }), { headers: { 'Content-Type': 'application/json' } });
  const config = (events: Record<string, unknown>) => ({
    port: 6402,
    mailDomain: 'agents.visca.ai',
    stalwartBaseUrl: 'http://stalwart:8080',
    stalwartAdminUsername: 'admin',
    stalwartAdminPassword: 'a-long-test-password',
    customerDomains: { organizationMailboxes: { events } },
  }) as never;
  const account = (description: string, memberTenantId = 'tenant-x') => registry('x:Account/get', {
    list: [{ id: 'acct-1', name: 'mbx-0a1b2c', domainId: 'dom-1', memberTenantId, description }],
  });
  const domain = (memberTenantId = 'tenant-x') => registry('x:Domain/get', {
    list: [{ id: 'dom-1', name: 'org-o1-t2.agents.visca.ai', memberTenantId }],
  });
  const tenants = () => [
    registry('x:Tenant/query', { ids: ['tenant-x'], total: 1 }),
    registry('x:Tenant/get', { list: [{ id: 'tenant-x', name: 'visca-org:t2:o1' }], notFound: [] }),
  ];
  const event = { sourceId: 'mail:acct-1:e1', accountId: 'acct-1', emailId: 'e1' };
  const town = { town: { url: 'http://town/hook', secrets: [SECRET] } };

  it('tells the owning product, signed, without reading the message', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(account('Visca mailbox; product=town; state=active; name=Call Pal'))
      .mockResolvedValueOnce(domain())
      .mockResolvedValueOnce(tenants()[0])
      .mockResolvedValueOnce(tenants()[1])
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = new StalwartClient(config(town), fetchMock as unknown as typeof fetch);
    await expect(client.forwardInboundMailEvent(event)).resolves.toBe('notified');
    const [url, init] = fetchMock.mock.calls[5] as [string, RequestInit];
    expect(url).toBe('http://town/hook');
    expect(JSON.parse(String(init.body))).toEqual({
      event: 'message.received',
      event_id: 'mail:acct-1:e1',
      tenant_id: 't2',
      organization_id: 'o1',
      mailbox_id: '0a1b2c',
      message_id: 'e1',
    });
    await expect(client.forwardInboundMailEvent(event)).resolves.toBe('duplicate');
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('ignores a retired mailbox, another product, and a product with no URL', async () => {
    for (const [description, events] of [
      ['Visca mailbox; product=town; state=retired; name=A', town],
      ['Visca mailbox; product=cast; state=active; name=A', town],
      ['Visca mailbox; product=town; state=active; name=A', {}],
      ['not ours', town],
    ] as const) {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify(session)))
        .mockResolvedValueOnce(account(description))
        .mockResolvedValueOnce(domain());
      const client = new StalwartClient(config(events), fetchMock as unknown as typeof fetch);
      await expect(client.forwardInboundMailEvent(event)).resolves.toBe('ignored');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    }
  });

  it('ignores a domain or account outside the organization tenant', async () => {
    for (const [accountTenant, domainTenant] of [['tenant-y', 'tenant-x'], ['tenant-x', 'tenant-y']]) {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify(session)))
        .mockResolvedValueOnce(account('Visca mailbox; product=town; state=active; name=A', accountTenant))
        .mockResolvedValueOnce(domain(domainTenant))
        .mockResolvedValueOnce(tenants()[0])
        .mockResolvedValueOnce(tenants()[1]);
      const client = new StalwartClient(config(town), fetchMock as unknown as typeof fetch);
      await expect(client.forwardInboundMailEvent(event)).resolves.toBe('ignored');
      expect(fetchMock).toHaveBeenCalledTimes(5);
    }
  });

  const lookups = () => [
    new Response(JSON.stringify(session)),
    account('Visca mailbox; product=town; state=active; name=A'),
    domain(),
  ];

  it('fails for now on a 5xx, without marking the event done, so it is redelivered', async () => {
    const fetchMock = vi.fn();
    for (const response of [...lookups(), ...tenants(), new Response(null, { status: 500 })]) fetchMock.mockResolvedValueOnce(response);
    const client = new StalwartClient(config(town), fetchMock as unknown as typeof fetch);
    await expect(client.forwardInboundMailEvent(event)).rejects.toThrow(/HTTP 500/u);
    // Redelivered: the notice is sent again (the tenant is cached), and now accepted.
    for (const response of [...lookups(), new Response(null, { status: 204 })]) fetchMock.mockResolvedValueOnce(response);
    await expect(client.forwardInboundMailEvent(event)).resolves.toBe('notified');
  });

  it('dead-letters a notice the product refuses with a 4xx, and answers it as a duplicate after', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const fetchMock = vi.fn();
      for (const response of [...lookups(), ...tenants(), new Response(null, { status: 401 })]) fetchMock.mockResolvedValueOnce(response);
      const client = new StalwartClient(config(town), fetchMock as unknown as typeof fetch);
      await expect(client.forwardInboundMailEvent(event)).resolves.toBe('dead_lettered');
      const entry = JSON.parse(String(log.mock.calls[0]![0])) as Record<string, unknown>;
      expect(entry).toEqual({
        level: 'error',
        event: 'organization_mailbox.new_mail_dead_letter',
        product: 'town',
        organizationId: 'o1',
        mailboxId: '0a1b2c',
        status: 401,
      });
      await expect(client.forwardInboundMailEvent(event)).resolves.toBe('duplicate');
      expect(fetchMock).toHaveBeenCalledTimes(6);
    } finally {
      log.mockRestore();
    }
  });
});

describe('an ingest batch', () => {
  it('hands every event on, and counts a failure for now without stopping the others', async () => {
    const log = vi.fn();
    const forward = vi.fn()
      .mockResolvedValueOnce('notified')
      .mockRejectedValueOnce(new Error('Organization mailbox new-mail notice failed with HTTP 503'))
      .mockResolvedValueOnce('dead_lettered')
      .mockResolvedValueOnce('forwarded')
      .mockResolvedValueOnce('duplicate');
    const summary = await ingestMailEvents([1, 2, 3, 4, 5], forward, log);
    expect(forward).toHaveBeenCalledTimes(5);
    expect(summary).toEqual({ accepted: 4, forwarded: 1, notified: 1, dead_lettered: 1, ignored: 0, duplicates: 1, retry: 1 });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'mail_events.ingest_event_failed' }));
  });

  it('has nothing to retry when every event is done', async () => {
    const summary = await ingestMailEvents([1, 2], vi.fn().mockResolvedValue('dead_lettered'), vi.fn());
    expect(summary.retry).toBe(0);
  });
});
