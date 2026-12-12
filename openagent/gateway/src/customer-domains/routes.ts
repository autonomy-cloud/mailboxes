import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

import { ZodError } from 'zod';

import {
  clearAutomaticPauseSchema,
  externalMailPauseSchema,
  externalMailResumeSchema,
  externalMailStatusSchema,
  organizationMailboxAliasRemoveSchema,
  organizationMailboxEnsureSchema,
  organizationMailboxLabelSchema,
  organizationMailboxMessageGetSchema,
  organizationMailboxMessagesListSchema,
  organizationMailboxRetireSchema,
  organizationMailboxSendLimitSchema,
  organizationMailboxSendSchema,
} from '../cast-mailbox-api.js';
import {
  DEFAULT_FEEDBACK_THRESHOLDS,
  ExternalMailControls,
  ExternalMailPausedError,
  feedbackEventsSchema,
} from '../organization-mailboxes/external-mail.js';
import { ExternalApprovalError } from '../organization-mailboxes/approval.js';
import {
  ExternalSendLimitError,
  IdempotencyKeyInFlightError,
  MailboxIdempotencyKeyReusedError,
  MailboxSendLimitError,
  OrganizationMailboxSender,
} from '../organization-mailboxes/send.js';
import { MemoryMailboxStateStore, type MailboxStateStore } from '../organization-mailboxes/state-store.js';
import {
  ExternalMailRefusedError,
  InvalidMailboxOwnerError,
  InvalidMessageCursorError,
  InvalidReadableLabelError,
  MailboxAliasRefusedError,
  ReadableDomainNotConfiguredError,
  ReadableLabelTakenError,
  MessageNotFoundError,
  type StalwartClient,
} from '../stalwart-client.js';
import {
  AliasTakenError,
  MailboxDestroyedError,
  MailboxNotFoundError,
  MailboxOwnedElsewhereError,
  PermanentAddressError,
  RecipientLimitError,
  RecipientOutsideScopeError,
  SendLimitTooHighError,
  SenderNotAllowedError,
} from '../organization-mailboxes/marker.js';
import { parseDomainEvent, verifyDomainEventSignature } from './domain-service-client.js';
import { domainUseRequestSchema, DomainUseConflictError } from './domain-uses.js';
import { HostnameRefusedError, isOpaqueId } from './hostnames.js';
import type { CustomerDomains } from './index.js';
import { SendingPausedError } from './sending-provider.js';
import { ServiceJwtVerifier } from './service-jwt.js';
import {
  BrandNameRefusedError,
  IdempotencyKeyReusedError,
  OwnerIncompleteError,
  RateLimitedError,
  systemMailSendSchema,
  TemplateLinkRefusedError,
} from './system-mail.js';
import type { Product } from './templates.js';

type OrganizationMailboxes = Pick<
  StalwartClient,
  | 'ensureOrganizationMailbox'
  | 'retireOrganizationMailbox'
  | 'destroyOrganizationMailbox'
  | 'sendOrganizationMailbox'
  | 'setOrganizationMailboxSendLimit'
  | 'listOrganizationMailboxMessages'
  | 'getOrganizationMailboxMessage'
  | 'removeOrganizationMailboxAlias'
  | 'assertOrganizationMailbox'
  | 'assertOrganizationHeldBy'
  | 'claimReadableLabel'
  | 'isReadableLabelDomain'
  | 'readableAgentMailRecords'
>;

export type RouteHandler = (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<boolean>;

/**
 * Routes of the customer-domain features. Returns false for paths it does not
 * own. Errors it does not recognise propagate to the server's handler, which
 * keeps the existing refusal mapping (external mail refusals stay 403).
 */
export function customerDomainRoutes(input: {
  customerDomains: CustomerDomains;
  mailboxes: OrganizationMailboxes;
  /** Shared send idempotency and hourly counts; per process when absent. */
  mailboxState?: MailboxStateStore;
  /** `MAIL_PUBLIC_DELIVERY_CONFIGURED`: whether any mail may leave this server. */
  publicDelivery?: boolean;
  /** Verifies service tokens for bounce/complaint events; built from config when absent. */
  feedbackVerifier?: Pick<ServiceJwtVerifier, 'verify'>;
  log?: (entry: Record<string, unknown>) => void;
}): RouteHandler {
  const { customerDomains, mailboxes } = input;
  const { config } = customerDomains;
  const limits = config.organizationMailboxes;
  const maxSendsPerHour = limits?.maxSendsPerHour ?? 100;
  const log = input.log ?? ((entry: Record<string, unknown>) => console.info(JSON.stringify(entry)));
  const state = input.mailboxState ?? new MemoryMailboxStateStore();
  const controls = new ExternalMailControls({ state, thresholds: limits?.feedbackThresholds ?? DEFAULT_FEEDBACK_THRESHOLDS });
  const externalProducts = limits?.externalProducts ?? new Set<Product>();
  const sender = new OrganizationMailboxSender({
    client: mailboxes,
    state,
    controls,
    log,
    limits: {
      sendsPerHour: limits?.sendsPerHour ?? 20,
      recipientsPerHour: limits?.recipientsPerHour ?? 200,
      maxRecipients: limits?.maxRecipients ?? 20,
      recipientScopes: limits?.recipientScopes ?? { town: 'organization', cast: 'organization', mail: 'organization' },
      externalProducts,
      externalRecipientsPerHour: limits?.externalRecipientsPerHour ?? 10,
      organizationExternalRecipientsPerHour: limits?.organizationExternalRecipientsPerHour ?? 50,
      approvalSecrets: limits?.approvalSecrets ?? {},
    },
  });
  const feedbackSecrets = config.mailFeedback?.webhookSecrets ?? [];
  // A service token is accepted only from the one pinned client.
  const feedbackVerifier = input.feedbackVerifier ?? (config.domainUsesJwt && config.mailFeedback?.jwtClientId
    ? new ServiceJwtVerifier({
        issuer: config.domainUsesJwt.issuer,
        jwksUrl: config.domainUsesJwt.jwksUrl,
        audience: config.domainUsesJwt.audience,
        scope: config.mailFeedback.jwtScope,
        clientId: config.mailFeedback.jwtClientId,
      })
    : undefined);
  const checkedSendLimit = (value: number | undefined) => {
    if (value !== undefined && value > maxSendsPerHour) throw new SendLimitTooHighError(maxSendsPerHour);
    return value;
  };
  const processedEvents = new Map<string, number>();

  return async (request, response, url) => {
    try {
      return await route(request, response, url);
    } catch (error) {
      const mapped = mapError(error);
      if (!mapped) throw error;
      json(response, mapped.status, { error: mapped.code, message: mapped.message, ...mapped.extra },
        mapped.retryAfterSeconds ? { 'Retry-After': String(mapped.retryAfterSeconds) } : {});
      return true;
    }
  };

  async function route(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    // Records provider: domain service only.
    if (url.pathname === '/internal/domain-uses' && request.method === 'POST') {
      if (!(await authorizeDomainService(request, response))) return true;
      const body = domainUseRequestSchema.parse(await readJson(request));
      const result = await customerDomains.domainUses.provision(body);
      log({
        level: 'info',
        event: 'domain_use.provisioned',
        useId: body.use_id,
        tenantId: body.tenant_id,
        organizationId: body.organization_id,
        hostname: body.hostname,
        purpose: body.purpose,
        created: result.created,
      });
      json(response, result.created ? 201 : 200, { records: result.records });
      return true;
    }
    const useMatch = url.pathname.match(/^\/internal\/domain-uses\/([^/]+)$/u);
    if (useMatch) {
      if (!(await authorizeDomainService(request, response))) return true;
      let useId = '';
      try {
        useId = decodeURIComponent(useMatch[1] ?? '');
      } catch {
        useId = '';
      }
      if (!isOpaqueId(useId)) throw new RouteError(400, 'invalid_request', 'Invalid use id');
      if (request.method === 'GET') {
        const status = await customerDomains.domainUses.status(useId);
        if (!status) json(response, 404, { error: 'not_found' });
        else json(response, 200, status);
        return true;
      }
      if (request.method === 'DELETE') {
        const result = await customerDomains.domainUses.remove(useId);
        log({ level: 'info', event: 'domain_use.removed', useId, removed: result.removed });
        response.writeHead(204, { 'Cache-Control': 'no-store' });
        response.end();
        return true;
      }
      return false;
    }

    // Signed domain-service events: drop cached readiness for the hostname.
    if (url.pathname === '/v1/domain-events' && request.method === 'POST') {
      if (config.domainEventsWebhookSecrets.length === 0) {
        json(response, 503, { error: 'service_not_configured', message: 'Domain events are not configured' });
        return true;
      }
      const raw = await readBody(request, 64 * 1024);
      const signature = request.headers['visca-signature'];
      if (!verifyDomainEventSignature(
        typeof signature === 'string' ? signature : undefined,
        raw,
        config.domainEventsWebhookSecrets,
      )) {
        json(response, 401, { error: 'invalid_signature' });
        return true;
      }
      const event = parseDomainEvent(parseJson(raw));
      const now = Date.now();
      for (const [id, at] of processedEvents) if (now - at > 72 * 3_600_000) processedEvents.delete(id);
      const duplicate = processedEvents.has(event.id);
      processedEvents.set(event.id, now);
      if (!duplicate) customerDomains.systemMail.invalidate(event.data.hostname.toLowerCase());
      json(response, 202, { accepted: true, duplicate });
      return true;
    }

    // Bounce and complaint events of outside mail, from the sending provider's
    // event pipeline: signed like domain events, or a service token.
    if (url.pathname === '/internal/mail-feedback-events' && request.method === 'POST') {
      if (feedbackSecrets.length === 0 && !feedbackVerifier) {
        json(response, 503, { error: 'service_not_configured', message: 'Mail feedback events are not configured' });
        return true;
      }
      const raw = await readBody(request, 256 * 1024);
      const signature = request.headers['visca-signature'];
      const signed = feedbackSecrets.length > 0 && verifyDomainEventSignature(
        typeof signature === 'string' ? signature : undefined, raw, feedbackSecrets);
      if (!signed && !(feedbackVerifier && await feedbackVerifier.verify(bearerToken(request)))) {
        json(response, 401, { error: 'invalid_signature' });
        return true;
      }
      const body = feedbackEventsSchema.parse(parseJson(raw));
      const result = await controls.ingest(body.events);
      log({
        level: 'info',
        event: 'organization_mailbox.feedback_events',
        received: body.events.length,
        accepted: result.accepted,
        duplicates: result.duplicates,
        unmatched: result.unmatched,
      });
      for (const paused of result.paused) {
        log({ level: 'warn', event: 'organization_mailbox.external_mail_auto_paused', ...paused });
      }
      json(response, 202, result);
      return true;
    }

    // The DNS records each readable agent mail domain needs, for operators.
    if (url.pathname === '/internal/agent-mail-domains/records' && request.method === 'GET') {
      if (!config.mailAdminToken) {
        json(response, 503, { error: 'service_not_configured', message: 'The mail admin token is not configured' });
        return true;
      }
      if (!constantTimeEqual(bearerToken(request), config.mailAdminToken)) {
        json(response, 401, { error: 'invalid_token', message: 'Valid bearer token required' });
        return true;
      }
      json(response, 200, { domains: await mailboxes.readableAgentMailRecords() });
      return true;
    }

    // Clearing an automatic (bounce/complaint) pause is a person's decision,
    // taken through the operators' admin token, never by a product.
    if (url.pathname === '/internal/external-mail/clear-automatic' && request.method === 'POST') {
      if (!config.mailAdminToken) {
        json(response, 503, { error: 'service_not_configured', message: 'The mail admin token is not configured' });
        return true;
      }
      if (!constantTimeEqual(bearerToken(request), config.mailAdminToken)) {
        json(response, 401, { error: 'invalid_token', message: 'Valid bearer token required' });
        return true;
      }
      const body = clearAutomaticPauseSchema.parse(await readJson(request));
      const scope = {
        owner: { tenantId: body.tenant_id, organizationId: body.organization_id },
        ...(body.mailbox_id ? { mailboxId: body.mailbox_id } : {}),
      };
      const pauses = await controls.resume(scope, 'feedback');
      log({
        level: 'warn', event: 'organization_mailbox.external_mail_automatic_pause_cleared', ...scopeLog(body),
        clearedBy: body.cleared_by, reason: body.reason, stillPaused: pauses.length > 0,
      });
      json(response, 200, { scope: body.mailbox_id ? 'mailbox' : 'organization', paused: pauses.length > 0, pauses });
      return true;
    }

    // Product calls.
    if (url.pathname === '/v1/system-mail/send' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = systemMailSendSchema.parse(await readJson(request));
      const result = await customerDomains.systemMail.send(product, body, idempotencyKey(request));
      log({
        level: 'info',
        event: 'system_mail.sent',
        product,
        template: body.template,
        tenantId: body.tenant_id,
        organizationId: body.organization_id,
        senderKind: result.sender.kind,
        senderHostname: result.sender.hostname,
        messageId: result.message_id,
      });
      json(response, 202, result);
      return true;
    }
    // Organization mailboxes: each is bound to the product that created it,
    // and a product's token reaches only its own (others answer 404).
    if (url.pathname === '/v1/organization-mailboxes/ensure' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = organizationMailboxEnsureSchema.parse(await readJson(request));
      checkedSendLimit(body.sends_per_hour);
      const owner = { tenantId: body.tenant_id, organizationId: body.organization_id };
      const mailbox = await mailboxes.ensureOrganizationMailbox({
        owner,
        mailboxId: body.mailbox_id,
        product,
        displayName: body.display_name,
        aliases: body.aliases,
        ...(body.sends_per_hour === undefined ? {} : { sendsPerHour: body.sends_per_hour }),
      // A label domain is the organization's once it holds it (the client
      // checks the tenant); a customer agent domain must also be active.
      }, async (hostname) => mailboxes.isReadableLabelDomain(hostname, product) ||
        customerDomains.agentDomainActive(owner, hostname));
      json(response, mailbox.created ? 201 : 200, mailbox);
      return true;
    }
    // The organization's readable label: `<label>.<product's readable domain>`.
    if (url.pathname === '/v1/organization-mailboxes/label' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = organizationMailboxLabelSchema.parse(await readJson(request));
      const claimed = await mailboxes.claimReadableLabel({
        owner: { tenantId: body.tenant_id, organizationId: body.organization_id },
        product,
        label: body.label,
      });
      log({
        level: 'info', event: 'organization_mailbox.readable_label', product,
        tenantId: body.tenant_id, organizationId: body.organization_id, domain: claimed.domain, created: claimed.created,
      });
      json(response, claimed.created ? 201 : 200, claimed);
      return true;
    }
    if (url.pathname === '/v1/organization-mailboxes/aliases/remove' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = organizationMailboxAliasRemoveSchema.parse(await readJson(request));
      const result = await mailboxes.removeOrganizationMailboxAlias({
        owner: { tenantId: body.tenant_id, organizationId: body.organization_id },
        mailboxId: body.mailbox_id,
        product,
        alias: body.alias,
      });
      log({
        level: 'info',
        event: 'organization_mailbox.alias_removed',
        product,
        tenantId: body.tenant_id,
        organizationId: body.organization_id,
        mailboxId: body.mailbox_id,
        aliasDomain: result.alias.slice(result.alias.lastIndexOf('@') + 1),
        removed: result.removed,
      });
      json(response, 200, result);
      return true;
    }
    if (url.pathname === '/v1/organization-mailboxes/retire' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = organizationMailboxRetireSchema.parse(await readJson(request));
      json(response, 200, await mailboxes.retireOrganizationMailbox({
        owner: { tenantId: body.tenant_id, organizationId: body.organization_id },
        mailboxId: body.mailbox_id,
        product,
      }));
      return true;
    }
    if (url.pathname === '/v1/organization-mailboxes/destroy' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = organizationMailboxRetireSchema.parse(await readJson(request));
      const result = await mailboxes.destroyOrganizationMailbox({
        owner: { tenantId: body.tenant_id, organizationId: body.organization_id },
        mailboxId: body.mailbox_id,
        product,
      });
      log({
        level: 'info',
        event: 'organization_mailbox.destroyed',
        product,
        tenantId: body.tenant_id,
        organizationId: body.organization_id,
        destroyed: result.destroyed,
      });
      json(response, 200, result);
      return true;
    }
    if (url.pathname === '/v1/organization-mailboxes/send' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const { tenant_id: tenantId, organization_id: organizationId, mailbox_id: mailboxId, ...content } =
        organizationMailboxSendSchema.parse(await readJson(request, 16 * 1024 * 1024));
      const result = await sender.send({
        owner: { tenantId, organizationId },
        mailboxId,
        product,
        ...content,
      }, idempotencyKey(request));
      log({
        level: 'info',
        event: 'organization_mailbox.sent',
        product,
        tenantId,
        organizationId,
        mailboxId,
        messageId: result.messageId,
        externalRecipientCount: result.externalRecipientCount,
      });
      json(response, 202, result);
      return true;
    }
    // Outside-mail kill switches. A mailbox scope reaches only the product's
    // own mailboxes; the organization scope pauses every mailbox of it.
    if (url.pathname === '/v1/organization-mailboxes/external-mail/pause' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = externalMailPauseSchema.parse(await readJson(request));
      const scope = await pauseScope(product, body);
      const pauses = await controls.pause(scope, product, body.reason);
      log({ level: 'warn', event: 'organization_mailbox.external_mail_paused', product, ...scopeLog(body) });
      json(response, 200, { scope: body.mailbox_id ? 'mailbox' : 'organization', paused: pauses.length > 0, pauses });
      return true;
    }
    if (url.pathname === '/v1/organization-mailboxes/external-mail/resume' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = externalMailResumeSchema.parse(await readJson(request));
      const scope = await pauseScope(product, body);
      const pauses = await controls.resume(scope, product);
      log({ level: 'info', event: 'organization_mailbox.external_mail_resumed', product, ...scopeLog(body), stillPaused: pauses.length > 0 });
      json(response, 200, { scope: body.mailbox_id ? 'mailbox' : 'organization', paused: pauses.length > 0, pauses });
      return true;
    }
    if (url.pathname === '/v1/organization-mailboxes/external-mail/status' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = externalMailStatusSchema.parse(await readJson(request));
      const scope = await pauseScope(product, body);
      const pauses = await controls.pauses(scope);
      json(response, 200, {
        external_enabled: (input.publicDelivery ?? false) && externalProducts.has(product),
        organization: { paused: pauses.organization.length > 0, pauses: pauses.organization },
        ...(pauses.mailbox ? { mailbox: { paused: pauses.mailbox.length > 0, pauses: pauses.mailbox } } : {}),
      });
      return true;
    }
    if (url.pathname === '/v1/organization-mailboxes/send-limit' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = organizationMailboxSendLimitSchema.parse(await readJson(request));
      checkedSendLimit(body.sends_per_hour);
      json(response, 200, await mailboxes.setOrganizationMailboxSendLimit({
        owner: { tenantId: body.tenant_id, organizationId: body.organization_id },
        mailboxId: body.mailbox_id,
        product,
        sendsPerHour: body.sends_per_hour,
      }));
      return true;
    }
    if (url.pathname === '/v1/organization-mailboxes/messages/list' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = organizationMailboxMessagesListSchema.parse(await readJson(request));
      json(response, 200, await mailboxes.listOrganizationMailboxMessages({
        owner: { tenantId: body.tenant_id, organizationId: body.organization_id },
        mailboxId: body.mailbox_id,
        product,
        limit: body.limit,
        ...(body.cursor === undefined ? {} : { cursor: body.cursor }),
      }));
      return true;
    }
    if (url.pathname === '/v1/organization-mailboxes/messages/get' && request.method === 'POST') {
      const product = authorizeProduct(request, response);
      if (!product) return true;
      const body = organizationMailboxMessageGetSchema.parse(await readJson(request));
      json(response, 200, await mailboxes.getOrganizationMailboxMessage({
        owner: { tenantId: body.tenant_id, organizationId: body.organization_id },
        mailboxId: body.mailbox_id,
        product,
        messageId: body.message_id,
      }));
      return true;
    }
    return false;
  }

  async function pauseScope(
    product: Product,
    body: { tenant_id: string; organization_id: string; mailbox_id?: string | undefined },
  ): Promise<{ owner: { tenantId: string; organizationId: string }; mailboxId?: string }> {
    const owner = { tenantId: body.tenant_id, organizationId: body.organization_id };
    if (!body.mailbox_id) {
      // The organization scope only for a product that holds a mailbox in it.
      await mailboxes.assertOrganizationHeldBy(owner, product);
      return { owner };
    }
    await mailboxes.assertOrganizationMailbox({ owner, mailboxId: body.mailbox_id, product });
    return { owner, mailboxId: body.mailbox_id };
  }

  function authorizeProduct(request: IncomingMessage, response: ServerResponse): Product | undefined {
    if (config.productServiceTokens.size === 0) {
      json(response, 503, { error: 'service_not_configured', message: 'Product authentication is not configured' });
      return undefined;
    }
    const supplied = bearerToken(request);
    let product: Product | undefined;
    // Compare against every token so timing does not reveal which product matched.
    for (const [token, name] of config.productServiceTokens) {
      if (constantTimeEqual(supplied, token)) product = name;
    }
    if (!product) json(response, 401, { error: 'invalid_token', message: 'Valid bearer token required' });
    return product;
  }

  /** The shared token (local and transition) or a Visca Identity service token. */
  async function authorizeDomainService(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const verifier = customerDomains.domainUsesVerifier;
    if (!config.domainUsesToken && !verifier) {
      json(response, 503, { error: 'service_not_configured', message: 'Service authentication is not configured' });
      return false;
    }
    const supplied = bearerToken(request);
    if (config.domainUsesToken && constantTimeEqual(supplied, config.domainUsesToken)) return true;
    if (verifier && await verifier.verify(supplied)) return true;
    json(response, 401, { error: 'invalid_token', message: 'Valid bearer token required' });
    return false;
  }
}

function scopeLog(body: { tenant_id: string; organization_id: string; mailbox_id?: string | undefined }): Record<string, unknown> {
  return {
    scope: body.mailbox_id ? 'mailbox' : 'organization',
    tenantId: body.tenant_id,
    organizationId: body.organization_id,
    ...(body.mailbox_id ? { mailboxId: body.mailbox_id } : {}),
  };
}

function idempotencyKey(request: IncomingMessage): string | undefined {
  const header = request.headers['idempotency-key'];
  if (header !== undefined && (typeof header !== 'string' || !/^[\x21-\x7e]{1,128}$/u.test(header))) {
    throw new RouteError(400, 'invalid_request', 'Idempotency-Key must be 1-128 visible ASCII characters');
  }
  return header;
}

class RouteError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

function mapError(error: unknown): {
  status: number; code: string; message: string; retryAfterSeconds?: number; extra?: Record<string, unknown>;
} | undefined {
  if (error instanceof RouteError) return { status: error.status, code: error.code, message: error.message };
  if (error instanceof ZodError) {
    return { status: 400, code: 'invalid_request', message: 'Request body does not match the API contract' };
  }
  if (error instanceof HostnameRefusedError) return { status: 422, code: error.code, message: error.message };
  if (error instanceof DomainUseConflictError) return { status: 409, code: error.code, message: error.message };
  if (error instanceof SendingPausedError) {
    return { status: 409, code: 'organization_sending_paused', message: error.message };
  }
  if (error instanceof RateLimitedError) {
    return { status: 429, code: 'rate_limited', message: error.message, retryAfterSeconds: error.retryAfterSeconds };
  }
  if (error instanceof BrandNameRefusedError) return { status: 422, code: 'brand_name_not_allowed', message: error.message };
  if (error instanceof IdempotencyKeyReusedError) return { status: 422, code: 'idempotency_key_reused', message: error.message };
  if (error instanceof TemplateLinkRefusedError) return { status: 422, code: 'link_not_allowed', message: error.message };
  if (error instanceof OwnerIncompleteError) return { status: 422, code: 'owner_incomplete', message: error.message };
  if (error instanceof InvalidMailboxOwnerError) return { status: 422, code: 'invalid_owner', message: error.message };
  if (error instanceof MailboxAliasRefusedError) return { status: 409, code: 'alias_domain_not_active', message: error.message };
  if (error instanceof ReadableLabelTakenError) return { status: 409, code: 'label_taken', message: error.message };
  if (error instanceof InvalidReadableLabelError) return { status: 422, code: 'invalid_label', message: error.message };
  if (error instanceof ReadableDomainNotConfiguredError) {
    return { status: 409, code: 'readable_domain_not_configured', message: error.message };
  }
  if (error instanceof MailboxNotFoundError) return { status: 404, code: 'mailbox_not_found', message: error.message };
  if (error instanceof MailboxOwnedElsewhereError) return { status: 409, code: 'mailbox_owned_elsewhere', message: error.message };
  if (error instanceof MailboxDestroyedError) return { status: 409, code: 'mailbox_destroyed', message: error.message };
  if (error instanceof PermanentAddressError) return { status: 409, code: 'permanent_address', message: error.message };
  if (error instanceof AliasTakenError) return { status: 409, code: 'alias_taken', message: error.message };
  if (error instanceof SenderNotAllowedError) return { status: 422, code: 'sender_not_allowed', message: error.message };
  if (error instanceof RecipientOutsideScopeError) return { status: 403, code: 'recipient_outside_organization', message: error.message };
  if (error instanceof RecipientLimitError) return { status: 422, code: 'recipient_limit_exceeded', message: error.message };
  if (error instanceof SendLimitTooHighError) return { status: 422, code: 'send_limit_too_high', message: error.message };
  // As the server's own handler answers it: the code, never the addresses.
  if (error instanceof ExternalMailRefusedError) {
    return {
      status: 403, code: error.code, message: error.message,
      ...(error.recipients.length > 0 ? { extra: { recipients: error.recipients } } : {}),
    };
  }
  if (error instanceof ExternalApprovalError) {
    return {
      status: 403, code: error.code, message: error.message,
      ...(error.recipients.length > 0 ? { extra: { recipients: error.recipients } } : {}),
    };
  }
  if (error instanceof ExternalMailPausedError) {
    return { status: 409, code: 'external_mail_paused', message: error.message, extra: { scope: error.scope, sources: error.sources } };
  }
  if (error instanceof ExternalSendLimitError) {
    return {
      status: 429, code: 'external_send_limit_reached', message: error.message,
      retryAfterSeconds: error.retryAfterSeconds, extra: { scope: error.scope },
    };
  }
  if (error instanceof MessageNotFoundError) return { status: 404, code: 'message_not_found', message: error.message };
  if (error instanceof InvalidMessageCursorError) return { status: 400, code: 'invalid_cursor', message: error.message };
  if (error instanceof MailboxSendLimitError) {
    return { status: 429, code: 'send_limit_reached', message: error.message, retryAfterSeconds: error.retryAfterSeconds };
  }
  if (error instanceof MailboxIdempotencyKeyReusedError) return { status: 422, code: 'idempotency_key_reused', message: error.message };
  if (error instanceof IdempotencyKeyInFlightError) {
    return { status: 409, code: 'idempotency_key_in_flight', message: error.message, retryAfterSeconds: 1 };
  }
  return undefined;
}

function constantTimeEqual(supplied: string | undefined, expected: string): boolean {
  if (!supplied) return false;
  const left = createHash('sha256').update(supplied, 'utf8').digest();
  const right = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(left, right);
}

function bearerToken(request: IncomingMessage): string | undefined {
  return parseBearerToken(request.headers.authorization);
}

/** `Bearer <token>`, case-insensitive scheme; parsed in linear time without a regex. */
export function parseBearerToken(header: string | undefined): string | undefined {
  if (!header || header.length < 8 || header.slice(0, 6).toLowerCase() !== 'bearer') return undefined;
  const separator = header.charAt(6);
  if (separator !== ' ' && separator !== '\t') return undefined;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : undefined;
}

async function readJson(request: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  return parseJson(await readBody(request, maxBytes));
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) throw new RouteError(413, 'invalid_request', 'Request body is too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new RouteError(400, 'invalid_request', 'Request body must be valid JSON');
  }
}

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}
