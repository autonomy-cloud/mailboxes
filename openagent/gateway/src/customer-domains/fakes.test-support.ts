import type { HostnameResolver, ResolvedHostname } from './domain-service-client.js';
import type { IdentityStatus, OutboundMessage, SendingProvider } from './sending-provider.js';
import {
  DomainAlreadyExistsError,
  organizationTenantName,
  type DomainUseStore,
  type StoredMailDomain,
  type StoredSignature,
  type UseMarker,
} from './store.js';
import { createPublicKey, createPrivateKey } from 'node:crypto';
import { ownerKey, type Owner } from './hostnames.js';

export class MemoryDomainUseStore implements DomainUseStore {
  tenants = new Map<string, string>();
  domains = new Map<string, StoredMailDomain>();
  signatures = new Map<string, StoredSignature & { domainId: string; tenantId: string; privateKeyPkcs1Pem: string }>();
  #next = 1;
  failNextSignature = false;
  /** Aliases by account id: `{ domainId, name }` (stands in for the mail server's accounts). */
  accountAliases = new Map<string, { tenantId: string; aliases: Array<{ domainId: string; name: string }> }>();

  async ensureOrganizationTenant(owner: Owner): Promise<string> {
    const name = organizationTenantName(owner);
    let id = this.tenants.get(name);
    if (!id) {
      id = `t${this.#next++}`;
      this.tenants.set(name, id);
    }
    return id;
  }

  async findOrganizationTenant(owner: Owner): Promise<string | undefined> {
    return this.tenants.get(organizationTenantName(owner));
  }

  /** Simulates a domain another owner (e.g. a Cast workspace) already registered. */
  addForeignDomain(hostname: string, tenantName: string): StoredMailDomain {
    let tenantId = this.tenants.get(tenantName);
    if (!tenantId) {
      tenantId = `t${this.#next++}`;
      this.tenants.set(tenantName, tenantId);
    }
    const domain = { id: `d${this.#next++}`, hostname, tenantId, enabled: true };
    this.domains.set(domain.id, domain);
    return domain;
  }

  async findDomainByHostname(hostname: string): Promise<StoredMailDomain | undefined> {
    return [...this.domains.values()].find((domain) => domain.hostname === hostname);
  }

  async findDomainByUseId(useId: string): Promise<StoredMailDomain | undefined> {
    return [...this.domains.values()].find((domain) => domain.marker?.useId === useId);
  }

  async listOrganizationDomains(tenantId: string): Promise<StoredMailDomain[]> {
    return [...this.domains.values()].filter((domain) => domain.tenantId === tenantId);
  }

  async createDomain(input: { hostname: string; tenantId: string; marker: UseMarker }): Promise<StoredMailDomain> {
    if (await this.findDomainByHostname(input.hostname)) throw new DomainAlreadyExistsError('exists');
    const domain = { id: `d${this.#next++}`, hostname: input.hostname, tenantId: input.tenantId, enabled: true, marker: input.marker };
    this.domains.set(domain.id, domain);
    return domain;
  }

  async updateDomain(id: string, input: { enabled: boolean; marker: UseMarker }): Promise<void> {
    const domain = this.domains.get(id);
    if (!domain) throw new Error('missing domain');
    this.domains.set(id, { ...domain, enabled: input.enabled, marker: input.marker });
  }

  async listSignatures(domainId: string): Promise<StoredSignature[]> {
    return [...this.signatures.values()]
      .filter((signature) => signature.domainId === domainId)
      .map(({ id, selector, publicKeyBase64 }) => ({ id, selector, publicKeyBase64 }));
  }

  async createSignature(input: {
    domainId: string;
    tenantId: string;
    selector: string;
    privateKeyPkcs1Pem: string;
  }): Promise<StoredSignature> {
    if (this.failNextSignature) {
      this.failNextSignature = false;
      throw new Error('registry unavailable');
    }
    const domain = this.domains.get(input.domainId);
    if (!domain || domain.tenantId !== input.tenantId) throw new Error('signature tenant mismatch');
    const publicKeyBase64 = createPublicKey(createPrivateKey(input.privateKeyPkcs1Pem))
      .export({ type: 'spki', format: 'der' }).toString('base64');
    const signature = { id: `k${this.#next++}`, publicKeyBase64, ...input };
    this.signatures.set(signature.id, signature);
    return { id: signature.id, selector: signature.selector, publicKeyBase64 };
  }

  async deleteSignature(id: string): Promise<void> {
    this.signatures.delete(id);
  }

  async removeAliasesOnDomain(domainId: string, tenantId: string): Promise<number> {
    let changed = 0;
    for (const account of this.accountAliases.values()) {
      if (account.tenantId !== tenantId) continue;
      const keep = account.aliases.filter((alias) => alias.domainId !== domainId);
      if (keep.length !== account.aliases.length) changed += 1;
      account.aliases = keep;
    }
    return changed;
  }
}

type FakeIdentity = { owner: Owner; selector: string; privateKey: string; mailFrom: string; verified: boolean };

export class FakeSendingProvider implements SendingProvider {
  readonly name = 'fake';
  readonly spfInclude = 'include:amazonses.com';
  readonly feedbackMxHost = 'feedback-smtp.ap-southeast-2.amazonses.com';
  identities = new Map<string, FakeIdentity>();
  paused = new Set<string>();
  sent: OutboundMessage[] = [];
  failNextEnsure = false;
  statusCalls = 0;

  async ensureIdentity(input: {
    hostname: string;
    owner: Owner;
    selector: string;
    key?: { privateKeyPkcs8Base64: string };
    mailFromHostname: string;
  }): Promise<'ready' | 'key_required'> {
    if (this.failNextEnsure) {
      this.failNextEnsure = false;
      throw new Error('provider unavailable');
    }
    const existing = this.identities.get(input.hostname);
    if (!existing || existing.selector !== input.selector) {
      if (!input.key) return 'key_required';
      this.identities.set(input.hostname, {
        owner: input.owner,
        selector: input.selector,
        privateKey: input.key.privateKeyPkcs8Base64,
        mailFrom: input.mailFromHostname,
        verified: false,
      });
    }
    return 'ready';
  }

  verify(hostname: string): void {
    const identity = this.identities.get(hostname);
    if (!identity) throw new Error(`no identity ${hostname}`);
    identity.verified = true;
  }

  async identityStatus(hostname: string): Promise<IdentityStatus> {
    this.statusCalls += 1;
    const identity = this.identities.get(hostname);
    if (!identity) return { exists: false, verified: false, dkim: 'not_started', mailFrom: 'pending', selectors: [] };
    return {
      exists: true,
      verified: identity.verified,
      dkim: identity.verified ? 'success' : 'pending',
      mailFrom: identity.verified ? 'success' : 'pending',
      selectors: [identity.selector],
    };
  }

  async removeIdentity(hostname: string): Promise<void> {
    this.identities.delete(hostname);
  }

  async organizationSendingPaused(owner: Owner): Promise<boolean> {
    return this.paused.has(ownerKey(owner));
  }

  async send(message: OutboundMessage): Promise<{ providerMessageId: string }> {
    this.sent.push(message);
    return { providerMessageId: `m${this.sent.length}` };
  }
}

export class FakeResolver implements HostnameResolver {
  entries = new Map<string, ResolvedHostname>();
  failing = false;
  invalidated: string[] = [];

  activate(
    hostname: string,
    organizationId: string,
    purpose: string,
    tenantId = 'default',
    extra: Partial<ResolvedHostname> = {},
  ): void {
    this.entries.set(hostname, {
      hostname,
      tenant_id: tenantId,
      organization_id: organizationId,
      product: purpose === 'web' ? 'town' : 'mail',
      purpose,
      kind: 'custom',
      status: 'active',
      ...extra,
    });
  }

  async resolve(hostname: string): Promise<ResolvedHostname | undefined> {
    if (this.failing) throw new Error('domain service unavailable');
    return this.entries.get(hostname);
  }

  invalidate(hostname: string): void {
    this.invalidated.push(hostname);
  }
}
