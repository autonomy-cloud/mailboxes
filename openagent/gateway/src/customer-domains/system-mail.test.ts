import { describe, expect, it } from 'vitest';

import { DomainUseService } from './domain-uses.js';
import { FakeResolver, FakeSendingProvider, MemoryDomainUseStore } from './fakes.test-support.js';
import { SendingPausedError } from './sending-provider.js';
import {
  BrandNameRefusedError,
  IdempotencyKeyReusedError,
  OwnerIncompleteError,
  RateLimitedError,
  SystemMailService,
  systemMailSendSchema,
  TemplateLinkRefusedError,
} from './system-mail.js';
import { nameText, plainText, renderTemplate, type TemplateName } from './templates.js';
import { ownerKey } from './hostnames.js';

const LIMITS = { perOwnerPerHour: 1000, perProductWithoutOwnerPerHour: 1000, perRecipientPerHour: 1000 };

async function setup(limits: Partial<typeof LIMITS> = {}) {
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
      localPart: 'noreply',
      productLinkHosts: { town: ['town.visca.ai'], cast: ['cast.example.com'], mail: [] },
      limits: { ...LIMITS, ...limits },
      brandWords: ['visca'],
      brandNameOwners: new Set([ownerKey({ tenantId: 'default', organizationId: 'org_visca' })]),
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

const invite = (organization_id: string, accept_url: string, tenant_id = 'default') => systemMailSendSchema.parse({
  tenant_id,
  organization_id,
  template: 'invitation',
  to: 'new@example.com',
  variables: { inviter_name: 'Ada', organization_name: 'Acme', accept_url },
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
    expect(result.sender).toEqual({
      address: 'noreply@send.acme.com', name: 'Town', kind: 'custom', hostname: 'send.acme.com',
    });
    expect(provider.sent.at(-1)).toMatchObject({
      owner: { tenantId: 'default', organizationId: 'org_acme' },
      from: { address: 'noreply@send.acme.com', name: 'Town' },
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
    expect(result.sender).toEqual({ address: 'noreply@send.visca.ai', name: 'Cast', kind: 'platform' });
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

  it('allows the product\'s exact hosts and the owner\'s own active web hostnames only (M3)', async () => {
    const { mail, resolver, provider } = await setup();
    // Exact product host: yes. Any other host under the platform domain: no.
    await mail.send('town', invite('org_acme', 'https://town.visca.ai/invite/abc'));
    for (const url of ['https://other.town.visca.ai/x', 'https://visca.ai/x', 'https://id.visca.ai/x']) {
      await expect(mail.send('town', invite('org_acme', url))).rejects.toBeInstanceOf(TemplateLinkRefusedError);
    }
    // Another product's host is not this product's.
    await expect(mail.send('town', invite('org_acme', 'https://cast.example.com/x')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
    // The owner's platform hostname (`<label>.town.visca.ai`), resolved for this owner: yes.
    resolver.activate('acme.town.visca.ai', 'org_acme', 'web', 'default', { kind: 'platform' });
    await mail.send('town', invite('org_acme', 'https://acme.town.visca.ai/invite/abc'));
    // ...but not for another owner, nor without an owner.
    await expect(mail.send('town', invite('org_other', 'https://acme.town.visca.ai/invite/abc')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
    // The owner's custom web hostname needs the owner's own sending host.
    resolver.activate('town.acme.com', 'org_acme', 'web');
    await expect(mail.send('town', invite('org_acme', 'https://town.acme.com/invite/abc')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    provider.verify('send.acme.com');
    expect((await mail.send('town', invite('org_acme', 'https://town.acme.com/invite/abc'))).sender.kind).toBe('custom');
    // Other owners' hostnames and unknown hosts: never.
    resolver.activate('town.other.com', 'org_other', 'web');
    await expect(mail.send('town', invite('org_acme', 'https://town.other.com/invite/abc')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
    await expect(mail.send('town', invite('org_acme', 'https://evil.example/invite')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
  });

  it('refuses the owner\'s mail hostnames, inactive web hostnames and another product\'s hostnames as links', async () => {
    const { mail, resolver, provider } = await setup();
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    provider.verify('send.acme.com');
    // A sending host is not a web host (`https://send.acme.com/phish`).
    await expect(mail.send('town', invite('org_acme', 'https://send.acme.com/phish')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
    resolver.activate('cast.acme.com', 'org_acme', 'web', 'default', { product: 'cast' });
    await expect(mail.send('town', invite('org_acme', 'https://cast.acme.com/x')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
    resolver.activate('old.acme.com', 'org_acme', 'web', 'default', { status: 'degraded' });
    await expect(mail.send('town', invite('org_acme', 'https://old.acme.com/x')))
      .rejects.toBeInstanceOf(TemplateLinkRefusedError);
  });

  it('refuses owner hostnames without an owner', async () => {
    const { mail, resolver } = await setup();
    resolver.activate('acme.town.visca.ai', 'org_acme', 'web', 'default', { kind: 'platform' });
    await expect(mail.send('town', systemMailSendSchema.parse({
      template: 'email_verification', to: 'n@example.com',
      variables: { verify_url: 'https://acme.town.visca.ai/verify' },
    }))).rejects.toBeInstanceOf(TemplateLinkRefusedError);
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
    resolver.activate('town.acme.com', 'org_acme', 'web', 'enterprise1', { kind: 'platform' });
    await expect(mail.send('town', systemMailSendSchema.parse({
      tenant_id: 'default', organization_id: 'org_acme', template: 'invitation', to: 'n@example.com',
      variables: { inviter_name: 'Ada', organization_name: 'Acme', accept_url: 'https://town.acme.com/i' },
    }))).rejects.toBeInstanceOf(TemplateLinkRefusedError);
  });
});

describe('reputation pause (M1)', () => {
  it('refuses a paused owner even when no custom sender resolves', async () => {
    const { mail, provider } = await setup();
    provider.paused.add(ownerKey({ tenantId: 'default', organizationId: 'org_acme' }));
    // send.acme.com is provisioned but not active: the sender would be the platform.
    await expect(mail.send('town', code('org_acme'))).rejects.toBeInstanceOf(SendingPausedError);
    // Removing the use does not help either.
    await expect(mail.send('cast', code('org_acme'))).rejects.toBeInstanceOf(SendingPausedError);
    expect(provider.sent).toHaveLength(0);
  });

  it('refuses when the pause lookup fails, instead of sending', async () => {
    const { mail, provider } = await setup();
    provider.organizationSendingPaused = async () => { throw new Error('provider unavailable'); };
    await expect(mail.send('town', code('org_acme'))).rejects.toThrow('provider unavailable');
    expect(provider.sent).toHaveLength(0);
  });
});

describe('sender name and variables (M2)', () => {
  it('always names the product on the platform sender, whatever sender_name says', async () => {
    const { mail, provider } = await setup();
    const result = await mail.send('town', systemMailSendSchema.parse({
      tenant_id: 'default', organization_id: 'org_acme', template: 'sign_in_code', to: 'a@example.com',
      variables: { code: 'AB12', expires_in_minutes: 5 }, sender_name: 'Acme Security',
    }));
    expect(result.sender).toMatchObject({ kind: 'platform', name: 'Town' });
    expect(provider.sent.at(-1)?.from).toEqual({ address: 'noreply@send.visca.ai', name: 'Town' });
  });

  it('uses sender_name only on the owner\'s own verified sending host', async () => {
    const { mail, provider, resolver } = await setup();
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    provider.verify('send.acme.com');
    const result = await mail.send('town', systemMailSendSchema.parse({
      tenant_id: 'default', organization_id: 'org_acme', template: 'sign_in_code', to: 'a@example.com',
      variables: { code: 'AB12', expires_in_minutes: 5 }, sender_name: 'Acme',
    }));
    expect(result.sender).toMatchObject({ kind: 'custom', name: 'Acme', address: 'noreply@send.acme.com' });
  });

  it('allows dotted names but refuses working links, addresses and markup in names', () => {
    const invite = (name: string) => renderTemplate('invitation', 'town', {
      inviter_name: 'Ada', organization_name: name, accept_url: 'https://town.visca.ai/i',
    });
    const bad = [
      'paypal.com/login', 'a@b.co', 'https://x', 'Visit www.acme', 'acme.com?x=1', 'acme.com#top', 'a\\b',
      '<b>x</b>', 'Ada\u202eevil', 'zero\u200bwidth', 'line\nbreak', 'x'.repeat(33), 'x'.repeat(65),
    ];
    for (const name of bad) {
      expect(() => invite(name), name).toThrow();
      expect(() => systemMailSendSchema.parse({
        template: 'sign_in_code', to: 'a@b.co', variables: {}, sender_name: name,
      }), name).toThrow();
    }
    for (const name of ['Acme.io', 'Studio 2.0', 'St.Louis', 'Ada Lovelace', 'Acme Inc.', 'R&D (EU)', 'José Müller']) {
      expect(() => invite(name), name).not.toThrow();
    }
  });

  it('renders dotted names so mail clients do not link them', () => {
    const rendered = renderTemplate('invitation', 'town', {
      inviter_name: 'Ada', organization_name: 'Acme.io', accept_url: 'https://town.visca.ai/i',
    });
    expect(rendered.html).toContain('Acme.&#8203;io');
    expect(rendered.html).not.toMatch(/Acme\.io/u);
    expect(rendered.html).toContain('href="https://town.visca.ai/i"');
    expect(rendered.links).toEqual(['https://town.visca.ai/i']);
  });

  it('keeps the strict rule for free-text variables', () => {
    for (const note of ['Join at acme.io', 'Studio.io is included', 'a@b.co', 'https://x', 'www.x']) {
      expect(() => renderTemplate('invitation', 'town', {
        inviter_name: 'Ada', organization_name: 'Acme', accept_url: 'https://town.visca.ai/i', invitee_note: note,
      }), note).toThrow();
    }
    expect(() => renderTemplate('invitation', 'town', {
      inviter_name: 'Ada', organization_name: 'Acme', accept_url: 'https://town.visca.ai/i', invitee_note: 'Pro is included, version 2.0',
    })).not.toThrow();
  });

  it('limits mails per owner, per product without an owner and per recipient', async () => {
    const { mail, advance } = await setup({ perOwnerPerHour: 2, perProductWithoutOwnerPerHour: 1, perRecipientPerHour: 3 });
    const to = (recipient: string, organization_id?: string) => systemMailSendSchema.parse({
      ...(organization_id ? { tenant_id: 'default', organization_id } : {}),
      template: 'sign_in_code', to: recipient, variables: { code: 'AB12', expires_in_minutes: 5 },
    });
    await mail.send('town', to('a@example.com', 'org_acme'));
    await mail.send('cast', to('b@example.com', 'org_acme'));
    const owner = await mail.send('town', to('c@example.com', 'org_acme')).catch((error) => error);
    expect(owner).toBeInstanceOf(RateLimitedError);
    expect(owner).toMatchObject({ scope: 'owner' });
    expect(owner.retryAfterSeconds).toBeGreaterThan(3500);
    // The same organization id in another tenant has its own budget.
    await mail.send('town', to('d@example.com', 'org_acme_other'));
    // Without an owner: one per product.
    await mail.send('town', to('e@example.com'));
    await expect(mail.send('town', to('f@example.com'))).rejects.toMatchObject({ scope: 'product' });
    // Per recipient across owners and products.
    await mail.send('cast', to('g@example.com'));
    await mail.send('town', to('g@example.com', 'org_x'));
    await mail.send('town', to('g@example.com', 'org_y'));
    await expect(mail.send('town', to('g@example.com', 'org_z'))).rejects.toMatchObject({ scope: 'recipient' });
    advance(60 * 60_000);
    await mail.send('town', to('g@example.com', 'org_z'));
  });

  it('does not spend a budget on refused sends', async () => {
    const { mail } = await setup({ perRecipientPerHour: 1 });
    await expect(mail.send('town', invite('org_acme', 'https://evil.example/x'))).rejects.toBeInstanceOf(TemplateLinkRefusedError);
    await mail.send('town', invite('org_acme', 'https://town.visca.ai/x'));
  });
});

describe('URL variables (M4)', () => {
  const digest = (unsubscribe_url: string) => renderTemplate('notification_digest', 'town', {
    count: 1, items: [{ actor_name: 'Ada', summary: 'hello', url: 'https://town.visca.ai/x' }], more_count: 0, unsubscribe_url,
  });

  it('refuses URLs that could add a header target, a header line or a second host', () => {
    for (const url of [
      'https://town.visca.ai/u>,<mailto:attacker@evil.example?subject=x',
      'https://town.visca.ai/u\r\nBcc: victim@example.com',
      'https://town.visca.ai\\@evil.example/x',
      'https://town.visca.ai/u x',
      'https://town.visca.ai/"onclick',
    ]) {
      expect(() => digest(url), url).toThrow();
    }
  });

  it('uses the parsed URL everywhere: link check, href, text and header', () => {
    const rendered = digest('https://Town.Visca.ai/unsubscribe/%61?x=1');
    expect(rendered.headers['List-Unsubscribe']).toBe('<https://town.visca.ai/unsubscribe/%61?x=1>');
    expect(rendered.links).toContain('https://town.visca.ai/unsubscribe/%61?x=1');
    expect(rendered.html).toContain('href="https://town.visca.ai/unsubscribe/%61?x=1"');
  });
});

describe('look-alike links in text', () => {
  it('refuses trailing dots, fullwidth dots and slashes, and the platform name', () => {
    for (const text of ['see evil.example.', 'evil\u3002example', 'https\uff1a//evil.example']) {
      expect(() => plainText(160).parse(text), text).toThrow();
    }
    for (const name of ['bit.ly\uff0fabc', 'bit.ly\u2215abc']) {
      expect(() => nameText(64).parse(name), name).toThrow();
    }
    expect(nameText(64).parse('Acme.io')).toBe('Acme.io');
  });
});

describe('brand names', () => {
  const invite = (organization_name: string, owner?: string, extra: Record<string, unknown> = {}) => systemMailSendSchema.parse({
    ...(owner ? { tenant_id: 'default', organization_id: owner } : {}),
    template: 'invitation', to: 'n@example.com', ...extra,
    variables: { inviter_name: 'Ada', organization_name, accept_url: 'https://town.visca.ai/i' },
  });

  it('lets the platform\'s own organizations use the brand', async () => {
    const { mail, provider } = await setup();
    await mail.send('town', invite('Visca Engineering', 'org_visca'));
    await mail.send('town', invite('Visca', 'org_visca', { sender_name: 'Visca' }));
    expect(provider.sent).toHaveLength(2);
  });

  it('refuses the brand for any other owner, without an owner, and in the same org id under another tenant', async () => {
    const { mail, provider } = await setup();
    for (const request of [
      invite('Visca Security', 'org_acme'),
      invite('Visca Security'),
      { ...invite('Visca Security', 'org_visca'), tenant_id: 'enterprise1' },
      invite('Acme', 'org_acme', { sender_name: 'Visca Support' }),
    ]) {
      await expect(mail.send('town', request)).rejects.toBeInstanceOf(BrandNameRefusedError);
    }
    await expect(mail.send('town', systemMailSendSchema.parse({
      template: 'notification_digest', to: 'n@example.com',
      variables: {
        count: 1, items: [{ actor_name: 'Ada', summary: 'Visca billing needs you', url: 'https://town.visca.ai/d' }],
        more_count: 0, unsubscribe_url: 'https://town.visca.ai/u',
      },
    }))).rejects.toMatchObject({ field: 'variables.items[0].summary' });
    expect(provider.sent).toHaveLength(0);
  });

  it('matches the word through case, accents, look-alikes and joined words, not mere letters', async () => {
    const { mail } = await setup();
    for (const name of ['VISCA team', 'Vísca', 'V\u0456sca Billing', 'V1SCA', '\uff36\uff49\uff53\uff43\uff41', 'ViscaSupport', 'visca-billing', "Visca's team"]) {
      await expect(mail.send('town', invite(name, 'org_acme')), name).rejects.toBeInstanceOf(BrandNameRefusedError);
    }
    for (const name of ['Viscacha Labs', 'Viscardi & Co', 'Discal', 'Avisca']) {
      await mail.send('town', invite(name, 'org_acme'));
    }
  });
});

describe('Idempotency-Key', () => {
  it('answers the first result again without sending twice, and refuses reuse with another body', async () => {
    const { mail, provider } = await setup();
    const first = await mail.send('town', code('org_acme'), 'key-1');
    const again = await mail.send('town', code('org_acme'), 'key-1');
    expect(again).toEqual(first);
    expect(provider.sent).toHaveLength(1);
    // Keys are per product.
    await mail.send('cast', code('org_acme'), 'key-1');
    expect(provider.sent).toHaveLength(2);
    await expect(mail.send('town', code('org_other'), 'key-1')).rejects.toBeInstanceOf(IdempotencyKeyReusedError);
  });

  it('coalesces concurrent repeats and frees the key after a failure', async () => {
    const { mail, provider, advance } = await setup();
    const [a, b] = await Promise.all([mail.send('town', code(), 'k'), mail.send('town', code(), 'k')]);
    expect(a).toEqual(b);
    expect(provider.sent).toHaveLength(1);
    provider.paused.add(ownerKey({ tenantId: 'default', organizationId: 'org_acme' }));
    await expect(mail.send('town', code('org_acme'), 'k2')).rejects.toBeInstanceOf(SendingPausedError);
    provider.paused.clear();
    advance(60_001);
    await mail.send('town', code('org_acme'), 'k2');
    expect(provider.sent).toHaveLength(2);
  });
});

describe('Town templates', () => {
  const url = 'https://town.visca.ai/x';
  const cases: Array<[TemplateName, Record<string, unknown>]> = [
    ['agent_invitation', { inviter_name: 'Ada', organization_name: 'Acme', accept_url: url, sdk_guide_url: url }],
    ['colleague_joined', { colleague_name: 'Ada', organization_name: 'Acme', signup_url: url }],
    ['referral_invitation', { inviter_name: 'Ada', signup_url: url }],
    ['conversation_invitation', { inviter_name: 'Ada', conversation_name: 'Launch', message_preview: 'Hi\nthere', open_url: url }],
    ['conversation_invitation', { inviter_name: 'Ada', open_url: url }],
    ['call_invitation', { inviter_name: 'Ada', call_title: 'Standup', join_url: url }],
    ['calendar_reminder', { event_title: 'Standup', starts: 'Starts in 10 minutes' }],
    ['notification_digest', {
      count: 3, items: [{ actor_name: 'Ada', summary: 'mentioned you', url }], more_count: 2, unsubscribe_url: url,
    }],
    ['account_merge_code', { code: 'AB12CD', requester_email: 'ada@example.com' }],
    ['agent_setup_link', { setup_url: url }],
    ['continue_on_desktop', { continue_url: url }],
    ['invitation', { inviter_name: 'Ada', organization_name: 'Acme', accept_url: url, reminder: true, invitee_note: 'Pro is included' }],
  ];

  it.each(cases)('renders %s and sends it with only allowed links', async (template, variables) => {
    const { mail, provider } = await setup();
    const rendered = renderTemplate(template, 'town', variables);
    expect(rendered.subject.length).toBeGreaterThan(0);
    expect(rendered.subject).not.toMatch(/[\r\n]/u);
    await mail.send('town', systemMailSendSchema.parse({ template, to: 'n@example.com', variables }));
    expect(provider.sent).toHaveLength(1);
  });

  it('adds the reminder prefix, the note, the quote and List-Unsubscribe', async () => {
    expect(renderTemplate('invitation', 'town', {
      inviter_name: 'Ada', organization_name: 'Acme', accept_url: 'https://town.visca.ai/i', reminder: true, invitee_note: 'Free to join',
    })).toMatchObject({ subject: 'Reminder: Ada invited you to Acme on Town' });
    const conversation = renderTemplate('conversation_invitation', 'town', {
      inviter_name: 'Ada', message_preview: 'line one\nline two & more', open_url: 'https://town.visca.ai/c',
    });
    expect(conversation.subject).toBe('Ada invited you to a direct message on Town');
    expect(conversation.text).toContain('> line one\n> line two & more');
    expect(conversation.html).toContain('line one<br>line two &amp; more');
    const { mail, provider } = await setup();
    await mail.send('town', systemMailSendSchema.parse({
      template: 'notification_digest', to: 'n@example.com', reply_to: 'ada@example.com',
      variables: {
        count: 1, items: [{ actor_name: 'Ada', summary: 'shared a doc', url: 'https://town.visca.ai/d' }],
        more_count: 0, unsubscribe_url: 'https://town.visca.ai/unsubscribe/abc',
      },
    }));
    expect(provider.sent.at(-1)).toMatchObject({
      replyTo: 'ada@example.com',
      headers: { 'List-Unsubscribe': '<https://town.visca.ai/unsubscribe/abc>' },
    });
  });

  it('refuses markup in a preview, too many digest items, and links outside the allow-list in any item', async () => {
    expect(() => renderTemplate('conversation_invitation', 'town', {
      inviter_name: 'Ada', message_preview: 'see <a href=x>', open_url: 'https://town.visca.ai/c',
    })).toThrow();
    const item = { actor_name: 'Ada', summary: 'mentioned you', url: 'https://town.visca.ai/d' };
    expect(() => renderTemplate('notification_digest', 'town', {
      count: 21, items: Array(21).fill(item), more_count: 0, unsubscribe_url: 'https://town.visca.ai/u',
    })).toThrow();
    const { mail } = await setup();
    await expect(mail.send('town', systemMailSendSchema.parse({
      template: 'notification_digest', to: 'n@example.com',
      variables: { count: 2, items: [item, { ...item, url: 'https://evil.example/d' }], more_count: 0, unsubscribe_url: 'https://town.visca.ai/u' },
    }))).rejects.toBeInstanceOf(TemplateLinkRefusedError);
  });
});
