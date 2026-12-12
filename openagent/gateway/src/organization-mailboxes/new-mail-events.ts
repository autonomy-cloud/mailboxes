import { createHmac } from 'node:crypto';

import type { Owner } from '../customer-domains/hostnames.js';
import type { Product } from '../customer-domains/templates.js';

/**
 * New-mail notices for organization mailboxes.
 *
 * When the mail server reports a message delivered into an organization
 * mailbox, the gateway tells the product that holds the mailbox, at the URL the
 * product registered, signed with the product's own secret. The notice names
 * the owner, the mailbox and the message, nothing of its content: the product
 * reads the message back through `/v1/organization-mailboxes/messages/get`
 * with its product token, so a forged or replayed notice reveals nothing and
 * reaches only mail the product could already read.
 *
 * Signature: `X-Visca-Mail-Signature: sha256=<hex>`, HMAC-SHA256 with the
 * product's secret over `"<timestamp>.<body>"`, where `<timestamp>` is
 * `X-Visca-Mail-Timestamp` in Unix seconds. Receivers refuse a timestamp more
 * than five minutes away and dedupe on `event_id`.
 */

export const NEW_MAIL_EVENT = 'message.received';
export const TIMESTAMP_HEADER = 'X-Visca-Mail-Timestamp';
export const SIGNATURE_HEADER = 'X-Visca-Mail-Signature';
const NOTICE_TIMEOUT_MS = 10_000;

/** Where one product receives notices, and the secret(s) it verifies them with (the first signs). */
export type ProductMailEventEndpoint = { url: string; secrets: readonly string[] };
export type ProductMailEventEndpoints = Readonly<Partial<Record<Product, ProductMailEventEndpoint>>>;

export type NewMailNotice = {
  event: typeof NEW_MAIL_EVENT;
  /** Stable for one message in one mailbox: the mail server's account and message ids. */
  event_id: string;
  tenant_id: string;
  organization_id: string;
  mailbox_id: string;
  message_id: string;
};

/** The owner and mailbox id an organization mailbox's permanent address encodes, or undefined. */
export function organizationMailboxFromAddress(
  localPart: string,
  domainName: string,
  mailDomain: string,
): { owner: Owner; mailboxId: string } | undefined {
  const mailbox = /^mbx-([a-z0-9]{1,60})$/u.exec(localPart.toLowerCase());
  const suffix = `.${mailDomain.toLowerCase()}`;
  const domain = domainName.toLowerCase();
  if (!mailbox || !domain.endsWith(suffix)) return undefined;
  const label = /^org-([a-z0-9]+)-([a-z0-9]+)$/u.exec(domain.slice(0, -suffix.length));
  if (!label) return undefined;
  return {
    owner: { organizationId: label[1]!, tenantId: label[2]! },
    mailboxId: mailbox[1]!,
  };
}

/** `town=https://… cast=https://…`: each product's notice URL (http or https). */
export function parseProductEventUrls(value: string, environmentName: string): Partial<Record<Product, string>> {
  const urls: Partial<Record<Product, string>> = {};
  for (const entry of value.split(/\s+/u).filter(Boolean)) {
    const separator = entry.indexOf('=');
    const product = entry.slice(0, separator);
    const url = entry.slice(separator + 1);
    if (separator < 0 || (product !== 'town' && product !== 'cast' && product !== 'mail')) {
      throw new Error(`${environmentName} entries must be <town|cast|mail>=<url>`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${environmentName} has an invalid URL for ${product}`);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`${environmentName} URLs must be http or https`);
    }
    urls[product] = url;
  }
  return urls;
}

/** Endpoints for products with both a URL and a secret; a URL without a secret stops the gateway from starting. */
export function productEventEndpoints(
  urls: Partial<Record<Product, string>>,
  secrets: Partial<Record<Product, string[]>>,
): ProductMailEventEndpoints {
  const endpoints: Partial<Record<Product, ProductMailEventEndpoint>> = {};
  for (const [product, url] of Object.entries(urls) as [Product, string][]) {
    const productSecrets = secrets[product];
    if (!productSecrets || productSecrets.length === 0) {
      throw new Error(`ORGANIZATION_MAILBOX_EVENT_SECRETS has no secret for ${product}`);
    }
    endpoints[product] = { url, secrets: productSecrets };
  }
  return endpoints;
}

/** `sha256=<hex>` over `"<timestamp>.<body>"`. */
export function signNotice(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * The product refused the notice with a 4xx (other than 408 and 429): sending
 * it again would be refused again, for example with a wrong secret.
 */
export class NoticeRefusedError extends Error {
  constructor(readonly status: number) {
    super(`Organization mailbox new-mail notice was refused with HTTP ${status}`);
  }
}

/**
 * Deliver one notice. Throws `NoticeRefusedError` on a permanent refusal (a
 * 4xx but 408 and 429), and any other error on a transient failure (5xx, 408,
 * 429, a redirect, a timeout after 10 seconds or a network error), which the
 * mail server's redelivery retries.
 */
export async function deliverNewMailNotice(
  fetchImplementation: typeof fetch,
  endpoint: ProductMailEventEndpoint,
  notice: NewMailNotice,
  now: Date = new Date(),
): Promise<void> {
  const body = JSON.stringify(notice);
  const timestamp = Math.floor(now.getTime() / 1000);
  const response = await fetchImplementation(endpoint.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [TIMESTAMP_HEADER]: String(timestamp),
      [SIGNATURE_HEADER]: signNotice(endpoint.secrets[0]!, timestamp, body),
    },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(NOTICE_TIMEOUT_MS),
  });
  // Read and drop the body so the connection is reused.
  await response.arrayBuffer().catch(() => undefined);
  if (response.ok) return;
  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
    throw new NoticeRefusedError(response.status);
  }
  throw new Error(`Organization mailbox new-mail notice failed with HTTP ${response.status}`);
}
