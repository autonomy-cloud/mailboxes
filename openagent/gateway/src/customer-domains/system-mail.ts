import { z } from 'zod';

import { callerTexts, containsBrandWord } from './brand.js';
import { resolvesActiveFor, type HostnameResolver } from './domain-service-client.js';
import type { DomainUseService } from './domain-uses.js';
import { isOpaqueId, ownerKey, type Owner } from './hostnames.js';
import { identityReady, SendingPausedError, type SendingProvider } from './sending-provider.js';
import {
  emailAddress,
  nameText,
  PRODUCT_DISPLAY_NAMES,
  renderTemplate,
  TEMPLATE_NAMES,
  type Product,
  type TemplateName,
} from './templates.js';

export const systemMailSendSchema = z.object({
  tenant_id: z.string().refine(isOpaqueId, 'invalid tenant_id').optional(),
  organization_id: z.string().refine(isOpaqueId, 'invalid organization_id').optional(),
  template: z.enum(TEMPLATE_NAMES as [TemplateName, ...TemplateName[]]),
  to: emailAddress,
  variables: z.record(z.string(), z.unknown()),
  /** Display name, used only on the organization's own sending host; the platform sender always carries the product name. */
  sender_name: nameText(64).optional(),
  sender_hostname: z.string().trim().toLowerCase().max(253).optional(),
  reply_to: emailAddress.optional(),
}).strict();

export type SystemMailSendRequest = z.infer<typeof systemMailSendSchema>;

export type SystemMailLimits = {
  /** Mails per hour for one owner (tenant + organization), across products. */
  perOwnerPerHour: number;
  /** Mails per hour a product sends without an owner (always the platform sender). */
  perProductWithoutOwnerPerHour: number;
  /** Mails per hour to one recipient address, across products and owners. */
  perRecipientPerHour: number;
};

export type SystemMailSettings = {
  /** Platform sender used whenever no customer domain is active: `noreply@send.visca.ai`. */
  platformFromAddress: string;
  localPart: string;
  /** Exact link hosts of each product's own sites (no wildcards). */
  productLinkHosts: Readonly<Record<Product, readonly string[]>>;
  limits: SystemMailLimits;
  /** Brand words callers may not use in names or text (lowercase), e.g. `visca`. */
  brandWords: readonly string[];
  /** Owners allowed to use the brand words: the platform's own organizations, as `ownerKey`s. */
  brandNameOwners: ReadonlySet<string>;
};

export type SystemMailResult = {
  message_id: string;
  sender: { address: string; name: string; kind: 'custom' | 'platform'; hostname?: string };
};

export class TemplateLinkRefusedError extends Error {}

export class RateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number, readonly scope: 'owner' | 'product' | 'recipient') {
    super(`Too many system mails for this ${scope}; retry later`);
  }
}

export class IdempotencyKeyReusedError extends Error {}

/** A caller-written name or text uses the platform's brand; only the platform's own organizations may. */
export class BrandNameRefusedError extends Error {
  constructor(readonly field: string) {
    super(`${field} must not use the platform's name`);
  }
}

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;

/**
 * Fixed one-hour windows per key, in this process. Several gateway replicas
 * each keep their own counts, so the effective limit is up to the replica
 * count times the configured one.
 */
export class HourlyLimiter {
  readonly #windows = new Map<string, { start: number; count: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Takes one from every bucket, or none and returns the seconds until the first full bucket frees up. */
  take(buckets: ReadonlyArray<{ key: string; limit: number }>): { ok: true } | { ok: false; retryAfterSeconds: number; key: string } {
    const now = this.#now();
    if (this.#windows.size > 50_000) {
      for (const [key, window] of this.#windows) if (now - window.start >= HOUR_MS) this.#windows.delete(key);
    }
    for (const bucket of buckets) {
      const window = this.#windows.get(bucket.key);
      if (window && now - window.start < HOUR_MS && window.count >= bucket.limit) {
        return { ok: false, key: bucket.key, retryAfterSeconds: Math.max(1, Math.ceil((window.start + HOUR_MS - now) / 1000)) };
      }
    }
    for (const bucket of buckets) {
      const window = this.#windows.get(bucket.key);
      if (!window || now - window.start >= HOUR_MS) this.#windows.set(bucket.key, { start: now, count: 1 });
      else window.count += 1;
    }
    return { ok: true };
  }
}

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
  readonly #limiter: HourlyLimiter;
  readonly #idempotent = new Map<string, { fingerprint: string; expiresAt: number; result: Promise<SystemMailResult> }>();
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
    this.#limiter = new HourlyLimiter(this.#now);
    this.#log = input.log ?? ((entry) => console.warn(JSON.stringify(entry)));
  }

  /**
   * With an `Idempotency-Key`, the first answer for (product, key) is given
   * again for 24 hours (in this process), and a concurrent repeat waits for
   * it; the same key with a different body is refused. A failed send frees
   * the key.
   */
  async send(product: Product, request: SystemMailSendRequest, idempotencyKey?: string): Promise<SystemMailResult> {
    if (!idempotencyKey) return this.#send(product, request);
    const now = this.#now();
    for (const [key, entry] of this.#idempotent) if (entry.expiresAt <= now) this.#idempotent.delete(key);
    const key = `${product}\n${idempotencyKey}`;
    const fingerprint = JSON.stringify(request);
    const existing = this.#idempotent.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new IdempotencyKeyReusedError('This Idempotency-Key was used for a different request');
      }
      return existing.result;
    }
    const result = this.#send(product, request);
    this.#idempotent.set(key, { fingerprint, expiresAt: now + IDEMPOTENCY_TTL_MS, result });
    result.catch(() => {
      if (this.#idempotent.get(key)?.result === result) this.#idempotent.delete(key);
    });
    return result;
  }

  async #send(product: Product, request: SystemMailSendRequest): Promise<SystemMailResult> {
    const owner = requestOwner(request);
    const rendered = renderTemplate(request.template, product, request.variables);
    if (!owner || !this.#settings.brandNameOwners.has(ownerKey(owner))) {
      const texts = [
        ...(request.sender_name ? [{ field: 'sender_name', value: request.sender_name }] : []),
        ...callerTexts(request.variables).map((text) => ({ ...text, field: `variables.${text.field}` })),
      ];
      const branded = texts.find((text) => containsBrandWord(text.value, this.#settings.brandWords));
      if (branded) throw new BrandNameRefusedError(branded.field);
    }

    // A reputation pause stops all of the owner's system mail, whatever the
    // sender would be: it is never moved onto the platform's reputation.
    // A failed lookup refuses the send too.
    if (owner && await this.#cached(this.#paused, ownerKey(owner), 60_000, 60_000,
      () => this.#provider.organizationSendingPaused(owner))) {
      throw new SendingPausedError('Sending for this organization is paused');
    }

    const sender = owner ? await this.#customSender(owner, request.sender_hostname) : undefined;
    await this.#assertLinksAllowed(product, rendered.links, owner, sender ? 'custom' : 'platform');

    const limited = this.#limiter.take([
      owner
        ? { key: `owner\n${ownerKey(owner)}`, limit: this.#settings.limits.perOwnerPerHour }
        : { key: `product\n${product}`, limit: this.#settings.limits.perProductWithoutOwnerPerHour },
      { key: `recipient\n${request.to}`, limit: this.#settings.limits.perRecipientPerHour },
    ]);
    if (!limited.ok) {
      const scope = limited.key.startsWith('recipient') ? 'recipient' : owner ? 'owner' : 'product';
      throw new RateLimitedError(limited.retryAfterSeconds, scope);
    }

    const productName = PRODUCT_DISPLAY_NAMES[product];
    // Only an organization's own, verified sending host may carry a name the
    // caller chose; the platform sender always says which product sent it.
    const from = sender
      ? { address: `${this.#settings.localPart}@${sender}`, name: request.sender_name ?? productName }
      : { address: this.#settings.platformFromAddress, name: productName };
    const { providerMessageId } = await this.#provider.send({
      ...(sender && owner ? { owner } : {}),
      from,
      ...(request.reply_to ? { replyTo: request.reply_to } : {}),
      to: request.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      headers: rendered.headers,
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
        ? { address: from.address, name: from.name, kind: 'custom', hostname: sender }
        : { address: from.address, name: from.name, kind: 'platform' },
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

  /**
   * A link may point to one of the product's own hosts (exact names), or to
   * a `web` hostname the domain service resolves as active for this same
   * owner and product. Platform-sender mail may use only the owner's
   * `kind: platform` hostnames; the owner's custom hostnames need the
   * owner's own sending host too.
   */
  async #assertLinksAllowed(
    product: Product,
    links: string[],
    owner: Owner | undefined,
    senderKind: 'custom' | 'platform',
  ): Promise<void> {
    const productHosts = this.#settings.productLinkHosts[product];
    for (const link of links) {
      const host = new URL(link).hostname.toLowerCase();
      if (productHosts.includes(host)) continue;
      if (owner) {
        let resolved;
        try {
          resolved = await this.#resolver.resolve(host);
        } catch {
          resolved = undefined;
        }
        if (
          resolved && resolved.hostname.toLowerCase() === host &&
          resolved.tenant_id === owner.tenantId && resolved.organization_id === owner.organizationId &&
          resolved.purpose === 'web' && resolved.status === 'active' && resolved.product === product &&
          (resolved.kind === 'platform' || senderKind === 'custom')
        ) continue;
      }
      throw new TemplateLinkRefusedError('Template links must point to the product or to an active hostname of the organization');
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
