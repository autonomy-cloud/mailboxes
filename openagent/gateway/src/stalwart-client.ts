import type { GatewayConfig, RecipientScope } from './config.js';
import type { Owner } from './customer-domains/hostnames.js';
import { organizationTenantName } from './customer-domains/store.js';
import type { Product } from './customer-domains/templates.js';
import {
  AliasTakenError,
  decodeMailboxMarker,
  encodeMailboxMarker,
  MailboxDestroyedError,
  MailboxNotFoundError,
  MailboxOwnedElsewhereError,
  PermanentAddressError,
  RecipientLimitError,
  RecipientOutsideScopeError,
  SenderNotAllowedError,
  type MailboxMarker,
} from './organization-mailboxes/marker.js';
import {
  deliverNewMailNotice,
  NEW_MAIL_EVENT,
  NoticeRefusedError,
  organizationMailboxFromAddress,
} from './organization-mailboxes/new-mail-events.js';
import {
  dmarcAligned,
  headerList,
  organizationMarked,
  screeningHeaders,
  SENDER_MARK_HEADER,
  senderMark,
  senderMarkKey,
} from './organization-mailboxes/sender-verification.js';
import { createHash, randomUUID } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import {
  normalizedImmutableId,
  permanentMailboxAddress,
  workspaceDomain,
  type CastMailboxEnsureInput,
  type CastMailboxRetireInput,
  type CastMailboxSendInput,
  type CastCalendarEvent,
  type CastCalendarEventCreateInput,
  type CastCalendarEventDeleteInput,
  type CastCalendarEventUpdateInput,
} from './cast-mailbox-api.js';

const CORE_CAPABILITY = 'urn:ietf:params:jmap:core';
const STALWART_CAPABILITY = 'urn:stalwart:jmap';
const MAIL_CAPABILITY = 'urn:ietf:params:jmap:mail';
const SUBMISSION_CAPABILITY = 'urn:ietf:params:jmap:submission';
const CALENDAR_CAPABILITY = 'urn:ietf:params:jmap:calendars';
const MAX_INBOUND_MESSAGE_BYTES = 25 * 1024 * 1024;
const INBOUND_REPLAY_TTL_MS = 60 * 60 * 1_000;
const MAX_INBOUND_REPLAY_ENTRIES = 10_000;

type JmapMethodCall = [name: string, arguments: Record<string, unknown>, callId: string];
type JmapMethodResponse = [name: string, response: Record<string, unknown>, callId: string];

type JmapSession = {
  apiUrl: string;
  uploadUrl?: string;
  downloadUrl?: string;
  capabilities?: Record<string, unknown>;
  accounts: Record<string, {
    accountCapabilities?: Record<string, unknown>;
  }>;
  primaryAccounts?: Record<string, string>;
};

export type ProvisionedMailbox = {
  accountId: string;
  address: string;
  created: boolean;
};

export type ProvisionedCastMailbox = ProvisionedMailbox & {
  tenantId: string;
  domainId: string;
  domain: string;
  aliases: string[];
  tenantCreated: boolean;
  domainCreated: boolean;
  legacyCleanup: LegacyMailboxCleanupResult[];
};

export type LegacyMailboxCleanupResult = {
  baseDomain: string;
  domain: string;
  address: string;
  accountRemoved: boolean;
  domainRemoved: boolean;
};

export type RetiredCastMailbox = {
  accountId?: string;
  address: string;
  retired: boolean;
};

export type SentCastMailboxMessage = {
  accountId: string;
  emailId: string;
  submissionId: string;
  messageId: string;
  // How many recipients were outside this mail server (0 for internal mail).
  externalRecipientCount: number;
};

export type InboundMailTelemetryEvent = {
  sourceId: string;
  accountId: string;
  emailId: string;
  messageId?: string;
};

export type CustomerSenderCheck = (
  senderDomain: string,
  tenantName: string,
  tenantId: string,
) => Promise<boolean>;

/** An organization mailbox's own platform alias (the first enabled one), else its permanent address. */
function defaultSenderAddress(found: OrganizationMailboxRecord): string {
  const domain = splitAddress(found.address)[1];
  const alias = Object.values(asRecord(found.account.aliases))
    .map(asRecord)
    .find((entry) => entry.enabled === true && optionalId(entry.domainId) === found.domainId && typeof entry.name === 'string');
  return alias ? `${String(alias.name).toLowerCase()}@${domain}` : found.address;
}

/** An organization mailbox send: `from` and `messageId` may be left to the gateway. */
export type OrganizationMailboxSendContent = Omit<MailboxSendContent, 'from' | 'messageId'> & {
  from?: MailboxSendContent['from'] | undefined;
  messageId?: string | undefined;
};

/** The message part of a send request, without the owner's identifiers. */
export type MailboxSendContent = Omit<CastMailboxSendInput, 'workspaceId' | 'agentId' | 'permanentAddress'>;

/**
 * `notified`: an organization mailbox's product was told of the message.
 * `dead_lettered`: the product refused the notice for good (a 4xx); it is
 * logged and not sent again.
 */
export type InboundMailForwardResult = 'forwarded' | 'notified' | 'dead_lettered' | 'ignored' | 'duplicate';

export type MailServiceCapabilities = {
  mailboxProvisioning: boolean;
  inboundReceiving: boolean;
  outboundDelivery: boolean;
  calendarSync: boolean;
};

export type CastDkimRecord = {
  domain: string;
  selector: string;
  dnsName: string;
  txtValue: string;
  algorithm: 'rsa-sha256';
  dnsPublished: boolean;
};

export type ReadableDomainRecords = {
  product: Product;
  domain: string;
  records: Array<{ name: string; type: 'MX' | 'TXT'; value: string; priority?: number }>;
  /** False until the mail server has made the domain's DKIM key. */
  dkimReady: boolean;
};

/** The label is held by another organization. */
export class ReadableLabelTakenError extends Error {
  constructor() {
    super('This label is held by another organization');
  }
}

/** The label is not one DNS label this service hands out. */
export class InvalidReadableLabelError extends Error {}

/** The product has no readable agent mail domain here. */
export class ReadableDomainNotConfiguredError extends Error {
  constructor() {
    super('This product has no readable agent mail domain here');
  }
}

/** Labels kept for the mail host and its records, and lookalikes of them. */
const RESERVED_READABLE_LABELS = new Set([
  'mx', 'mail', 'smtp', 'imap', 'pop', 'www', 'bounce', 'feedback', 'postmaster', 'abuse',
  'admin', 'root', 'support', 'security', 'noreply', 'no-reply', 'visca', 'town', 'agents',
  'stage', 'release', 'api', 'id', 'auth', 'login',
]);

/** One lowercase DNS label: letters, digits and inner hyphens, at most 63, never `org-…`, `xn--…` or reserved. */
export function validReadableLabel(label: string): string {
  const value = label.trim().toLowerCase();
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value) ||
    value.startsWith('org-') ||
    value.slice(2, 4) === '--' ||
    RESERVED_READABLE_LABELS.has(value)
  ) {
    throw new InvalidReadableLabelError('A label is one DNS label of lowercase letters, digits and inner hyphens, not reserved');
  }
  return value;
}

export type ExternalMailRefusalCode =
  | 'external_delivery_disabled'
  | 'external_sender_not_allowed'
  | 'external_recipient_limit_exceeded'
  | 'external_recipient_not_allowed';

// A send that names a recipient outside this mail server and is refused whole,
// before anything is uploaded or queued. `recipients` lists the refused
// addresses for the caller; it is never logged.
export class ExternalMailRefusedError extends Error {
  readonly code: ExternalMailRefusalCode;
  readonly recipients: readonly string[];

  constructor(code: ExternalMailRefusalCode, message: string, recipients: readonly string[] = []) {
    super(message);
    this.name = 'ExternalMailRefusedError';
    this.code = code;
    this.recipients = recipients;
  }
}

export class ExternalMailDisabledError extends ExternalMailRefusedError {
  constructor() {
    super('external_delivery_disabled', 'External email sending is disabled. Only local recipients are allowed.');
    this.name = 'ExternalMailDisabledError';
  }
}

// The relay accepts at most this many recipients on one message.
export const MAX_EXTERNAL_MESSAGE_RECIPIENTS = 50;

export class MailboxAliasRefusedError extends Error {}

export type OrganizationMailboxEnsureInput = {
  owner: Owner;
  mailboxId: string;
  product: Product;
  displayName: string;
  aliases: string[];
  /** The mailbox's hourly send cap; kept from before when absent. */
  sendsPerHour?: number;
};

export class InvalidMailboxOwnerError extends Error {}

/** How an organization mailbox send is limited; see `sendOrganizationMailbox`. */
export type OrganizationSendOptions = {
  /** Whose mailboxes it may mail on this server; `organization` when absent. */
  recipientScope?: RecipientScope;
  maxRecipients?: number;
  /**
   * Whether this mailbox may mail outside this server at all (the product's
   * switch); `external_delivery_disabled` when false. The platform checks
   * (public delivery, sender domain, relay cap, allowlist) apply either way.
   */
  externalAllowed?: boolean;
  /**
   * Runs after every sender and recipient check, before anything is uploaded
   * or queued; `externalRecipients` are the distinct outside addresses.
   */
  beforeSubmit?: (marker: MailboxMarker, recipientCount: number, externalRecipients: readonly string[]) => Promise<void>;
};

/** One organization mailbox as a product names it. */
export type OrganizationMailboxRef = { owner: Owner; mailboxId: string; product: Product };

export type DestroyedOrganizationMailbox = { address: string; destroyed: boolean };

type OrganizationMailboxRecord = {
  tenantId: string;
  domainId: string;
  accountId: string;
  account: Record<string, unknown>;
  marker: MailboxMarker;
  address: string;
};

export type OrganizationMailMessageSummary = {
  id: string;
  mailbox_id: string;
  thread_id: string | null;
  direction: 'inbound' | 'outbound';
  /** `outside`: received over SMTP, not from an account on this server. Its `from` is not verified. */
  origin: 'internal' | 'outside';
  /** True for every `outside` message: products treat it as high risk (unverified sender, unscanned links). */
  unscreened: boolean;
  from: string | null;
  from_name: string | null;
  to: string[];
  cc: string[];
  subject: string;
  preview: string;
  received_at: string | null;
};

/**
 * Who the sender of an arrived message is known to be, decided by this server
 * (see `organization-mailboxes/sender-verification.ts`):
 * - `organization`: the message carries this gateway's own signed mark
 *   (`X-Visca-Sender`) for its Message-ID, naming the reading mailbox's
 *   tenant and organization: the gateway sent it from a mailbox of that
 *   organization.
 * - `dmarc_aligned`: the first `Received` is this server's, from an
 *   unauthenticated SMTP session, and the first `Authentication-Results` is
 *   this server's and says `dmarc=pass` for the `from` domain.
 * - `none`: anything else, and every outbound copy.
 */
export type SenderVerification = 'organization' | 'dmarc_aligned' | 'none';

export type OrganizationMailMessage = OrganizationMailMessageSummary & {
  sender_verification: SenderVerification;
  /**
   * Screening headers present on the message (lower-case names, first value,
   * unfolded, trimmed, at most 256 characters): `auto-submitted`,
   * `precedence`, `list-id`, `list-unsubscribe`, `x-auto-response-suppress`.
   */
  headers: Partial<Record<string, string>>;
  reply_to: string[];
  text: string;
  message_id: string | null;
  in_reply_to: string | null;
  references: string[];
};

export class MessageNotFoundError extends Error {
  constructor() {
    super('No such message in this mailbox');
  }
}

export class InvalidMessageCursorError extends Error {
  constructor() {
    super('The cursor does not name a message of this mailbox');
  }
}

/**
 * Trace headers the mail server prepends to every message it receives over
 * SMTP (and never to one it delivers from its own accounts). A sender can add
 * more of them but cannot remove the server's, so their absence proves the
 * message came from an account on this server.
 */
const TRACE_HEADER_PROPERTIES = ['header:Received:all', 'header:Return-Path:all', 'header:Authentication-Results:all'] as const;
const SUMMARY_PROPERTIES = [
  'id', 'threadId', 'mailboxIds', 'keywords', 'from', 'to', 'cc', 'subject', 'preview', 'receivedAt', ...TRACE_HEADER_PROPERTIES,
] as const;
// `headers`: every header field in order, for sender verification and screening.
const MESSAGE_PROPERTIES = [
  ...SUMMARY_PROPERTIES, 'headers', 'replyTo', 'messageId', 'inReplyTo', 'references', 'textBody', 'htmlBody', 'bodyValues',
] as const;
/** Larger bodies are cut; the API is for agents reading mail, not archiving it. */
const MAX_TEXT_BODY_BYTES = 1024 * 1024;
const OUTBOUND_ROLES = new Set(['drafts', 'sent']);

/**
 * Sent mail is the copy kept in Drafts or Sent of this account (this gateway
 * imports outbound mail as a draft and submits it); everything else arrived.
 */
function messageDirection(email: Record<string, unknown>, roles: Map<string, string>): 'inbound' | 'outbound' {
  if (asRecord(email.keywords).$draft === true) return 'outbound';
  return Object.keys(asRecord(email.mailboxIds)).some((id) => OUTBOUND_ROLES.has(roles.get(id) ?? ''))
    ? 'outbound'
    : 'inbound';
}

/**
 * `outside` for any arrived message that carries a trace header (or whose
 * trace headers could not be read): it came over SMTP, from outside this
 * server or from a client the gateway does not control, and is unscreened.
 * `internal` only for mail without them: delivered from one of this server's
 * accounts, or this mailbox's own sent copy.
 */
function messageOrigin(email: Record<string, unknown>): 'internal' | 'outside' {
  // Decided by the headers alone, whatever folder or keyword the message has.
  return TRACE_HEADER_PROPERTIES.every((property) => Array.isArray(email[property]) && (email[property] as unknown[]).length === 0)
    ? 'internal'
    : 'outside';
}

function messageSummary(email: Record<string, unknown>, mailboxId: string, roles: Map<string, string>): OrganizationMailMessageSummary {
  const from = Array.isArray(email.from) ? email.from.filter(isRecord)[0] : undefined;
  const direction = messageDirection(email, roles);
  const origin = messageOrigin(email);
  return {
    id: String(email.id),
    mailbox_id: mailboxId,
    thread_id: typeof email.threadId === 'string' ? email.threadId : null,
    direction,
    origin,
    unscreened: origin === 'outside',
    from: typeof from?.email === 'string' ? from.email.toLowerCase() : null,
    from_name: typeof from?.name === 'string' && from.name ? from.name : null,
    to: addressList(email.to),
    cc: addressList(email.cc),
    subject: typeof email.subject === 'string' ? email.subject : '',
    preview: typeof email.preview === 'string' ? email.preview : '',
    received_at: typeof email.receivedAt === 'string' ? email.receivedAt : null,
  };
}

function addressList(value: unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .filter(isRecord)
    .map((address) => address.email)
    .filter((email): email is string => typeof email === 'string')
    .map((email) => email.toLowerCase());
}

/** JMAP gives message ids without brackets; the header form is what a reply sends back. */
function angleAddress(value: string | null): string | null {
  return value === null ? null : `<${value}>`;
}

function firstString(value: unknown): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' ? first : null;
}

/** The text parts in order; an HTML-only message is reduced to its text. */
function messageText(email: Record<string, unknown>): string {
  const values = asRecord(email.bodyValues);
  const parts = (Array.isArray(email.textBody) ? email.textBody : []).filter(isRecord);
  return parts.map((part) => {
    const value = asRecord(values[String(part.partId)]).value;
    if (typeof value !== 'string') return '';
    return part.type === 'text/html' ? htmlToText(value) : value;
  }).filter(Boolean).join('\n\n');
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/giu, '')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/giu, '\n')
    .replace(/<[^>]+>/gu, '')
    .replace(/&nbsp;/gu, ' ')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&amp;/gu, '&')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

export function encodeMessageCursor(id: string): string {
  return Buffer.from(`m:${id}`, 'utf8').toString('base64url');
}

function decodeMessageCursor(cursor: string): string {
  const decoded = /^[A-Za-z0-9_-]{1,400}$/u.test(cursor) ? Buffer.from(cursor, 'base64url').toString('utf8') : '';
  if (!/^m:[A-Za-z0-9_-]{1,255}$/u.test(decoded)) throw new InvalidMessageCursorError();
  return decoded.slice(2);
}

/** Zero quotas: the account holds nothing, receives nothing and sends nothing. */
const TOMBSTONE_QUOTAS = {
  maxDiskQuota: 1,
  maxEmails: 0,
  maxEmailSubmissions: 0,
  maxCalendarEvents: 0,
  maxContactCards: 0,
  maxFiles: 0,
};

/**
 * Platform mail domain of one owner: `org-<organization>-<tenant>.<mail domain>`.
 * Both ids must already be lowercase letters and digits, so the label is
 * unambiguous and the same organization id in two tenants never shares it.
 */
export function organizationMailDomain(owner: Owner, mailDomain: string): string {
  for (const [name, value] of [['tenant_id', owner.tenantId], ['organization_id', owner.organizationId]] as const) {
    if (!/^[a-z0-9]+$/u.test(value)) {
      throw new InvalidMailboxOwnerError(`${name} must be lowercase letters and digits for mailbox addresses`);
    }
  }
  const label = `org-${owner.organizationId}-${owner.tenantId}`;
  if (label.length > 63) throw new InvalidMailboxOwnerError('tenant_id and organization_id are too long for a mail domain');
  return `${label}.${mailDomain.toLowerCase()}`;
}

export function organizationMailboxAddress(mailboxId: string, owner: Owner, mailDomain: string): string {
  const normalized = normalizedImmutableId(mailboxId, 'mailboxId');
  if (normalized.length > 60) throw new Error('mailboxId is too long for a mailbox local part');
  return `mbx-${normalized}@${organizationMailDomain(owner, mailDomain)}`;
}

export class StalwartClient {
  readonly #config: GatewayConfig;
  readonly #fetch: typeof fetch;
  readonly #resolveTxt: typeof resolveTxt;
  readonly #inboundReplayCache = new Map<string, number>();
  readonly #inboundInFlight = new Map<string, Promise<InboundMailForwardResult>>();
  #customerSenderCheck: CustomerSenderCheck | undefined;
  readonly #tenantIds = new Map<string, { id: string; expiresAt: number }>();
  /** Signs and verifies the gateway's own organization-sender mark; see `sender-verification.ts`. */
  readonly #senderMarkKey: Buffer;

  constructor(
    config: GatewayConfig,
    fetchImplementation: typeof fetch = fetch,
    resolveTxtImplementation: typeof resolveTxt = resolveTxt,
  ) {
    this.#config = config;
    this.#fetch = fetchImplementation;
    this.#resolveTxt = resolveTxtImplementation;
    this.#senderMarkKey = senderMarkKey(config.stalwartAdminPassword);
  }

  /** Installs the policy that admits customer agent domains as external senders. */
  setCustomerSenderCheck(check: CustomerSenderCheck): void {
    this.#customerSenderCheck = check;
  }

  /** One registry method call as the administrator, for the domain-use store. */
  async registryCall(method: string, arguments_: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = await this.#session();
    return this.#call(session.apiUrl, primaryAccountId(session), method, arguments_);
  }

  async isReady(): Promise<boolean> {
    try {
      const response = await this.#fetch(`${this.#config.stalwartBaseUrl}/healthz/ready`, {
        headers: { 'X-Forwarded-For': '127.0.0.1' },
        signal: AbortSignal.timeout(3_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async serviceCapabilities(): Promise<MailServiceCapabilities> {
    try {
      const session = await this.#session();
      const capabilities = asRecord(session.capabilities);
      const adminAccountId = primaryAccountId(session);
      const adminCapabilities = asRecord(
        session.accounts[adminAccountId]?.accountCapabilities,
      );
      // The registry extension is account-scoped. Fail closed unless the
      // administrator account selected for registry calls owns it; a grant on
      // an unrelated account must never advertise provisioning readiness.
      const hasRegistry = Object.hasOwn(adminCapabilities, STALWART_CAPABILITY);
      const hasMail = Object.hasOwn(capabilities, MAIL_CAPABILITY);
      const hasSubmission = Object.hasOwn(capabilities, SUBMISSION_CAPABILITY);
      const hasCalendar = Object.hasOwn(capabilities, CALENDAR_CAPABILITY);
      const signing = this.#config.mailPublicDeliveryConfigured && hasSubmission
        ? await this.#castDkimRecord(session)
        : undefined;
      return {
        mailboxProvisioning: hasRegistry,
        inboundReceiving: hasMail && Boolean(session.downloadUrl),
        outboundDelivery: hasMail && hasSubmission && Boolean(session.uploadUrl) &&
          signing?.dnsPublished === true,
        calendarSync: hasCalendar,
      };
    } catch {
      return unavailableMailServiceCapabilities();
    }
  }

  async castDkimRecord(): Promise<CastDkimRecord | undefined> {
    return this.#castDkimRecord(await this.#session());
  }

  /** Called only after Cast authorizes the workspace's existing custom-domain binding. */
  async ensureCastMailDomain(input: { workspaceId: string; domain: string }): Promise<{
    domain: string;
    mxHost: string;
    records: Array<{ type: 'MX' | 'TXT'; key: string; value: string; priority?: number }>;
  }> {
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const tenant = await this.#ensureCastTenant(session.apiUrl, admin, input.workspaceId);
    const domain = await this.#ensureCastDomain(
      session.apiUrl,
      admin,
      input.domain,
      tenant.id,
      input.workspaceId,
    );
    let signatures = await this.#activeParentRsaSignatures(session.apiUrl, admin, domain.id);
    if (signatures.length === 0) {
      const response = await this.#call(session.apiUrl, admin, 'x:Domain/set', {
        update: { [domain.id]: { dkimManagement: { '@type': 'Automatic' } } },
      });
      assertNoSetFailures(response, 'Custom-domain DKIM setup');
      signatures = await this.#activeParentRsaSignatures(session.apiUrl, admin, domain.id);
    }
    // DKIM generation is an asynchronous Stalwart task. Return the other records
    // while pending; Cast keeps mailbox readiness off until a public key exists.
    if (signatures.length > 0) {
      const freeze = await this.#call(session.apiUrl, admin, 'x:Domain/set', {
        update: { [domain.id]: { dkimManagement: { '@type': 'Manual' } } },
      });
      assertNoSetFailures(freeze, 'Stable custom-domain DKIM management');
      await this.#reloadSettings(session.apiUrl, admin);
    }
    const records: Array<{
      type: 'MX' | 'TXT';
      key: string;
      value: string;
      priority?: number;
    }> = [
      { type: 'MX', key: input.domain, value: this.#config.stalwartMailHost, priority: 10 },
      { type: 'TXT', key: `_dmarc.${input.domain}`, value: 'v=DMARC1; p=quarantine' },
      ...signatures.map((signature) => ({
        type: 'TXT' as const,
        key: `${requiredString(signature.selector, 'DKIM selector')}._domainkey.${input.domain}`,
        value: `v=DKIM1; k=rsa; h=sha256; p=${requiredString(signature.publicKey, 'DKIM public key')}`,
      })),
    ];
    return { domain: input.domain, mxHost: this.#config.stalwartMailHost, records };
  }

  async ensureCastMailConfiguration(): Promise<void> {
    const session = await this.#session();
    const adminAccountId = primaryAccountId(session);
    const platformId = await this.#ensureSigningBase(session.apiUrl, adminAccountId, this.#config.mailDomain);
    const readableBases = this.#readableAgentMailBases();
    const readableIds = new Map<string, string>();
    for (const base of readableBases) {
      readableIds.set(base, await this.#ensureSigningBase(session.apiUrl, adminAccountId, base));
    }

    // Mail from a platform subdomain (an organization's `org-…` or readable
    // `<label>.` domain) is signed with its parent's key, never its own.
    const legacyBases = ['agents.openagent.md', 'agents.stage.openagent.md', 'agents.visca.ai'];
    const bases = [...new Set([this.#config.mailDomain, ...legacyBases, ...readableBases])];
    const underBase = (base: string) => `sender_domain == '${base}' || ends_with(sender_domain, '.${base}')`;
    const senderAuth = await this.#call(session.apiUrl, adminAccountId, 'x:SenderAuth/set', {
      update: {
        singleton: {
          dkimSignDomain: {
            match: {
              '0': {
                if: `is_local_domain(sender_domain) && !is_empty(authenticated_as) && !(${bases.map(underBase).join(' || ')})`,
                then: 'sender_domain',
              },
              ...Object.fromEntries(
                bases
                  .filter((base) => base !== this.#config.mailDomain)
                  .map((base, index) => [String(index + 1), { if: underBase(base), then: `'${base}'` }]),
              ),
            },
            else: `'${this.#config.mailDomain}'`,
          },
          dkimStrict: true,
        },
      },
    });
    assertNoSetFailures(senderAuth, 'Parent-domain sender authentication configuration');

    await this.#freezeParentSigner(session.apiUrl, adminAccountId, this.#config.mailDomain, platformId);
    for (const [base, id] of readableIds) {
      await this.#freezeParentSigner(session.apiUrl, adminAccountId, base, id);
    }
    await this.#reloadSettings(session.apiUrl, adminAccountId);
    await this.#invalidateCaches(session.apiUrl, adminAccountId);
  }

  /** The readable agent mail domains of every product (`agents.town.visca.ai`). */
  #readableAgentMailBases(): string[] {
    return [...new Set(Object.values(this.#config.customerDomains.organizationMailboxes?.readableDomains ?? {}))];
  }

  /** A parent signing domain, made with automatic DKIM when it does not exist yet. */
  async #ensureSigningBase(apiUrl: string, adminAccountId: string, name: string): Promise<string> {
    let domainId = await this.#findDomain(apiUrl, adminAccountId, name);
    if (!domainId) {
      const created = await this.#call(apiUrl, adminAccountId, 'x:Domain/set', {
        create: { platform: { name, isEnabled: true,
          certificateManagement: { '@type': 'Manual' }, dnsManagement: { '@type': 'Manual' },
          dkimManagement: { '@type': 'Automatic' } } },
      });
      domainId = optionalId(asRecord(asRecord(created.created).platform).id)
        ?? await this.#findDomain(apiUrl, adminAccountId, name);
      if (!domainId) throw new Error(`Mail domain ${name} provisioning is pending`);
    }
    return domainId;
  }

  /**
   * Exactly one active RSA signer for `name`, under the stable selector, with
   * automatic DKIM turned off so the published key never rotates by itself.
   */
  async #freezeParentSigner(apiUrl: string, adminAccountId: string, name: string, domainId: string): Promise<void> {
    const activeRsaSignatures = await this.#activeParentRsaSignatures(apiUrl, adminAccountId, domainId);
    if (activeRsaSignatures.length === 0) {
      const prepare = await this.#call(apiUrl, adminAccountId, 'x:Domain/set', {
        update: { [domainId]: { dkimManagement: { '@type': 'Automatic' } } },
      });
      assertNoSetFailures(prepare, `DKIM setup for ${name}`);
      throw new Error(`DKIM generation for ${name} is pending`);
    }
    if (activeRsaSignatures.length !== 1) {
      throw new Error(`Expected exactly one active RSA signer for ${name}, found ${activeRsaSignatures.length}`);
    }
    const domain = await this.#registryObject(apiUrl, adminAccountId, 'Domain', domainId);
    if (asRecord(domain.dkimManagement)['@type'] === 'Automatic') {
      const manual = await this.#call(apiUrl, adminAccountId, 'x:Domain/set', {
        update: { [domainId]: { dkimManagement: { '@type': 'Manual' } } },
      });
      assertNoSetFailures(manual, `Stable DKIM freeze for ${name}`);
    }
    const signature = activeRsaSignatures[0];
    if (!signature) throw new Error(`Active RSA signer for ${name} disappeared during configuration`);
    if (signature.selector !== this.#config.castDkimSelector) {
      const signatureId = requiredString(signature.id, 'Active RSA signer id');
      const renamed = await this.#call(apiUrl, adminAccountId, 'x:DkimSignature/set', {
        update: { [signatureId]: { selector: this.#config.castDkimSelector } },
      });
      assertNoSetFailures(renamed, `Stable DKIM selector for ${name}`);
    }
  }

  /**
   * The DNS records a product's readable agent mail domain needs: a wildcard
   * and apex MX to the mail host, receive-only SPF and DMARC until outside
   * mail is on, and the DKIM key its organizations' labels are signed with.
   */
  async readableAgentMailRecords(): Promise<ReadableDomainRecords[]> {
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const out: ReadableDomainRecords[] = [];
    for (const [product, base] of Object.entries(this.#config.customerDomains.organizationMailboxes?.readableDomains ?? {})) {
      const domainId = await this.#findDomain(session.apiUrl, admin, base);
      const signature = domainId ? await this.#castDkimSignature(session.apiUrl, admin, domainId) : undefined;
      const mx = { type: 'MX' as const, priority: 10, value: this.#config.stalwartMailHost };
      out.push({
        product: product as Product,
        domain: base,
        records: [
          { name: base, ...mx },
          { name: `*.${base}`, ...mx },
          { name: base, type: 'TXT', value: 'v=spf1 -all' },
          { name: `*.${base}`, type: 'TXT', value: 'v=spf1 -all' },
          { name: `_dmarc.${base}`, type: 'TXT', value: 'v=DMARC1; p=reject' },
          ...(typeof signature?.publicKey === 'string'
            ? [{ name: `${this.#config.castDkimSelector}._domainkey.${base}`, type: 'TXT' as const,
                value: `v=DKIM1; k=rsa; h=sha256; p=${signature.publicKey}` }]
            : []),
        ],
        dkimReady: typeof signature?.publicKey === 'string',
      });
    }
    return out;
  }

  /**
   * Hold `<label>.<readable domain>` for the organization: the readable
   * subdomain its mailboxes get addresses on (`ada@acme.agents.town.visca.ai`).
   * The mail server's domain registry is the record: a label another
   * organization holds is `ReadableLabelTakenError`; the same organization
   * gets its own label back. Only a product holding a mailbox of the
   * organization may claim one, and only on its own readable domain.
   */
  async claimReadableLabel(input: { owner: Owner; product: Product; label: string }): Promise<{ domain: string; created: boolean }> {
    const base = this.#config.customerDomains.organizationMailboxes?.readableDomains?.[input.product];
    if (!base) throw new ReadableDomainNotConfiguredError();
    const label = validReadableLabel(input.label);
    await this.assertOrganizationHeldBy(input.owner, input.product);
    const domain = `${label}.${base}`;
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const tenant = await this.#ensureNamedTenant(session.apiUrl, admin, organizationTenantName(input.owner));
    const existing = await this.#findDomain(session.apiUrl, admin, domain);
    if (existing) {
      const held = await this.#registryObject(session.apiUrl, admin, 'Domain', existing);
      if (optionalId(held.memberTenantId) !== tenant.id) throw new ReadableLabelTakenError();
      return { domain, created: false };
    }
    try {
      const made = await this.#ensureCastDomain(
        session.apiUrl, admin, domain, tenant.id, input.owner.organizationId,
        `Readable ${input.product} agent mail of Visca organization ${input.owner.organizationId} in tenant ${input.owner.tenantId}`,
      );
      await this.#invalidateCaches(session.apiUrl, admin);
      return { domain, created: made.created };
    } catch (error) {
      // Another organization made it between the lookup and the create.
      const raced = await this.#findDomain(session.apiUrl, admin, domain);
      if (raced) {
        const held = await this.#registryObject(session.apiUrl, admin, 'Domain', raced);
        if (optionalId(held.memberTenantId) !== tenant.id) throw new ReadableLabelTakenError();
        return { domain, created: false };
      }
      throw error;
    }
  }

  /** Whether `domain` is exactly one label under `product`'s readable agent mail domain. */
  isReadableLabelDomain(domain: string, product: Product): boolean {
    const base = this.#config.customerDomains.organizationMailboxes?.readableDomains?.[product];
    if (!base || !domain.endsWith(`.${base}`)) return false;
    return /^[a-z0-9-]+$/u.test(domain.slice(0, -base.length - 1));
  }

  async bootstrapIfNeeded(): Promise<boolean> {
    const session = await this.#session();
    const adminAccountId = primaryAccountId(session);
    const response = await this.#call(session.apiUrl, adminAccountId, 'x:Bootstrap/get', {});
    const bootstrap = Array.isArray(response.list) ? response.list[0] : undefined;
    if (!isRecord(bootstrap)) {
      return false;
    }

    const update = {
      serverHostname: this.#config.stalwartServerHostname,
      defaultDomain: this.#config.mailDomain,
      requestTlsCertificate: this.#config.stalwartRequestTlsCertificate,
      generateDkimKeys: true,
      dataStore: bootstrap.dataStore,
      blobStore: bootstrap.blobStore,
      searchStore: bootstrap.searchStore,
      inMemoryStore: bootstrap.inMemoryStore,
      directory: { '@type': 'Internal' },
      tracer: bootstrap.tracer,
      dnsServer: bootstrap.dnsServer,
    };
    const setResponse = await this.#call(session.apiUrl, adminAccountId, 'x:Bootstrap/set', {
      update: { singleton: update },
    });
    const notUpdated = asRecord(setResponse.notUpdated);
    if (Object.keys(notUpdated).length > 0) {
      throw new Error(`Stalwart bootstrap failed: ${JSON.stringify(notUpdated)}`);
    }
    return true;
  }

  async ensureCastMailbox(input: CastMailboxEnsureInput): Promise<ProvisionedCastMailbox> {
    // Cast owns immutable identity. A default-domain change must not move an account.
    const address = validatedPermanentAddress(
      input.permanentAddress,
      input.agentId,
      input.workspaceId,
    );

    const domain = splitAddress(address)[1];
    const aliases = normalizeWorkspaceAliases(input.aliases, address);
    const [localPart] = splitAddress(address);
    const session = await this.#session();
    const adminAccountId = primaryAccountId(session);
    const tenant = await this.#ensureCastTenant(session.apiUrl, adminAccountId, input.workspaceId);
    const workspaceMailDomain = await this.#ensureCastDomain(
      session.apiUrl,
      adminAccountId,
      domain,
      tenant.id,
      input.workspaceId,
    );
    const aliasDomains = new Map<string, string>([[domain, workspaceMailDomain.id]]);
    for (const alias of aliases) {
      const aliasDomain = splitAddress(alias)[1];
      if (!aliasDomains.has(aliasDomain)) {
        const registered = await this.#ensureCastDomain(
          session.apiUrl,
          adminAccountId,
          aliasDomain,
          tenant.id,
          input.workspaceId,
        );
        aliasDomains.set(aliasDomain, registered.id);
      }
    }
    const mailbox = await this.#ensureCastAccount(
      session.apiUrl,
      adminAccountId,
      localPart,
      workspaceMailDomain.id,
      tenant.id,
      input.displayName,
      aliases,
      address,
      aliasDomains,
    );
    const legacyCleanup: LegacyMailboxCleanupResult[] = [];
    for (const legacyBaseDomain of this.#config.legacyAgentMailDomains.filter(
      (base) => ![address, ...aliases].some((alias) => splitAddress(alias)[1].endsWith(`.${base}`)),
    )) {
      legacyCleanup.push(
        await this.#removeLegacyCastMailbox({
          apiUrl: session.apiUrl,
          adminAccountId,
          tenantId: tenant.id,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          legacyBaseDomain,
        }),
      );
    }
    await this.#invalidateCaches(session.apiUrl, adminAccountId);
    return {
      accountId: mailbox.id,
      address,
      aliases,
      created: mailbox.created,
      tenantId: tenant.id,
      domainId: workspaceMailDomain.id,
      domain,
      tenantCreated: tenant.created,
      domainCreated: workspaceMailDomain.created,
      legacyCleanup,
    };
  }

  async retireCastMailbox(input: CastMailboxRetireInput): Promise<RetiredCastMailbox> {
    // Cast owns immutable identity. A default-domain change must not move an account.
    const address = validatedPermanentAddress(
      input.permanentAddress,
      input.agentId,
      input.workspaceId,
    );
    return this.#retireMailbox(castTenantName(input.workspaceId), address, `Retired Cast agent ${input.agentId}`);
  }

  async #retireMailbox(tenantName: string, address: string, description: string): Promise<RetiredCastMailbox> {
    const session = await this.#session();
    const adminAccountId = primaryAccountId(session);
    const tenantId = await this.#findTenant(
      session.apiUrl,
      adminAccountId,
      tenantName,
    );
    if (!tenantId) return { address, retired: false };

    const domain = splitAddress(address)[1];
    const domainId = await this.#findDomain(session.apiUrl, adminAccountId, domain);
    if (!domainId) return { address, retired: false };
    await this.#assertObjectTenant(session.apiUrl, adminAccountId, 'Domain', domainId, tenantId);

    const [localPart] = splitAddress(address);
    const accountId = await this.#findAccount(session.apiUrl, adminAccountId, localPart, domainId);
    if (!accountId) return { address, retired: false };
    const account = await this.#registryObject(
      session.apiUrl,
      adminAccountId,
      'Account',
      accountId,
    );
    assertMemberTenant(account, tenantId, 'account');
    await this.#retireAccount(session.apiUrl, adminAccountId, accountId, account, description);
    return { accountId, address, retired: true };
  }

  async #retireAccount(
    apiUrl: string,
    admin: string,
    accountId: string,
    account: Record<string, unknown>,
    description: string,
  ): Promise<void> {
    const response = await this.#call(apiUrl, admin, 'x:Account/set', {
      update: {
        [accountId]: {
          aliases: disableAliases(account.aliases),
          description,
          quotas: {
            maxDiskQuota: 1,
            maxEmails: 0,
            maxEmailSubmissions: 0,
            maxCalendarEvents: 0,
            maxContactCards: 0,
            maxFiles: 0,
          },
        },
      },
    });
    assertNoSetFailures(response, 'Stalwart account retirement');
    await this.#invalidateCaches(apiUrl, admin);
  }

  /**
   * Organization-owned agent mailbox for any product. The permanent address is
   * `mbx-<mailbox>@org-<organization>-<tenant>.<platform mail domain>` and never
   * moves; aliases may use the organization's platform domain or a customer
   * agent domain the organization owns here and that `aliasDomainActive`
   * admits. Unlike the Cast path, this never creates a customer domain.
   *
   * The mailbox is bound to the product that first ensures it (see
   * `organization-mailboxes/marker.ts`); another product gets
   * `MailboxOwnedElsewhereError`, and a destroyed one `MailboxDestroyedError`.
   * Ensuring a retired mailbox again brings it back.
   */
  async ensureOrganizationMailbox(
    input: OrganizationMailboxEnsureInput,
    aliasDomainActive: (domain: string) => Promise<boolean>,
  ): Promise<ProvisionedMailbox & { aliases: string[]; tenantId: string; created: boolean; sendsPerHour?: number }> {
    const address = organizationMailboxAddress(input.mailboxId, input.owner, this.#config.mailDomain);
    const [localPart, platformDomain] = splitAddress(address);
    const aliases = normalizeWorkspaceAliases(input.aliases, address);
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const tenant = await this.#ensureNamedTenant(session.apiUrl, admin, organizationTenantName(input.owner));
    const platform = await this.#ensureCastDomain(
      session.apiUrl,
      admin,
      platformDomain,
      tenant.id,
      input.owner.organizationId,
      `Visca organization ${input.owner.organizationId} in tenant ${input.owner.tenantId}`,
    );
    // Ownership first: nothing is written for a mailbox this product does not hold.
    const existingId = await this.#findAccount(session.apiUrl, admin, localPart, platform.id);
    let existingMarker: MailboxMarker | undefined;
    if (existingId) {
      const existing = await this.#registryObject(session.apiUrl, admin, 'Account', existingId);
      assertMemberTenant(existing, tenant.id, 'account');
      existingMarker = decodeMailboxMarker(existing.description);
      if (!existingMarker || existingMarker.product !== input.product) throw new MailboxOwnedElsewhereError();
      if (existingMarker.state === 'destroyed') throw new MailboxDestroyedError();
    }
    const aliasDomains = new Map<string, string>([[platformDomain, platform.id]]);
    for (const alias of aliases) {
      const aliasDomain = splitAddress(alias)[1];
      if (aliasDomains.has(aliasDomain)) continue;
      const domainId = await this.#findDomain(session.apiUrl, admin, aliasDomain);
      const owned = domainId
        ? asRecord(await this.#registryObject(session.apiUrl, admin, 'Domain', domainId))
        : undefined;
      if (
        !domainId || !owned ||
        optionalId(owned.memberTenantId) !== tenant.id ||
        owned.isEnabled === false ||
        !(await aliasDomainActive(aliasDomain))
      ) {
        throw new MailboxAliasRefusedError(`Alias domain ${aliasDomain} is not an active mail domain of this organization`);
      }
      aliasDomains.set(aliasDomain, domainId);
    }
    const sendsPerHour = input.sendsPerHour ?? existingMarker?.sendsPerHour;
    const mailbox = await this.#ensureCastAccount(
      session.apiUrl,
      admin,
      localPart,
      platform.id,
      tenant.id,
      encodeMailboxMarker({
        product: input.product,
        state: 'active',
        displayName: input.displayName,
        ...(sendsPerHour === undefined ? {} : { sendsPerHour }),
      }),
      aliases,
      address,
      aliasDomains,
    );
    await this.#invalidateCaches(session.apiUrl, admin);
    return {
      accountId: mailbox.id,
      address,
      aliases,
      created: mailbox.created,
      tenantId: tenant.id,
      ...(sendsPerHour === undefined ? {} : { sendsPerHour }),
    };
  }

  /** Keeps the mail, turns aliases off and refuses new mail. Missing or destroyed: `retired: false`. */
  async retireOrganizationMailbox(input: OrganizationMailboxRef): Promise<RetiredCastMailbox> {
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const found = await this.#organizationMailbox(session.apiUrl, admin, input);
    if (!found || found.marker.state === 'destroyed') return { address: found?.address ?? this.#organizationAddress(input), retired: false };
    await this.#retireAccount(session.apiUrl, admin, found.accountId, found.account, encodeMailboxMarker({
      ...found.marker,
      state: 'retired',
    }));
    return { accountId: found.accountId, address: found.address, retired: true };
  }

  /**
   * Deletes the account and all its mail, then leaves a tombstone: an empty
   * account at the same permanent address, with no aliases and zero quotas,
   * so the address is never given to another mailbox and refuses mail.
   * Aliases are freed. Repeating it succeeds; a mailbox that never existed
   * answers `destroyed: false` and leaves nothing behind.
   */
  async destroyOrganizationMailbox(input: OrganizationMailboxRef): Promise<DestroyedOrganizationMailbox> {
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const { address, tenantId, domainId, found } = await this.#locateOrganizationMailbox(session.apiUrl, admin, input);
    if (!tenantId || !domainId) return { address, destroyed: false };
    const [localPart] = splitAddress(address);
    if (found?.marker.state === 'destroyed') return { address, destroyed: true };
    // A mailbox that never existed leaves nothing behind: a placeholder would
    // hold the id for this product only and refuse it to every other one.
    if (!found) return { address, destroyed: false };
    const removed = await this.#call(session.apiUrl, admin, 'x:Account/set', { destroy: [found.accountId] });
    assertNoSetFailures(removed, 'Organization mailbox removal');
    const tombstone = await this.#call(session.apiUrl, admin, 'x:Account/set', {
      create: {
        tombstone: {
          '@type': 'User',
          name: localPart,
          domainId,
          memberTenantId: tenantId,
          credentials: {},
          encryptionAtRest: { '@type': 'Disabled' },
          permissions: { '@type': 'Inherit' },
          roles: { '@type': 'User' },
          aliases: {},
          quotas: TOMBSTONE_QUOTAS,
          locale: 'en_US',
          description: encodeMailboxMarker({
            product: input.product,
            state: 'destroyed',
            displayName: found.marker.displayName,
          }),
        },
      },
    });
    if (Object.keys(setFailures(tombstone)).length > 0) {
      // A concurrent destroy may have written it first.
      const raced = await this.#organizationMailbox(session.apiUrl, admin, input);
      if (raced?.marker.state !== 'destroyed') assertNoSetFailures(tombstone, 'Organization mailbox tombstone');
    }
    await this.#invalidateCaches(session.apiUrl, admin);
    return { address, destroyed: true };
  }

  /**
   * `beforeSubmit` runs once the mailbox is known to be the caller's and
   * active, before anything is uploaded or queued (the hourly limit).
   */
  async sendOrganizationMailbox(
    input: OrganizationMailboxSendContent & OrganizationMailboxRef,
    options: OrganizationSendOptions = {},
  ): Promise<SentCastMailboxMessage> {
    const { owner, mailboxId, product, from, messageId, ...content } = input;
    const session = await this.#session();
    const found = await this.#organizationMailbox(session.apiUrl, primaryAccountId(session), { owner, mailboxId, product });
    if (!found || found.marker.state !== 'active') throw new MailboxNotFoundError();
    const sender = from ?? {
      address: defaultSenderAddress(found),
      ...(found.marker.displayName ? { name: found.marker.displayName } : {}),
    };
    return this.#sendFromMailbox({
      tenantName: organizationTenantName(owner),
      canonicalAddress: found.address,
      owner: 'Organization',
      mailbox: 'organization mailbox',
    }, {
      ...content,
      from: sender,
      messageId: messageId ?? `<${randomUUID()}@${splitAddress(sender.address)[1]}>`,
    }, {
      localRecipientsInTenant: (options.recipientScope ?? 'organization') === 'organization',
      ...(options.maxRecipients === undefined ? {} : { maxRecipients: options.maxRecipients }),
      ...(options.externalAllowed === undefined ? {} : { externalAllowed: options.externalAllowed }),
      // Outside mail gets a Message-ID nobody could have chosen in advance:
      // bounce and complaint events are matched to the mailbox by it.
      gatewayMessageIdForExternal: true,
      organizationMark: { owner, mailboxId: normalizedImmutableId(mailboxId, 'mailboxId') },
      ...(options.beforeSubmit
        ? { beforeSubmit: (count: number, external: readonly string[]) => options.beforeSubmit!(found.marker, count, external) }
        : {}),
    });
  }

  /** Resolves when the mailbox is the caller's and not destroyed; `MailboxNotFoundError` otherwise. */
  async assertOrganizationMailbox(input: OrganizationMailboxRef): Promise<void> {
    const session = await this.#session();
    await this.#readableOrganizationMailbox(session.apiUrl, primaryAccountId(session), input);
  }

  /**
   * Resolves when `product` holds at least one mailbox (not destroyed) of the
   * organization; `MailboxNotFoundError` otherwise, so a product never acts on
   * or learns about an organization it has no mailbox in.
   */
  async assertOrganizationHeldBy(owner: Owner, product: Product): Promise<void> {
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const tenantId = await this.#cachedTenant(session.apiUrl, admin, organizationTenantName(owner));
    if (!tenantId) throw new MailboxNotFoundError();
    const domainId = await this.#findDomain(session.apiUrl, admin, organizationMailDomain(owner, this.#config.mailDomain));
    if (!domainId) throw new MailboxNotFoundError();
    await this.#assertObjectTenant(session.apiUrl, admin, 'Domain', domainId, tenantId);
    const response = await this.#call(session.apiUrl, admin, 'x:Account/query', { filter: { domainId }, limit: 1_000 });
    for (const accountId of stringIds(response.ids)) {
      const account = await this.#optionalRegistryObject(session.apiUrl, admin, 'Account', accountId);
      if (!account || optionalId(account.memberTenantId) !== tenantId) continue;
      const marker = decodeMailboxMarker(account.description);
      if (marker?.product === product && marker.state !== 'destroyed') return;
    }
    throw new MailboxNotFoundError();
  }

  /**
   * Takes one alias off the caller's mailbox (any state but destroyed). It
   * works whatever the alias domain's state: a removed agent domain stays as
   * a disabled tombstone of the organization and is still found by name. An
   * alias whose domain object is gone altogether is matched by its local
   * part among this account's aliases on domains that no longer exist.
   * `removed: false` when the mailbox does not hold the alias. The permanent
   * address is not an alias and is never removed (`PermanentAddressError`).
   */
  async removeOrganizationMailboxAlias(input: OrganizationMailboxRef & { alias: string }): Promise<{ address: string; alias: string; removed: boolean }> {
    const alias = input.alias.trim().toLowerCase();
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const found = await this.#readableOrganizationMailbox(session.apiUrl, admin, input);
    if (alias === found.address) throw new PermanentAddressError();
    const [name, domain] = splitAddress(alias);
    const domainId = await this.#findDomain(session.apiUrl, admin, domain);
    const entries = Object.values(asRecord(found.account.aliases)).map(asRecord);
    const keep: Record<string, unknown>[] = [];
    let removed = false;
    for (const entry of entries) {
      const entryName = typeof entry.name === 'string' ? entry.name.toLowerCase() : undefined;
      const entryDomainId = optionalId(entry.domainId);
      let matches = false;
      if (entryName === name && entryDomainId) {
        matches = domainId
          ? entryDomainId === domainId
          : !(await this.#optionalRegistryObject(session.apiUrl, admin, 'Domain', entryDomainId));
      }
      if (matches) removed = true;
      else keep.push(entry);
    }
    if (!removed) return { address: found.address, alias, removed: false };
    const response = await this.#call(session.apiUrl, admin, 'x:Account/set', {
      update: { [found.accountId]: { aliases: Object.fromEntries(keep.map((entry, index) => [String(index), entry])) } },
    });
    assertNoSetFailures(response, 'Organization mailbox alias removal');
    await this.#invalidateCaches(session.apiUrl, admin);
    return { address: found.address, alias, removed: true };
  }

  /** Sets the mailbox's own hourly send cap, kept on its marker. */
  async setOrganizationMailboxSendLimit(input: OrganizationMailboxRef & { sendsPerHour: number }): Promise<{ address: string; sendsPerHour: number }> {
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const found = await this.#organizationMailbox(session.apiUrl, admin, input);
    if (!found || found.marker.state === 'destroyed') throw new MailboxNotFoundError();
    const response = await this.#call(session.apiUrl, admin, 'x:Account/set', {
      update: { [found.accountId]: { description: encodeMailboxMarker({ ...found.marker, sendsPerHour: input.sendsPerHour }) } },
    });
    assertNoSetFailures(response, 'Organization mailbox send limit');
    return { address: found.address, sendsPerHour: input.sendsPerHour };
  }

  /**
   * One page of the mailbox's messages, newest first. The cursor names the
   * last message of the previous page, so mail that arrives meanwhile does
   * not shift the next page. Every message is from this one account: the
   * query runs in it and nowhere else.
   */
  async listOrganizationMailboxMessages(
    input: OrganizationMailboxRef & { cursor?: string; limit: number },
  ): Promise<{ messages: OrganizationMailMessageSummary[]; next_cursor: string | null }> {
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const found = await this.#readableOrganizationMailbox(session.apiUrl, admin, input);
    const anchor = input.cursor === undefined ? undefined : decodeMessageCursor(input.cursor);
    let query: Record<string, unknown>;
    try {
      query = await this.#standardCall(session.apiUrl, admin, found.accountId, 'Email/query', {
        sort: [{ property: 'receivedAt', isAscending: false }],
        collapseThreads: false,
        limit: input.limit + 1,
        ...(anchor ? { anchor, anchorOffset: 1 } : { position: 0 }),
      }, [MAIL_CAPABILITY]);
    } catch (error) {
      if (anchor && error instanceof Error && error.message.includes('anchorNotFound')) throw new InvalidMessageCursorError();
      throw error;
    }
    const ids = stringIds(query.ids);
    const pageIds = ids.slice(0, input.limit);
    if (pageIds.length === 0) return { messages: [], next_cursor: null };
    const roles = await this.#mailboxRoles(session.apiUrl, admin, found.accountId);
    const emails = await this.#emails(session.apiUrl, admin, found.accountId, pageIds, SUMMARY_PROPERTIES, false);
    const byId = new Map(emails.map((email) => [String(email.id), email]));
    const messages = pageIds
      .map((id) => byId.get(id))
      .filter((email): email is Record<string, unknown> => email !== undefined)
      .map((email) => messageSummary(email, input.mailboxId, roles));
    const last = pageIds.at(-1);
    return { messages, next_cursor: ids.length > input.limit && last ? encodeMessageCursor(last) : null };
  }

  /** One message with its plain-text body and threading headers. */
  async getOrganizationMailboxMessage(
    input: OrganizationMailboxRef & { messageId: string },
  ): Promise<OrganizationMailMessage> {
    const session = await this.#session();
    const admin = primaryAccountId(session);
    const found = await this.#readableOrganizationMailbox(session.apiUrl, admin, input);
    const [email] = await this.#emails(session.apiUrl, admin, found.accountId, [input.messageId], MESSAGE_PROPERTIES, true);
    if (!email) throw new MessageNotFoundError();
    const roles = await this.#mailboxRoles(session.apiUrl, admin, found.accountId);
    const summary = messageSummary(email, input.mailboxId, roles);
    const headers = headerList(email.headers);
    return {
      ...summary,
      sender_verification: this.#senderVerification(input.owner, summary, email, headers),
      headers: screeningHeaders(headers),
      reply_to: addressList(email.replyTo),
      text: messageText(email),
      message_id: angleAddress(firstString(email.messageId)),
      in_reply_to: angleAddress(firstString(email.inReplyTo)),
      references: (Array.isArray(email.references) ? email.references : [])
        .filter((value): value is string => typeof value === 'string')
        .map((value) => `<${value}>`),
    };
  }

  #senderVerification(
    owner: Owner,
    summary: OrganizationMailMessageSummary,
    email: Record<string, unknown>,
    headers: ReturnType<typeof headerList>,
  ): SenderVerification {
    if (summary.direction !== 'inbound') return 'none';
    if (organizationMarked(this.#senderMarkKey, headers, email.messageId, owner)) return 'organization';
    const from = summary.from;
    const at = from?.lastIndexOf('@') ?? -1;
    if (!from || at < 1 || at === from.length - 1) return 'none';
    return dmarcAligned(headers, this.#config.stalwartServerHostname, from.slice(at + 1)) ? 'dmarc_aligned' : 'none';
  }

  async #readableOrganizationMailbox(apiUrl: string, admin: string, input: OrganizationMailboxRef): Promise<OrganizationMailboxRecord> {
    const found = await this.#organizationMailbox(apiUrl, admin, input);
    // A retired mailbox keeps its mail and stays readable; a destroyed one has none.
    if (!found || found.marker.state === 'destroyed') throw new MailboxNotFoundError();
    return found;
  }

  async #mailboxRoles(apiUrl: string, admin: string, accountId: string): Promise<Map<string, string>> {
    const response = await this.#standardCall(apiUrl, admin, accountId, 'Mailbox/get', { properties: ['id', 'role'] }, [MAIL_CAPABILITY]);
    const roles = new Map<string, string>();
    for (const mailbox of (Array.isArray(response.list) ? response.list : []).filter(isRecord)) {
      if (typeof mailbox.id === 'string' && typeof mailbox.role === 'string') roles.set(mailbox.id, mailbox.role);
    }
    return roles;
  }

  async #emails(
    apiUrl: string,
    admin: string,
    accountId: string,
    ids: string[],
    properties: readonly string[],
    withBody: boolean,
  ): Promise<Record<string, unknown>[]> {
    const response = await this.#standardCall(apiUrl, admin, accountId, 'Email/get', {
      ids,
      properties,
      ...(withBody ? { fetchTextBodyValues: true, maxBodyValueBytes: MAX_TEXT_BODY_BYTES } : {}),
    }, [MAIL_CAPABILITY]);
    return (Array.isArray(response.list) ? response.list : []).filter(isRecord);
  }

  #organizationAddress(input: { owner: Owner; mailboxId: string }): string {
    return organizationMailboxAddress(input.mailboxId, input.owner, this.#config.mailDomain);
  }

  /**
   * The caller's own organization mailbox, in any state, or undefined when
   * its organization, domain or account does not exist. A mailbox of another
   * product, or an account this service did not mark, is `MailboxNotFoundError`:
   * a product never learns about mailboxes it does not hold.
   */
  async #organizationMailbox(
    apiUrl: string,
    admin: string,
    input: OrganizationMailboxRef,
  ): Promise<OrganizationMailboxRecord | undefined> {
    return (await this.#locateOrganizationMailbox(apiUrl, admin, input)).found;
  }

  async #locateOrganizationMailbox(
    apiUrl: string,
    admin: string,
    input: OrganizationMailboxRef,
  ): Promise<{ address: string; tenantId?: string; domainId?: string; found?: OrganizationMailboxRecord }> {
    const address = this.#organizationAddress(input);
    const [localPart, domain] = splitAddress(address);
    const tenantId = await this.#cachedTenant(apiUrl, admin, organizationTenantName(input.owner));
    if (!tenantId) return { address };
    const domainId = await this.#findDomain(apiUrl, admin, domain);
    if (!domainId) return { address, tenantId };
    await this.#assertObjectTenant(apiUrl, admin, 'Domain', domainId, tenantId);
    const accountId = await this.#findAccount(apiUrl, admin, localPart, domainId);
    if (!accountId) return { address, tenantId, domainId };
    const account = await this.#registryObject(apiUrl, admin, 'Account', accountId);
    assertMemberTenant(account, tenantId, 'account');
    const marker = decodeMailboxMarker(account.description);
    if (!marker || marker.product !== input.product) throw new MailboxNotFoundError();
    return { address, tenantId, domainId, found: { tenantId, domainId, accountId, account, marker, address } };
  }

  /**
   * Tenant lookups scan the whole tenant inventory, and organization mailbox
   * reads (polled by products) would repeat that scan on every call. A found
   * tenant's id never changes (this service never deletes tenants), so a hit
   * is kept for a minute; a miss is never kept.
   */
  async #cachedTenant(apiUrl: string, admin: string, name: string): Promise<string | undefined> {
    const now = Date.now();
    const cached = this.#tenantIds.get(name);
    if (cached && cached.expiresAt > now) return cached.id;
    const id = await this.#findTenant(apiUrl, admin, name);
    if (id) {
      if (this.#tenantIds.size > 10_000) this.#tenantIds.clear();
      this.#tenantIds.set(name, { id, expiresAt: now + 60_000 });
    }
    return id;
  }

  async sendCastMailbox(input: CastMailboxSendInput): Promise<SentCastMailboxMessage> {
    const canonicalAddress = input.permanentAddress
      ? validatedPermanentAddress(input.permanentAddress, input.agentId, input.workspaceId)
      : permanentMailboxAddress(input.agentId, input.workspaceId, this.#config.mailDomain);
    return this.#sendFromMailbox({
      tenantName: castTenantName(input.workspaceId),
      canonicalAddress,
      owner: 'Cast workspace',
      mailbox: 'Cast agent',
    }, input, { externalAllowed: this.#config.castMailboxExternalDelivery });
  }

  /**
   * Shared send path for every mailbox owner. The sender must be an enabled
   * address of this exact account, in this exact tenant; external recipients
   * pass the relay policy below before anything is uploaded or queued.
   */
  async #sendFromMailbox(
    scope: { tenantName: string; canonicalAddress: string; owner: string; mailbox: string },
    input: MailboxSendContent,
    checks: {
      /** Local recipients must be addresses of the sender's own tenant (organization). */
      localRecipientsInTenant?: boolean;
      maxRecipients?: number;
      /** Outside recipients are refused (`external_delivery_disabled`) when false. */
      externalAllowed?: boolean;
      /** With outside recipients, replace the caller's Message-ID with one the gateway makes. */
      gatewayMessageIdForExternal?: boolean;
      /** Runs after every sender and recipient check, before anything is uploaded or queued. */
      beforeSubmit?: (recipientCount: number, externalRecipients: readonly string[]) => Promise<void>;
      /**
       * Sign the message as sent by this organization mailbox (`X-Visca-Sender`)
       * when every recipient is an address of the sender's own tenant, so the
       * mark never reaches anyone who could replay it elsewhere.
       */
      organizationMark?: { owner: Owner; mailboxId: string };
    } = {},
  ): Promise<SentCastMailboxMessage> {
    const { canonicalAddress } = scope;
    const from = input.from.address.toLowerCase();
    const domain = splitAddress(canonicalAddress)[1];
    const session = await this.#session();
    const adminAccountId = primaryAccountId(session);
    const tenantId = await this.#findTenant(
      session.apiUrl,
      adminAccountId,
      scope.tenantName,
    );
    if (!tenantId) throw new Error(`${scope.owner} mailbox tenant is not provisioned`);
    const domainId = await this.#findDomain(session.apiUrl, adminAccountId, domain);
    if (!domainId) throw new Error(`${scope.owner} mail domain is not provisioned`);
    await this.#assertObjectTenant(session.apiUrl, adminAccountId, 'Domain', domainId, tenantId);
    const [localPart] = splitAddress(canonicalAddress);
    const accountId = await this.#findAccount(session.apiUrl, adminAccountId, localPart, domainId);
    if (!accountId) throw new Error(`${scope.mailbox} mailbox is not provisioned`);
    const account = await this.#registryObject(
      session.apiUrl,
      adminAccountId,
      'Account',
      accountId,
    );
    assertMemberTenant(account, tenantId, 'account');
    const aliasDomains = new Map<string, string>([[domainId, domain]]);
    for (const alias of Object.values(asRecord(account.aliases))) {
      const aliasDomainId = optionalId(asRecord(alias).domainId);
      if (aliasDomainId && !aliasDomains.has(aliasDomainId)) {
        const registered = await this.#registryObject(
          session.apiUrl,
          adminAccountId,
          'Domain',
          aliasDomainId,
        );
        assertMemberTenant(registered, tenantId, 'sender domain');
        aliasDomains.set(aliasDomainId, requiredString(registered.name, 'sender domain name'));
      }
    }
    const allowedSenders = accountAddresses(account, canonicalAddress, domain, aliasDomains);
    if (!allowedSenders.has(from)) {
      throw new SenderNotAllowedError();
    }

    // Decide every external envelope recipient before uploading or queueing mail.
    // A recipient is external when its domain is not registered in this mail server.
    const recipients = [
      ...new Set([...input.to, ...input.cc, ...input.bcc].map((email) => email.toLowerCase())),
    ];
    if (checks.maxRecipients !== undefined && recipients.length > checks.maxRecipients) {
      throw new RecipientLimitError(checks.maxRecipients);
    }
    const localDomains = new Map<string, { local: boolean; inTenant: boolean }>();
    const externalRecipients: string[] = [];
    let everyRecipientInTenant = true;
    for (const recipient of recipients) {
      const recipientDomain = splitAddress(recipient)[1];
      let known = localDomains.get(recipientDomain);
      if (known === undefined) {
        const recipientDomainId = await this.#findDomain(session.apiUrl, adminAccountId, recipientDomain);
        let inTenant = false;
        if (recipientDomainId && (checks.localRecipientsInTenant || checks.organizationMark)) {
          const owned = await this.#registryObject(session.apiUrl, adminAccountId, 'Domain', recipientDomainId);
          inTenant = optionalId(owned.memberTenantId) === tenantId;
          if (!inTenant && checks.localRecipientsInTenant) throw new RecipientOutsideScopeError();
        }
        known = { local: Boolean(recipientDomainId), inTenant };
        localDomains.set(recipientDomain, known);
      }
      if (!known.inTenant) everyRecipientInTenant = false;
      if (known.local) continue;
      if (!this.#config.mailPublicDeliveryConfigured || checks.externalAllowed === false) throw new ExternalMailDisabledError();
      externalRecipients.push(recipient);
    }
    if (externalRecipients.length > 0) {
      // Only platform addresses are relayed. A workspace's own domain is not a
      // sending domain at the relay, which would accept the message and bounce it.
      const senderDomain = splitAddress(from)[1];
      const platformDomain = this.#config.mailDomain;
      const platformSender = [platformDomain, ...this.#readableAgentMailBases()]
        .some((base) => senderDomain === base || senderDomain.endsWith(`.${base}`));
      // A customer agent domain is a sending domain only once it is active at
      // the domain service and verified by the sending provider, and only for
      // the tenant that owns it.
      if (
        !platformSender &&
        !(await this.#customerSenderCheck?.(senderDomain, scope.tenantName, tenantId))
      ) {
        throw new ExternalMailRefusedError(
          'external_sender_not_allowed',
          `External email can only be sent from a ${platformDomain} address or an active agent domain of this organization.`,
        );
      }
      if (recipients.length > MAX_EXTERNAL_MESSAGE_RECIPIENTS) {
        throw new ExternalMailRefusedError(
          'external_recipient_limit_exceeded',
          `A message with external recipients can have at most ${MAX_EXTERNAL_MESSAGE_RECIPIENTS} recipients.`,
        );
      }
      if (this.#config.externalRecipientPolicy !== 'open') {
        const allowlist = this.#config.externalRecipientAllowlist;
        const refused = externalRecipients.filter((recipient) =>
          !allowlist.addresses.has(recipient) && !allowlist.domains.has(splitAddress(recipient)[1]));
        if (refused.length > 0) {
          throw new ExternalMailRefusedError(
            'external_recipient_not_allowed',
            'An external recipient is not on the allowed list.',
            refused,
          );
        }
      }
    }

    if (externalRecipients.length > 0 && checks.gatewayMessageIdForExternal) {
      input = { ...input, messageId: `<${randomUUID()}@${splitAddress(from)[1]}>` };
    }
    const extraHeaders: string[] = [];
    if (checks.organizationMark && everyRecipientInTenant) {
      if (!input.messageId) input = { ...input, messageId: `<${randomUUID()}@${splitAddress(from)[1]}>` };
      const { owner, mailboxId } = checks.organizationMark;
      extraHeaders.push(`${SENDER_MARK_HEADER}: ${senderMark(this.#senderMarkKey, owner, mailboxId, input.messageId)}`);
    }

    const identities = await this.#standardCall(
      session.apiUrl,
      adminAccountId,
      accountId,
      'Identity/get',
      {},
      [MAIL_CAPABILITY, SUBMISSION_CAPABILITY],
    );
    const identity = (Array.isArray(identities.list) ? identities.list : [])
      .filter(isRecord)
      .find((entry) => typeof entry.email === 'string' && entry.email.toLowerCase() === from);
    if (!identity) throw new Error(`Stalwart has no enabled sending identity for ${from}`);
    const identityId = requiredId(identity.id, 'sending identity id');
    await checks.beforeSubmit?.(recipients.length, externalRecipients);

    const draftsMailboxId = await this.#draftsMailboxId(session.apiUrl, adminAccountId, accountId);
    const rawMessage = buildRfc5322Message(input, domain, extraHeaders);
    const blobId = await this.#uploadMessage(session, accountId, rawMessage.bytes);
    const imported = await this.#standardCall(
      session.apiUrl,
      adminAccountId,
      accountId,
      'Email/import',
      {
        emails: {
          outbound: {
            blobId,
            mailboxIds: { [draftsMailboxId]: true },
            keywords: { $draft: true },
            receivedAt: new Date().toISOString(),
          },
        },
      },
      [MAIL_CAPABILITY],
    );
    assertNoSetFailures(imported, 'Stalwart email import');
    const emailId = createdObjectId(imported, 'outbound', 'imported email id');
    const submitted = await this.#standardCall(
      session.apiUrl,
      adminAccountId,
      accountId,
      'EmailSubmission/set',
      {
        create: {
          outbound: {
            emailId,
            identityId,
            envelope: {
              mailFrom: { email: from },
              rcptTo: recipients.map((email) => ({ email })),
            },
          },
        },
      },
      [MAIL_CAPABILITY, SUBMISSION_CAPABILITY],
    );
    assertNoSetFailures(submitted, 'Stalwart email submission');
    return {
      accountId,
      emailId,
      submissionId: createdObjectId(submitted, 'outbound', 'email submission id'),
      messageId: rawMessage.messageId,
      externalRecipientCount: externalRecipients.length,
    };
  }

  async createCastCalendarEvent(
    input: CastCalendarEventCreateInput,
  ): Promise<{ externalId: string }> {
    const context = await this.#castAccountContext(input.workspaceId, input.agentId);
    const uid = `cast-${createHash('sha256')
      .update(`${input.workspaceId}:${input.agentId}:${input.idempotencyKey}`, 'utf8')
      .digest('hex')}`;
    const existing = await this.#standardCall(
      context.session.apiUrl,
      context.adminAccountId,
      context.accountId,
      'CalendarEvent/query',
      { filter: { uid }, limit: 2 },
      [CALENDAR_CAPABILITY],
    );
    const existingId = onlyId(existing.ids, `calendar event UID ${uid}`);
    if (existingId) return { externalId: existingId };

    const calendarId = await this.#defaultCalendarId(context);
    const response = await this.#standardCall(
      context.session.apiUrl,
      context.adminAccountId,
      context.accountId,
      'CalendarEvent/set',
      {
        create: {
          event: {
            ...calendarEventObject(input.event),
            '@type': 'Event',
            uid,
            calendarIds: { [calendarId]: true },
          },
        },
      },
      [CALENDAR_CAPABILITY],
    );
    assertNoSetFailures(response, 'Calendar event creation');
    return { externalId: createdObjectId(response, 'event', 'created calendar event id') };
  }

  async updateCastCalendarEvent(
    externalId: string,
    input: CastCalendarEventUpdateInput,
  ): Promise<{ externalId: string }> {
    const context = await this.#castAccountContext(input.workspaceId, input.agentId);
    const response = await this.#standardCall(
      context.session.apiUrl,
      context.adminAccountId,
      context.accountId,
      'CalendarEvent/set',
      { update: { [externalId]: calendarEventObject(input.event) } },
      [CALENDAR_CAPABILITY],
    );
    assertNoSetFailures(response, 'Calendar event update');
    return { externalId };
  }

  async deleteCastCalendarEvent(
    externalId: string,
    input: CastCalendarEventDeleteInput,
  ): Promise<void> {
    const context = await this.#castAccountContext(input.workspaceId, input.agentId);
    const response = await this.#standardCall(
      context.session.apiUrl,
      context.adminAccountId,
      context.accountId,
      'CalendarEvent/set',
      { destroy: [externalId] },
      [CALENDAR_CAPABILITY],
    );
    const failures = asRecord(response.notDestroyed);
    const failure = asRecord(failures[externalId]);
    if (Object.keys(failures).length > 0 && failure.type !== 'notFound') {
      throw new Error(`Calendar event deletion failed: ${JSON.stringify(failures)}`);
    }
  }

  async forwardInboundMailEvent(
    input: InboundMailTelemetryEvent,
  ): Promise<InboundMailForwardResult> {
    this.#pruneInboundReplayCache();
    if (this.#inboundReplayCache.has(input.sourceId)) return 'duplicate';
    const inFlight = this.#inboundInFlight.get(input.sourceId);
    if (inFlight) return inFlight;

    const operation = this.#forwardInboundMailEventOnce(input)
      .catch((error: unknown) => {
        if (error instanceof PermanentInboundMailError) return 'ignored' as const;
        throw error;
      })
      .then((result) => {
        this.#inboundReplayCache.set(input.sourceId, Date.now());
        this.#pruneInboundReplayCache();
        return result;
      })
      .finally(() => {
        this.#inboundInFlight.delete(input.sourceId);
      });
    this.#inboundInFlight.set(input.sourceId, operation);
    return operation;
  }

  async #forwardInboundMailEventOnce(
    input: InboundMailTelemetryEvent,
  ): Promise<Exclude<InboundMailForwardResult, 'duplicate'>> {
    const session = await this.#session();
    const adminAccountId = primaryAccountId(session);
    const account = await this.#optionalRegistryObject(
      session.apiUrl,
      adminAccountId,
      'Account',
      input.accountId,
    );
    if (!account) return 'ignored';
    const domainId = requiredId(account.domainId, 'inbound mailbox domain id');
    const domain = await this.#optionalRegistryObject(
      session.apiUrl,
      adminAccountId,
      'Domain',
      domainId,
    );
    if (!domain) return 'ignored';
    const localPart = requiredString(account.name, 'inbound mailbox local part');
    const domainName = requiredString(domain.name, 'inbound mailbox domain name');
    const organizationMailbox = organizationMailboxFromAddress(localPart, domainName, this.#config.mailDomain);
    if (organizationMailbox) {
      return this.#notifyOrganizationMailbox(session, adminAccountId, input, account, domain, organizationMailbox);
    }
    const targetUrl = this.#config.castAgentMailWebhookUrl;
    const targetSecret = this.#config.castMailboxWebhookSecret;
    if (!targetUrl || !targetSecret) return 'ignored';
    if (!isCastAgentLocalPart(localPart) || !/^wsp-[a-z0-9]+\.[a-z0-9.-]+$/u.test(domainName)) {
      return 'ignored';
    }
    const accountTenantId = optionalId(account.memberTenantId);
    const domainTenantId = optionalId(domain.memberTenantId);
    if (!accountTenantId || !domainTenantId || accountTenantId !== domainTenantId) {
      return 'ignored';
    }
    const email = await this.#standardCall(
      session.apiUrl,
      adminAccountId,
      input.accountId,
      'Email/get',
      { ids: [input.emailId], properties: ['blobId', 'messageId'] },
      [MAIL_CAPABILITY],
    );
    const emailObject = Array.isArray(email.list) ? email.list.find(isRecord) : undefined;
    if (!emailObject) throw new Error(`Inbound email ${input.emailId} was not found`);
    const blobId = requiredString(emailObject.blobId, 'inbound email blob id');
    const raw = await this.#downloadRawMessage(session, input.accountId, blobId);
    const recipient = `${localPart.toLowerCase()}@${domainName.toLowerCase()}`;
    const response = await this.#fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'message/rfc822',
        'agent-mail-webhook-auth': targetSecret,
        'agent-mail-recipient': recipient,
        'agent-mail-source-id': input.sourceId,
        ...(isSafeHeaderValue(input.messageId) ? { 'agent-mail-message-id': input.messageId } : {}),
      },
      body: raw,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`Cast inbound mail webhook failed with HTTP ${response.status}`);
    }
    return 'forwarded';
  }

  /**
   * Tell the product holding an organization mailbox that `input` arrived in
   * it. Only an active mailbox whose account, domain and organization tenant
   * agree is announced, and only to its own product; anything else is ignored.
   */
  async #notifyOrganizationMailbox(
    session: JmapSession,
    adminAccountId: string,
    input: InboundMailTelemetryEvent,
    account: Record<string, unknown>,
    domain: Record<string, unknown>,
    mailbox: { owner: Owner; mailboxId: string },
  ): Promise<'notified' | 'dead_lettered' | 'ignored'> {
    const marker = decodeMailboxMarker(account.description);
    if (!marker || marker.state !== 'active') return 'ignored';
    const endpoint = this.#config.customerDomains.organizationMailboxes?.events?.[marker.product];
    if (!endpoint) return 'ignored';
    const tenantId = await this.#cachedTenant(session.apiUrl, adminAccountId, organizationTenantName(mailbox.owner));
    if (
      !tenantId ||
      optionalId(account.memberTenantId) !== tenantId ||
      optionalId(domain.memberTenantId) !== tenantId
    ) return 'ignored';
    try {
      await deliverNewMailNotice(this.#fetch, endpoint, {
        event: NEW_MAIL_EVENT,
        event_id: input.sourceId,
        tenant_id: mailbox.owner.tenantId,
        organization_id: mailbox.owner.organizationId,
        mailbox_id: mailbox.mailboxId,
        message_id: input.emailId,
      });
    } catch (error) {
      // Transient failures propagate, so the event is not marked done and the
      // mail server redelivers it.
      if (!(error instanceof NoticeRefusedError)) throw error;
      console.error(JSON.stringify({
        level: 'error',
        event: 'organization_mailbox.new_mail_dead_letter',
        product: marker.product,
        organizationId: mailbox.owner.organizationId,
        mailboxId: mailbox.mailboxId,
        status: error.status,
      }));
      return 'dead_lettered';
    }
    console.info(JSON.stringify({
      level: 'info',
      event: 'organization_mailbox.new_mail_notified',
      product: marker.product,
      organizationId: mailbox.owner.organizationId,
      mailboxId: mailbox.mailboxId,
    }));
    return 'notified';
  }

  async #downloadRawMessage(
    session: JmapSession,
    accountId: string,
    blobId: string,
  ): Promise<Uint8Array> {
    if (!session.downloadUrl) throw new Error('Stalwart JMAP session has no download URL');
    const downloadUrl = session.downloadUrl
      .replace('{accountId}', encodeURIComponent(accountId))
      .replace('{blobId}', encodeURIComponent(blobId))
      .replace('{name}', 'message.eml')
      .replace('{type}', encodeURIComponent('message/rfc822'));
    const response = await this.#fetch(resolveApiUrl(downloadUrl, this.#config.stalwartBaseUrl), {
      headers: { Authorization: this.#authorization() },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Inbound message download failed with HTTP ${response.status}`);
    return readResponseBody(response, MAX_INBOUND_MESSAGE_BYTES);
  }

  #pruneInboundReplayCache(): void {
    const expiredBefore = Date.now() - INBOUND_REPLAY_TTL_MS;
    for (const [sourceId, forwardedAt] of this.#inboundReplayCache) {
      if (
        forwardedAt >= expiredBefore &&
        this.#inboundReplayCache.size <= MAX_INBOUND_REPLAY_ENTRIES
      ) break;
      this.#inboundReplayCache.delete(sourceId);
    }
  }

  async #castAccountContext(
    workspaceId: string,
    agentId: string,
  ): Promise<{ session: JmapSession; adminAccountId: string; accountId: string }> {
    const session = await this.#session();
    const adminAccountId = primaryAccountId(session);
    const tenantId = await this.#findTenant(
      session.apiUrl,
      adminAccountId,
      castTenantName(workspaceId),
    );
    if (!tenantId) throw new Error('Cast workspace mailbox tenant is not provisioned');
    const domain = workspaceDomain(workspaceId, this.#config.mailDomain);
    const domainId = await this.#findDomain(session.apiUrl, adminAccountId, domain);
    if (domainId)
      await this.#assertObjectTenant(session.apiUrl, adminAccountId, 'Domain', domainId, tenantId);
    const [localPart] = splitAddress(
      permanentMailboxAddress(agentId, workspaceId, this.#config.mailDomain),
    );
    let accountId = domainId
      ? await this.#findAccount(session.apiUrl, adminAccountId, localPart, domainId)
      : undefined;
    if (!accountId) {
      const result = await this.#call(session.apiUrl, adminAccountId, 'x:Account/query', {
        filter: {
          operator: 'AND',
          conditions: [{ name: localPart }, { memberTenantId: tenantId }],
        },
        limit: 2,
      });
      const ids = stringIds(result.ids);
      if (ids.length > 1) throw new Error('Ambiguous Cast agent mailbox');
      accountId = ids[0];
    }
    if (!accountId) throw new Error('Cast agent mailbox is not provisioned');
    await this.#assertObjectTenant(session.apiUrl, adminAccountId, 'Account', accountId, tenantId);
    return { session, adminAccountId, accountId };
  }

  async #defaultCalendarId(context: {
    session: JmapSession;
    adminAccountId: string;
    accountId: string;
  }): Promise<string> {
    const response = await this.#standardCall(
      context.session.apiUrl,
      context.adminAccountId,
      context.accountId,
      'Calendar/get',
      {},
      [CALENDAR_CAPABILITY],
    );
    const calendars = Array.isArray(response.list) ? response.list.filter(isRecord) : [];
    const calendar = calendars.find((entry) => entry.isDefault === true) ?? calendars[0];
    if (!calendar) throw new Error('Stalwart did not initialize a calendar for the mailbox');
    return requiredId(calendar.id, 'default calendar id');
  }

  async #draftsMailboxId(
    apiUrl: string,
    adminAccountId: string,
    mailboxAccountId: string,
  ): Promise<string> {
    const query = await this.#standardCall(
      apiUrl,
      adminAccountId,
      mailboxAccountId,
      'Mailbox/query',
      { filter: { role: 'drafts' }, limit: 2 },
      [MAIL_CAPABILITY],
    );
    const existingId = onlyId(query.ids, 'drafts mailbox');
    if (existingId) return existingId;
    const created = await this.#standardCall(
      apiUrl,
      adminAccountId,
      mailboxAccountId,
      'Mailbox/set',
      {
        create: {
          drafts: { name: 'Drafts', role: 'drafts', isSubscribed: true },
        },
      },
      [MAIL_CAPABILITY],
    );
    assertNoSetFailures(created, 'Stalwart drafts mailbox creation');
    return createdObjectId(created, 'drafts', 'created drafts mailbox id');
  }

  async #uploadMessage(
    session: JmapSession,
    accountId: string,
    bytes: Uint8Array,
  ): Promise<string> {
    if (!session.uploadUrl) throw new Error('Stalwart JMAP session has no upload URL');
    const uploadUrl = session.uploadUrl.replace('{accountId}', encodeURIComponent(accountId));
    const response = await this.#fetch(resolveApiUrl(uploadUrl, this.#config.stalwartBaseUrl), {
      method: 'POST',
      headers: {
        Authorization: this.#authorization(),
        'Content-Type': 'message/rfc5322',
      },
      body: bytes,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Stalwart message upload failed with HTTP ${response.status}`);
    const body = await response.json();
    if (!isRecord(body)) throw new Error('Stalwart message upload returned an invalid response');
    return requiredString(body.blobId, 'uploaded message blob id');
  }

  async #removeLegacyCastMailbox(input: {
    apiUrl: string;
    adminAccountId: string;
    tenantId: string;
    workspaceId: string;
    agentId: string;
    legacyBaseDomain: string;
  }): Promise<LegacyMailboxCleanupResult> {
    const domain = workspaceDomain(input.workspaceId, input.legacyBaseDomain);
    const address = permanentMailboxAddress(
      input.agentId,
      input.workspaceId,
      input.legacyBaseDomain,
    );
    const domainId = await this.#findDomain(input.apiUrl, input.adminAccountId, domain);
    if (!domainId) {
      return {
        baseDomain: input.legacyBaseDomain,
        domain,
        address,
        accountRemoved: false,
        domainRemoved: false,
      };
    }
    await this.#assertObjectTenant(
      input.apiUrl,
      input.adminAccountId,
      'Domain',
      domainId,
      input.tenantId,
    );

    const [localPart] = splitAddress(address);
    const accountId = await this.#findAccount(
      input.apiUrl,
      input.adminAccountId,
      localPart,
      domainId,
    );
    let accountRemoved = false;
    if (accountId) {
      await this.#assertObjectTenant(
        input.apiUrl,
        input.adminAccountId,
        'Account',
        accountId,
        input.tenantId,
      );
      const accountResponse = await this.#call(
        input.apiUrl,
        input.adminAccountId,
        'x:Account/set',
        { destroy: [accountId] },
      );
      assertNoSetFailures(accountResponse, 'Legacy mailbox account removal');
      accountRemoved = true;
    }

    const remainingAccounts = await this.#accountsInDomain(
      input.apiUrl,
      input.adminAccountId,
      domainId,
    );
    let domainRemoved = false;
    if (remainingAccounts.length === 0) {
      const domainResponse = await this.#call(input.apiUrl, input.adminAccountId, 'x:Domain/set', {
        destroy: [domainId],
      });
      assertNoSetFailures(domainResponse, 'Empty legacy workspace domain removal');
      domainRemoved = true;
    }

    return {
      baseDomain: input.legacyBaseDomain,
      domain,
      address,
      accountRemoved,
      domainRemoved,
    };
  }

  async #castDkimRecord(session: JmapSession): Promise<CastDkimRecord | undefined> {
    const adminAccountId = primaryAccountId(session);
    const domainId = await this.#findDomain(
      session.apiUrl,
      adminAccountId,
      this.#config.mailDomain,
    );
    if (!domainId) return undefined;
    const signature = await this.#castDkimSignature(
      session.apiUrl,
      adminAccountId,
      domainId,
    );
    if (!signature) return undefined;

    const senderAuthResponse = await this.#call(
      session.apiUrl,
      adminAccountId,
      'x:SenderAuth/get',
      { ids: ['singleton'] },
    );
    const senderAuth = Array.isArray(senderAuthResponse.list)
      ? senderAuthResponse.list.find(isRecord)
      : undefined;
    const signDomain = asRecord(senderAuth?.dkimSignDomain);
    if (
      senderAuth?.dkimStrict !== true ||
      (signDomain.else !== `'${this.#config.mailDomain}'` && !Object.values(asRecord(signDomain.match)).some((branch) => {
        const rule = asRecord(branch);
        return rule.then === `'${this.#config.mailDomain}'` && typeof rule.if === 'string' && rule.if.includes(`sender_domain == '${this.#config.mailDomain}'`);
      }))
    ) return undefined;

    const publicKey = requiredString(signature.publicKey, 'DKIM public key');
    const dnsName = `${this.#config.castDkimSelector}._domainkey.${this.#config.mailDomain}`;
    const txtValue = `v=DKIM1; k=rsa; h=sha256; p=${publicKey}`;
    let dnsPublished = false;
    try {
      const records = await withTimeout(this.#resolveTxt(dnsName), 3_000);
      dnsPublished = records.some((parts) => parts.join('') === txtValue);
    } catch {
      dnsPublished = false;
    }
    return {
      domain: this.#config.mailDomain,
      selector: this.#config.castDkimSelector,
      dnsName,
      txtValue,
      algorithm: 'rsa-sha256',
      dnsPublished,
    };
  }

  async #castDkimSignature(
    apiUrl: string,
    adminAccountId: string,
    domainId: string,
  ): Promise<Record<string, unknown> | undefined> {
    return (await this.#activeParentRsaSignatures(apiUrl, adminAccountId, domainId))
      .find((signature) => signature.selector === this.#config.castDkimSelector);
  }

  async #activeParentRsaSignatures(
    apiUrl: string,
    adminAccountId: string,
    domainId: string,
  ): Promise<Record<string, unknown>[]> {
    const query = await this.#call(apiUrl, adminAccountId, 'x:DkimSignature/query', {
      filter: { domainId },
      limit: 100,
    });
    const ids = stringIds(query.ids);
    if (ids.length === 0) return [];
    const get = await this.#call(apiUrl, adminAccountId, 'x:DkimSignature/get', {
      ids,
      properties: ['@type', 'selector', 'domainId', 'stage', 'publicKey'],
    });
    return (Array.isArray(get.list) ? get.list : [])
      .filter(isRecord)
      .filter((signature) => (
        signature['@type'] === 'Dkim1RsaSha256' &&
        String(signature.stage).toLowerCase() === 'active' &&
        optionalId(signature.domainId) === domainId &&
        typeof signature.publicKey === 'string' &&
        signature.publicKey.length > 0
      ));
  }

  async #ensureCastTenant(
    apiUrl: string,
    accountId: string,
    workspaceId: string,
  ): Promise<{ id: string; created: boolean }> {
    return this.#ensureNamedTenant(apiUrl, accountId, castTenantName(workspaceId));
  }

  async #ensureNamedTenant(
    apiUrl: string,
    accountId: string,
    name: string,
  ): Promise<{ id: string; created: boolean }> {
    const existingId = await this.#findTenant(apiUrl, accountId, name);
    if (existingId) return { id: existingId, created: false };

    const response = await this.#call(apiUrl, accountId, 'x:Tenant/set', {
      create: {
        workspace: {
          // The registry's Tenant has no description property; sending one fails the create.
          name,
          roles: { '@type': 'Default' },
          permissions: { '@type': 'Inherit' },
          quotas: {},
        },
      },
    });
    const failure = setFailures(response);
    if (Object.keys(failure).length > 0) {
      const racedId = await this.#findTenant(apiUrl, accountId, name);
      if (racedId) return { id: racedId, created: false };
      throw new Error(`Stalwart tenant creation failed: ${JSON.stringify(failure)}`);
    }
    return {
      id: createdObjectId(response, 'workspace', 'created tenant id'),
      created: true,
    };
  }

  async #ensureCastDomain(
    apiUrl: string,
    accountId: string,
    domain: string,
    tenantId: string,
    workspaceId: string,
    description = `Cast workspace ${workspaceId}`,
  ): Promise<{ id: string; created: boolean }> {
    const existingId = await this.#findDomain(apiUrl, accountId, domain);
    if (existingId) {
      await this.#assertObjectTenant(apiUrl, accountId, 'Domain', existingId, tenantId);
      return { id: existingId, created: false };
    }

    const response = await this.#call(apiUrl, accountId, 'x:Domain/set', {
      create: {
        workspace: {
          name: domain,
          isEnabled: true,
          description,
          memberTenantId: tenantId,
          certificateManagement: { '@type': 'Manual' },
          dkimManagement: { '@type': 'Manual' },
          dnsManagement: { '@type': 'Manual' },
        },
      },
    });
    const failure = setFailures(response);
    if (Object.keys(failure).length > 0) {
      const racedId = await this.#findDomain(apiUrl, accountId, domain);
      if (racedId) {
        await this.#assertObjectTenant(apiUrl, accountId, 'Domain', racedId, tenantId);
        return { id: racedId, created: false };
      }
      throw new Error(`Stalwart domain creation failed: ${JSON.stringify(failure)}`);
    }
    return {
      id: createdObjectId(response, 'workspace', 'created workspace domain id'),
      created: true,
    };
  }

  async #ensureCastAccount(
    apiUrl: string,
    accountId: string,
    localPart: string,
    domainId: string,
    tenantId: string,
    displayName: string,
    aliases: string[],
    canonicalAddress?: string,
    aliasDomains?: Map<string, string>,
  ): Promise<{ id: string; created: boolean }> {
    const aliasObjects = emailAliasObjects(aliases, domainId, aliasDomains);
    const existingId = await this.#findAccount(apiUrl, accountId, localPart, domainId);
    if (existingId) {
      const existing = await this.#registryObject(apiUrl, accountId, 'Account', existingId);
      assertMemberTenant(existing, tenantId, 'account');
      const retained = new Map<string, unknown>();
      for (const alias of [
        ...Object.values(asRecord(existing.aliases)),
        ...Object.values(aliasObjects),
      ]) {
        const value = asRecord(alias);
        retained.set(`${value.domainId}:${value.name}`, value);
      }
      const mergedAliases = Object.fromEntries(
        [...retained.values()].map((value, index) => [String(index), value]),
      );
      const response = await this.#call(apiUrl, accountId, 'x:Account/set', {
        update: {
          [existingId]: {
            aliases: mergedAliases,
            description: displayName,
            quotas: {},
          },
        },
      });
      assertNoAliasConflict(response, existingId);
      assertNoSetFailures(response, 'Stalwart account update');
      return { id: existingId, created: false };
    }

    const response = await this.#call(apiUrl, accountId, 'x:Account/set', {
      create: {
        mailbox: {
          '@type': 'User',
          name: localPart,
          domainId,
          memberTenantId: tenantId,
          credentials: {},
          encryptionAtRest: { '@type': 'Disabled' },
          permissions: { '@type': 'Inherit' },
          roles: { '@type': 'User' },
          aliases: aliasObjects,
          quotas: {},
          locale: 'en_US',
          description: displayName,
        },
      },
    });
    const failure = setFailures(response);
    if (Object.keys(failure).length > 0) {
      const racedId = await this.#findAccount(apiUrl, accountId, localPart, domainId);
      if (racedId)
        return this.#ensureCastAccount(
          apiUrl,
          accountId,
          localPart,
          domainId,
          tenantId,
          displayName,
          aliases,
          canonicalAddress,
          aliasDomains,
        );
      assertNoAliasConflict(response);
      // Never report success for an account created without its reserved aliases.
      throw new Error(`Stalwart account creation failed: ${JSON.stringify(failure)}`);
    }
    return {
      id: createdObjectId(response, 'mailbox', 'created account id'),
      created: true,
    };
  }

  async #findTenant(apiUrl: string, accountId: string, name: string): Promise<string | undefined> {
    // This registry version does not support Tenant/name filters. Inventory the
    // admin-visible tenants page by page, fetch names, and match exactly
    // client-side. Every page must be internally consistent.
    const pageSize = 500;
    const matches: string[] = [];
    let seen = 0;
    for (let position = 0; position < 200_000; position += pageSize) {
      const query = await this.#call(apiUrl, accountId, 'x:Tenant/query', {
        calculateTotal: true,
        position,
        limit: pageSize,
      });
      const ids = stringIds(query.ids);
      const total = query.total;
      if (!Number.isSafeInteger(total) || (total as number) < 0) {
        throw new Error('Stalwart tenant inventory did not include a valid total');
      }
      if (ids.length < pageSize && seen + ids.length !== total) {
        throw new Error('Stalwart tenant inventory is inconsistent with its total');
      }
      if (ids.length > 0) {
        const response = await this.#call(apiUrl, accountId, 'x:Tenant/get', {
          ids,
          properties: ['name'],
        });
        const notFound = stringIds(response.notFound);
        const tenants = (Array.isArray(response.list) ? response.list : []).filter(isRecord);
        const returnedIds = tenants
          .map((tenant) => tenant.id)
          .filter((id): id is string => typeof id === 'string');
        const expectedIds = new Set(ids);
        if (
          notFound.length > 0 ||
          returnedIds.length !== ids.length ||
          new Set(returnedIds).size !== ids.length ||
          returnedIds.some((id) => !expectedIds.has(id))
        ) {
          throw new Error('Stalwart tenant inventory changed during lookup');
        }
        matches.push(...tenants
          .filter((tenant) => tenant.name === name)
          .map((tenant) => tenant.id)
          .filter((id): id is string => typeof id === 'string'));
      }
      seen += ids.length;
      if (ids.length < pageSize || seen >= (total as number)) {
        return onlyId(matches, `tenant ${name}`);
      }
    }
    throw new Error('Stalwart tenant inventory exceeded the safety bound');
  }

  async #registryObject(
    apiUrl: string,
    accountId: string,
    objectType: 'Account' | 'Domain',
    id: string,
  ): Promise<Record<string, unknown>> {
    const object = await this.#optionalRegistryObject(apiUrl, accountId, objectType, id);
    if (!object) throw new Error(`Stalwart ${objectType.toLowerCase()} ${id} was not found`);
    return object;
  }

  async #optionalRegistryObject(
    apiUrl: string,
    accountId: string,
    objectType: 'Account' | 'Domain',
    id: string,
  ): Promise<Record<string, unknown> | undefined> {
    const response = await this.#call(apiUrl, accountId, `x:${objectType}/get`, { ids: [id] });
    const objects = Array.isArray(response.list) ? response.list.filter(isRecord) : [];
    const object = objects.find((entry) => entry.id === id);
    if (object) return object;
    const notFound = stringIds(response.notFound);
    if (objects.length === 0 && notFound.length === 1 && notFound[0] === id) return undefined;
    throw new Error(`Stalwart returned an invalid ${objectType.toLowerCase()} lookup response`);
  }

  async #assertObjectTenant(
    apiUrl: string,
    accountId: string,
    objectType: 'Account' | 'Domain',
    id: string,
    tenantId: string,
  ): Promise<void> {
    assertMemberTenant(
      await this.#registryObject(apiUrl, accountId, objectType, id),
      tenantId,
      objectType.toLowerCase(),
    );
  }

  async #findDomain(apiUrl: string, accountId: string, name: string): Promise<string | undefined> {
    const response = await this.#call(apiUrl, accountId, 'x:Domain/query', {
      filter: { name },
      limit: 2,
    });
    return firstId(response.ids);
  }

  async #findAccount(
    apiUrl: string,
    accountId: string,
    name: string,
    domainId: string,
  ): Promise<string | undefined> {
    const response = await this.#call(apiUrl, accountId, 'x:Account/query', {
      filter: {
        operator: 'AND',
        conditions: [{ name }, { domainId }],
      },
      limit: 2,
    });
    return firstId(response.ids);
  }

  async #accountsInDomain(
    apiUrl: string,
    accountId: string,
    domainId: string,
  ): Promise<string[]> {
    const response = await this.#call(apiUrl, accountId, 'x:Account/query', {
      filter: { domainId },
      limit: 2,
    });
    return stringIds(response.ids);
  }

  async #invalidateCaches(apiUrl: string, accountId: string): Promise<void> {
    await this.#call(apiUrl, accountId, 'x:Action/set', {
      create: { cache: { '@type': 'InvalidateCaches' } },
    });
  }

  async #reloadSettings(apiUrl: string, accountId: string): Promise<void> {
    await this.#call(apiUrl, accountId, 'x:Action/set', {
      create: { settings: { '@type': 'ReloadSettings' } },
    });
  }

  async #session(): Promise<JmapSession> {
    const response = await this.#fetch(`${this.#config.stalwartBaseUrl}/.well-known/jmap`, {
      headers: { Authorization: this.#authorization() },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Stalwart session discovery failed with HTTP ${response.status}`);
    }
    const body = await response.json();
    if (!isRecord(body) || typeof body.apiUrl !== 'string' || !isRecord(body.accounts)) {
      throw new Error('Stalwart returned an invalid JMAP session');
    }
    return body as JmapSession;
  }

  async #call(
    apiUrl: string,
    accountId: string,
    method: string,
    arguments_: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.#callWithCapabilities(
      apiUrl,
      accountId,
      method,
      arguments_,
      [STALWART_CAPABILITY],
    );
  }

  async #standardCall(
    apiUrl: string,
    adminAccountId: string,
    targetAccountId: string,
    method: string,
    arguments_: Record<string, unknown>,
    capabilities: string[],
  ): Promise<Record<string, unknown>> {
    return this.#callWithCapabilities(
      apiUrl,
      targetAccountId,
      method,
      arguments_,
      capabilities,
      adminAccountId,
    );
  }

  async #callWithCapabilities(
    apiUrl: string,
    accountId: string,
    method: string,
    arguments_: Record<string, unknown>,
    capabilities: string[],
    _authenticatedAccountId?: string,
  ): Promise<Record<string, unknown>> {
    const methodCall: JmapMethodCall = [method, { ...arguments_, accountId }, 'openagent'];
    const response = await this.#fetch(resolveApiUrl(apiUrl, this.#config.stalwartBaseUrl), {
      method: 'POST',
      headers: {
        Authorization: this.#authorization(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        using: [CORE_CAPABILITY, ...capabilities],
        methodCalls: [methodCall],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`${method} failed with HTTP ${response.status}`);
    }
    const body = await response.json();
    if (!isRecord(body) || !Array.isArray(body.methodResponses)) {
      throw new Error(`${method} returned an invalid JMAP response`);
    }
    const methodResponse = body.methodResponses[0] as JmapMethodResponse | undefined;
    if (!methodResponse || !isRecord(methodResponse[1])) {
      throw new Error(`${method} returned no method response`);
    }
    if (methodResponse[0] === 'error') {
      throw new Error(`${method} failed: ${JSON.stringify(methodResponse[1])}`);
    }
    return methodResponse[1];
  }

  #authorization(): string {
    return `Basic ${Buffer.from(
      `${this.#config.stalwartAdminUsername}:${this.#config.stalwartAdminPassword}`,
      'utf8',
    ).toString('base64')}`;
  }
}

function resolveApiUrl(apiUrl: string, baseUrl: string): string {
  const parsedBaseUrl = new URL(baseUrl);
  const parsedApiUrl = new URL(apiUrl, parsedBaseUrl);
  parsedApiUrl.protocol = parsedBaseUrl.protocol;
  parsedApiUrl.host = parsedBaseUrl.host;
  return parsedApiUrl.toString();
}

function primaryAccountId(session: JmapSession): string {
  const primary = session.primaryAccounts;
  if (primary) {
    const mail = primary['urn:ietf:params:jmap:mail'];
    if (mail) return mail;
    const first = Object.values(primary)[0];
    if (first) return first;
  }
  const first = Object.keys(session.accounts)[0];
  if (!first) throw new Error('Stalwart session contains no administrator account');
  return first;
}

function splitAddress(address: string): [string, string] {
  const parts = address.toLowerCase().split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('Invalid mailbox address');
  }
  return [parts[0], parts[1]];
}

function firstId(value: unknown): string | undefined {
  return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : undefined;
}

function onlyId(value: unknown, description: string): string | undefined {
  const ids = stringIds(value);
  if (ids.length > 1) throw new Error(`Stalwart returned multiple records for ${description}`);
  return ids[0];
}

function stringIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Missing ${name}`);
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function setFailures(response: Record<string, unknown>): Record<string, unknown> {
  return {
    ...asRecord(response.notCreated),
    ...asRecord(response.notUpdated),
    ...asRecord(response.notDestroyed),
  };
}

/**
 * An alias (or the address itself) that is already another account's address
 * comes back as a primary-key violation naming that account.
 */
function assertNoAliasConflict(response: Record<string, unknown>, ownAccountId?: string): void {
  for (const failure of Object.values(setFailures(response))) {
    const error = asRecord(failure);
    if (error.type !== 'primaryKeyViolation') continue;
    // `objectId` is `{ object, id }` in this registry version; older ones sent a bare id.
    const existing = optionalId(asRecord(error.objectId).id) ?? optionalId(error.objectId) ??
      optionalId(error.existingId);
    if (existing === undefined || existing !== ownAccountId) throw new AliasTakenError();
  }
}

function assertNoSetFailures(response: Record<string, unknown>, operation: string): void {
  const failures = setFailures(response);
  if (Object.keys(failures).length > 0) {
    throw new Error(`${operation} failed: ${JSON.stringify(failures)}`);
  }
}

function createdObjectId(
  response: Record<string, unknown>,
  clientId: string,
  description: string,
): string {
  return requiredId(asRecord(asRecord(response.created)[clientId]).id, description);
}

function requiredId(value: unknown, description: string): string {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  throw new Error(`Missing ${description}`);
}

function optionalId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

function isCastAgentLocalPart(value: string): boolean {
  return /^agt-[a-z0-9]+$/u.test(value.toLowerCase());
}

function isCastWorkspaceDomain(value: string, mailDomain: string): boolean {
  const normalized = value.toLowerCase();
  const suffix = `.${mailDomain.toLowerCase()}`;
  if (!normalized.startsWith('wsp-') || !normalized.endsWith(suffix)) return false;
  return /^[a-z0-9]+$/u.test(normalized.slice(4, -suffix.length));
}

function isSafeHeaderValue(value: string | undefined): value is string {
  return Boolean(value && value.length <= 998 && !/[\r\n]/u.test(value));
}

function unavailableMailServiceCapabilities(): MailServiceCapabilities {
  return {
    mailboxProvisioning: false,
    inboundReceiving: false,
    outboundDelivery: false,
    calendarSync: false,
  };
}

async function readResponseBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const declaredBytes = Number(contentLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      await response.body?.cancel();
      throw new PermanentInboundMailError(`Inbound message exceeds the ${maxBytes}-byte limit`);
    }
  }

  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new PermanentInboundMailError(`Inbound message exceeds the ${maxBytes}-byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

class PermanentInboundMailError extends Error {}

async function withTimeout<T>(operation: Promise<T>, milliseconds: number): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Operation timed out')), milliseconds);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function castTenantName(workspaceId: string): string {
  return `cast-workspace:${workspaceId.toLowerCase()}`;
}

function assertMemberTenant(
  object: Record<string, unknown>,
  expectedTenantId: string,
  description: string,
): void {
  const actualTenantId = requiredId(object.memberTenantId, `${description} memberTenantId`);
  if (actualTenantId !== expectedTenantId) {
    throw new Error(
      `Stalwart ${description} belongs to tenant ${actualTenantId}, expected ${expectedTenantId}`,
    );
  }
}

function normalizeWorkspaceAliases(values: readonly string[], permanentAddress: string): string[] {
  const aliases = new Set<string>();
  for (const value of values) {
    const normalized = value.toLowerCase();
    const [localPart, domain] = splitAddress(normalized);
    validateLocalPart(localPart);
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]+$/u.test(domain)) {
      throw new Error(`Invalid alias domain ${domain}`);
    }
    if (normalized !== permanentAddress) aliases.add(normalized);
  }
  return [...aliases].sort();
}

function validateLocalPart(localPart: string): void {
  if (
    localPart.length > 64 ||
    !/^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/u.test(localPart)
  ) {
    throw new Error(`Invalid mailbox local part: ${localPart}`);
  }
}

function emailAliasObjects(
  aliases: readonly string[],
  domainId: string,
  aliasDomains?: Map<string, string>,
): Record<string, unknown> {
  return Object.fromEntries(
    aliases.map((address, index) => {
      const [name, domain] = splitAddress(address);
      return [
        String(index),
        {
          enabled: true,
          name,
          domainId: aliasDomains?.get(domain) ?? domainId,
          description: 'Cast agent alias',
        },
      ];
    }),
  );
}

function disableAliases(value: unknown): Record<string, unknown> {
  const aliases = asRecord(value);
  return Object.fromEntries(Object.entries(aliases).map(([key, alias]) => {
    const aliasObject = asRecord(alias);
    return [key, { ...aliasObject, enabled: false }];
  }));
}

function accountAddresses(
  account: Record<string, unknown>,
  canonicalAddress: string,
  domain: string,
  aliasDomains?: Map<string, string>,
): Set<string> {
  const addresses = new Set([canonicalAddress]);
  for (const alias of Object.values(asRecord(account.aliases))) {
    const object = asRecord(alias);
    if (object.enabled !== true || typeof object.name !== 'string') continue;
    const aliasDomain = aliasDomains?.get(String(object.domainId)) ?? domain;
    addresses.add(`${object.name.toLowerCase()}@${aliasDomain}`);
  }
  return addresses;
}

/** `extraHeaders` are complete header lines the gateway itself wrote, never caller input. */
function buildRfc5322Message(
  input: MailboxSendContent,
  senderDomain: string,
  extraHeaders: readonly string[] = [],
): { bytes: Uint8Array; messageId: string } {
  const messageId = input.messageId || `<${randomUUID()}@${senderDomain}>`;
  const headers = [
    `From: ${formattedSender(input.from)}`,
    `To: ${input.to.map((address) => address.toLowerCase()).join(', ')}`,
    ...(input.cc.length > 0
      ? [`Cc: ${input.cc.map((address) => address.toLowerCase()).join(', ')}`]
      : []),
    `Subject: ${encodedHeader(input.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references.length > 0 ? [`References: ${input.references.join(' ')}`] : []),
    ...extraHeaders,
    'MIME-Version: 1.0',
  ];
  const body = mimeBody(input);
  return {
    messageId,
    bytes: Buffer.from(`${headers.join('\r\n')}\r\n${body}\r\n`, 'utf8'),
  };
}

function mimeBody(input: MailboxSendContent): string {
  const content = messageContentPart(input);
  if (input.attachments.length === 0) return content;

  const boundary = `cast-mixed-${randomUUID()}`;
  const parts = [
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    content,
  ];
  for (const attachment of input.attachments) {
    parts.push(
      `--${boundary}`,
      `Content-Type: ${attachment.contentType}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
      '',
      foldBase64(attachment.contentBase64),
    );
  }
  parts.push(`--${boundary}--`);
  return parts.join('\r\n');
}

function messageContentPart(input: MailboxSendContent): string {
  if (input.text !== undefined && input.html !== undefined) {
    const boundary = `cast-alt-${randomUUID()}`;
    return [
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      textPart('text/plain', input.text),
      `--${boundary}`,
      textPart('text/html', input.html),
      `--${boundary}--`,
    ].join('\r\n');
  }
  return textPart(input.html !== undefined ? 'text/html' : 'text/plain', input.html ?? input.text ?? '');
}

function textPart(contentType: string, value: string): string {
  return [
    `Content-Type: ${contentType}; charset=UTF-8`,
    'Content-Transfer-Encoding: base64',
    '',
    foldBase64(Buffer.from(value, 'utf8').toString('base64')),
  ].join('\r\n');
}

function encodedHeader(value: string): string {
  if (/^[\x20-\x7e]*$/u.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function formattedSender(sender: { address: string; name?: string | undefined }): string {
  if (!sender.name) return sender.address.toLowerCase();
  const name = /^[\x20-\x7e]*$/u.test(sender.name)
    ? `"${sender.name.replace(/["\\]/gu, '\\$&')}"`
    : encodedHeader(sender.name);
  return `${name} <${sender.address.toLowerCase()}>`;
}

function foldBase64(value: string): string {
  return value.match(/.{1,76}/gu)?.join('\r\n') ?? '';
}

function calendarEventObject(event: CastCalendarEvent): Record<string, unknown> {
  const startsAt = new Date(event.startsAt);
  const endsAt = new Date(event.endsAt);
  const durationSeconds = Math.floor((endsAt.getTime() - startsAt.getTime()) / 1_000);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Calendar event endsAt must be after startsAt');
  }
  return {
    title: event.title,
    start: startsAt.toISOString().replace(/\.\d{3}Z$/u, ''),
    timeZone: 'Etc/UTC',
    duration: `PT${durationSeconds}S`,
    updated: new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z'),
    description: event.description ?? null,
    locations: event.location
      ? {
          'cast-location': {
            '@type': 'Location',
            name: event.location,
          },
        }
      : {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatedPermanentAddress(value: string, agentId: string, workspaceId: string): string {
  const address = value.toLowerCase();
  const [localPart, domain] = splitAddress(address);
  const expected = permanentMailboxAddress(agentId, workspaceId, 'example.test');
  const [expectedLocal, expectedDomain] = splitAddress(expected);
  const workspacePrefix = expectedDomain.slice(0, -'example.test'.length);
  if (
    localPart !== expectedLocal ||
    !domain.startsWith(workspacePrefix) ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]+$/u.test(domain)
  ) {
    throw new Error(`permanentAddress must belong to the immutable agent and workspace`);
  }
  return address;
}
