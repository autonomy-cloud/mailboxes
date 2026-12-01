import { z } from 'zod';

import { resolvesActiveFor, type HostnameResolver } from './domain-service-client.js';
import type { DomainUseService } from './domain-uses.js';
import { isOpaqueId, ownerKey, type Owner } from './hostnames.js';
import { identityReady, SendingPausedError, type SendingProvider } from './sending-provider.js';
import { renderTemplate, TEMPLATE_NAMES, type Product, type TemplateName } from './templates.js';

const emailAddress = z.string().trim().toLowerCase().max(254).refine(
  (value) => /^[^\s@<>(),;:"\\[\]]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(value),
  'invalid email address',
);

export const systemMailSendSchema = z.object({
  tenant_id: z.string().refine(isOpaqueId, 'invalid tenant_id').optional(),
  organization_id: z.string().refine(isOpaqueId, 'invalid organization_id').optional(),
  template: z.enum(TEMPLATE_NAMES as [TemplateName, ...TemplateName[]]),
  to: emailAddress,
  variables: z.record(z.string(), z.unknown()),
  sender_name: z.string().trim().min(1).max(64)
    .refine((value) => !/[\r\n<>@"\\]/u.test(value), 'invalid sender_name').optional(),
  sender_hostname: z.string().trim().toLowerCase().max(253).optional(),
}).strict();

export type SystemMailSendRequest = z.infer<typeof systemMailSendSchema>;

export type SystemMailSettings = {
  /** Platform sender used whenever no customer domain is active: `noreply@send.visca.ai`. */
  platformFromAddress: string;
  platformFromName: string;
  localPart: string;
  /** Link hosts always allowed in templates (platform domains and their subdomains). */
  platformLinkSuffixes: readonly string[];
};

export type SystemMailResult = {
  message_id: string;
  sender: { address: string; kind: 'custom' | 'platform'; hostname?: string };
};

export class TemplateLinkRefusedError extends Error {}

/** `tenant_id` and `organization_id` are given together or not at all (contract v1.5). */
export class OwnerIncompleteError extends Error {}

export function requestOwner(request: { tenant_id?: string | undefined; organization_id?: string | undefined }): Owner | undefined {
  if (Boolean(request.tenant_id) !== Boolean(request.organization_id)) {
    throw new OwnerIncompleteError('tenant_id and organization_id must be given together');
  }
  return request.tenant_id && request.organization_id
    ? { tenantId: request.tenant_id, organizationId: request.organization_id }
    : undefined;
}

type Cached<T> = { value: T; expiresAt: number };

/**
 * `POST /v1/system-mail/send`: products give organization + template + recipient.
 *
 * Sender resolution, per message:
 * 1. the organization's system_mail uses that this service provisioned,
 * 2. that the domain service resolves as active, for that same organization
 *    and purpose, and
 * 3. that the sending provider has verified (identity, DKIM and MAIL FROM).
 * The first that passes is the sender; otherwise the platform sender. A lookup
 * failure also falls back to the platform sender: it can delay branding, never
 * spoof. An organization the provider paused for reputation is refused, not
 * moved onto the platform's reputation.
 */
export class SystemMailService {
  readonly #domainUses: DomainUseService;
  readonly #resolver: HostnameResolver;
  readonly #provider: SendingProvider;
  readonly #settings: SystemMailSettings;
  readonly #now: () => number;
  readonly #identityReady = new Map<string, Cached<boolean>>();
  readonly #paused = new Map<string, Cached<boolean>>();
  readonly #log: (entry: Record<string, unknown>) => void;

  constructor(input: {
    domainUses: DomainUseService;
    resolver: HostnameResolver;
    provider: SendingProvider;
    settings: SystemMailSettings;
    now?: () => number;
    log?: (entry: Record<string, unknown>) => void;
  }) {
    this.#domainUses = input.domainUses;
    this.#resolver = input.resolver;
    this.#provider = input.provider;
    this.#settings = input.settings;
    this.#now = input.now ?? Date.now;
    this.#log = input.log ?? ((entry) => console.warn(JSON.stringify(entry)));
  }

  async send(product: Product, request: SystemMailSendRequest): Promise<SystemMailResult> {
    const owner = requestOwner(request);
    const rendered = renderTemplate(request.template, product, request.variables);
    const sender = owner ? await this.#customSender(owner, request.sender_hostname) : undefined;
    await this.#assertLinksAllowed(rendered.links, owner);

    if (sender && owner) {
      if (await this.#cached(this.#paused, ownerKey(owner), 60_000, 60_000,
        () => this.#provider.organizationSendingPaused(owner))) {
        throw new SendingPausedError('Sending for this organization is paused');
      }
    }
    const from = sender
      ? { address: `${this.#settings.localPart}@${sender}`, name: request.sender_name ?? this.#settings.platformFromName }
      : { address: this.#settings.platformFromAddress, name: request.sender_name ?? this.#settings.platformFromName };
    const { providerMessageId } = await this.#provider.send({
      ...(sender && owner ? { owner } : {}),
      from,
      to: request.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      tags: {
        product,
        template: request.template,
        sender_kind: sender ? 'custom' : 'platform',
        ...(owner ? { tenant: owner.tenantId, organization: owner.organizationId } : {}),
      },
    });
    return {
      message_id: providerMessageId,
      sender: sender
        ? { address: from.address, kind: 'custom', hostname: sender }
        : { address: from.address, kind: 'platform' },
    };
  }

  /** Forget cached readiness for a hostname (domain events, status changes). */
  invalidate(hostname: string): void {
    this.#identityReady.delete(hostname);
    this.#resolver.invalidate(hostname);
  }

  async #customSender(owner: Owner, preferred: string | undefined): Promise<string | undefined> {
    try {
      const domains = (await this.#domainUses.organizationDomains(owner, 'system_mail'))
        .map((domain) => domain.hostname)
        .sort((left, right) => (left === preferred ? -1 : right === preferred ? 1 : left.localeCompare(right)));
      for (const hostname of domains) {
        if (!resolvesActiveFor(await this.#resolver.resolve(hostname), owner, 'system_mail')) continue;
        const ready = await this.#cached(this.#identityReady, hostname, 5 * 60_000, 60_000,
          async () => identityReady(await this.#provider.identityStatus(hostname)));
        if (ready) return hostname;
      }
    } catch (error) {
      this.#log({
        level: 'warn',
        event: 'system_mail.sender_resolution_failed',
        tenantId: owner.tenantId,
        organizationId: owner.organizationId,
        message: error instanceof Error ? error.message : 'unknown error',
      });
    }
    return undefined;
  }

  async #assertLinksAllowed(links: string[], owner: Owner | undefined): Promise<void> {
    for (const link of links) {
      const host = new URL(link).hostname.toLowerCase();
      if (this.#settings.platformLinkSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) continue;
      // A customer hostname is allowed only for its own organization.
      let resolved;
      try {
        resolved = await this.#resolver.resolve(host);
      } catch {
        resolved = undefined;
      }
      if (
        owner && resolved && resolved.tenant_id === owner.tenantId &&
        resolved.organization_id === owner.organizationId && resolved.status === 'active'
      ) continue;
      throw new TemplateLinkRefusedError('Template links must point to a Visca or organization hostname');
    }
  }

  async #cached<T>(
    cache: Map<string, Cached<T>>,
    key: string,
    positiveTtl: number,
    negativeTtl: number,
    load: () => Promise<T>,
  ): Promise<T> {
    const hit = cache.get(key);
    if (hit && hit.expiresAt > this.#now()) return hit.value;
    const value = await load();
    cache.set(key, { value, expiresAt: this.#now() + (value ? positiveTtl : negativeTtl) });
    return value;
  }
}
