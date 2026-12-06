import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import type { Owner } from '../customer-domains/hostnames.js';
import type { OrganizationMailboxSendContent } from '../stalwart-client.js';

/**
 * The product's signed statement that one outside send was approved.
 *
 * Token: `<base64url(JSON payload)>.<base64url(HMAC-SHA256(secret, first part))>`,
 * signed by the product's backend with its secret from
 * `ORGANIZATION_MAILBOX_APPROVAL_SECRETS` (agents never hold it). It is bound
 * to one mailbox and to the message's sender, recipients and content
 * (`digest`, see `outsideMailDigest`), expires within 15 minutes, and is used
 * once: a second send with the same `approval_id` is refused until the first
 * one fails.
 *
 * `kind: trusted_domain` is the product's statement that every outside
 * recipient is in a domain its organization's administrators trust; `domains`
 * is that list as the product read it, and the gateway still checks every
 * outside recipient against it.
 */
export const APPROVAL_MAX_LIFETIME_SECONDS = 15 * 60;
const CLOCK_SKEW_SECONDS = 60;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const domain = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u);

const payloadSchema = z.object({
  v: z.literal(1),
  approval_id: id,
  kind: z.enum(['person', 'trusted_domain']),
  approved_by: id.optional(),
  tenant_id: id,
  organization_id: id,
  mailbox_id: z.string().min(1).max(128),
  digest: z.string().regex(/^[0-9a-f]{64}$/u),
  domains: z.array(domain).min(1).max(50).optional(),
  exp: z.number().int().positive(),
}).strict().refine((payload) => payload.kind !== 'person' || payload.approved_by !== undefined, 'person needs approved_by')
  .refine((payload) => payload.kind !== 'trusted_domain' || payload.domains !== undefined, 'trusted_domain needs domains');

export type ApprovalPayload = z.infer<typeof payloadSchema>;

/** The token is missing (`required`) or does not hold for this send (`invalid`, with the reason). */
export class ExternalApprovalError extends Error {
  constructor(
    readonly code: 'external_approval_required' | 'external_approval_invalid',
    message: string,
    readonly recipients: readonly string[] = [],
  ) {
    super(message);
  }
}

/**
 * Hex SHA-256 of these lines joined by `\n` (no trailing newline):
 *
 * ```
 * visca-outside-mail-v1
 * from=<from address, lower case; empty when the request leaves it out>
 * to=<to addresses: trimmed, lower case, distinct, sorted, joined by ",">
 * cc=<the same for cc>
 * bcc=<the same for bcc>
 * subject=<hex sha256 of the subject>
 * text=<hex sha256 of text; empty when absent>
 * html=<hex sha256 of html; empty when absent>
 * attachments=<hex sha256 of each attachment's contentBase64 as sent, in order, joined by ",">
 * ```
 *
 * Each free-text field is hashed on its own, so no escaping rules are shared.
 */
export function outsideMailDigest(content: Pick<OrganizationMailboxSendContent, 'from' | 'to' | 'cc' | 'bcc' | 'subject' | 'text' | 'html' | 'attachments'>): string {
  const list = (values: readonly string[]) => [...new Set(values.map((value) => value.trim().toLowerCase()))].sort().join(',');
  const lines = [
    'visca-outside-mail-v1',
    `from=${content.from?.address.trim().toLowerCase() ?? ''}`,
    `to=${list(content.to)}`,
    `cc=${list(content.cc)}`,
    `bcc=${list(content.bcc)}`,
    `subject=${sha256(content.subject)}`,
    `text=${content.text === undefined ? '' : sha256(content.text)}`,
    `html=${content.html === undefined ? '' : sha256(content.html)}`,
    `attachments=${content.attachments.map((attachment) => sha256(attachment.contentBase64)).join(',')}`,
  ];
  return sha256(lines.join('\n'));
}

/** Signs a payload; products do the same on their side (and tests use this). */
export function signApproval(payload: ApprovalPayload, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

/**
 * Checks the token for this send and returns its payload, or throws
 * `ExternalApprovalError`. Does not consume it.
 */
export function verifyApproval(input: {
  token: string | undefined;
  secrets: readonly string[];
  owner: Owner;
  mailboxId: string;
  digest: string;
  externalRecipients: readonly string[];
  nowSeconds?: number;
}): ApprovalPayload {
  if (!input.token) {
    throw new ExternalApprovalError('external_approval_required', 'Mail to an outside recipient needs external_approval');
  }
  const invalid = (reason: string, recipients: readonly string[] = []) =>
    new ExternalApprovalError('external_approval_invalid', `external_approval ${reason}`, recipients);
  const [body = '', signature = '', extra] = input.token.split('.');
  if (!body || !signature || extra !== undefined || input.secrets.length === 0) throw invalid('is not a valid signed approval');
  const supplied = Buffer.from(signature, 'base64url');
  const signed = input.secrets.some((secret) => {
    const expected = createHmac('sha256', secret).update(body).digest();
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
  if (!signed) throw invalid('is not a valid signed approval');
  let payload: ApprovalPayload;
  try {
    payload = payloadSchema.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
  } catch {
    throw invalid('is not a valid signed approval');
  }
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  if (payload.exp + CLOCK_SKEW_SECONDS < now) throw invalid('has expired');
  if (payload.exp > now + APPROVAL_MAX_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS) throw invalid('lives longer than 15 minutes');
  if (
    payload.tenant_id !== input.owner.tenantId ||
    payload.organization_id !== input.owner.organizationId ||
    payload.mailbox_id !== input.mailboxId
  ) {
    throw invalid('is for another mailbox');
  }
  if (payload.digest !== input.digest) throw invalid('is for another message (sender, recipients or content differ)');
  if (payload.kind === 'trusted_domain') {
    const trusted = new Set(payload.domains);
    const refused = input.externalRecipients.filter((recipient) => !trusted.has(recipient.slice(recipient.lastIndexOf('@') + 1)));
    if (refused.length > 0) throw invalid('does not cover every outside recipient', refused);
  }
  return payload;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
