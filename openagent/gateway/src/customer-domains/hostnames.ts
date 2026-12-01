/**
 * Hostname rules for customer mail domains.
 *
 * The domain service owns verification of the customer's apex. The mail
 * service still refuses anything that is not a derived mail hostname of the
 * purpose it is asked for, and anything under a platform domain, so a bad or
 * compromised caller can never make us sign for a domain we serve ourselves.
 */

export type MailPurpose = 'agent_mail' | 'system_mail';

export const MAIL_PURPOSES: readonly MailPurpose[] = ['agent_mail', 'system_mail'];

/** The single label each purpose lives under (contract: "Kinds of hostname"). */
export const PURPOSE_LABEL: Readonly<Record<MailPurpose, string>> = {
  agent_mail: 'agents',
  system_mail: 'send',
};

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export class HostnameRefusedError extends Error {
  constructor(readonly code: 'invalid_hostname' | 'hostname_purpose_mismatch' | 'platform_hostname', message: string) {
    super(message);
  }
}

export function normalizeHostname(value: string): string {
  const hostname = value.trim().toLowerCase().replace(/\.$/u, '');
  if (hostname.length > 253 || !HOSTNAME.test(hostname)) {
    throw new HostnameRefusedError('invalid_hostname', 'hostname is not a valid DNS name');
  }
  return hostname;
}

/**
 * Validates `hostname` as the derived mail hostname for `purpose` and returns
 * the customer domain it was derived from (`agents.acme.com` → `acme.com`).
 */
export function customerDomainOf(
  hostname: string,
  purpose: MailPurpose,
  platformSuffixes: readonly string[],
): string {
  const normalized = normalizeHostname(hostname);
  const label = `${PURPOSE_LABEL[purpose]}.`;
  if (!normalized.startsWith(label)) {
    throw new HostnameRefusedError(
      'hostname_purpose_mismatch',
      `${purpose} hostnames must be ${label}<domain>`,
    );
  }
  const domain = normalized.slice(label.length);
  if (!domain.includes('.')) {
    throw new HostnameRefusedError('invalid_hostname', 'hostname must be under a registrable domain');
  }
  for (const suffix of platformSuffixes) {
    if (domain === suffix || domain.endsWith(`.${suffix}`) || suffix.endsWith(`.${domain}`)) {
      throw new HostnameRefusedError(
        'platform_hostname',
        'platform domains cannot be used as customer mail domains',
      );
    }
  }
  return domain;
}

export function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && OPAQUE_ID.test(value);
}

/**
 * The owner of every customer-domain object (contract v1.5): an Identity tenant
 * and an organization inside it. Organization ids are unique only per tenant,
 * so the two are always stored, compared and cached together.
 */
export type Owner = { tenantId: string; organizationId: string };

export function sameOwner(left: Owner, right: Owner): boolean {
  return left.tenantId === right.tenantId && left.organizationId === right.organizationId;
}

/** Stable cache/map key; ids cannot contain a newline. */
export function ownerKey(owner: Owner): string {
  return `${owner.tenantId}\n${owner.organizationId}`;
}
