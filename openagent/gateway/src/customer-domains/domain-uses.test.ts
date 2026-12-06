import { createPrivateKey, createPublicKey, createSign, createVerify } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { DomainUseConflictError, DomainUseService, domainUseRequestSchema } from './domain-uses.js';
import { FakeSendingProvider, MemoryDomainUseStore } from './fakes.test-support.js';
import { DisabledSendingProvider } from './sending-provider.js';
import { HostnameRefusedError } from './hostnames.js';

const settings = {
  mailHost: 'mx.agents.visca.ai',
  mailFromLabel: 'bounce',
  selectorPrefix: 'visca',
  platformSuffixes: ['agents.visca.ai', 'visca.ai'],
};

function setup() {
  const store = new MemoryDomainUseStore();
  const provider = new FakeSendingProvider();
  const service = new DomainUseService(store, provider, settings);
  return { store, provider, service };
}

const acme = { tenantId: 'default', organizationId: 'org_acme' };
const acmeSystem = { use_id: 'use_1', tenant_id: 'default', organization_id: 'org_acme', hostname: 'send.acme.com', purpose: 'system_mail' as const };
const acmeAgents = { use_id: 'use_2', tenant_id: 'default', organization_id: 'org_acme', hostname: 'agents.acme.com', purpose: 'agent_mail' as const };

describe('DomainUseService.provision', () => {
  it('returns the system_mail records with our DKIM key and no MX on the sending host', async () => {
    const { service, provider, store } = setup();
    const { records, created } = await service.provision(acmeSystem);
    expect(created).toBe(true);
    const dkim = records.find((record) => record.name === 'visca1._domainkey.send.acme.com');
    expect(dkim?.type).toBe('TXT');
    expect(records).toEqual(expect.arrayContaining([
      { type: 'TXT', name: 'send.acme.com', value: 'v=spf1 include:amazonses.com -all' },
      { type: 'TXT', name: '_dmarc.send.acme.com', value: 'v=DMARC1; p=reject; adkim=s; aspf=r' },
      { type: 'MX', name: 'bounce.send.acme.com', value: 'feedback-smtp.ap-southeast-2.amazonses.com', priority: 10 },
      { type: 'TXT', name: 'bounce.send.acme.com', value: 'v=spf1 include:amazonses.com -all' },
    ]));
    expect(records.some((record) => record.type === 'MX' && record.name === 'send.acme.com')).toBe(false);
    // Nothing touches the apex.
    expect(records.every((record) =>
      record.name === 'send.acme.com' || record.name.endsWith('.send.acme.com'))).toBe(true);

    // The published key verifies signatures made with the key the mail server and provider hold.
    const stored = [...store.signatures.values()][0];
    expect(stored?.tenantId).toBe(await store.findOrganizationTenant(acme));
    const signer = createSign('sha256').update('message');
    const signature = signer.sign(createPrivateKey(stored?.privateKeyPkcs1Pem ?? ''));
    const published = dkim?.value.match(/p=(.+)$/u)?.[1] ?? '';
    const publicKey = createPublicKey({ key: Buffer.from(published, 'base64'), format: 'der', type: 'spki' });
    expect(createVerify('sha256').update('message').verify(publicKey, signature)).toBe(true);
    const providerKey = createPrivateKey({
      key: Buffer.from(provider.identities.get('send.acme.com')?.privateKey ?? '', 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    expect(createPublicKey(providerKey).export({ type: 'spki', format: 'der' }).toString('base64')).toBe(published);
    expect(provider.identities.get('send.acme.com')).toMatchObject({
      owner: acme,
      selector: 'visca1',
      mailFrom: 'bounce.send.acme.com',
    });
  });

  it('returns MX for agent_mail and quarantines until customers are used to the address', async () => {
    const { service } = setup();
    const { records } = await service.provision(acmeAgents);
    expect(records).toEqual(expect.arrayContaining([
      { type: 'MX', name: 'agents.acme.com', value: 'mx.agents.visca.ai', priority: 10 },
      { type: 'TXT', name: '_dmarc.agents.acme.com', value: 'v=DMARC1; p=quarantine; adkim=s; aspf=r' },
    ]));
  });

  it('is idempotent per use id: same key, same records, no second key', async () => {
    const { service, store } = setup();
    const first = await service.provision(acmeSystem);
    const second = await service.provision(acmeSystem);
    expect(second.created).toBe(false);
    expect(second.records).toEqual(first.records);
    expect(store.signatures.size).toBe(1);
  });

  it('serializes concurrent calls for one hostname', async () => {
    const { service, store } = setup();
    const [first, second] = await Promise.all([service.provision(acmeSystem), service.provision(acmeSystem)]);
    expect(first.records).toEqual(second.records);
    expect(store.signatures.size).toBe(1);
  });

  it('refuses a hostname another organization owns', async () => {
    const { service } = setup();
    await service.provision(acmeSystem);
    await expect(service.provision({ ...acmeSystem, use_id: 'use_evil', tenant_id: 'default', organization_id: 'org_evil' }))
      .rejects.toMatchObject({ code: 'hostname_owned_elsewhere' });
  });

  it('keeps a removed hostname reserved to its organization (tombstone)', async () => {
    const { service, provider } = setup();
    await service.provision(acmeSystem);
    await service.remove('use_1');
    await expect(service.provision({ ...acmeSystem, use_id: 'use_evil', tenant_id: 'default', organization_id: 'org_evil' }))
      .rejects.toBeInstanceOf(DomainUseConflictError);
    expect(provider.identities.has('send.acme.com')).toBe(false);

    // The owner can come back with a new use and gets a fresh key.
    const again = await service.provision({ ...acmeSystem, use_id: 'use_3' });
    expect(again.records.find((record) => record.name.includes('._domainkey.'))?.name)
      .toBe('visca1._domainkey.send.acme.com');
    expect(provider.identities.has('send.acme.com')).toBe(true);
  });

  it('never adopts a domain registered by another owner, such as a Cast workspace', async () => {
    const { service, store } = setup();
    store.addForeignDomain('agents.acme.com', 'cast-workspace:ws1');
    await expect(service.provision(acmeAgents)).rejects.toMatchObject({ code: 'hostname_owned_elsewhere' });
  });

  it('refuses to rebind a use id to another hostname, organization or purpose', async () => {
    const { service } = setup();
    await service.provision(acmeSystem);
    await expect(service.provision({ ...acmeSystem, hostname: 'send.other.com' }))
      .rejects.toMatchObject({ code: 'use_conflict' });
    await expect(service.provision({ ...acmeSystem, tenant_id: 'default', organization_id: 'org_other' }))
      .rejects.toMatchObject({ code: 'use_conflict' });
  });

  it('refuses a second active use on the same hostname', async () => {
    const { service } = setup();
    await service.provision(acmeSystem);
    await expect(service.provision({ ...acmeSystem, use_id: 'use_9' }))
      .rejects.toMatchObject({ code: 'use_conflict' });
  });

  it.each([
    ['send.visca.ai', 'system_mail'],
    ['send.town.visca.ai', 'system_mail'],
    ['agents.visca.ai', 'agent_mail'],
    ['agents.wsp-1.agents.visca.ai', 'agent_mail'],
    ['agents.acme.com', 'system_mail'],
    ['send.acme.com', 'agent_mail'],
    ['send.com', 'system_mail'],
    ['send.acme..com', 'system_mail'],
  ] as const)('refuses %s for %s', async (hostname, purpose) => {
    const { service } = setup();
    await expect(service.provision({ use_id: 'u', tenant_id: 'default', organization_id: 'o', hostname, purpose }))
      .rejects.toBeInstanceOf(HostnameRefusedError);
  });

  it('rotates to a new selector when the provider lost the key after a partial failure', async () => {
    const { service, provider, store } = setup();
    provider.failNextEnsure = true;
    await expect(service.provision(acmeSystem)).rejects.toThrow('provider unavailable');
    expect(store.signatures.size).toBe(1);

    const { records } = await service.provision(acmeSystem);
    expect(records.find((record) => record.name.includes('._domainkey.'))?.name)
      .toBe('visca2._domainkey.send.acme.com');
    expect([...store.signatures.values()].map((signature) => signature.selector)).toEqual(['visca2']);
    expect(provider.identities.get('send.acme.com')?.selector).toBe('visca2');
  });

  it('leaves no provider identity when storing the key fails', async () => {
    const { service, provider, store } = setup();
    store.failNextSignature = true;
    await expect(service.provision(acmeSystem)).rejects.toThrow('registry unavailable');
    expect(provider.identities.size).toBe(0);
    await service.provision(acmeSystem);
    expect(provider.identities.get('send.acme.com')?.selector).toBe('visca1');
  });
});

describe('DomainUseService.status and remove', () => {
  it('reports provider readiness', async () => {
    const { service, provider } = setup();
    await service.provision(acmeSystem);
    expect((await service.status('use_1'))?.sending).toBe('pending');
    provider.verify('send.acme.com');
    expect(await service.status('use_1')).toMatchObject({
      use_id: 'use_1',
      tenant_id: 'default', organization_id: 'org_acme',
      state: 'active',
      sending: 'ready',
    });
    expect(await service.status('unknown')).toBeUndefined();
  });

  it('is idempotent and removes keys and the identity', async () => {
    const { service, provider, store } = setup();
    await service.provision(acmeSystem);
    expect(await service.remove('use_1')).toEqual({ removed: true });
    expect(await service.remove('use_1')).toEqual({ removed: false });
    expect(await service.remove('never')).toEqual({ removed: false });
    expect(store.signatures.size).toBe(0);
    expect(provider.identities.size).toBe(0);
    expect((await service.status('use_1'))?.state).toBe('removed');
    expect((await store.findDomainByHostname('send.acme.com'))?.enabled).toBe(false);
  });

  it('lists only the active domains of one organization and purpose', async () => {
    const { service } = setup();
    await service.provision(acmeSystem);
    await service.provision(acmeAgents);
    await service.provision({ use_id: 'use_b', tenant_id: 'default', organization_id: 'org_b', hostname: 'send.b.com', purpose: 'system_mail' });
    expect((await service.organizationDomains({ tenantId: 'default', organizationId: 'org_acme' }, 'system_mail')).map((domain) => domain.hostname))
      .toEqual(['send.acme.com']);
    await service.remove('use_1');
    expect(await service.organizationDomains({ tenantId: 'default', organizationId: 'org_acme' }, 'system_mail')).toEqual([]);
    expect(await service.organizationDomains({ tenantId: 'default', organizationId: 'org_none' }, 'system_mail')).toEqual([]);
  });
});

describe('owners are tenant + organization (contract v1.5)', () => {
  const enterprise = { tenantId: 'enterprise1', organizationId: 'org_acme' };

  it('never lets the same organization id in another tenant take a hostname or a use', async () => {
    const { service } = setup();
    await service.provision(acmeSystem);
    await expect(service.provision({ ...acmeSystem, use_id: 'use_b', tenant_id: 'enterprise1' }))
      .rejects.toMatchObject({ code: 'hostname_owned_elsewhere' });
    await expect(service.provision({ ...acmeSystem, tenant_id: 'enterprise1' }))
      .rejects.toMatchObject({ code: 'use_conflict' });
    await service.remove('use_1');
    await expect(service.provision({ ...acmeSystem, use_id: 'use_c', tenant_id: 'enterprise1' }))
      .rejects.toMatchObject({ code: 'hostname_owned_elsewhere' });
  });

  it('keeps each tenant\'s organization in its own mail-server tenant', async () => {
    const { service, store } = setup();
    await service.provision(acmeSystem);
    await service.provision({ ...acmeSystem, use_id: 'use_e', tenant_id: 'enterprise1', hostname: 'send.acme-corp.com' });
    expect(await store.findOrganizationTenant(enterprise)).not.toBe(await store.findOrganizationTenant(acme));
    expect((await service.organizationDomains(acme, 'system_mail')).map((domain) => domain.hostname))
      .toEqual(['send.acme.com']);
    expect((await service.organizationDomains(enterprise, 'system_mail')).map((domain) => domain.hostname))
      .toEqual(['send.acme-corp.com']);
    expect(await service.status('use_e')).toMatchObject({ tenant_id: 'enterprise1', organization_id: 'org_acme' });
  });

  it('requires tenant_id in the records provider request', () => {
    expect(() => domainUseRequestSchema.parse({
      use_id: 'u', organization_id: 'o', hostname: 'send.acme.com', purpose: 'system_mail',
    })).toThrow();
  });
});

describe('receive-only agent mail (no sending provider)', () => {
  it('is off unless switched on: existing records do not change', async () => {
    const service = new DomainUseService(new MemoryDomainUseStore(), new DisabledSendingProvider(), settings);
    const { records } = await service.provision(acmeAgents);
    expect(records.some((record) => record.name.endsWith('._domainkey.agents.acme.com'))).toBe(true);
    expect(records).not.toContainEqual({ type: 'TXT', name: 'agents.acme.com', value: 'v=spf1 -all' });
  });

  function disabledSetup() {
    const store = new MemoryDomainUseStore();
    const service = new DomainUseService(store, new DisabledSendingProvider(), { ...settings, receiveOnlyWithoutProvider: true });
    return { store, service };
  }

  it('publishes only MX, a no-sender SPF and a rejecting DMARC, and keeps the key unpublished', async () => {
    const { store, service } = disabledSetup();
    const { records } = await service.provision(acmeAgents);
    expect(records).toEqual([
      { type: 'MX', name: 'agents.acme.com', value: 'mx.agents.visca.ai', priority: 10 },
      { type: 'TXT', name: 'agents.acme.com', value: 'v=spf1 -all' },
      { type: 'TXT', name: '_dmarc.agents.acme.com', value: 'v=DMARC1; p=reject' },
    ]);
    // The key exists for when sending is configured.
    expect(store.signatures.size).toBe(1);
    expect(JSON.stringify(records)).not.toMatch(/_domainkey|include:|feedback-smtp|bounce\./u);
    expect((await service.status('use_2'))?.records).toEqual(records);
  });

  it('returns the full set for the same use once a provider is configured', async () => {
    const { store, service } = disabledSetup();
    await service.provision(acmeAgents);
    const withProvider = new DomainUseService(store, new FakeSendingProvider(), settings);
    const { records } = await withProvider.provision(acmeAgents);
    expect(records.map((record) => record.name)).toEqual(expect.arrayContaining([
      'agents.acme.com', '_dmarc.agents.acme.com', 'bounce.agents.acme.com',
    ]));
    expect(records.some((record) => record.name.endsWith('._domainkey.agents.acme.com'))).toBe(true);
    expect(records).toContainEqual({ type: 'TXT', name: 'agents.acme.com', value: 'v=spf1 include:amazonses.com -all' });
  });

  it('adds the report address and leaves system mail unchanged', async () => {
    const store = new MemoryDomainUseStore();
    const service = new DomainUseService(store, new DisabledSendingProvider(), {
      ...settings, receiveOnlyWithoutProvider: true, dmarcReportAddress: 'dmarc@visca.ai',
    });
    expect((await service.provision(acmeAgents)).records).toContainEqual(
      { type: 'TXT', name: '_dmarc.agents.acme.com', value: 'v=DMARC1; p=reject; rua=mailto:dmarc@visca.ai' });
    const system = await service.provision(acmeSystem);
    expect(system.records.some((record) => record.name.endsWith('._domainkey.send.acme.com'))).toBe(true);
  });
});

describe('removing an agent mail use strips its aliases', () => {
  it('takes the domain off every account of the organization, and only that domain', async () => {
    const { store, service } = setup();
    await service.provision(acmeAgents);
    const domain = await store.findDomainByUseId('use_2');
    const tenantId = await store.findOrganizationTenant(acme);
    store.accountAliases.set('a1', { tenantId: tenantId!, aliases: [{ domainId: domain!.id, name: 'scout' }, { domainId: 'platform', name: 'scout' }] });
    store.accountAliases.set('other', { tenantId: 'elsewhere', aliases: [{ domainId: domain!.id, name: 'eve' }] });
    expect(await service.remove('use_2')).toEqual({ removed: true });
    expect(store.accountAliases.get('a1')?.aliases).toEqual([{ domainId: 'platform', name: 'scout' }]);
    expect(store.accountAliases.get('other')?.aliases).toHaveLength(1);
  });
});
