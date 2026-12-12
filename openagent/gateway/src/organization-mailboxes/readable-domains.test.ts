import { describe, expect, it } from 'vitest';

import { loadConfig, type GatewayConfig } from '../config.js';
import {
  InvalidReadableLabelError,
  ReadableDomainNotConfiguredError,
  ReadableLabelTakenError,
  StalwartClient,
  validReadableLabel,
} from '../stalwart-client.js';
import { FakeStalwart, testConfig } from './fake-stalwart.test-support.js';
import { MailboxNotFoundError } from './marker.js';

const acme = { tenantId: 'default', organizationId: 'orgacme' };
const other = { tenantId: 'default', organizationId: 'orgother' };
const config: GatewayConfig = {
  ...testConfig,
  customerDomains: {
    ...testConfig.customerDomains,
    organizationMailboxes: {
      stateKeyPrefix: 't:', sendsPerHour: 100, maxSendsPerHour: 100, recipientsPerHour: 100, maxRecipients: 20,
      recipientScopes: { town: 'organization', cast: 'organization', mail: 'organization' },
      externalProducts: new Set(), approvalSecrets: {}, externalRecipientsPerHour: 10,
      organizationExternalRecipientsPerHour: 50,
      feedbackThresholds: { mailboxBounces: 5, mailboxComplaints: 2, organizationBounces: 20, organizationComplaints: 5 },
      readableDomains: { town: 'agents.town.test' },
    },
  },
};

async function setup() {
  const fake = new FakeStalwart();
  const client = new StalwartClient(config, fake.fetch);
  for (const owner of [acme, other]) {
    await client.ensureOrganizationMailbox({ owner, mailboxId: 'm1', product: 'town', displayName: 'Ada', aliases: [] }, async () => false);
  }
  return { fake, client };
}

describe('readable labels', () => {
  it('holds a label for one organization: the same organization gets it back, another is refused', async () => {
    const { client } = await setup();
    await expect(client.claimReadableLabel({ owner: acme, product: 'town', label: 'Acme' }))
      .resolves.toEqual({ domain: 'acme.agents.town.test', created: true });
    await expect(client.claimReadableLabel({ owner: acme, product: 'town', label: 'acme' }))
      .resolves.toEqual({ domain: 'acme.agents.town.test', created: false });
    await expect(client.claimReadableLabel({ owner: other, product: 'town', label: 'acme' }))
      .rejects.toBeInstanceOf(ReadableLabelTakenError);
    await expect(client.claimReadableLabel({ owner: other, product: 'town', label: 'acme-2' }))
      .resolves.toMatchObject({ created: true });
  });

  it('needs a product readable domain and a mailbox the product holds in the organization', async () => {
    const { client } = await setup();
    await expect(client.claimReadableLabel({ owner: acme, product: 'cast', label: 'acme' }))
      .rejects.toBeInstanceOf(ReadableDomainNotConfiguredError);
    await expect(client.claimReadableLabel({ owner: { tenantId: 'default', organizationId: 'orgnone' }, product: 'town', label: 'none' }))
      .rejects.toBeInstanceOf(MailboxNotFoundError);
  });

  it('gives a mailbox an address on its organization label, never on another organization label', async () => {
    const { client } = await setup();
    await client.claimReadableLabel({ owner: acme, product: 'town', label: 'acme' });
    const labelAlias = async (hostname: string) => client.isReadableLabelDomain(hostname, 'town');
    const mailbox = await client.ensureOrganizationMailbox({
      owner: acme, mailboxId: 'm1', product: 'town', displayName: 'Call Pal', aliases: ['call-pal@acme.agents.town.test'],
    }, labelAlias);
    expect(mailbox.aliases).toEqual(['call-pal@acme.agents.town.test']);
    await expect(client.ensureOrganizationMailbox({
      owner: other, mailboxId: 'm1', product: 'town', displayName: 'Eve', aliases: ['eve@acme.agents.town.test'],
    }, labelAlias)).rejects.toThrow(/not an active mail domain of this organization/u);
  });

  it('recognises only one label directly under the product readable domain', () => {
    const client = new StalwartClient(config, new FakeStalwart().fetch);
    expect(client.isReadableLabelDomain('acme.agents.town.test', 'town')).toBe(true);
    expect(client.isReadableLabelDomain('a.acme.agents.town.test', 'town')).toBe(false);
    expect(client.isReadableLabelDomain('agents.town.test', 'town')).toBe(false);
    expect(client.isReadableLabelDomain('acme.agents.town.test', 'cast')).toBe(false);
  });

  it('accepts only one lowercase DNS label, never reserved or look-alike labels', () => {
    expect(validReadableLabel(' Acme-Labs ')).toBe('acme-labs');
    for (const label of ['', '-acme', 'acme-', 'a.b', 'a_b', 'org-acme', 'xn--acme', 'mx', 'postmaster', 'a'.repeat(64)]) {
      expect(() => validReadableLabel(label), label).toThrow(InvalidReadableLabelError);
    }
  });
});

describe('readable domain configuration', () => {
  const base = {
    STALWART_BASE_URL: 'http://stalwart:8080',
    STALWART_PUBLIC_URL: 'https://inbox.openagent.md',
    STALWART_MAIL_HOST: 'mail.openagent.md',
    STALWART_ADMIN_USERNAME: 'admin',
    STALWART_ADMIN_PASSWORD: 'a-long-test-password',
    OPENAGENT_MAIL_DOMAIN: 'agents.stage.example.com',
  };

  it('reads each product readable domain and refuses overlaps', () => {
    expect(loadConfig({ ...base, PRODUCT_AGENT_MAIL_DOMAINS: 'town=agents.stage.town.example.com' })
      .customerDomains.organizationMailboxes?.readableDomains).toEqual({ town: 'agents.stage.town.example.com' });
    expect(() => loadConfig({ ...base, PRODUCT_AGENT_MAIL_DOMAINS: 'town=x.agents.stage.example.com' })).toThrow(/overlap/u);
    expect(() => loadConfig({ ...base, PRODUCT_AGENT_MAIL_DOMAINS: 'town=a.example.org cast=b.a.example.org' })).toThrow(/overlap/u);
    expect(() => loadConfig({ ...base, PRODUCT_AGENT_MAIL_DOMAINS: 'other=a.example.org' })).toThrow();
  });
});
