import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

import type { Owner } from '../customer-domains/hostnames.js';

/**
 * How `messages/get` decides who sent an arrived message (`sender_verification`)
 * and which screening headers it shows. Everything here reads the message's
 * header fields in order, as the mail server's JMAP `headers` property gives
 * them: `[{name, value}]`, top first, values in raw form.
 */

export type MessageHeader = { name: string; value: string };

/** The JMAP `headers` property as a list, or empty when it is missing or malformed. */
export function headerList(value: unknown): MessageHeader[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { name, value: raw } = entry as Record<string, unknown>;
    return typeof name === 'string' && typeof raw === 'string' ? [{ name, value: raw }] : [];
  });
}

/** Every value of one header field, top first. */
function values(headers: readonly MessageHeader[], name: string): string[] {
  const wanted = name.toLowerCase();
  return headers.filter((header) => header.name.toLowerCase() === wanted).map((header) => header.value);
}

/** Unfolded, control characters as spaces, trimmed. */
function unfold(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/\r?\n[ \t]+/gu, ' ').replace(/[\u0000-\u001f\u007f]/gu, ' ').trim();
}

/** Comments removed, nested ones too: `from a (b (c)) by d` gives `from a   by d`. */
function withoutComments(value: string): string {
  let previous: string;
  let current = value;
  do {
    previous = current;
    current = current.replace(/\([^()]*\)/gu, ' ');
  } while (current !== previous);
  return current;
}

// --- dmarc_aligned -----------------------------------------------------------

/**
 * `with` protocols (RFC 3848) of an SMTP session that did not authenticate.
 * Anything else (ESMTPA, ESMTPSA, LMTPA, ...: a client that logged in, or no
 * protocol at all) is refused.
 */
const UNAUTHENTICATED_PROTOCOLS = new Set(['smtp', 'esmtp', 'esmtps']);

/**
 * Whether one raw `Received` value says this server (`by <hostname>`) took the
 * message in an unauthenticated SMTP session (`with SMTP|ESMTP|ESMTPS`).
 */
export function receivedUnauthenticatedBy(raw: string, hostname: string): boolean {
  // `from <x> by <y> with <z> id <n>; <date>`: keyword-value pairs, then the
  // date. Read as pairs, so a HELO name such as `with` is a value, never a keyword.
  const tokens = withoutComments(unfold(raw)).split(';')[0]!.toLowerCase().split(/\s+/u).filter(Boolean);
  const clauses = new Map<string, string>();
  for (let at = 0; at + 1 < tokens.length; at += 2) {
    if (!clauses.has(tokens[at]!)) clauses.set(tokens[at]!, tokens[at + 1]!);
  }
  const by = clauses.get('by');
  const protocol = clauses.get('with');
  return by === hostname.toLowerCase() && protocol !== undefined && UNAUTHENTICATED_PROTOCOLS.has(protocol);
}

/**
 * Whether one raw `Authentication-Results` value was written by `authservId`
 * (this server) and says `dmarc=pass` with `header.from` equal to `fromDomain`.
 */
export function dmarcPassFor(raw: string, authservId: string, fromDomain: string): boolean {
  // Unfold, and drop comments: `dmarc=pass (p=reject) header.from=x`.
  const unfolded = withoutComments(unfold(raw));
  const [server, ...results] = unfolded.split(';').map((part) => part.trim());
  // The authserv-id may carry a version: `mail.example 1`.
  if (!server || server.split(/\s+/u)[0]?.toLowerCase() !== authservId.toLowerCase()) return false;
  return results.some((result) => {
    const words = result.toLowerCase().split(/\s+/u);
    return words[0] === 'dmarc=pass' && words.includes(`header.from=${fromDomain.toLowerCase()}`);
  });
}

/**
 * `dmarc_aligned` needs both, each the FIRST of its name in the message:
 *
 * - the first `Received` is this server's own for this hop (`by <hostname>`),
 *   from an unauthenticated SMTP session. A client that logged in to submit
 *   (a Cast agent mailbox has submission credentials) gets `ESMTPA`/`ESMTPSA`
 *   and is refused here, because the mail server adds no
 *   `Authentication-Results` of its own to submitted mail, so the first one
 *   would be the client's.
 * - the first `Authentication-Results` names this server and says
 *   `dmarc=pass` for the From domain.
 *
 * This relies on the mail server prepending its own `Authentication-Results`
 * to every message of an unauthenticated SMTP session: a sender can add more
 * of them, but only below the server's.
 */
export function dmarcAligned(headers: readonly MessageHeader[], hostname: string, fromDomain: string): boolean {
  const [received] = values(headers, 'received');
  const [results] = values(headers, 'authentication-results');
  return received !== undefined && results !== undefined &&
    receivedUnauthenticatedBy(received, hostname) && dmarcPassFor(results, hostname, fromDomain);
}

// --- organization ------------------------------------------------------------

/**
 * The gateway marks every organization-mailbox message it submits whose
 * recipients are all in the sender's own organization:
 *
 *   X-Visca-Sender: v1; t=<tenant>; o=<organization>; m=<mailbox>; s=<hex>
 *
 * `s` is HMAC-SHA256 over `v1|<tenant>|<organization>|<mailbox>|<Message-ID>`
 * (the Message-ID without angle brackets), keyed with `senderMarkKey`. Products
 * send JSON, never raw headers, so only the gateway writes it; an SMTP
 * submitter can write the header but cannot compute `s`, and a mark copied
 * onto a message with another Message-ID does not verify.
 */
export const SENDER_MARK_HEADER = 'X-Visca-Sender';
const SENDER_MARK_INFO = 'visca-organization-sender-v1';

/**
 * HKDF-SHA256 of the mail server admin password, info `visca-organization-sender-v1`.
 * Every gateway replica already holds that password and no product ever sees
 * it, so no new secret has to be deployed; HKDF keeps the MAC key separate
 * from the password itself. Changing the password turns earlier marks into
 * `none`, the safe direction.
 */
export function senderMarkKey(adminPassword: string): Buffer {
  return Buffer.from(hkdfSync('sha256', adminPassword, '', SENDER_MARK_INFO, 32));
}

function bareMessageId(messageId: string): string {
  return messageId.trim().replace(/^<(.*)>$/u, '$1');
}

function markMac(key: Buffer, owner: Owner, mailboxId: string, messageId: string): string {
  return createHmac('sha256', key)
    .update(['v1', owner.tenantId, owner.organizationId, mailboxId, bareMessageId(messageId)].join('|'))
    .digest('hex');
}

/** The header value for one message. */
export function senderMark(key: Buffer, owner: Owner, mailboxId: string, messageId: string): string {
  return `v1; t=${owner.tenantId}; o=${owner.organizationId}; m=${mailboxId}; s=${markMac(key, owner, mailboxId, messageId)}`;
}

const MARK = /^v1; t=([a-z0-9]+); o=([a-z0-9]+); m=([a-z0-9]+); s=([0-9a-f]{64})$/u;

/**
 * Whether the message carries exactly one mark, it verifies for the message's
 * own Message-ID, and it names `owner` (the reading mailbox's organization).
 */
export function organizationMarked(
  key: Buffer,
  headers: readonly MessageHeader[],
  messageIds: unknown,
  owner: Owner,
): boolean {
  const marks = values(headers, SENDER_MARK_HEADER);
  if (marks.length !== 1) return false;
  if (!Array.isArray(messageIds) || messageIds.length !== 1 || typeof messageIds[0] !== 'string') return false;
  const match = MARK.exec(unfold(marks[0]!));
  if (!match) return false;
  const [, tenantId, organizationId, mailboxId, mac] = match as unknown as [string, string, string, string, string];
  if (tenantId !== owner.tenantId || organizationId !== owner.organizationId) return false;
  const expected = Buffer.from(markMac(key, { tenantId, organizationId }, mailboxId, messageIds[0]), 'hex');
  return timingSafeEqual(expected, Buffer.from(mac, 'hex'));
}

// --- screening headers -------------------------------------------------------

/** Headers a product screens automated mail and mail loops with; `in_reply_to` is answered on its own. */
export const SCREENING_HEADERS = [
  'auto-submitted', 'precedence', 'list-id', 'list-unsubscribe', 'x-auto-response-suppress',
] as const;
const MAX_SCREENING_HEADER_LENGTH = 256;

/** The first value of each screening header present: unfolded, trimmed, at most 256 characters. */
export function screeningHeaders(headers: readonly MessageHeader[]): Partial<Record<typeof SCREENING_HEADERS[number], string>> {
  const result: Partial<Record<typeof SCREENING_HEADERS[number], string>> = {};
  for (const name of SCREENING_HEADERS) {
    const [first] = values(headers, name);
    if (first !== undefined) result[name] = unfold(first).slice(0, MAX_SCREENING_HEADER_LENGTH);
  }
  return result;
}
