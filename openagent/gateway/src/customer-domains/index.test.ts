import { describe, expect, it } from 'vitest';

import { FakeResolver, FakeSendingProvider, MemoryDomainUseStore } from './fakes.test-support.js';
import { createCustomerDomains } from './index.js';

async function setup() {
  const provider = new FakeSendingProvider();
  const resolver = new FakeResolver();
  const domains = createCustomerDomains({
    config: {
      productServiceTokens: new Map(),
      domainEventsWebhookSecrets: [],
      dkimSelectorPrefix: 'visca',
      mailFromLabel: 'bounce',
      platformDomains: ['agents.visca.ai', 'visca.ai'],
      provider: { kind: 'disabled' },
      platformFromAddress: 'noreply@send.visca.ai',
      systemMailLocalPart: 'noreply',
      systemMailLinkHosts: { town: ['town.visca.ai'], cast: [], mail: [] },
      systemMailBrandWords: ['visca'],
      systemMailBrandNameOwners: new Set<string>(),
      systemMailLimits: { perOwnerPerHour: 1000, perProductWithoutOwnerPerHour: 1000, perRecipientPerHour: 1000 },
    },
    mailHost: 'mx.agents.visca.ai',
    store: new MemoryDomainUseStore(),
    provider,
    resolver,
  });
  await domains.domainUses.provision({
    use_id: 'use_a', tenant_id: 'default', organization_id: 'org_acme', hostname: 'agents.acme.com', purpose: 'agent_mail',
  });
  return { domains, provider, resolver };
}

describe('agent domain sending policy', () => {
  it('admits an agent domain only for its own organization once active and verified', async () => {
    const { domains, provider, resolver } = await setup();
    expect(await domains.agentDomainSendable('agents.acme.com', 'visca-org:default:org_acme')).toBe(false);
    resolver.activate('agents.acme.com', 'org_acme', 'agent_mail');
    expect(await domains.agentDomainActive({ tenantId: 'default', organizationId: 'org_acme' }, 'agents.acme.com')).toBe(true);
    expect(await domains.agentDomainSendable('agents.acme.com', 'visca-org:default:org_acme')).toBe(false);
    provider.verify('agents.acme.com');
    expect(await domains.agentDomainSendable('agents.acme.com', 'visca-org:default:org_acme')).toBe(true);

    // Another organization, a Cast workspace tenant, or a lookup failure: refused.
    expect(await domains.agentDomainSendable('agents.acme.com', 'visca-org:default:org_other')).toBe(false);
    expect(await domains.agentDomainActive({ tenantId: 'default', organizationId: 'org_other' }, 'agents.acme.com')).toBe(false);
    expect(await domains.agentDomainSendable('agents.acme.com', 'cast-workspace:ws1')).toBe(false);
    resolver.failing = true;
    expect(await domains.agentDomainSendable('agents.acme.com', 'visca-org:default:org_acme')).toBe(false);
  });

  it('does not treat a system_mail use as an agent domain', async () => {
    const { domains, resolver } = await setup();
    await domains.domainUses.provision({
      use_id: 'use_s', tenant_id: 'default', organization_id: 'org_acme', hostname: 'send.acme.com', purpose: 'system_mail',
    });
    resolver.activate('send.acme.com', 'org_acme', 'system_mail');
    expect(await domains.agentDomainActive({ tenantId: 'default', organizationId: 'org_acme' }, 'send.acme.com')).toBe(false);
  });
});

describe('agent domains across tenants (contract v1.5)', () => {
  it('never admits the same organization id in another tenant', async () => {
    const { domains, provider, resolver } = await setup();
    resolver.activate('agents.acme.com', 'org_acme', 'agent_mail');
    provider.verify('agents.acme.com');
    expect(await domains.agentDomainSendable('agents.acme.com', 'visca-org:default:org_acme')).toBe(true);
    expect(await domains.agentDomainSendable('agents.acme.com', 'visca-org:enterprise1:org_acme')).toBe(false);
    expect(await domains.agentDomainActive({ tenantId: 'enterprise1', organizationId: 'org_acme' }, 'agents.acme.com'))
      .toBe(false);
    expect(await domains.agentDomainSendable('agents.acme.com', 'visca-org:org_acme')).toBe(false);
  });
});
