import { z } from 'zod';

import { dkimSelector, generateDkimKey, selectorGeneration } from './dkim.js';
import {
  customerDomainOf,
  isOpaqueId,
  MAIL_PURPOSES,
  normalizeHostname,
  sameOwner,
  type MailPurpose,
  type Owner,
} from './hostnames.js';
import { mailUseRecords, type DnsRecord } from './records.js';
import { identityReady, type SendingProvider } from './sending-provider.js';
import type { DomainUseStore, StoredMailDomain, StoredSignature, UseMarker } from './store.js';
import { DomainAlreadyExistsError } from './store.js';

const opaqueId = z.string().refine(isOpaqueId, 'must be 1-128 letters, digits, _ or -');

export const domainUseRequestSchema = z.object({
  use_id: opaqueId,
  tenant_id: opaqueId,
  organization_id: opaqueId,
  hostname: z.string().min(3).max(253),
  purpose: z.enum(MAIL_PURPOSES as [MailPurpose, ...MailPurpose[]]),
}).strict();

export type DomainUseRequest = z.infer<typeof domainUseRequestSchema>;

export type DomainUseSettings = {
  mailHost: string;
  mailFromLabel: string;
  selectorPrefix: string;
  dmarcReportAddress?: string;
  /** Domains we serve ourselves; never accepted as customer domains. */
  platformSuffixes: readonly string[];
  /**
   * `MAIL_AGENT_DOMAINS_RECEIVE_ONLY`: without a sending provider, agent mail
   * hosts publish receive-only records. Off by default, because records are
   * computed when read: turning it on changes every existing agent mail
   * domain's records on its next read.
   */
  receiveOnlyWithoutProvider?: boolean;
};

export class DomainUseConflictError extends Error {
  constructor(readonly code: 'hostname_owned_elsewhere' | 'use_conflict', message: string) {
    super(message);
  }
}

export type DomainUseStatus = {
  use_id: string;
  tenant_id: string;
  organization_id: string;
  hostname: string;
  purpose: MailPurpose;
  state: 'active' | 'removed';
  /** `ready` once the sending provider has verified every record it checks. */
  sending: 'ready' | 'pending' | 'failed' | 'disabled';
  records: DnsRecord[];
};

/**
 * The mail service's records provider (`POST/DELETE {mail}/internal/domain-uses`).
 *
 * Isolation rules, all enforced here rather than trusted from the caller:
 * - a hostname belongs to at most one organization, forever: a removed use
 *   leaves a disabled tombstone domain in that organization's tenant;
 * - a use id is bound to one (organization, hostname, purpose) on first sight;
 * - a hostname must be the derived hostname of its purpose and never a
 *   platform domain.
 */
export class DomainUseService {
  readonly #store: DomainUseStore;
  readonly #provider: SendingProvider;
  readonly #settings: DomainUseSettings;
  readonly #locks = new Map<string, Promise<unknown>>();

  constructor(store: DomainUseStore, provider: SendingProvider, settings: DomainUseSettings) {
    this.#store = store;
    this.#provider = provider;
    this.#settings = settings;
  }

  async provision(request: DomainUseRequest): Promise<{ records: DnsRecord[]; created: boolean }> {
    const hostname = normalizeHostname(request.hostname);
    customerDomainOf(hostname, request.purpose, this.#settings.platformSuffixes);
    return this.#serialized(hostname, () => this.#provision({ ...request, hostname }));
  }

  async status(useId: string): Promise<DomainUseStatus | undefined> {
    const domain = await this.#store.findDomainByUseId(useId);
    if (!domain?.marker) return undefined;
    const marker = domain.marker;
    const [signature] = await this.#store.listSignatures(domain.id);
    let sending: DomainUseStatus['sending'] = 'disabled';
    if (marker.state === 'active' && this.#provider.name !== 'disabled') {
      const identity = await this.#provider.identityStatus(domain.hostname);
      sending = identityReady(identity) && signature && identity.selectors.includes(signature.selector)
        ? 'ready'
        : identity.dkim === 'failed' || identity.mailFrom === 'failed' ? 'failed' : 'pending';
    }
    return {
      use_id: marker.useId,
      tenant_id: marker.tenantId,
      organization_id: marker.organizationId,
      hostname: domain.hostname,
      purpose: marker.purpose,
      state: marker.state,
      sending,
      records: signature && marker.state === 'active' ? this.#records(domain.hostname, marker.purpose, signature) : [],
    };
  }

  /** Idempotent: unknown or already removed uses succeed. */
  async remove(useId: string): Promise<{ removed: boolean }> {
    const domain = await this.#store.findDomainByUseId(useId);
    if (!domain?.marker || domain.marker.state === 'removed') return { removed: false };
    const marker = domain.marker;
    return this.#serialized(domain.hostname, async () => {
      await this.#provider.removeIdentity(domain.hostname, marker);
      for (const signature of await this.#store.listSignatures(domain.id)) {
        await this.#store.deleteSignature(signature.id);
      }
      // No mailbox keeps an address on a domain the organization gave up.
      // Before the tombstone, so a failure here is retried by the next DELETE.
      if (marker.purpose === 'agent_mail') await this.#store.removeAliasesOnDomain(domain.id, domain.tenantId);
      // Tombstone: the hostname stays reserved to this organization.
      await this.#store.updateDomain(domain.id, { enabled: false, marker: { ...marker, state: 'removed' } });
      return { removed: true };
    });
  }

  /**
   * Active, provider-verified mail domains of one organization. Used by the
   * sender resolution; a hostname must also be active at the domain service.
   */
  async organizationDomains(owner: Owner, purpose: MailPurpose): Promise<StoredMailDomain[]> {
    const tenantId = await this.#store.findOrganizationTenant(owner);
    if (!tenantId) return [];
    return (await this.#store.listOrganizationDomains(tenantId)).filter((domain) =>
      domain.enabled &&
      domain.marker?.state === 'active' &&
      sameOwner(domain.marker, owner) &&
      domain.marker.purpose === purpose);
  }

  async #provision(request: DomainUseRequest): Promise<{ records: DnsRecord[]; created: boolean }> {
    const owner: Owner = { tenantId: request.tenant_id, organizationId: request.organization_id };
    const marker: UseMarker = {
      useId: request.use_id,
      ...owner,
      purpose: request.purpose,
      state: 'active',
    };
    const byUse = await this.#store.findDomainByUseId(request.use_id);
    if (byUse?.marker && (
      byUse.hostname !== request.hostname ||
      !sameOwner(byUse.marker, owner) ||
      byUse.marker.purpose !== request.purpose
    )) {
      throw new DomainUseConflictError('use_conflict', 'use_id is already bound to another hostname, owner or purpose');
    }

    const tenantId = await this.#store.ensureOrganizationTenant(owner);
    let domain = await this.#store.findDomainByHostname(request.hostname);
    let created = false;
    if (domain) {
      this.#assertOwnedBy(domain, tenantId, request);
      if (!domain.enabled || domain.marker?.useId !== request.use_id || domain.marker.state !== 'active') {
        await this.#store.updateDomain(domain.id, { enabled: true, marker });
        domain = { ...domain, enabled: true, marker };
      }
    } else {
      try {
        domain = await this.#store.createDomain({ hostname: request.hostname, tenantId, marker });
        created = true;
      } catch (error) {
        if (!(error instanceof DomainAlreadyExistsError)) throw error;
        const raced = await this.#store.findDomainByHostname(request.hostname);
        if (!raced) throw error;
        this.#assertOwnedBy(raced, tenantId, request);
        domain = raced;
      }
    }

    const signature = await this.#ensureKey(domain, tenantId, request);
    return { records: this.#records(domain.hostname, request.purpose, signature), created };
  }

  #assertOwnedBy(domain: StoredMailDomain, tenantId: string, request: DomainUseRequest): void {
    // Foreign tenant, an unmarked domain (Cast workspace or platform), or a
    // tombstone of a different purpose: never adopted.
    if (
      domain.tenantId !== tenantId ||
      !domain.marker ||
      !sameOwner(domain.marker, { tenantId: request.tenant_id, organizationId: request.organization_id }) ||
      domain.marker.purpose !== request.purpose
    ) {
      throw new DomainUseConflictError('hostname_owned_elsewhere', 'hostname is already in use');
    }
    if (domain.marker.state === 'active' && domain.marker.useId !== request.use_id) {
      throw new DomainUseConflictError('use_conflict', 'hostname has another active use; remove it first');
    }
  }

  /**
   * Exactly one active key per use. The private key is handed to the provider
   * only at creation; if the provider lost it (partial failure before), we
   * rotate to the next selector instead of reading the key back.
   */
  async #ensureKey(domain: StoredMailDomain, tenantId: string, request: DomainUseRequest): Promise<StoredSignature> {
    const prefix = this.#settings.selectorPrefix;
    const signatures = await this.#store.listSignatures(domain.id);
    const current = signatures
      .filter((signature) => selectorGeneration(prefix, signature.selector) !== undefined)
      .sort((left, right) =>
        (selectorGeneration(prefix, right.selector) ?? 0) - (selectorGeneration(prefix, left.selector) ?? 0))[0];
    const mailFromHostname = `${this.#settings.mailFromLabel}.${domain.hostname}`;

    if (current) {
      const outcome = await this.#provider.ensureIdentity({
        hostname: domain.hostname,
        owner: { tenantId: request.tenant_id, organizationId: request.organization_id },
        selector: current.selector,
        mailFromHostname,
      });
      if (outcome === 'ready') {
        await this.#retireOthers(signatures, current.id);
        return current;
      }
    }
    const generation = current ? (selectorGeneration(prefix, current.selector) ?? 0) + 1 : 1;
    const key = await generateDkimKey();
    const signature = await this.#store.createSignature({
      domainId: domain.id,
      tenantId,
      selector: dkimSelector(prefix, generation),
      privateKeyPkcs1Pem: key.privateKeyPkcs1Pem,
    });
    const outcome = await this.#provider.ensureIdentity({
      hostname: domain.hostname,
      owner: { tenantId: request.tenant_id, organizationId: request.organization_id },
      selector: signature.selector,
      key: { privateKeyPkcs8Base64: key.privateKeyPkcs8Base64 },
      mailFromHostname,
    });
    if (outcome !== 'ready') throw new Error('Sending provider refused a freshly generated key');
    await this.#retireOthers(await this.#store.listSignatures(domain.id), signature.id);
    return signature;
  }

  async #retireOthers(signatures: StoredSignature[], keepId: string): Promise<void> {
    for (const signature of signatures) {
      if (signature.id !== keepId) await this.#store.deleteSignature(signature.id);
    }
  }

  #records(hostname: string, purpose: MailPurpose, signature: StoredSignature): DnsRecord[] {
    return mailUseRecords({
      hostname,
      purpose,
      selector: signature.selector,
      publicKeyBase64: signature.publicKeyBase64,
      settings: {
        mailHost: this.#settings.mailHost,
        mailFromLabel: this.#settings.mailFromLabel,
        spfInclude: this.#provider.spfInclude,
        feedbackMxHost: this.#provider.feedbackMxHost,
        // Without a sending provider agent mail only receives (no SPF include, no bounce host).
        receiveOnly: this.#settings.receiveOnlyWithoutProvider === true && this.#provider.name === 'disabled',
        ...(this.#settings.dmarcReportAddress ? { dmarcReportAddress: this.#settings.dmarcReportAddress } : {}),
      },
    });
  }

  /** One provisioning flow per hostname at a time within this process. */
  async #serialized<T>(hostname: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(hostname) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.#locks.set(hostname, next);
    try {
      return await next;
    } finally {
      if (this.#locks.get(hostname) === next) this.#locks.delete(hostname);
    }
  }
}
