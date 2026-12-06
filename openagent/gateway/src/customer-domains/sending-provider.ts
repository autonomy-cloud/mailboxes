import {
  AlreadyExistsException,
  CreateEmailIdentityCommand,
  CreateTenantCommand,
  CreateTenantResourceAssociationCommand,
  DeleteEmailIdentityCommand,
  DeleteTenantResourceAssociationCommand,
  GetEmailIdentityCommand,
  GetTenantCommand,
  NotFoundException,
  PutEmailIdentityDkimSigningAttributesCommand,
  PutEmailIdentityMailFromAttributesCommand,
  SESv2Client,
  SendEmailCommand,
} from '@aws-sdk/client-sesv2';
import { createHash } from 'node:crypto';

import type { Owner } from './hostnames.js';

/**
 * The outbound sending provider for customer domains.
 *
 * Every customer sending hostname is registered as its own identity signed
 * with our DKIM key (the provider never generates one), and grouped under one
 * provider tenant per Visca organization so reputation, suppression and
 * automatic pausing are per organization.
 */
export interface SendingProvider {
  readonly name: string;
  /** SPF mechanism and bounce MX host customers publish. */
  readonly spfInclude: string;
  readonly feedbackMxHost: string;

  /**
   * Create or repair the identity. `key` is present only when the caller just
   * generated (or rotated to) a key; without it the identity must already use
   * `selector`, otherwise `key_required` is returned so the caller rotates.
   */
  ensureIdentity(input: {
    hostname: string;
    owner: Owner;
    selector: string;
    key?: { privateKeyPkcs8Base64: string };
    mailFromHostname: string;
  }): Promise<'ready' | 'key_required'>;
  identityStatus(hostname: string): Promise<IdentityStatus>;
  removeIdentity(hostname: string, owner: Owner): Promise<void>;
  organizationSendingPaused(owner: Owner): Promise<boolean>;
  send(message: OutboundMessage): Promise<{ providerMessageId: string }>;
}

export type IdentityStatus = {
  exists: boolean;
  verified: boolean;
  dkim: 'success' | 'pending' | 'failed' | 'not_started';
  mailFrom: 'success' | 'pending' | 'failed';
  selectors: string[];
};

export function identityReady(status: IdentityStatus): boolean {
  return status.exists && status.verified && status.dkim === 'success' && status.mailFrom === 'success';
}

export type OutboundMessage = {
  /** Present when sending as a customer domain; absent for the platform sender. */
  owner?: Owner;
  from: { address: string; name?: string };
  replyTo?: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Extra message headers from the template (for example `List-Unsubscribe`). */
  headers?: Record<string, string>;
  tags: Record<string, string>;
};

export class SendingPausedError extends Error {}

export class DisabledSendingProvider implements SendingProvider {
  readonly name = 'disabled';
  readonly spfInclude: string;
  readonly feedbackMxHost: string;

  constructor(spfInclude = 'include:amazonses.com', feedbackMxHost = 'feedback-smtp.invalid') {
    this.spfInclude = spfInclude;
    this.feedbackMxHost = feedbackMxHost;
  }

  async ensureIdentity(): Promise<'ready'> {
    return 'ready';
  }

  async identityStatus(): Promise<IdentityStatus> {
    return { exists: false, verified: false, dkim: 'not_started', mailFrom: 'pending', selectors: [] };
  }

  async removeIdentity(): Promise<void> {}

  async organizationSendingPaused(): Promise<boolean> {
    return false;
  }

  async send(): Promise<never> {
    throw new Error('System mail sending is not configured');
  }
}

export type SesSettings = {
  region: string;
  accountId: string;
  configurationSetName: string;
  tenantPrefix: string;
};

type SesClientLike = Pick<SESv2Client, 'send'>;

export class SesSendingProvider implements SendingProvider {
  readonly name = 'ses';
  readonly spfInclude = 'include:amazonses.com';
  readonly feedbackMxHost: string;
  readonly #client: SesClientLike;
  readonly #settings: SesSettings;

  constructor(settings: SesSettings, client: SesClientLike = new SESv2Client({ region: settings.region })) {
    this.#settings = settings;
    this.#client = client;
    this.feedbackMxHost = `feedback-smtp.${settings.region}.amazonses.com`;
  }

  /**
   * One SES tenant per owner pair. Names allow letters, digits, '-' and '_'
   * (max 64) while owner ids may contain both, so the name is a digest of the
   * pair; the readable ids are on the tenant's tags.
   */
  tenantName(owner: Owner): string {
    const digest = createHash('sha256')
      .update(`${owner.tenantId}\n${owner.organizationId}`, 'utf8')
      .digest('hex')
      .slice(0, 40);
    return `${this.#settings.tenantPrefix}${digest}`;
  }

  async ensureIdentity(input: {
    hostname: string;
    owner: Owner;
    selector: string;
    key?: { privateKeyPkcs8Base64: string };
    mailFromHostname: string;
  }, attempt = 0): Promise<'ready' | 'key_required'> {
    const status = await this.identityStatus(input.hostname);
    const dkimSigningAttributes = input.key
      ? { DomainSigningSelector: input.selector, DomainSigningPrivateKey: input.key.privateKeyPkcs8Base64 }
      : undefined;
    if (!status.exists) {
      if (!dkimSigningAttributes) return 'key_required';
      try {
        await this.#client.send(new CreateEmailIdentityCommand({
          EmailIdentity: input.hostname,
          DkimSigningAttributes: dkimSigningAttributes,
          ConfigurationSetName: this.#settings.configurationSetName,
          Tags: ownerTags(input.owner),
        }));
      } catch (error) {
        // Created concurrently: re-read once and continue as an update.
        if (!(error instanceof AlreadyExistsException) || attempt > 0) throw error;
        return this.ensureIdentity(input, attempt + 1);
      }
    } else if (!status.selectors.includes(input.selector)) {
      if (!dkimSigningAttributes) return 'key_required';
      await this.#client.send(new PutEmailIdentityDkimSigningAttributesCommand({
        EmailIdentity: input.hostname,
        SigningAttributesOrigin: 'EXTERNAL',
        SigningAttributes: dkimSigningAttributes,
      }));
    }
    await this.#client.send(new PutEmailIdentityMailFromAttributesCommand({
      EmailIdentity: input.hostname,
      MailFromDomain: input.mailFromHostname,
      // DKIM stays aligned if the bounce MX breaks later; we stop using the
      // domain anyway because readiness requires the MAIL FROM check.
      BehaviorOnMxFailure: 'USE_DEFAULT_VALUE',
    }));
    await this.#ensureTenant(input.owner);
    for (const resourceArn of [
      this.#identityArn(input.hostname),
      this.#configurationSetArn(),
    ]) {
      try {
        await this.#client.send(new CreateTenantResourceAssociationCommand({
          TenantName: this.tenantName(input.owner),
          ResourceArn: resourceArn,
        }));
      } catch (error) {
        if (!(error instanceof AlreadyExistsException)) throw error;
      }
    }
    return 'ready';
  }

  async identityStatus(hostname: string): Promise<IdentityStatus> {
    try {
      const identity = await this.#client.send(new GetEmailIdentityCommand({ EmailIdentity: hostname }));
      const dkimStatus = identity.DkimAttributes?.Status;
      const mailFromStatus = identity.MailFromAttributes?.MailFromDomainStatus;
      return {
        exists: true,
        verified: identity.VerifiedForSendingStatus === true,
        dkim: dkimStatus === 'SUCCESS' ? 'success'
          : dkimStatus === 'FAILED' ? 'failed'
          : dkimStatus === 'NOT_STARTED' ? 'not_started'
          : 'pending',
        mailFrom: mailFromStatus === 'SUCCESS' ? 'success' : mailFromStatus === 'FAILED' ? 'failed' : 'pending',
        selectors: identity.DkimAttributes?.SigningAttributesOrigin === 'EXTERNAL'
          ? identity.DkimAttributes.Tokens ?? []
          : [],
      };
    } catch (error) {
      if (error instanceof NotFoundException) {
        return { exists: false, verified: false, dkim: 'not_started', mailFrom: 'pending', selectors: [] };
      }
      throw error;
    }
  }

  async removeIdentity(hostname: string, owner: Owner): Promise<void> {
    try {
      await this.#client.send(new DeleteTenantResourceAssociationCommand({
        TenantName: this.tenantName(owner),
        ResourceArn: this.#identityArn(hostname),
      }));
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
    try {
      await this.#client.send(new DeleteEmailIdentityCommand({ EmailIdentity: hostname }));
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
  }

  async organizationSendingPaused(owner: Owner): Promise<boolean> {
    try {
      const response = await this.#client.send(new GetTenantCommand({
        TenantName: this.tenantName(owner),
      }));
      return response.Tenant?.SendingStatus === 'DISABLED';
    } catch (error) {
      if (error instanceof NotFoundException) return false;
      throw error;
    }
  }

  async send(message: OutboundMessage): Promise<{ providerMessageId: string }> {
    const from = message.from.name
      ? `${encodeDisplayName(message.from.name)} <${message.from.address}>`
      : message.from.address;
    const response = await this.#client.send(new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [message.to] },
      ...(message.replyTo ? { ReplyToAddresses: [message.replyTo] } : {}),
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: 'UTF-8' },
          Body: {
            Text: { Data: message.text, Charset: 'UTF-8' },
            Html: { Data: message.html, Charset: 'UTF-8' },
          },
          ...(message.headers && Object.keys(message.headers).length > 0
            ? { Headers: Object.entries(message.headers).map(([Name, Value]) => ({ Name, Value })) }
            : {}),
        },
      },
      EmailTags: Object.entries(message.tags).map(([Name, Value]) => ({ Name, Value })),
      ConfigurationSetName: this.#settings.configurationSetName,
      ...(message.owner ? { TenantName: this.tenantName(message.owner) } : {}),
    }));
    if (!response.MessageId) throw new Error('Sending provider returned no message id');
    return { providerMessageId: response.MessageId };
  }

  async #ensureTenant(owner: Owner): Promise<void> {
    try {
      await this.#client.send(new CreateTenantCommand({
        TenantName: this.tenantName(owner),
        Tags: ownerTags(owner),
        // A bounce or complaint for one organization never suppresses the
        // same address for another organization.
        SuppressionAttributes: {
          SuppressedReasons: ['BOUNCE', 'COMPLAINT'],
          SuppressionScope: 'TENANT',
        },
      }));
    } catch (error) {
      if (!(error instanceof AlreadyExistsException)) throw error;
    }
  }

  #identityArn(hostname: string): string {
    return `arn:aws:ses:${this.#settings.region}:${this.#settings.accountId}:identity/${hostname}`;
  }

  #configurationSetArn(): string {
    return `arn:aws:ses:${this.#settings.region}:${this.#settings.accountId}:configuration-set/${this.#settings.configurationSetName}`;
  }
}

function ownerTags(owner: Owner): Array<{ Key: string; Value: string }> {
  return [
    { Key: 'visca:tenant', Value: owner.tenantId },
    { Key: 'visca:organization', Value: owner.organizationId },
  ];
}

/** RFC 2047 encode non-ASCII names; quote ASCII names. */
function encodeDisplayName(name: string): string {
  if (/^[\x20-\x7e]*$/u.test(name)) return `"${name.replace(/["\\]/gu, '\\$&')}"`;
  return `=?UTF-8?B?${Buffer.from(name, 'utf8').toString('base64')}?=`;
}
