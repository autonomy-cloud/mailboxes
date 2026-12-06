import type { CustomerDomainsConfig } from '../config.js';
import type { StalwartClient } from '../stalwart-client.js';
import type { Owner } from './hostnames.js';
import {
  DomainServiceClient,
  resolvesActiveFor,
  UnconfiguredHostnameResolver,
  type HostnameResolver,
} from './domain-service-client.js';
import { DomainUseService } from './domain-uses.js';
import {
  DisabledSendingProvider,
  identityReady,
  SesSendingProvider,
  type SendingProvider,
} from './sending-provider.js';
import { StalwartDomainUseStore, ownerFromTenantName, type DomainUseStore } from './store.js';
import { ServiceJwtVerifier } from './service-jwt.js';
import { SystemMailService } from './system-mail.js';

export type CustomerDomains = {
  config: CustomerDomainsConfig;
  domainUses: DomainUseService;
  systemMail: SystemMailService;
  resolver: HostnameResolver;
  provider: SendingProvider;
  /** Verifies the domain service's client-credentials tokens, when configured. */
  domainUsesVerifier?: Pick<ServiceJwtVerifier, 'verify'>;
  /** Whether `hostname` is an active agent mail domain of `owner` (inbound and aliases). */
  agentDomainActive(owner: Owner, hostname: string): Promise<boolean>;
  /** Whether `hostname` may send to outside recipients for the tenant (also needs the provider). */
  agentDomainSendable(senderDomain: string, tenantName: string): Promise<boolean>;
};

export function createCustomerDomains(input: {
  config: CustomerDomainsConfig;
  mailHost: string;
  store: DomainUseStore;
  provider?: SendingProvider;
  resolver?: HostnameResolver;
  domainUsesVerifier?: Pick<ServiceJwtVerifier, 'verify'>;
}): CustomerDomains {
  const { config } = input;
  const provider = input.provider ?? (config.provider.kind === 'ses'
    ? new SesSendingProvider({
        region: config.provider.region,
        accountId: config.provider.accountId,
        configurationSetName: config.provider.configurationSetName,
        tenantPrefix: config.provider.tenantPrefix,
      })
    : new DisabledSendingProvider());
  const resolver = input.resolver ?? (config.domainService
    ? new DomainServiceClient({ ...config.domainService, scope: 'domains:resolve' })
    : new UnconfiguredHostnameResolver());
  const domainUses = new DomainUseService(input.store, provider, {
    mailHost: input.mailHost,
    mailFromLabel: config.mailFromLabel,
    selectorPrefix: config.dkimSelectorPrefix,
    platformSuffixes: config.platformDomains,
    receiveOnlyWithoutProvider: config.agentDomainsReceiveOnly === true,
    ...(config.dmarcReportAddress ? { dmarcReportAddress: config.dmarcReportAddress } : {}),
  });
  const systemMail = new SystemMailService({
    domainUses,
    resolver,
    provider,
    settings: {
      platformFromAddress: config.platformFromAddress,
      localPart: config.systemMailLocalPart,
      productLinkHosts: config.systemMailLinkHosts,
      limits: config.systemMailLimits,
      brandWords: config.systemMailBrandWords,
      brandNameOwners: config.systemMailBrandNameOwners,
    },
  });

  async function agentDomainActive(owner: Owner, hostname: string): Promise<boolean> {
    const owned = (await domainUses.organizationDomains(owner, 'agent_mail'))
      .some((domain) => domain.hostname === hostname);
    if (!owned) return false;
    return resolvesActiveFor(await resolver.resolve(hostname), owner, 'agent_mail');
  }

  const domainUsesVerifier = input.domainUsesVerifier ??
    (config.domainUsesJwt ? new ServiceJwtVerifier(config.domainUsesJwt) : undefined);

  return {
    config,
    ...(domainUsesVerifier ? { domainUsesVerifier } : {}),
    domainUses,
    systemMail,
    resolver,
    provider,
    agentDomainActive,
    async agentDomainSendable(senderDomain, tenantName) {
      const owner = ownerFromTenantName(tenantName);
      if (!owner) return false;
      try {
        return await agentDomainActive(owner, senderDomain) &&
          identityReady(await provider.identityStatus(senderDomain));
      } catch {
        return false;
      }
    },
  };
}

export function createStalwartCustomerDomains(config: CustomerDomainsConfig, stalwart: StalwartClient, mailHost: string): CustomerDomains {
  const customerDomains = createCustomerDomains({
    config,
    mailHost,
    store: new StalwartDomainUseStore((method, arguments_) => stalwart.registryCall(method, arguments_)),
  });
  stalwart.setCustomerSenderCheck((senderDomain, tenantName) =>
    customerDomains.agentDomainSendable(senderDomain, tenantName));
  return customerDomains;
}
