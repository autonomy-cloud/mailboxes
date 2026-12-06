import { describe, expect, it } from 'vitest';

import { decodeMarker, encodeMarker, ownerFromTenantName, StalwartDomainUseStore, useSearchToken, type RegistryCall } from './store.js';

/** Minimal in-memory model of the registry methods the store uses. */
function fakeRegistry(options: { textSearch?: boolean } = {}) {
  const objects = {
    Tenant: new Map<string, Record<string, unknown>>(),
    Domain: new Map<string, Record<string, unknown>>(),
    DkimSignature: new Map<string, Record<string, unknown>>(),
  };
  let next = 1;
  const calls: Array<[string, Record<string, unknown>]> = [];
  const call: RegistryCall = async (method, args) => {
    calls.push([method, args]);
    const [type, verb] = method.replace('x:', '').split('/') as [keyof typeof objects, string];
    const table = objects[type];
    if (verb === 'query') {
      const filter = (args.filter ?? {}) as Record<string, unknown>;
      if ('text' in filter && !options.textSearch) throw new Error('unsupported filter');
      const ids = [...table.entries()].filter(([, value]) => {
        if ('name' in filter && value.name !== filter.name) return false;
        if ('memberTenantId' in filter && value.memberTenantId !== filter.memberTenantId) return false;
        if ('domainId' in filter && value.domainId !== filter.domainId) return false;
        if ('text' in filter && !String(value.description ?? '').includes(String(filter.text))) return false;
        return true;
      }).map(([id]) => id);
      const position = Number(args.position ?? 0);
      const limit = Number(args.limit ?? 100);
      return { ids: ids.slice(position, position + limit), total: ids.length };
    }
    if (verb === 'get') {
      const ids = args.ids as string[];
      return {
        list: ids.filter((id) => table.has(id)).map((id) => {
          const { privateKey: _secret, ...visible } = table.get(id) ?? {};
          return { id, ...visible };
        }),
        notFound: ids.filter((id) => !table.has(id)),
      };
    }
    if (verb === 'set') {
      const created: Record<string, unknown> = {};
      const notCreated: Record<string, unknown> = {};
      for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
        if (type === 'Domain' && [...table.values()].some((domain) => domain.name === value.name)) {
          notCreated[key] = { type: 'alreadyExists' };
          continue;
        }
        const id = `${type[0]}${next++}`;
        const stored = { ...value };
        if (type === 'DkimSignature') stored.publicKey = 'PUBLICKEY';
        table.set(id, stored);
        created[key] = { id };
      }
      for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
        table.set(id, { ...table.get(id), ...patch });
      }
      for (const id of (args.destroy ?? []) as string[]) table.delete(id);
      return { created, notCreated };
    }
    throw new Error(`unexpected ${method}`);
  };
  return { call, objects, calls };
}

const marker = { useId: 'use_1', tenantId: 'default', organizationId: 'org_acme', purpose: 'system_mail' as const, state: 'active' as const };

describe('markers', () => {
  it('round-trips and rejects tampered markers', () => {
    const encoded = encodeMarker(marker);
    expect(decodeMarker(encoded)).toEqual(marker);
    expect(decodeMarker(encoded.replace('use=use_1', 'use=use_2'))).toBeUndefined();
    expect(decodeMarker(encoded.replace('purpose=system_mail', 'purpose=web'))).toBeUndefined();
    expect(decodeMarker('Cast workspace ws1')).toBeUndefined();
    expect(decodeMarker(encoded.replace('tenant=default; ', ''))).toBeUndefined();
    expect(ownerFromTenantName('visca-org:default:org_acme')).toEqual({ tenantId: 'default', organizationId: 'org_acme' });
    expect(ownerFromTenantName('visca-org:org_acme')).toBeUndefined();
    expect(ownerFromTenantName('cast-workspace:ws1')).toBeUndefined();
    expect(useSearchToken('use_1')).toMatch(/^vu[0-9a-f]{32}$/u);
  });
});

describe('StalwartDomainUseStore', () => {
  it('creates one tenant per organization and finds it again across pages', async () => {
    const registry = fakeRegistry();
    for (let index = 0; index < 1_200; index += 1) {
      registry.objects.Tenant.set(`T${index}`, { name: `cast-workspace:${index}` });
    }
    const store = new StalwartDomainUseStore(registry.call);
    const id = await store.ensureOrganizationTenant({ tenantId: 'default', organizationId: 'org_acme' });
    expect(registry.objects.Tenant.get(id)?.name).toBe('visca-org:default:org_acme');
    const fresh = new StalwartDomainUseStore(registry.call);
    expect(await fresh.findOrganizationTenant({ tenantId: 'default', organizationId: 'org_acme' })).toBe(id);
    expect(await fresh.findOrganizationTenant({ tenantId: 'default', organizationId: 'org_none' })).toBeUndefined();
  });

  it('stores domains as manual-DKIM, tenant-owned objects with a marker', async () => {
    const registry = fakeRegistry();
    const store = new StalwartDomainUseStore(registry.call);
    const tenantId = await store.ensureOrganizationTenant({ tenantId: 'default', organizationId: 'org_acme' });
    const domain = await store.createDomain({ hostname: 'send.acme.com', tenantId, marker });
    expect(registry.objects.Domain.get(domain.id)).toMatchObject({
      name: 'send.acme.com',
      memberTenantId: tenantId,
      dkimManagement: { '@type': 'Manual' },
      description: encodeMarker(marker),
    });
    expect(await store.findDomainByHostname('send.acme.com')).toEqual(domain);
    await expect(store.createDomain({ hostname: 'send.acme.com', tenantId, marker }))
      .rejects.toThrow('could not be created');
  });

  it('finds a use by id with or without the text index', async () => {
    for (const textSearch of [true, false]) {
      const registry = fakeRegistry({ textSearch });
      const writer = new StalwartDomainUseStore(registry.call);
      const tenantId = await writer.ensureOrganizationTenant({ tenantId: 'default', organizationId: 'org_acme' });
      const domain = await writer.createDomain({ hostname: 'send.acme.com', tenantId, marker });
      registry.objects.Domain.set('D-other', { name: 'agents.other.com', description: 'Cast workspace x' });
      const reader = new StalwartDomainUseStore(registry.call);
      expect((await reader.findDomainByUseId('use_1'))?.id).toBe(domain.id);
      expect(await reader.findDomainByUseId('use_missing')).toBeUndefined();
    }
  });

  it('imports keys as tenant-owned RSA signatures and never reads private keys back', async () => {
    const registry = fakeRegistry();
    const store = new StalwartDomainUseStore(registry.call);
    const tenantId = await store.ensureOrganizationTenant({ tenantId: 'default', organizationId: 'org_acme' });
    const domain = await store.createDomain({ hostname: 'send.acme.com', tenantId, marker });
    registry.objects.DkimSignature.set('K-foreign', {
      '@type': 'Dkim1RsaSha256', domainId: 'other', selector: 'x', stage: 'active', publicKey: 'P',
    });
    const signature = await store.createSignature({
      domainId: domain.id, tenantId, selector: 'visca1', privateKeyPkcs1Pem: '-----BEGIN RSA PRIVATE KEY-----',
    });
    expect(signature).toEqual({ id: signature.id, selector: 'visca1', publicKeyBase64: 'PUBLICKEY' });
    expect(registry.objects.DkimSignature.get(signature.id)).toMatchObject({
      '@type': 'Dkim1RsaSha256',
      memberTenantId: tenantId,
      privateKey: { '@type': 'Text', secret: '-----BEGIN RSA PRIVATE KEY-----' },
    });
    const gets = registry.calls.filter(([method]) => method === 'x:DkimSignature/get');
    expect(gets.every(([, args]) => !(args.properties as string[]).includes('privateKey'))).toBe(true);
    expect(await store.listSignatures(domain.id)).toEqual([signature]);
    await store.deleteSignature(signature.id);
    expect(await store.listSignatures(domain.id)).toEqual([]);
  });

  it('lists only the given tenant\'s domains', async () => {
    const registry = fakeRegistry();
    const store = new StalwartDomainUseStore(registry.call);
    const acme = await store.ensureOrganizationTenant({ tenantId: 'default', organizationId: 'org_acme' });
    const other = await store.ensureOrganizationTenant({ tenantId: 'default', organizationId: 'org_other' });
    await store.createDomain({ hostname: 'send.acme.com', tenantId: acme, marker });
    await store.createDomain({
      hostname: 'send.other.com', tenantId: other, marker: { ...marker, useId: 'u2', organizationId: 'org_other' },
    });
    expect((await store.listOrganizationDomains(acme)).map((domain) => domain.hostname)).toEqual(['send.acme.com']);
  });
});
