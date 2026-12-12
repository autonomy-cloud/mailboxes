import { describe, expect, it } from 'vitest';

import { loadConfig } from './config.js';

const castNativeEnvironment: NodeJS.ProcessEnv = {
  STALWART_BASE_URL: 'http://stalwart:8080',
  STALWART_PUBLIC_URL: 'https://inbox.openagent.md',
  STALWART_MAIL_HOST: 'mail.openagent.md',
  STALWART_ADMIN_USERNAME: 'admin',
  STALWART_ADMIN_PASSWORD: 'a-long-test-password',
  CAST_MAILBOX_GATEWAY_TOKEN: 'a-separate-long-cast-service-token',
};

describe('gateway configuration', () => {
  it('starts with the Cast service settings alone', () => {
    const config = loadConfig(castNativeEnvironment);
    expect(config.castMailboxGatewayToken).toBe(
      'a-separate-long-cast-service-token',
    );
    expect(config.stalwartAutoBootstrap).toBe(false);
    expect(config.stalwartConfigureCastMail).toBe(false);
  });

  it('admits no external recipient unless a deployment names some', () => {
    const config = loadConfig(castNativeEnvironment);
    expect(config.mailPublicDeliveryConfigured).toBe(false);
    expect(config.externalRecipientPolicy).toBe('allowlist');
    expect(config.externalRecipientAllowlist.addresses.size).toBe(0);
    expect(config.externalRecipientAllowlist.domains.size).toBe(0);
  });

  it('reads allowed external addresses and exact domains', () => {
    const config = loadConfig({
      ...castNativeEnvironment,
      MAIL_EXTERNAL_RECIPIENT_ALLOWLIST: 'Owner@Example.com, @Partner.Example  second@example.org',
    });
    expect([...config.externalRecipientAllowlist.addresses]).toEqual([
      'owner@example.com',
      'second@example.org',
    ]);
    expect([...config.externalRecipientAllowlist.domains]).toEqual(['partner.example']);
  });

  it.each([
    'example.com',
    '*@example.com',
    '@*.example.com',
    'name@',
    'two@signs@example.com',
    'name@localhost',
    '*',
  ])('refuses to start with the allowlist entry %s', (entry) => {
    expect(() => loadConfig({
      ...castNativeEnvironment,
      MAIL_EXTERNAL_RECIPIENT_ALLOWLIST: entry,
    })).toThrow('MAIL_EXTERNAL_RECIPIENT_ALLOWLIST');
  });

  it('refuses an unknown external recipient policy', () => {
    expect(() => loadConfig({
      ...castNativeEnvironment,
      MAIL_EXTERNAL_RECIPIENT_POLICY: 'everyone',
    })).toThrow();
  });

  it('ignores every retired Identity setting, whatever its value', () => {
    const expected = loadConfig(castNativeEnvironment);
    // What deployed ConfigMaps still carry.
    expect(loadConfig({
      ...castNativeEnvironment,
      STALWART_CONFIGURE_OPENAGENT_OIDC: 'false',
    })).toEqual(expected);
    // The settings no longer exist, so none of them can change the result.
    const config = loadConfig({
      ...castNativeEnvironment,
      OPENAGENT_IDENTITY_ISSUER: 'https://identity.example.test/oidc',
      OPENAGENT_IDENTITY_JWKS_URL: 'https://identity.example.test/oidc/jwks',
      OPENAGENT_MAIL_AUDIENCE: 'https://audience.example.test',
      OPENAGENT_REQUIRED_SCOPES: '',
      STALWART_CONFIGURE_OPENAGENT_OIDC: 'true',
      OPENAGENT_BOOTSTRAP_ONLY: 'true',
    });
    expect(config).toEqual(expected);
    expect(Object.keys(config).filter((key) => /identity|audience|scope|oidc|bootstrapOnly/iu.test(key)))
      .toEqual([]);
  });

  it('names the mail server after the mail host unless told otherwise', () => {
    expect(loadConfig({
      ...castNativeEnvironment,
      STALWART_MAIL_HOST: 'Mail.Example.Test',
    }).stalwartServerHostname).toBe('mail.example.test');
    expect(loadConfig({
      ...castNativeEnvironment,
      STALWART_MAIL_HOST: 'mail.example.test',
      STALWART_SERVER_HOSTNAME: 'Server.Example.Test',
    }).stalwartServerHostname).toBe('server.example.test');
  });

  it('normalizes and validates the explicit legacy cleanup allowlist', () => {
    expect(loadConfig({
      ...castNativeEnvironment,
      LEGACY_AGENT_MAIL_DOMAINS: 'Agents.Old.Example, legacy.example.com agents.old.example',
    }).legacyAgentMailDomains).toEqual(['agents.old.example', 'legacy.example.com']);
    expect(() => loadConfig({
      ...castNativeEnvironment,
      LEGACY_AGENT_MAIL_DOMAINS: 'agents.visca.ai',
    })).toThrow('must not include OPENAGENT_MAIL_DOMAIN');
    expect(() => loadConfig({
      ...castNativeEnvironment,
      LEGACY_AGENT_MAIL_DOMAINS: 'https://agents.visca.ai',
    })).toThrow('invalid mail domain');
  });
});

describe('customer domain configuration', () => {
  it('defaults to disabled sending, no product tokens and platform domains reserved', () => {
    const config = loadConfig({ ...castNativeEnvironment, DOMAIN_SERVICE_URL: '', SES_REGION: ' ' });
    expect(config.customerDomains.provider).toEqual({ kind: 'disabled' });
    expect(config.customerDomains.productServiceTokens.size).toBe(0);
    expect(config.customerDomains.platformDomains).toEqual(['agents.visca.ai', 'visca.ai']);
    expect(config.customerDomains.domainService).toBeUndefined();
  });

  it('binds each product token to one product and refuses weak or shared tokens', () => {
    const town = 't'.repeat(32);
    const cast = 'c'.repeat(32);
    const config = loadConfig({ ...castNativeEnvironment, PRODUCT_SERVICE_TOKENS: `town=${town}, cast=${cast}` });
    expect([...config.customerDomains.productServiceTokens]).toEqual([[town, 'town'], [cast, 'cast']]);
    expect(() => loadConfig({ ...castNativeEnvironment, PRODUCT_SERVICE_TOKENS: 'town=short' })).toThrow();
    expect(() => loadConfig({ ...castNativeEnvironment, PRODUCT_SERVICE_TOKENS: `town=${town} cast=${town}` })).toThrow();
    expect(() => loadConfig({ ...castNativeEnvironment, PRODUCT_SERVICE_TOKENS: `other=${town}` })).toThrow();
  });

  it('requires the full SES and domain service settings together', () => {
    expect(() => loadConfig({ ...castNativeEnvironment, SYSTEM_MAIL_PROVIDER: 'ses', SES_REGION: 'ap-southeast-2' }))
      .toThrow('SES_ACCOUNT_ID');
    const ses = loadConfig({
      ...castNativeEnvironment,
      SYSTEM_MAIL_PROVIDER: 'ses',
      SES_REGION: 'ap-southeast-2',
      SES_ACCOUNT_ID: '123456789012',
      SES_CONFIGURATION_SET: 'visca-system',
    });
    expect(ses.customerDomains.provider).toMatchObject({ kind: 'ses', region: 'ap-southeast-2', tenantPrefix: 'visca-org-' });
    expect(() => loadConfig({ ...castNativeEnvironment, DOMAIN_SERVICE_URL: 'https://api.visca.ai/v1' }))
      .toThrow('set together');
  });

  it('keeps the platform sender on a platform domain', () => {
    expect(() => loadConfig({ ...castNativeEnvironment, SYSTEM_MAIL_PLATFORM_FROM: 'noreply@send.acme.com' }))
      .toThrow('PLATFORM_DOMAINS');
  });
});

describe('system mail links and limits', () => {
  it('defaults to exact product hosts and hourly limits', () => {
    const config = loadConfig(castNativeEnvironment).customerDomains;
    expect(config.systemMailLinkHosts).toEqual({
      town: ['town.visca.ai', 'town-gateway.visca.ai'], cast: ['cast.latticeruntime.com'], mail: [],
    });
    expect(config.systemMailLimits).toEqual({ perOwnerPerHour: 500, perProductWithoutOwnerPerHour: 2000, perRecipientPerHour: 20 });
  });

  it('reads exact hosts per product and refuses wildcards or unknown products', () => {
    const config = loadConfig({
      ...castNativeEnvironment,
      SYSTEM_MAIL_LINK_HOSTS: 'town=Town.Stage.Visca.ai,town-gateway.stage.visca.ai cast=workspace.stage.latticeruntime.com',
      SYSTEM_MAIL_LIMIT_PER_RECIPIENT: '5',
    }).customerDomains;
    expect(config.systemMailLinkHosts.town).toEqual(['town.stage.visca.ai', 'town-gateway.stage.visca.ai']);
    expect(config.systemMailLimits.perRecipientPerHour).toBe(5);
    expect(() => loadConfig({ ...castNativeEnvironment, SYSTEM_MAIL_LINK_HOSTS: 'town=*.visca.ai' })).toThrow();
    expect(() => loadConfig({ ...castNativeEnvironment, SYSTEM_MAIL_LINK_HOSTS: 'web=town.visca.ai' })).toThrow();
    expect(() => loadConfig({ ...castNativeEnvironment, SYSTEM_MAIL_LIMIT_PER_ORGANIZATION: '0' })).toThrow();
  });
});

describe('brand words and owners', () => {
  it('defaults to visca with no exempt owners and reads owner pairs', () => {
    const defaults = loadConfig(castNativeEnvironment).customerDomains;
    expect(defaults.systemMailBrandWords).toEqual(['visca']);
    expect(defaults.systemMailBrandNameOwners.size).toBe(0);
    const config = loadConfig({ ...castNativeEnvironment, SYSTEM_MAIL_BRAND_NAME_OWNERS: 'default:org_visca, default:org_staff' }).customerDomains;
    expect(config.systemMailBrandNameOwners.size).toBe(2);
    expect(() => loadConfig({ ...castNativeEnvironment, SYSTEM_MAIL_BRAND_NAME_OWNERS: 'org_visca' })).toThrow();
    expect(() => loadConfig({ ...castNativeEnvironment, SYSTEM_MAIL_BRAND_WORDS: 'visca.ai' })).toThrow();
  });
});

describe('domain event secrets', () => {
  it('accepts a rotation list and refuses short entries', () => {
    const current = 'c'.repeat(32);
    const next = 'n'.repeat(32);
    expect(loadConfig({ ...castNativeEnvironment, DOMAIN_EVENTS_WEBHOOK_SECRET: `${next},${current}` })
      .customerDomains.domainEventsWebhookSecrets).toEqual([next, current]);
    expect(loadConfig(castNativeEnvironment).customerDomains.domainEventsWebhookSecrets).toEqual([]);
    expect(() => loadConfig({ ...castNativeEnvironment, DOMAIN_EVENTS_WEBHOOK_SECRET: `${current},short` })).toThrow();
  });
});

describe('outside mail of organization mailboxes', () => {
  it('is off for every product by default, with low caps and pause thresholds', () => {
    const mailboxes = loadConfig(castNativeEnvironment).customerDomains.organizationMailboxes;
    expect(mailboxes?.externalProducts.size).toBe(0);
    expect(mailboxes).toMatchObject({
      externalRecipientsPerHour: 10,
      organizationExternalRecipientsPerHour: 50,
      feedbackThresholds: { mailboxBounces: 5, mailboxComplaints: 2, organizationBounces: 20, organizationComplaints: 5 },
    });
    expect(loadConfig(castNativeEnvironment).customerDomains.mailFeedback).toEqual({ webhookSecrets: [], jwtScope: 'mail:feedback-events' });
  });

  it('parses the product switch and feedback secrets, and refuses unknown products', () => {
    const config = loadConfig({
      ...castNativeEnvironment,
      ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS: 'town, cast',
      MAIL_FEEDBACK_WEBHOOK_SECRET: 'f'.repeat(32),
      MAIL_FEEDBACK_JWT_CLIENT_ID: '',
    }).customerDomains;
    expect([...(config.organizationMailboxes?.externalProducts ?? [])]).toEqual(['town', 'cast']);
    expect(config.mailFeedback?.webhookSecrets).toEqual(['f'.repeat(32)]);
    expect(() => loadConfig({ ...castNativeEnvironment, ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS: 'town,other' })).toThrow();
    expect(() => loadConfig({ ...castNativeEnvironment, MAIL_FEEDBACK_WEBHOOK_SECRET: 'short' })).toThrow(/MAIL_FEEDBACK_WEBHOOK_SECRET/u);
  });
});

describe('review switches', () => {
  it('keeps Cast outside mail, receive-only records and the admin route off by default', () => {
    const config = loadConfig(castNativeEnvironment);
    expect(config.castMailboxExternalDelivery).toBe(false);
    expect(config.customerDomains.agentDomainsReceiveOnly).toBe(false);
    expect(config.customerDomains.mailAdminToken).toBeUndefined();
    expect(config.customerDomains.organizationMailboxes?.approvalSecrets).toEqual({});
  });

  it('parses approval secrets per product, with rotation', () => {
    const a = 'a'.repeat(32);
    const b = 'b'.repeat(32);
    expect(loadConfig({ ...castNativeEnvironment, ORGANIZATION_MAILBOX_APPROVAL_SECRETS: `town=${a},${b} cast=${b}` })
      .customerDomains.organizationMailboxes?.approvalSecrets).toEqual({ town: [a, b], cast: [b] });
    expect(() => loadConfig({ ...castNativeEnvironment, ORGANIZATION_MAILBOX_APPROVAL_SECRETS: 'town=short' })).toThrow();
    expect(() => loadConfig({ ...castNativeEnvironment, ORGANIZATION_MAILBOX_APPROVAL_SECRETS: `other=${a}` })).toThrow();
  });

  it('reads organization mailbox new-mail endpoints, and needs a secret for each URL', () => {
    expect(loadConfig(castNativeEnvironment).customerDomains.organizationMailboxes?.events).toEqual({});
    const secret = 'e'.repeat(32);
    const config = loadConfig({
      ...castNativeEnvironment,
      ORGANIZATION_MAILBOX_EVENT_URLS: 'town=http://email-service/email/agent-mailbox/webhooks/visca',
      ORGANIZATION_MAILBOX_EVENT_SECRETS: `town=${secret}`,
    });
    expect(config.customerDomains.organizationMailboxes?.events).toEqual({
      town: { url: 'http://email-service/email/agent-mailbox/webhooks/visca', secrets: [secret] },
    });
    expect(() => loadConfig({
      ...castNativeEnvironment,
      ORGANIZATION_MAILBOX_EVENT_URLS: 'town=http://email-service/hook',
    })).toThrow(/no secret for town/u);
  });
});
