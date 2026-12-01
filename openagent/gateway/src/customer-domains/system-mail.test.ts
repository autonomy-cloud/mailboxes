import { describe, expect, it } from 'vitest';

import { DomainUseService } from './domain-uses.js';
import { FakeResolver, FakeSendingProvider, MemoryDomainUseStore } from './fakes.test-support.js';
import { SendingPausedError } from './sending-provider.js';
import { OwnerIncompleteError, SystemMailService, systemMailSendSchema, TemplateLinkRefusedError } from './system-mail.js';
import { renderTemplate } from './templates.js';
import { ownerKey } from './hostnames.js';

async function setup() {
  const store = new MemoryDomainUseStore();
  const provider = new FakeSendingProvider();
  const resolver = new FakeResolver();
  const domainUses = new DomainUseService(store, provider, {
    mailHost: 'mx.agents.visca.ai',
    mailFromLabel: 'bounce',
    selectorPrefix: 'visca',
    platformSuffixes: ['agents.visca.ai', 'visca.ai'],
  });
  let now = 0;
  const logs: Record<string, unknown>[] = [];
  const mail = new SystemMailService({
    domainUses,
    resolver,
    provider,
    settings: {
      platformFromAddress: 'noreply@send.visca.ai',
      platformFromName: 'Visca',
      localPart: 'noreply',
      platformLinkSuffixes: ['visca.ai'],
    },
    now: () => now,
    log: (entry) => logs.push(entry),
  });
  await domainUses.provision({
    use_id: 'use_1', tenant_id: 'default', organization_id: 'org_acme', hostname: 'send.acme.com', purpose: 'system_mail',
  });
  return { store, provider, resolver, domainUses, mail, logs, advance: (ms: number) => { now += ms; } };
}

const code = (organization_id?: string, tenant_id = 'default') => systemMailSendSchema.parse({
  ...(organization_id ? { tenant_id, organization_id } : {}),
  template: 'sign_in_code',
  to: 'Person@Example.com',
  variables: { code: 'AB12CD', expires_in_minutes: 10 },
});

describe('SystemMailService sender resolution', () => {
  it('sends from the customer domain only when provisioned, active and provider-verified', async () => {
    const { mail, provider, resolver } = await setup();
    // Provisioned only.
    expect((await mail.send('town', code('org_acme'))).sender.kind).toBe('platform');
    // Active at the domain service, provider still pending.
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    expect((await mail.send('town', code('org_acme'))).sender.kind).toBe('platform');
  });

  it('uses the customer sender with the organization tenant once everything passes', async () => {
    const { mail, provider, resolver } = await setup();
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    provider.verify('send.acme.com');
    const result = await mail.send('town', code('org_acme'));
    expect(result.sender).toEqual({ address: 'noreply@send.acme.com', kind: 'custom', hostname: 'send.acme.com' });
    expect(provider.sent.at(-1)).toMatchObject({
      owner: { tenantId: 'default', organizationId: 'org_acme' },
      from: { address: 'noreply@send.acme.com', name: 'Visca' },
      to: 'person@example.com',
      tags: { product: 'town', template: 'sign_in_code', sender_kind: 'custom', tenant: 'default', organization: 'org_acme' },
    });
  });

  it('never sends as another organization\'s domain, even if the domain service maps it there', async () => {
    const { mail, provider, resolver, domainUses } = await setup();
    provider.verify('send.acme.com');
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    // org_evil has no uses of its own: platform sender.
    expect((await mail.send('town', code('org_evil'))).sender.kind).toBe('platform');
    // The domain service claiming acme's hostname for org_evil does not help org_evil...
    resolver.activate('send.acme.com', 'org_evil', 'system_mail');
    expect((await mail.send('town', code('org_evil'))).sender.kind).toBe('platform');
    // ...and makes acme fall back too, because the two sources disagree.
    expect((await mail.send('town', code('org_acme'))).sender.kind).toBe('platform');
    expect(await domainUses.organizationDomains({ tenantId: 'default', organizationId: 'org_evil' }, 'system_mail')).toEqual([]);
  });

  it('falls back to the platform sender when the domain is degraded or the lookup fails', async () => {
    const { mail, provider, resolver, logs } = await setup();
    provider.verify('send.acme.com');
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    resolver.entries.set('send.acme.com', { ...resolver.entries.get('send.acme.com')!, status: 'degraded' });
    expect((await mail.send('town', code('org_acme'))).sender.kind).toBe('platform');
    resolver.failing = true;
    expect((await mail.send('town', code('org_acme'))).sender.kind).toBe('platform');
    expect(logs.some((entry) => entry.event === 'system_mail.sender_resolution_failed')).toBe(true);
  });

  it('sends from the platform without an organization', async () => {
    const { mail, provider } = await setup();
    const result = await mail.send('cast', code());
    expect(result.sender).toEqual({ address: 'noreply@send.visca.ai', kind: 'platform' });
    expect(provider.sent.at(-1)?.owner).toBeUndefined();
  });

  it('refuses a paused organization instead of moving it onto the platform reputation', async () => {
    const { mail, provider, resolver } = await setup();
    provider.verify('send.acme.com');
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    provider.paused.add(ownerKey({ tenantId: 'default', organizationId: 'org_acme' }));
    await expect(mail.send('town', code('org_acme'))).rejects.toBeInstanceOf(SendingPausedError);
    expect(provider.sent).toHaveLength(0);
  });

  it('caches provider readiness and forgets it on invalidate', async () => {
    const { mail, provider, resolver } = await setup();
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    provider.verify('send.acme.com');
    await mail.send('town', code('org_acme'));
    await mail.send('town', code('org_acme'));
    const calls = provider.statusCalls;
    expect(calls).toBe(1);
    mail.invalidate('send.acme.com');
    await mail.send('town', code('org_acme'));
    expect(provider.statusCalls).toBe(calls + 1);
    expect(resolver.invalidated).toContain('send.acme.com');
  });
});

describe('SystemMailService links', () => {
  const invite = (organization_id: string, accept_url: string, tenant_id = 'default') => systemMailSendSchema.parse({
    tenant_id,
    organization_id,
    template: 'invitation',
    to: 'new@example.com',
    variables: { inviter_name: 'Ada', organization_name: 'Acme', accept_url },
  });

  it('allows platform links and the organization\'s own active hostnames only', async () => {
    const { mail, resolver } = await setup();
    await mail.send('town', invite('org_acme', 'https://acme.town.visca.ai/invite/abc'));
    resolver.activate('town.acme.com', 'org_acme', 'web');
    await mail.send('town', invite('org_acme', 'https://town.acme.com/invite/abc'));
    resolver.activate('town.other.com', 'org_other', 'web');
    await expect(mail.send('town', invite('org_acme', 'https://town.other.com/invite/abc')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
    await expect(mail.send('town', invite('org_acme', 'https://evil.example/invite')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
  });

  it('rejects non-https and credentialed links at validation', () => {
    for (const url of ['http://acme.town.visca.ai/x', 'https://user:pw@visca.ai/x', 'javascript:alert(1)']) {
      expect(() => renderTemplate('invitation', 'town', {
        inviter_name: 'Ada', organization_name: 'Acme', accept_url: url,
      })).toThrow();
    }
  });
});

describe('templates', () => {
  it('escapes variables in HTML and refuses markup in names', () => {
    const rendered = renderTemplate('invitation', 'town', {
      inviter_name: 'Ada & Co',
      organization_name: 'Acme "R&D"',
      accept_url: 'https://visca.ai/a?b=1&c=2',
    });
    expect(rendered.html).toContain('Ada &amp; Co');
    expect(rendered.html).toContain('href="https://visca.ai/a?b=1&amp;c=2"');
    expect(rendered.text).toContain('https://visca.ai/a?b=1&c=2');
    expect(() => renderTemplate('invitation', 'town', {
      inviter_name: '<b>x</b>', organization_name: 'Acme', accept_url: 'https://visca.ai',
    })).toThrow();
  });

  it('refuses unknown variables and templates', () => {
    expect(() => renderTemplate('sign_in_code', 'cast', { code: 'AB12', expires_in_minutes: 5, extra: 1 })).toThrow();
    expect(() => systemMailSendSchema.parse({ template: 'free_form', to: 'a@b.co', variables: {} })).toThrow();
    expect(() => systemMailSendSchema.parse({
      template: 'sign_in_code', to: 'a@b.co', variables: {}, sender_name: 'Bank <x@y.z>',
    })).toThrow();
  });
});

describe('system mail owners (contract v1.5)', () => {
  it('never gives an organization id in another tenant the customer sender', async () => {
    const { mail, provider, resolver } = await setup();
    provider.verify('send.acme.com');
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    expect((await mail.send('town', code('org_acme', 'enterprise1'))).sender.kind).toBe('platform');
    expect((await mail.send('town', code('org_acme'))).sender.kind).toBe('custom');
  });

  it('treats a resolve answer without tenant_id, or for another tenant, as not active', async () => {
    const { mail, provider, resolver } = await setup();
    provider.verify('send.acme.com');
    resolver.activate('send.acme.com', 'org_acme', 'system_mail', 'enterprise1');
    expect((await mail.send('town', code('org_acme'))).sender.kind).toBe('platform');
    mail.invalidate('send.acme.com');
    const { tenant_id: _dropped, ...withoutTenant } = { ...resolver.entries.get('send.acme.com')! };
    resolver.entries.set('send.acme.com', withoutTenant);
    expect((await mail.send('town', code('org_acme'))).sender.kind).toBe('platform');
  });

  it('pauses per owner pair', async () => {
    const { mail, provider, resolver } = await setup();
    provider.verify('send.acme.com');
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    provider.paused.add(ownerKey({ tenantId: 'enterprise1', organizationId: 'org_acme' }));
    expect((await mail.send('town', code('org_acme'))).sender.kind).toBe('custom');
  });

  it('refuses half an owner', async () => {
    const { mail } = await setup();
    for (const owner of [{ organization_id: 'org_acme' }, { tenant_id: 'default' }]) {
      await expect(mail.send('town', systemMailSendSchema.parse({
        ...owner, template: 'sign_in_code', to: 'a@example.com', variables: { code: 'AB12', expires_in_minutes: 5 },
      }))).rejects.toBeInstanceOf(OwnerIncompleteError);
    }
  });

  it('allows links only to hostnames of the same owner pair', async () => {
    const { mail, resolver } = await setup();
    resolver.activate('town.acme.com', 'org_acme', 'web', 'enterprise1');
    await expect(mail.send('town', systemMailSendSchema.parse({
      tenant_id: 'default', organization_id: 'org_acme', template: 'invitation', to: 'n@example.com',
      variables: { inviter_name: 'Ada', organization_name: 'Acme', accept_url: 'https://town.acme.com/i' },
    }))).rejects.toBeInstanceOf(TemplateLinkRefusedError);
  });
});
