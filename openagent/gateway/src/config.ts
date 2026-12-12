import { z } from 'zod';

import { isOpaqueId, ownerKey } from './customer-domains/hostnames.js';
import {
  parseProductEventUrls,
  productEventEndpoints,
  type ProductMailEventEndpoints,
} from './organization-mailboxes/new-mail-events.js';

const url = z.string().url().transform((value) => value.replace(/\/$/, ''));

const environmentSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(6402),
  OPENAGENT_MAIL_DOMAIN: z.string().trim().min(3).default('agents.visca.ai'),
  LEGACY_AGENT_MAIL_DOMAINS: z.string().default(''),
  CAST_MAILBOX_GATEWAY_TOKEN: z.string().min(32).optional(),
  CAST_DKIM_SELECTOR: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/iu).default('cast1'),
  MAIL_PUBLIC_DELIVERY_CONFIGURED: z.enum(['true', 'false']).default('false'),
  // Whether Cast's own agent mailboxes (`/v1/cast/mailboxes/send`) may mail
  // outside once public delivery is on. That path has no approval, outside
  // caps, pauses or audit, so it stays off; outside agent mail goes through
  // organization mailboxes.
  CAST_MAILBOX_EXTERNAL_DELIVERY: z.enum(['true', 'false']).default('false'),
  // Who may be written to outside this mail server once public delivery is on.
  // The default admits nobody: an empty allowlist under the allowlist policy.
  MAIL_EXTERNAL_RECIPIENT_POLICY: z.enum(['allowlist', 'open']).default('allowlist'),
  MAIL_EXTERNAL_RECIPIENT_ALLOWLIST: z.string().default(''),
  CAST_AGENT_MAIL_WEBHOOK_URL: url.optional(),
  CAST_MAILBOX_WEBHOOK_SECRET: z.string().min(32).optional(),
  MAIL_TELEMETRY_WEBHOOK_SECRET: z.string().min(32).optional(),
  MAIL_TELEMETRY_WEBHOOK_CONFIGURED: z.enum(['true', 'false']).default('false'),
  STALWART_BASE_URL: url,
  STALWART_PUBLIC_URL: url,
  STALWART_MAIL_HOST: z.string().trim().min(3),
  STALWART_SMTP_SUBMISSION_PORT: z.coerce.number().int().min(1).max(65535).default(465),
  STALWART_IMAP_PORT: z.coerce.number().int().min(1).max(65535).default(993),
  STALWART_ADMIN_USERNAME: z.string().min(1),
  STALWART_ADMIN_PASSWORD: z.string().min(12),
  // The server's own name, written only by the one-time bootstrap. It is the
  // mail host unless a deployment says otherwise.
  STALWART_SERVER_HOSTNAME: z.string().trim().min(3).optional(),
  STALWART_REQUEST_TLS_CERTIFICATE: z.enum(['true', 'false']).default('false'),
  STALWART_AUTO_BOOTSTRAP: z.enum(['true', 'false']).default('false'),
  STALWART_CONFIGURE_CAST_MAIL: z.enum(['true', 'false']).default('false'),

  // Customer domains: records provider called by the domain service.
  DOMAIN_USES_TOKEN: z.string().min(32).optional(),
  // Or Visca Identity client-credentials tokens from the domain service.
  DOMAIN_USES_JWT_ISSUER: url.optional(),
  DOMAIN_USES_JWT_JWKS_URL: url.optional(),
  DOMAIN_USES_JWT_AUDIENCE: z.string().min(1).optional(),
  DOMAIN_USES_JWT_SCOPE: z.string().regex(/^[^\s]+$/u).default('mail:domain-uses'),
  DOMAIN_USES_JWT_CLIENT_ID: z.string().min(1).optional(),
  // Signed domain-service events (contract "Events"); optional cache invalidation.
  // One secret, or several separated by commas/spaces during a rotation; each at least 32 characters.
  DOMAIN_EVENTS_WEBHOOK_SECRET: z.string().optional(),
  // Products calling system mail and organization mailboxes: `town=<token> cast=<token>`.
  PRODUCT_SERVICE_TOKENS: z.string().default(''),
  // Shared state for organization mailboxes (send idempotency, hourly limits):
  // redis:// or rediss:// to Valkey. Unset: kept per process, so each replica counts alone.
  MAILBOX_STATE_REDIS_URL: z.string().regex(/^rediss?:\/\/\S+$/u).optional(),
  MAILBOX_STATE_KEY_PREFIX: z.string().regex(/^[A-Za-z0-9:_-]{1,64}$/u).default('mail-gateway:'),
  ORGANIZATION_MAILBOX_SENDS_PER_HOUR: z.coerce.number().int().min(1).max(10_000).default(20),
  // The highest hourly send limit a product may set on one mailbox.
  ORGANIZATION_MAILBOX_MAX_SENDS_PER_HOUR: z.coerce.number().int().min(1).max(10_000).default(100),
  // Recipients (to, cc and bcc, each address once) one mailbox may reach per hour, and per message.
  ORGANIZATION_MAILBOX_RECIPIENTS_PER_HOUR: z.coerce.number().int().min(1).max(100_000).default(200),
  ORGANIZATION_MAILBOX_MAX_RECIPIENTS: z.coerce.number().int().min(1).max(300).default(20),
  // Whose mailboxes a product's organization mailboxes may mail on this server:
  // `organization` (the sender's own organization; the default for every product)
  // or `server` (any local domain). `town=organization cast=server`.
  ORGANIZATION_MAILBOX_RECIPIENT_SCOPES: z.string().default(''),
  // Products whose organization mailboxes may mail outside this server once
  // MAIL_PUBLIC_DELIVERY_CONFIGURED is on: `town cast`. Empty: none.
  ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS: z.string().default(''),
  // Each product's secret(s) for signing outside-mail approvals: `town=<secret>[,<next>] cast=<secret>`.
  // A product without one cannot mail outside.
  ORGANIZATION_MAILBOX_APPROVAL_SECRETS: z.string().default(''),
  // Where each product is told of new mail in its organization mailboxes, and the
  // secret(s) the notice is signed with (the first signs): `town=https://…` and
  // `town=<secret>[,<next>]`. A product without a URL is not told.
  ORGANIZATION_MAILBOX_EVENT_URLS: z.string().default(''),
  ORGANIZATION_MAILBOX_EVENT_SECRETS: z.string().default(''),
  // Each product's readable agent mail domain: `town=agents.town.visca.ai`. An
  // organization claims one label under it (`acme.agents.town.visca.ai`) and its
  // mailboxes get addresses there. A product without one keeps `org-…` addresses.
  PRODUCT_AGENT_MAIL_DOMAINS: z.string().default(''),
  // Outside recipients per hour, per mailbox and per organization (every mailbox together).
  ORGANIZATION_MAILBOX_EXTERNAL_RECIPIENTS_PER_HOUR: z.coerce.number().int().min(1).max(10_000).default(10),
  ORGANIZATION_EXTERNAL_RECIPIENTS_PER_HOUR: z.coerce.number().int().min(1).max(100_000).default(50),
  // Permanent bounces / complaints in 24 hours that pause outside mail of one mailbox, or of its organization.
  ORGANIZATION_MAILBOX_EXTERNAL_PAUSE_BOUNCES: z.coerce.number().int().min(1).max(10_000).default(5),
  ORGANIZATION_MAILBOX_EXTERNAL_PAUSE_COMPLAINTS: z.coerce.number().int().min(1).max(10_000).default(2),
  ORGANIZATION_EXTERNAL_PAUSE_BOUNCES: z.coerce.number().int().min(1).max(100_000).default(20),
  ORGANIZATION_EXTERNAL_PAUSE_COMPLAINTS: z.coerce.number().int().min(1).max(100_000).default(5),
  // Bounce and complaint events from the sending provider: signing secret(s)
  // (Visca-Signature, like domain events) and/or the scope a service token needs.
  MAIL_FEEDBACK_WEBHOOK_SECRET: z.string().optional(),
  MAIL_FEEDBACK_JWT_SCOPE: z.string().regex(/^[^\s]+$/u).default('mail:feedback-events'),
  MAIL_FEEDBACK_JWT_CLIENT_ID: z.string().min(1).optional(),
  // Operators' token for /internal/external-mail/clear-automatic. Unset: that route answers 503.
  MAIL_ADMIN_TOKEN: z.string().min(32).optional(),
  // Agent mail domains publish receive-only records (MX, `v=spf1 -all`, `p=reject`) while
  // SYSTEM_MAIL_PROVIDER=disabled. Records are computed when read: on changes every existing domain's.
  MAIL_AGENT_DOMAINS_RECEIVE_ONLY: z.enum(['true', 'false']).default('false'),
  MAIL_DKIM_SELECTOR_PREFIX: z.string().trim().regex(/^[a-z][a-z0-9-]{0,20}$/u).default('visca'),
  MAIL_FROM_LABEL: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u).default('bounce'),
  MAIL_DMARC_REPORT_ADDRESS: z.string().trim().regex(/^[^\s@;,]+@[a-z0-9.-]+$/iu).optional(),
  // Domains served by the platform; never accepted as customer mail domains.
  PLATFORM_DOMAINS: z.string().default('visca.ai'),

  // Sending provider for system mail and customer agent domains.
  SYSTEM_MAIL_PROVIDER: z.enum(['disabled', 'ses']).default('disabled'),
  SES_REGION: z.string().trim().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/u).optional(),
  SES_ACCOUNT_ID: z.string().trim().regex(/^\d{12}$/u).optional(),
  SES_CONFIGURATION_SET: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/u).optional(),
  SES_TENANT_PREFIX: z.string().trim().regex(/^[A-Za-z0-9_-]{0,20}$/u).default('visca-org-'),
  SYSTEM_MAIL_PLATFORM_FROM: z.string().trim().regex(/^[a-z0-9._+-]+@[a-z0-9.-]+$/u).default('noreply@send.visca.ai'),
  // Exact hosts each product's system-mail links may use, besides the owner's own active web hostnames:
  // `town=town.visca.ai,town-gateway.visca.ai cast=cast.latticeruntime.com`. No wildcards.
  SYSTEM_MAIL_LINK_HOSTS: z.string().default('town=town.visca.ai,town-gateway.visca.ai cast=cast.latticeruntime.com'),
  // Words callers may not use in names or text (impersonation), and the owners
  // (`<tenant_id>:<organization_id>`, the platform's own organizations) that may.
  SYSTEM_MAIL_BRAND_WORDS: z.string().default('visca'),
  SYSTEM_MAIL_BRAND_NAME_OWNERS: z.string().default(''),
  // Per gateway replica, per hour.
  SYSTEM_MAIL_LIMIT_PER_ORGANIZATION: z.coerce.number().int().min(1).max(1_000_000).default(500),
  SYSTEM_MAIL_LIMIT_PER_PRODUCT_WITHOUT_ORGANIZATION: z.coerce.number().int().min(1).max(1_000_000).default(2000),
  SYSTEM_MAIL_LIMIT_PER_RECIPIENT: z.coerce.number().int().min(1).max(10_000).default(20),
  SYSTEM_MAIL_LOCAL_PART: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u).default('noreply'),

  // Domain service hostname resolution (client credentials, scope domains:resolve).
  DOMAIN_SERVICE_URL: url.optional(),
  DOMAIN_SERVICE_TOKEN_URL: url.optional(),
  DOMAIN_SERVICE_CLIENT_ID: z.string().min(1).optional(),
  DOMAIN_SERVICE_CLIENT_SECRET: z.string().min(16).optional(),
  DOMAIN_SERVICE_RESOURCE: z.string().min(1).optional(),
});

export type CustomerDomainsConfig = {
  domainUsesToken?: string;
  domainUsesJwt?: {
    issuer: string;
    jwksUrl: string;
    audience: string;
    scope: string;
    clientId?: string;
  };
  /** Every currently accepted event signing secret (rotation: add the new one first). */
  domainEventsWebhookSecrets: readonly string[];
  productServiceTokens: ReadonlyMap<string, 'town' | 'cast' | 'mail'>;
  /** Organization mailboxes: shared state and the default hourly send limit. */
  organizationMailboxes?: {
    stateRedisUrl?: string;
    stateKeyPrefix: string;
    sendsPerHour: number;
    maxSendsPerHour: number;
    recipientsPerHour: number;
    maxRecipients: number;
    recipientScopes: Readonly<Record<'town' | 'cast' | 'mail', RecipientScope>>;
    externalProducts: ReadonlySet<'town' | 'cast' | 'mail'>;
    approvalSecrets: Readonly<Partial<Record<'town' | 'cast' | 'mail', readonly string[]>>>;
    /** Products told of new mail in their mailboxes; see `organization-mailboxes/new-mail-events.ts`. */
    events?: ProductMailEventEndpoints;
    /** Each product's readable agent mail domain (`PRODUCT_AGENT_MAIL_DOMAINS`). */
    readableDomains?: Readonly<Partial<Record<'town' | 'cast' | 'mail', string>>>;
    externalRecipientsPerHour: number;
    organizationExternalRecipientsPerHour: number;
    feedbackThresholds: {
      mailboxBounces: number;
      mailboxComplaints: number;
      organizationBounces: number;
      organizationComplaints: number;
    };
  };
  /** Receive-only agent mail records while no sending provider is configured. */
  agentDomainsReceiveOnly?: boolean;
  /** Operators' token for clearing automatic outside-mail pauses. */
  mailAdminToken?: string;
  /** Bounce/complaint events: accepted signing secrets, and the service-token scope (with `domainUsesJwt`'s issuer). */
  mailFeedback?: {
    webhookSecrets: readonly string[];
    jwtScope: string;
    jwtClientId?: string;
  };
  dkimSelectorPrefix: string;
  mailFromLabel: string;
  dmarcReportAddress?: string;
  platformDomains: readonly string[];
  provider:
    | { kind: 'disabled' }
    | { kind: 'ses'; region: string; accountId: string; configurationSetName: string; tenantPrefix: string };
  platformFromAddress: string;
  systemMailLocalPart: string;
  systemMailLinkHosts: Readonly<Record<'town' | 'cast' | 'mail', readonly string[]>>;
  systemMailBrandWords: readonly string[];
  systemMailBrandNameOwners: ReadonlySet<string>;
  systemMailLimits: { perOwnerPerHour: number; perProductWithoutOwnerPerHour: number; perRecipientPerHour: number };
  domainService?: {
    baseUrl: string;
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    resource?: string;
  };
};

export type ExternalRecipientAllowlist = {
  addresses: ReadonlySet<string>;
  domains: ReadonlySet<string>;
};

export type GatewayConfig = {
  port: number;
  mailDomain: string;
  legacyAgentMailDomains: readonly string[];
  castMailboxGatewayToken?: string;
  castDkimSelector: string;
  mailPublicDeliveryConfigured: boolean;
  castMailboxExternalDelivery: boolean;
  externalRecipientPolicy: 'allowlist' | 'open';
  externalRecipientAllowlist: ExternalRecipientAllowlist;
  castAgentMailWebhookUrl?: string;
  castMailboxWebhookSecret?: string;
  mailTelemetryWebhookSecret?: string;
  mailTelemetryWebhookConfigured: boolean;
  stalwartBaseUrl: string;
  stalwartPublicUrl: string;
  stalwartMailHost: string;
  stalwartSmtpSubmissionPort: number;
  stalwartImapPort: number;
  stalwartAdminUsername: string;
  stalwartAdminPassword: string;
  stalwartServerHostname: string;
  stalwartRequestTlsCertificate: boolean;
  stalwartAutoBootstrap: boolean;
  stalwartConfigureCastMail: boolean;
  customerDomains: CustomerDomainsConfig;
};

// Customer-domain settings are optional; an empty value means unset.
const OPTIONAL_CUSTOMER_DOMAIN_KEYS = new Set([
  'DOMAIN_USES_TOKEN', 'DOMAIN_USES_JWT_ISSUER', 'DOMAIN_USES_JWT_JWKS_URL', 'DOMAIN_USES_JWT_AUDIENCE',
  'DOMAIN_USES_JWT_CLIENT_ID', 'DOMAIN_EVENTS_WEBHOOK_SECRET', 'MAIL_DMARC_REPORT_ADDRESS',
  'SES_REGION', 'SES_ACCOUNT_ID', 'SES_CONFIGURATION_SET', 'DOMAIN_SERVICE_URL',
  'DOMAIN_SERVICE_TOKEN_URL', 'DOMAIN_SERVICE_CLIENT_ID', 'DOMAIN_SERVICE_CLIENT_SECRET',
  'DOMAIN_SERVICE_RESOURCE', 'MAIL_FEEDBACK_WEBHOOK_SECRET', 'MAIL_FEEDBACK_JWT_CLIENT_ID', 'MAIL_ADMIN_TOKEN',
]);

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = environmentSchema.parse(Object.fromEntries(
    Object.entries(environment).filter(([key, value]) =>
      !(OPTIONAL_CUSTOMER_DOMAIN_KEYS.has(key) && value?.trim() === '')),
  ));
  const mailDomain = validMailDomain(parsed.OPENAGENT_MAIL_DOMAIN, 'OPENAGENT_MAIL_DOMAIN');
  const legacyAgentMailDomains = [...new Set(
    parsed.LEGACY_AGENT_MAIL_DOMAINS.split(/[ ,]+/u)
      .filter(Boolean)
      .map((domain) => validMailDomain(domain, 'LEGACY_AGENT_MAIL_DOMAINS')),
  )];
  if (legacyAgentMailDomains.includes(mailDomain)) {
    throw new Error('LEGACY_AGENT_MAIL_DOMAINS must not include OPENAGENT_MAIL_DOMAIN');
  }

  return {
    port: parsed.PORT,
    mailDomain,
    legacyAgentMailDomains,
    ...(parsed.CAST_MAILBOX_GATEWAY_TOKEN
      ? { castMailboxGatewayToken: parsed.CAST_MAILBOX_GATEWAY_TOKEN }
      : {}),
    castDkimSelector: parsed.CAST_DKIM_SELECTOR.toLowerCase(),
    mailPublicDeliveryConfigured: parsed.MAIL_PUBLIC_DELIVERY_CONFIGURED === 'true',
    castMailboxExternalDelivery: parsed.CAST_MAILBOX_EXTERNAL_DELIVERY === 'true',
    externalRecipientPolicy: parsed.MAIL_EXTERNAL_RECIPIENT_POLICY,
    externalRecipientAllowlist: parseExternalRecipientAllowlist(parsed.MAIL_EXTERNAL_RECIPIENT_ALLOWLIST),
    ...(parsed.CAST_AGENT_MAIL_WEBHOOK_URL
      ? { castAgentMailWebhookUrl: parsed.CAST_AGENT_MAIL_WEBHOOK_URL }
      : {}),
    ...(parsed.CAST_MAILBOX_WEBHOOK_SECRET
      ? { castMailboxWebhookSecret: parsed.CAST_MAILBOX_WEBHOOK_SECRET }
      : {}),
    ...(parsed.MAIL_TELEMETRY_WEBHOOK_SECRET
      ? { mailTelemetryWebhookSecret: parsed.MAIL_TELEMETRY_WEBHOOK_SECRET }
      : {}),
    mailTelemetryWebhookConfigured: parsed.MAIL_TELEMETRY_WEBHOOK_CONFIGURED === 'true',
    stalwartBaseUrl: parsed.STALWART_BASE_URL,
    stalwartPublicUrl: parsed.STALWART_PUBLIC_URL,
    stalwartMailHost: parsed.STALWART_MAIL_HOST.toLowerCase(),
    stalwartSmtpSubmissionPort: parsed.STALWART_SMTP_SUBMISSION_PORT,
    stalwartImapPort: parsed.STALWART_IMAP_PORT,
    stalwartAdminUsername: parsed.STALWART_ADMIN_USERNAME,
    stalwartAdminPassword: parsed.STALWART_ADMIN_PASSWORD,
    stalwartServerHostname: (parsed.STALWART_SERVER_HOSTNAME ?? parsed.STALWART_MAIL_HOST).toLowerCase(),
    stalwartRequestTlsCertificate: parsed.STALWART_REQUEST_TLS_CERTIFICATE === 'true',
    stalwartAutoBootstrap: parsed.STALWART_AUTO_BOOTSTRAP === 'true',
    stalwartConfigureCastMail: parsed.STALWART_CONFIGURE_CAST_MAIL === 'true',
    customerDomains: customerDomainsConfig(parsed, mailDomain),
  };
}

function customerDomainsConfig(
  parsed: z.infer<typeof environmentSchema>,
  mailDomain: string,
): CustomerDomainsConfig {
  const platformDomains = [...new Set([
    mailDomain,
    ...parsed.PLATFORM_DOMAINS.split(/[ ,]+/u).filter(Boolean)
      .map((domain) => validMailDomain(domain, 'PLATFORM_DOMAINS')),
  ])];
  const platformFromDomain = parsed.SYSTEM_MAIL_PLATFORM_FROM.split('@')[1] ?? '';
  if (!platformDomains.some((domain) => platformFromDomain === domain || platformFromDomain.endsWith(`.${domain}`))) {
    throw new Error('SYSTEM_MAIL_PLATFORM_FROM must be under one of PLATFORM_DOMAINS');
  }

  let provider: CustomerDomainsConfig['provider'] = { kind: 'disabled' };
  if (parsed.SYSTEM_MAIL_PROVIDER === 'ses') {
    if (!parsed.SES_REGION || !parsed.SES_ACCOUNT_ID || !parsed.SES_CONFIGURATION_SET) {
      throw new Error('SYSTEM_MAIL_PROVIDER=ses requires SES_REGION, SES_ACCOUNT_ID and SES_CONFIGURATION_SET');
    }
    provider = {
      kind: 'ses',
      region: parsed.SES_REGION,
      accountId: parsed.SES_ACCOUNT_ID,
      configurationSetName: parsed.SES_CONFIGURATION_SET,
      tenantPrefix: parsed.SES_TENANT_PREFIX,
    };
  }

  const domainServiceValues = [
    parsed.DOMAIN_SERVICE_URL,
    parsed.DOMAIN_SERVICE_TOKEN_URL,
    parsed.DOMAIN_SERVICE_CLIENT_ID,
    parsed.DOMAIN_SERVICE_CLIENT_SECRET,
  ];
  if (domainServiceValues.some(Boolean) && !domainServiceValues.every(Boolean)) {
    throw new Error('DOMAIN_SERVICE_URL, DOMAIN_SERVICE_TOKEN_URL, DOMAIN_SERVICE_CLIENT_ID and DOMAIN_SERVICE_CLIENT_SECRET are set together');
  }

  if (Boolean(parsed.DOMAIN_USES_JWT_ISSUER) !== Boolean(parsed.DOMAIN_USES_JWT_AUDIENCE)) {
    throw new Error('DOMAIN_USES_JWT_ISSUER and DOMAIN_USES_JWT_AUDIENCE are set together');
  }

  return {
    ...(parsed.DOMAIN_USES_TOKEN ? { domainUsesToken: parsed.DOMAIN_USES_TOKEN } : {}),
    ...(parsed.DOMAIN_USES_JWT_ISSUER && parsed.DOMAIN_USES_JWT_AUDIENCE
      ? {
          domainUsesJwt: {
            issuer: parsed.DOMAIN_USES_JWT_ISSUER,
            jwksUrl: parsed.DOMAIN_USES_JWT_JWKS_URL ?? `${parsed.DOMAIN_USES_JWT_ISSUER}/jwks`,
            audience: parsed.DOMAIN_USES_JWT_AUDIENCE,
            scope: parsed.DOMAIN_USES_JWT_SCOPE,
            ...(parsed.DOMAIN_USES_JWT_CLIENT_ID ? { clientId: parsed.DOMAIN_USES_JWT_CLIENT_ID } : {}),
          },
        }
      : {}),
    domainEventsWebhookSecrets: parseWebhookSecrets(parsed.DOMAIN_EVENTS_WEBHOOK_SECRET ?? ''),
    productServiceTokens: parseProductServiceTokens(parsed.PRODUCT_SERVICE_TOKENS),
    organizationMailboxes: {
      ...(parsed.MAILBOX_STATE_REDIS_URL ? { stateRedisUrl: parsed.MAILBOX_STATE_REDIS_URL } : {}),
      stateKeyPrefix: parsed.MAILBOX_STATE_KEY_PREFIX,
      sendsPerHour: parsed.ORGANIZATION_MAILBOX_SENDS_PER_HOUR,
      maxSendsPerHour: parsed.ORGANIZATION_MAILBOX_MAX_SENDS_PER_HOUR,
      recipientsPerHour: parsed.ORGANIZATION_MAILBOX_RECIPIENTS_PER_HOUR,
      maxRecipients: parsed.ORGANIZATION_MAILBOX_MAX_RECIPIENTS,
      recipientScopes: parseRecipientScopes(parsed.ORGANIZATION_MAILBOX_RECIPIENT_SCOPES),
      externalProducts: parseProducts(parsed.ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS, 'ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS'),
      approvalSecrets: parseProductSecrets(parsed.ORGANIZATION_MAILBOX_APPROVAL_SECRETS, 'ORGANIZATION_MAILBOX_APPROVAL_SECRETS'),
      events: productEventEndpoints(
        parseProductEventUrls(parsed.ORGANIZATION_MAILBOX_EVENT_URLS, 'ORGANIZATION_MAILBOX_EVENT_URLS'),
        parseProductSecrets(parsed.ORGANIZATION_MAILBOX_EVENT_SECRETS, 'ORGANIZATION_MAILBOX_EVENT_SECRETS'),
      ),
      readableDomains: parseReadableDomains(parsed.PRODUCT_AGENT_MAIL_DOMAINS, mailDomain),
      externalRecipientsPerHour: parsed.ORGANIZATION_MAILBOX_EXTERNAL_RECIPIENTS_PER_HOUR,
      organizationExternalRecipientsPerHour: parsed.ORGANIZATION_EXTERNAL_RECIPIENTS_PER_HOUR,
      feedbackThresholds: {
        mailboxBounces: parsed.ORGANIZATION_MAILBOX_EXTERNAL_PAUSE_BOUNCES,
        mailboxComplaints: parsed.ORGANIZATION_MAILBOX_EXTERNAL_PAUSE_COMPLAINTS,
        organizationBounces: parsed.ORGANIZATION_EXTERNAL_PAUSE_BOUNCES,
        organizationComplaints: parsed.ORGANIZATION_EXTERNAL_PAUSE_COMPLAINTS,
      },
    },
    agentDomainsReceiveOnly: parsed.MAIL_AGENT_DOMAINS_RECEIVE_ONLY === 'true',
    ...(parsed.MAIL_ADMIN_TOKEN ? { mailAdminToken: parsed.MAIL_ADMIN_TOKEN } : {}),
    mailFeedback: {
      webhookSecrets: parseWebhookSecrets(parsed.MAIL_FEEDBACK_WEBHOOK_SECRET ?? '', 'MAIL_FEEDBACK_WEBHOOK_SECRET'),
      jwtScope: parsed.MAIL_FEEDBACK_JWT_SCOPE,
      ...(parsed.MAIL_FEEDBACK_JWT_CLIENT_ID ? { jwtClientId: parsed.MAIL_FEEDBACK_JWT_CLIENT_ID } : {}),
    },
    dkimSelectorPrefix: parsed.MAIL_DKIM_SELECTOR_PREFIX,
    mailFromLabel: parsed.MAIL_FROM_LABEL,
    ...(parsed.MAIL_DMARC_REPORT_ADDRESS ? { dmarcReportAddress: parsed.MAIL_DMARC_REPORT_ADDRESS.toLowerCase() } : {}),
    platformDomains,
    provider,
    platformFromAddress: parsed.SYSTEM_MAIL_PLATFORM_FROM,
    systemMailLocalPart: parsed.SYSTEM_MAIL_LOCAL_PART,
    systemMailLinkHosts: parseLinkHosts(parsed.SYSTEM_MAIL_LINK_HOSTS),
    systemMailBrandWords: parseBrandWords(parsed.SYSTEM_MAIL_BRAND_WORDS),
    systemMailBrandNameOwners: parseBrandNameOwners(parsed.SYSTEM_MAIL_BRAND_NAME_OWNERS),
    systemMailLimits: {
      perOwnerPerHour: parsed.SYSTEM_MAIL_LIMIT_PER_ORGANIZATION,
      perProductWithoutOwnerPerHour: parsed.SYSTEM_MAIL_LIMIT_PER_PRODUCT_WITHOUT_ORGANIZATION,
      perRecipientPerHour: parsed.SYSTEM_MAIL_LIMIT_PER_RECIPIENT,
    },
    ...(parsed.DOMAIN_SERVICE_URL && parsed.DOMAIN_SERVICE_TOKEN_URL &&
      parsed.DOMAIN_SERVICE_CLIENT_ID && parsed.DOMAIN_SERVICE_CLIENT_SECRET
      ? {
          domainService: {
            baseUrl: parsed.DOMAIN_SERVICE_URL,
            tokenUrl: parsed.DOMAIN_SERVICE_TOKEN_URL,
            clientId: parsed.DOMAIN_SERVICE_CLIENT_ID,
            clientSecret: parsed.DOMAIN_SERVICE_CLIENT_SECRET,
            ...(parsed.DOMAIN_SERVICE_RESOURCE ? { resource: parsed.DOMAIN_SERVICE_RESOURCE } : {}),
          },
        }
      : {}),
  };
}

export function parseBrandWords(value: string): string[] {
  const words = [...new Set(value.split(/[\s,]+/u).filter(Boolean).map((word) => word.toLowerCase()))];
  for (const word of words) {
    if (!/^\p{Ll}{3,32}$/u.test(word)) throw new Error('SYSTEM_MAIL_BRAND_WORDS entries must be single words of letters');
  }
  return words;
}

/** `<tenant_id>:<organization_id>` pairs, stored as owner keys. */
export function parseBrandNameOwners(value: string): Set<string> {
  const owners = new Set<string>();
  for (const entry of value.split(/[\s,]+/u).filter(Boolean)) {
    const [tenantId, organizationId, extra] = entry.split(':');
    if (!tenantId || !organizationId || extra !== undefined ||
      !isOpaqueId(tenantId) || !isOpaqueId(organizationId)) {
      throw new Error('SYSTEM_MAIL_BRAND_NAME_OWNERS entries must be <tenant_id>:<organization_id>');
    }
    owners.add(ownerKey({ tenantId, organizationId }));
  }
  return owners;
}

export function parseLinkHosts(value: string): Record<'town' | 'cast' | 'mail', string[]> {
  const hosts: Record<'town' | 'cast' | 'mail', string[]> = { town: [], cast: [], mail: [] };
  for (const entry of value.split(/\s+/u).filter(Boolean)) {
    const separator = entry.indexOf('=');
    const product = entry.slice(0, separator);
    if (separator < 0 || (product !== 'town' && product !== 'cast' && product !== 'mail')) {
      throw new Error('SYSTEM_MAIL_LINK_HOSTS entries must be <town|cast|mail>=<host>[,<host>]');
    }
    for (const host of entry.slice(separator + 1).split(',').filter(Boolean)) {
      const normalized = host.toLowerCase();
      if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(normalized)) {
        throw new Error('SYSTEM_MAIL_LINK_HOSTS hosts must be exact hostnames');
      }
      if (!hosts[product].includes(normalized)) hosts[product].push(normalized);
    }
  }
  return hosts;
}

export function parseWebhookSecrets(value: string, environmentName = 'DOMAIN_EVENTS_WEBHOOK_SECRET'): string[] {
  const secrets = [...new Set(value.split(/[ ,]+/u).filter(Boolean))];
  if (secrets.some((secret) => secret.length < 32)) {
    throw new Error(`${environmentName} entries must be at least 32 characters`);
  }
  return secrets;
}

/** `town=<secret>[,<secret>] cast=<secret>`; each secret at least 32 characters. */
export function parseProductSecrets(value: string, environmentName: string): Partial<Record<'town' | 'cast' | 'mail', string[]>> {
  const secrets: Partial<Record<'town' | 'cast' | 'mail', string[]>> = {};
  for (const entry of value.split(/\s+/u).filter(Boolean)) {
    const separator = entry.indexOf('=');
    const product = entry.slice(0, separator);
    if (separator < 0 || (product !== 'town' && product !== 'cast' && product !== 'mail')) {
      throw new Error(`${environmentName} entries must be <town|cast|mail>=<secret>[,<secret>]`);
    }
    const list = entry.slice(separator + 1).split(',').filter(Boolean);
    if (list.length === 0 || list.some((secret) => secret.length < 32)) {
      throw new Error(`${environmentName} secrets must be at least 32 characters`);
    }
    secrets[product] = [...new Set([...(secrets[product] ?? []), ...list])];
  }
  return secrets;
}

/**
 * `town=agents.town.visca.ai`: each product's readable agent mail domain. Each
 * must be a valid mail domain, not the platform agent domain or under it, and
 * no two products may share one.
 */
export function parseReadableDomains(value: string, mailDomain: string): Partial<Record<'town' | 'cast' | 'mail', string>> {
  const domains: Partial<Record<'town' | 'cast' | 'mail', string>> = {};
  for (const entry of value.split(/[ ,]+/u).filter(Boolean)) {
    const separator = entry.indexOf('=');
    const product = entry.slice(0, separator);
    if (separator < 0 || (product !== 'town' && product !== 'cast' && product !== 'mail')) {
      throw new Error('PRODUCT_AGENT_MAIL_DOMAINS entries must be <town|cast|mail>=<domain>');
    }
    const domain = validMailDomain(entry.slice(separator + 1), 'PRODUCT_AGENT_MAIL_DOMAINS');
    if (domain === mailDomain || domain.endsWith(`.${mailDomain}`) || mailDomain.endsWith(`.${domain}`)) {
      throw new Error('PRODUCT_AGENT_MAIL_DOMAINS must not overlap OPENAGENT_MAIL_DOMAIN');
    }
    if (Object.values(domains).some((other) => other === domain || other.endsWith(`.${domain}`) || domain.endsWith(`.${other}`))) {
      throw new Error('PRODUCT_AGENT_MAIL_DOMAINS must not overlap each other');
    }
    domains[product] = domain;
  }
  return domains;
}

/** `town cast`: product names separated by spaces or commas. */
export function parseProducts(value: string, environmentName: string): ReadonlySet<'town' | 'cast' | 'mail'> {
  const products = new Set<'town' | 'cast' | 'mail'>();
  for (const entry of value.split(/[ ,]+/u).filter(Boolean)) {
    if (entry !== 'town' && entry !== 'cast' && entry !== 'mail') {
      throw new Error(`${environmentName} entries must be town, cast or mail`);
    }
    products.add(entry);
  }
  return products;
}

/** `town=<token> cast=<token>`; each token at least 32 characters and distinct. */
/** Whose mailboxes an organization mailbox may mail on this server. */
export type RecipientScope = 'organization' | 'server';

/** `town=organization cast=server`; an unnamed product is `organization`. */
export function parseRecipientScopes(value: string): Readonly<Record<'town' | 'cast' | 'mail', RecipientScope>> {
  const scopes: Record<'town' | 'cast' | 'mail', RecipientScope> = { town: 'organization', cast: 'organization', mail: 'organization' };
  for (const entry of value.split(/[ ,]+/u).filter(Boolean)) {
    const [product, scope, ...rest] = entry.split('=');
    if (rest.length > 0 || (product !== 'town' && product !== 'cast' && product !== 'mail') ||
      (scope !== 'organization' && scope !== 'server')) {
      throw new Error('ORGANIZATION_MAILBOX_RECIPIENT_SCOPES entries must be <town|cast|mail>=<organization|server>');
    }
    scopes[product] = scope;
  }
  return scopes;
}

export function parseProductServiceTokens(value: string): ReadonlyMap<string, 'town' | 'cast' | 'mail'> {
  const tokens = new Map<string, 'town' | 'cast' | 'mail'>();
  for (const entry of value.split(/[ ,]+/u).filter(Boolean)) {
    const separator = entry.indexOf('=');
    const product = entry.slice(0, separator);
    const token = entry.slice(separator + 1);
    if (separator < 0 || (product !== 'town' && product !== 'cast' && product !== 'mail')) {
      throw new Error('PRODUCT_SERVICE_TOKENS entries must be <town|cast|mail>=<token>');
    }
    if (token.length < 32) throw new Error('PRODUCT_SERVICE_TOKENS tokens must be at least 32 characters');
    if (tokens.has(token)) throw new Error('PRODUCT_SERVICE_TOKENS tokens must be distinct');
    tokens.set(token, product);
  }
  return tokens;
}

// Entries are separated by spaces or commas. `name@example.com` admits one
// address; `@example.com` admits every address at exactly that domain (not its
// subdomains). There is no wildcard. Anything else stops the gateway from starting.
export function parseExternalRecipientAllowlist(value: string): ExternalRecipientAllowlist {
  const addresses = new Set<string>();
  const domains = new Set<string>();
  for (const entry of value.split(/[ ,]+/u).filter(Boolean)) {
    const separator = entry.lastIndexOf('@');
    if (separator < 0) {
      throw new Error('MAIL_EXTERNAL_RECIPIENT_ALLOWLIST entries must be name@domain or @domain');
    }
    const localPart = entry.slice(0, separator);
    const domain = validMailDomain(entry.slice(separator + 1), 'MAIL_EXTERNAL_RECIPIENT_ALLOWLIST');
    if (!localPart) {
      domains.add(domain);
    } else if (/^[^\s@<>(),;:"\\[\]*]{1,64}$/u.test(localPart)) {
      addresses.add(`${localPart.toLowerCase()}@${domain}`);
    } else {
      throw new Error('MAIL_EXTERNAL_RECIPIENT_ALLOWLIST contains an invalid address');
    }
  }
  return { addresses, domains };
}

function validMailDomain(value: string, environmentName: string): string {
  const domain = value.trim().toLowerCase();
  if (
    domain.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(domain)
  ) {
    throw new Error(`${environmentName} contains an invalid mail domain: ${value}`);
  }
  return domain;
}
