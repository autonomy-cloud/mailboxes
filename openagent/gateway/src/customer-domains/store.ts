import { createHash } from 'node:crypto';

import type { MailPurpose, Owner } from './hostnames.js';
import { MAIL_PURPOSES } from './hostnames.js';

/**
 * Durable state of customer mail uses.
 *
 * The mail server's registry is the system of record: each organization is a
 * mail-server tenant, each use is a tenant-owned Domain object carrying a
 * marker in its description, and each use's DKIM key is a tenant-owned
 * signature on that Domain. Keys never leave the mail server after creation;
 * only the public half is read back.
 */

export type UseState = 'active' | 'removed';

export type UseMarker = {
  useId: string;
  tenantId: string;
  organizationId: string;
  purpose: MailPurpose;
  state: UseState;
};

export type StoredMailDomain = {
  id: string;
  hostname: string;
  tenantId: string;
  enabled: boolean;
  /** Absent for domains this service did not create (e.g. Cast workspace domains). */
  marker?: UseMarker;
};

export type StoredSignature = {
  id: string;
  selector: string;
  publicKeyBase64: string;
};

export class DomainAlreadyExistsError extends Error {}

export interface DomainUseStore {
  ensureOrganizationTenant(owner: Owner): Promise<string>;
  findOrganizationTenant(owner: Owner): Promise<string | undefined>;
  findDomainByHostname(hostname: string): Promise<StoredMailDomain | undefined>;
  findDomainByUseId(useId: string): Promise<StoredMailDomain | undefined>;
  listOrganizationDomains(tenantId: string): Promise<StoredMailDomain[]>;
  createDomain(input: { hostname: string; tenantId: string; marker: UseMarker }): Promise<StoredMailDomain>;
  updateDomain(id: string, input: { enabled: boolean; marker: UseMarker }): Promise<void>;
  listSignatures(domainId: string): Promise<StoredSignature[]>;
  createSignature(input: {
    domainId: string;
    tenantId: string;
    selector: string;
    privateKeyPkcs1Pem: string;
  }): Promise<StoredSignature>;
  deleteSignature(id: string): Promise<void>;
  /**
   * Takes every alias on `domainId` off every account of the tenant (a
   * removed agent domain). Returns how many accounts changed; repeating it
   * changes nothing.
   */
  removeAliasesOnDomain(domainId: string, tenantId: string): Promise<number>;
}

const TENANT_NAME_PREFIX = 'visca-org:';

/** Mail-server tenant of one owner: `visca-org:<tenant_id>:<organization_id>`. Ids never contain ':'. */
export function organizationTenantName(owner: Owner): string {
  return `${TENANT_NAME_PREFIX}${owner.tenantId}:${owner.organizationId}`;
}

export function ownerFromTenantName(name: string): Owner | undefined {
  if (!name.startsWith(TENANT_NAME_PREFIX)) return undefined;
  const [tenantId, organizationId, ...rest] = name.slice(TENANT_NAME_PREFIX.length).split(':');
  if (!tenantId || !organizationId || rest.length > 0) return undefined;
  return { tenantId, organizationId };
}

/** One alphanumeric word that the registry's text index can match exactly. */
export function useSearchToken(useId: string): string {
  return `vu${createHash('sha256').update(useId, 'utf8').digest('hex').slice(0, 32)}`;
}

export function encodeMarker(marker: UseMarker): string {
  return [
    'Visca domain use',
    `ref=${useSearchToken(marker.useId)}`,
    `use=${marker.useId}`,
    `tenant=${marker.tenantId}`,
    `org=${marker.organizationId}`,
    `purpose=${marker.purpose}`,
    `state=${marker.state}`,
  ].join('; ');
}

export function decodeMarker(description: unknown): UseMarker | undefined {
  if (typeof description !== 'string' || !description.startsWith('Visca domain use;')) return undefined;
  const fields = new Map<string, string>();
  for (const part of description.split(';').slice(1)) {
    const separator = part.indexOf('=');
    if (separator < 0) return undefined;
    fields.set(part.slice(0, separator).trim(), part.slice(separator + 1).trim());
  }
  const useId = fields.get('use');
  const tenantId = fields.get('tenant');
  const organizationId = fields.get('org');
  const purpose = fields.get('purpose') as MailPurpose | undefined;
  const state = fields.get('state');
  if (
    !useId || !tenantId || !organizationId || !purpose || !MAIL_PURPOSES.includes(purpose) ||
    (state !== 'active' && state !== 'removed') ||
    fields.get('ref') !== useSearchToken(useId)
  ) return undefined;
  return { useId, tenantId, organizationId, purpose, state };
}

export type RegistryCall = (
  method: string,
  arguments_: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

const PAGE = 500;
const MAX_SCAN = 200_000;

export class StalwartDomainUseStore implements DomainUseStore {
  readonly #call: RegistryCall;
  readonly #tenantIds = new Map<string, string>();
  readonly #useDomainIds = new Map<string, string>();

  constructor(call: RegistryCall) {
    this.#call = call;
  }

  async ensureOrganizationTenant(owner: Owner): Promise<string> {
    const existing = await this.findOrganizationTenant(owner);
    if (existing) return existing;
    const name = organizationTenantName(owner);
    const response = await this.#call('x:Tenant/set', {
      create: {
        organization: {
          // The registry's Tenant has no description; sending one fails the create.
          name,
          roles: { '@type': 'Default' },
          permissions: { '@type': 'Inherit' },
          quotas: {},
        },
      },
    });
    const created = createdId(response, 'organization');
    if (created) {
      this.#tenantIds.set(name, created);
      return created;
    }
    // A concurrent request created it first.
    const raced = await this.#scanTenant(name);
    if (raced) return raced;
    throw new Error(`Organization tenant creation failed: ${JSON.stringify(failures(response))}`);
  }

  async findOrganizationTenant(owner: Owner): Promise<string | undefined> {
    const name = organizationTenantName(owner);
    return this.#tenantIds.get(name) ?? this.#scanTenant(name);
  }

  async findDomainByHostname(hostname: string): Promise<StoredMailDomain | undefined> {
    const response = await this.#call('x:Domain/query', { filter: { name: hostname }, limit: 2 });
    const ids = stringIds(response.ids);
    if (ids.length > 1) throw new Error(`Registry holds more than one domain named ${hostname}`);
    if (ids.length === 0) return undefined;
    const [domain] = await this.#domains(ids);
    if (!domain || domain.hostname !== hostname) throw new Error('Registry domain lookup changed during read');
    return domain;
  }

  async findDomainByUseId(useId: string): Promise<StoredMailDomain | undefined> {
    const cached = this.#useDomainIds.get(useId);
    if (cached) {
      const [domain] = await this.#domains([cached], true);
      if (domain?.marker?.useId === useId) return domain;
      this.#useDomainIds.delete(useId);
    }
    let candidates: string[] = [];
    try {
      const response = await this.#call('x:Domain/query', {
        filter: { text: useSearchToken(useId) },
        limit: 10,
      });
      candidates = stringIds(response.ids);
    } catch {
      candidates = [];
    }
    let match = (await this.#domains(candidates, true)).find((domain) => domain.marker?.useId === useId);
    // The text index is an optimization; the scan is the guarantee.
    match ??= await this.#scanDomains((domain) => domain.marker?.useId === useId);
    if (match) this.#useDomainIds.set(useId, match.id);
    return match;
  }

  async listOrganizationDomains(tenantId: string): Promise<StoredMailDomain[]> {
    const ids: string[] = [];
    for (let position = 0; position < MAX_SCAN; position += PAGE) {
      const response = await this.#call('x:Domain/query', {
        filter: { memberTenantId: tenantId },
        position,
        limit: PAGE,
      });
      const page = stringIds(response.ids);
      ids.push(...page);
      if (page.length < PAGE) break;
    }
    return (await this.#domains(ids, true)).filter((domain) => domain.tenantId === tenantId);
  }

  async createDomain(input: { hostname: string; tenantId: string; marker: UseMarker }): Promise<StoredMailDomain> {
    const response = await this.#call('x:Domain/set', {
      create: {
        use: {
          name: input.hostname,
          isEnabled: true,
          description: encodeMarker(input.marker),
          memberTenantId: input.tenantId,
          certificateManagement: { '@type': 'Manual' },
          // Keys are imported, never generated or rotated by the server on its own.
          dkimManagement: { '@type': 'Manual' },
          dnsManagement: { '@type': 'Manual' },
        },
      },
    });
    const id = createdId(response, 'use');
    if (!id) throw new DomainAlreadyExistsError(`Domain ${input.hostname} could not be created`);
    this.#useDomainIds.set(input.marker.useId, id);
    return { id, hostname: input.hostname, tenantId: input.tenantId, enabled: true, marker: input.marker };
  }

  async updateDomain(id: string, input: { enabled: boolean; marker: UseMarker }): Promise<void> {
    const response = await this.#call('x:Domain/set', {
      update: { [id]: { isEnabled: input.enabled, description: encodeMarker(input.marker) } },
    });
    assertNoFailures(response, 'Domain use update');
    this.#useDomainIds.set(input.marker.useId, id);
  }

  async listSignatures(domainId: string): Promise<StoredSignature[]> {
    const query = await this.#call('x:DkimSignature/query', { filter: { domainId }, limit: 100 });
    const ids = stringIds(query.ids);
    if (ids.length === 0) return [];
    const response = await this.#call('x:DkimSignature/get', {
      ids,
      properties: ['@type', 'selector', 'domainId', 'stage', 'publicKey'],
    });
    return (Array.isArray(response.list) ? response.list : [])
      .filter(isRecord)
      .filter((signature) =>
        signature['@type'] === 'Dkim1RsaSha256' &&
        String(signature.stage).toLowerCase() === 'active' &&
        registryId(signature.domainId) === domainId &&
        registryId(signature.id) !== undefined &&
        typeof signature.selector === 'string' &&
        typeof signature.publicKey === 'string' && signature.publicKey.length > 0)
      .map((signature) => ({
        id: registryId(signature.id) as string,
        selector: signature.selector as string,
        publicKeyBase64: signature.publicKey as string,
      }));
  }

  async createSignature(input: {
    domainId: string;
    tenantId: string;
    selector: string;
    privateKeyPkcs1Pem: string;
  }): Promise<StoredSignature> {
    const response = await this.#call('x:DkimSignature/set', {
      create: {
        key: {
          '@type': 'Dkim1RsaSha256',
          domainId: input.domainId,
          memberTenantId: input.tenantId,
          selector: input.selector,
          stage: 'active',
          privateKey: { '@type': 'Text', secret: input.privateKeyPkcs1Pem },
        },
      },
    });
    const id = createdId(response, 'key');
    if (!id) throw new Error(`DKIM key import failed: ${JSON.stringify(failures(response))}`);
    const created = (await this.listSignatures(input.domainId)).find((signature) => signature.id === id);
    if (!created) throw new Error('Imported DKIM key is not active');
    return created;
  }

  async removeAliasesOnDomain(domainId: string, tenantId: string): Promise<number> {
    const ids: string[] = [];
    for (let position = 0; position < MAX_SCAN; position += PAGE) {
      const response = await this.#call('x:Account/query', { filter: { memberTenantId: tenantId }, position, limit: PAGE });
      const page = stringIds(response.ids);
      ids.push(...page);
      if (page.length < PAGE) break;
    }
    let changed = 0;
    for (let start = 0; start < ids.length; start += PAGE) {
      const response = await this.#call('x:Account/get', { ids: ids.slice(start, start + PAGE) });
      for (const account of (Array.isArray(response.list) ? response.list : []).map(asRecord)) {
        // Only this tenant's accounts, whatever the query matched.
        if (account.memberTenantId !== tenantId || typeof account.id !== 'string') continue;
        const aliases = Object.values(asRecord(account.aliases)).map(asRecord);
        const keep = aliases.filter((alias) => alias.domainId !== domainId);
        if (keep.length === aliases.length) continue;
        const update = await this.#call('x:Account/set', {
          update: { [account.id]: { aliases: Object.fromEntries(keep.map((alias, index) => [String(index), alias])) } },
        });
        assertNoFailures(update, 'Alias removal');
        changed += 1;
      }
    }
    return changed;
  }

  async deleteSignature(id: string): Promise<void> {
    const response = await this.#call('x:DkimSignature/set', { destroy: [id] });
    const notDestroyed = asRecord(response.notDestroyed);
    const failure = asRecord(notDestroyed[id]);
    if (Object.keys(notDestroyed).length > 0 && failure.type !== 'notFound') {
      throw new Error(`DKIM key removal failed: ${JSON.stringify(notDestroyed)}`);
    }
  }

  async #scanTenant(name: string): Promise<string | undefined> {
    for (let position = 0; position < MAX_SCAN; position += PAGE) {
      const query = await this.#call('x:Tenant/query', { position, limit: PAGE });
      const ids = stringIds(query.ids);
      if (ids.length > 0) {
        const response = await this.#call('x:Tenant/get', { ids, properties: ['name'] });
        for (const tenant of (Array.isArray(response.list) ? response.list : []).filter(isRecord)) {
          const id = registryId(tenant.id);
          if (id && typeof tenant.name === 'string') {
            this.#tenantIds.set(tenant.name, id);
          }
        }
      }
      const found = this.#tenantIds.get(name);
      if (found) return found;
      if (ids.length < PAGE) return undefined;
    }
    throw new Error('Tenant inventory exceeded the scan bound');
  }

  async #scanDomains(
    predicate: (domain: StoredMailDomain) => boolean,
  ): Promise<StoredMailDomain | undefined> {
    for (let position = 0; position < MAX_SCAN; position += PAGE) {
      const response = await this.#call('x:Domain/query', { position, limit: PAGE });
      const ids = stringIds(response.ids);
      const match = (await this.#domains(ids, true)).find(predicate);
      if (match) return match;
      if (ids.length < PAGE) return undefined;
    }
    throw new Error('Domain inventory exceeded the scan bound');
  }

  async #domains(ids: string[], tolerateMissing = false): Promise<StoredMailDomain[]> {
    if (ids.length === 0) return [];
    const response = await this.#call('x:Domain/get', {
      ids,
      properties: ['name', 'isEnabled', 'description', 'memberTenantId'],
    });
    const list = (Array.isArray(response.list) ? response.list : []).filter(isRecord);
    if (!tolerateMissing && list.length !== ids.length) {
      throw new Error('Registry domain lookup changed during read');
    }
    return list.flatMap((domain) => {
      const id = registryId(domain.id);
      if (!id || typeof domain.name !== 'string') return [];
      const marker = decodeMarker(domain.description);
      return [{
        id,
        hostname: domain.name.toLowerCase(),
        tenantId: registryId(domain.memberTenantId) ?? '',
        enabled: domain.isEnabled !== false,
        ...(marker ? { marker } : {}),
      }];
    });
  }
}

function createdId(response: Record<string, unknown>, key: string): string | undefined {
  return registryId(asRecord(asRecord(response.created)[key]).id);
}

/** Registry ids arrive as strings or safe integers. */
function registryId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

function failures(response: Record<string, unknown>): Record<string, unknown> {
  return {
    ...asRecord(response.notCreated),
    ...asRecord(response.notUpdated),
    ...asRecord(response.notDestroyed),
  };
}

function assertNoFailures(response: Record<string, unknown>, operation: string): void {
  const failed = failures(response);
  if (Object.keys(failed).length > 0) throw new Error(`${operation} failed: ${JSON.stringify(failed)}`);
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((id) => registryId(id) ?? []) : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
