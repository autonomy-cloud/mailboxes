import { describe, expect, it, vi } from 'vitest';

import type { GatewayConfig } from './config.js';
import { parseExternalRecipientAllowlist } from './config.js';
import {
  ExternalMailRefusedError,
  InvalidMailboxOwnerError,
  MailboxAliasRefusedError,
  organizationMailboxAddress,
  StalwartClient,
} from './stalwart-client.js';

const config: GatewayConfig = {
  port: 6402,
  mailDomain: 'agents.openagent.md',
  legacyAgentMailDomains: [],
  castDkimSelector: 'cast1',
  mailPublicDeliveryConfigured: false,
  castMailboxExternalDelivery: true,
  externalRecipientPolicy: 'allowlist',
  externalRecipientAllowlist: { addresses: new Set(), domains: new Set() },
  mailTelemetryWebhookConfigured: false,
  stalwartBaseUrl: 'http://stalwart:8080',
  stalwartPublicUrl: 'https://inbox.openagent.md',
  stalwartMailHost: 'mail.openagent.md',
  stalwartSmtpSubmissionPort: 465,
  stalwartImapPort: 993,
  stalwartAdminUsername: 'admin',
  stalwartAdminPassword: 'a-long-test-password',
  stalwartServerHostname: 'mail.openagent.md',
  stalwartRequestTlsCertificate: false,
  stalwartAutoBootstrap: false,
  stalwartConfigureCastMail: false,
  castAgentMailWebhookUrl: 'http://cast:3000/webhooks/messaging/agent-mail',
  castMailboxWebhookSecret: 'a-long-cast-mailbox-webhook-secret',
  customerDomains: {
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
};

const session = {
  apiUrl: 'https://mail.openagent.md/jmap/',
  uploadUrl: 'https://mail.openagent.md/jmap/upload/{accountId}',
  downloadUrl: 'https://mail.openagent.md/jmap/download/{accountId}/{blobId}/{name}?type={type}',
  capabilities: {
    'urn:ietf:params:jmap:mail': {},
    'urn:ietf:params:jmap:submission': {},
    'urn:ietf:params:jmap:calendars': {},
  },
  accounts: {
    admin: {
      accountCapabilities: {
        'urn:stalwart:jmap': {},
      },
    },
  },
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'admin' },
};

function methodResponse() {
  return new Response(JSON.stringify({
    methodResponses: [['x:Action/set', { accountId: 'admin', created: {} }, 'openagent']],
  }), { headers: { 'Content-Type': 'application/json' } });
}

function registryResponse(method: string, payload: Record<string, unknown>) {
  const normalizedPayload = method === 'x:Tenant/query' &&
    Array.isArray(payload.ids) && payload.total === undefined
    ? { ...payload, total: payload.ids.length }
    : payload;
  return new Response(JSON.stringify({
    methodResponses: [[method, { accountId: 'admin', ...normalizedPayload }, 'openagent']],
  }), { headers: { 'Content-Type': 'application/json' } });
}

function requestBody(fetchMock: ReturnType<typeof vi.fn>, callIndex: number) {
  const init = fetchMock.mock.calls[callIndex]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body)) as {
    methodCalls: Array<[string, Record<string, unknown>, string]>;
  };
}

describe('StalwartClient Cast-native provisioning', () => {
  const input = {
    workspaceId: 'A1B2-C3D4',
    agentId: 'E5F6-7890',
    displayName: 'Sales agent',
    permanentAddress: 'agt-e5f67890@wsp-a1b2c3d4.agents.openagent.md',
    aliases: [
      'sales@wsp-a1b2c3d4.agents.openagent.md',
      'agt-e5f67890@wsp-a1b2c3d4.agents.openagent.md',
    ],
  };

  it('reports only backend capabilities present in the authenticated JMAP session', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(session)));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.serviceCapabilities()).resolves.toEqual({
      mailboxProvisioning: true,
      inboundReceiving: true,
      outboundDelivery: false,
      calendarSync: true,
    });
  });

  it('does not accept a registry capability owned only by an unrelated account', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      ...session,
      accounts: {
        admin: { accountCapabilities: {} },
        unrelated: { accountCapabilities: { 'urn:stalwart:jmap': {} } },
      },
    })));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.serviceCapabilities()).resolves.toEqual({
      mailboxProvisioning: false,
      inboundReceiving: true,
      outboundDelivery: false,
      calendarSync: true,
    });
  });

  it('reports outbound delivery only after signing configuration and DNS proof match', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['base-domain'] }))
      .mockResolvedValueOnce(registryResponse('x:DkimSignature/query', { ids: ['dkim-1'] }))
      .mockResolvedValueOnce(registryResponse('x:DkimSignature/get', {
        list: [{
          id: 'dkim-1',
          '@type': 'Dkim1RsaSha256',
          selector: 'cast1',
          domainId: 'base-domain',
          stage: 'active',
          publicKey: 'PUBLICKEY',
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:SenderAuth/get', {
        list: [{
          id: 'singleton',
          dkimStrict: true,
          dkimSignDomain: { match: {}, else: "'agents.openagent.md'" },
        }],
      }));
    const dns = vi.fn().mockResolvedValue([
      ['v=DKIM1; k=rsa; h=sha256; p=PUBLICKEY'],
    ]);
    const client = new StalwartClient({
      ...config,
      mailPublicDeliveryConfigured: true,
    }, fetchMock as unknown as typeof fetch, dns);

    await expect(client.serviceCapabilities()).resolves.toMatchObject({
      outboundDelivery: true,
    });
    await expect(new StalwartClient({
      ...config,
      mailPublicDeliveryConfigured: true,
    }, fetchMock as unknown as typeof fetch, vi.fn().mockRejectedValue(new Error('NXDOMAIN')))
      .serviceCapabilities()).resolves.toMatchObject({ outboundDelivery: false });
  });

  it('reuses the active parent-domain RSA signer under cast1 without private-key export', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['base-domain'] }))
      .mockResolvedValueOnce(registryResponse('x:SenderAuth/set', { updated: { singleton: null } }))
      .mockResolvedValueOnce(registryResponse('x:DkimSignature/query', { ids: ['dkim-1'] }))
      .mockResolvedValueOnce(registryResponse('x:DkimSignature/get', {
        list: [{
          id: 'dkim-1',
          '@type': 'Dkim1RsaSha256',
          selector: 'v1-rsa-20260810',
          domainId: 'base-domain',
          stage: 'active',
          publicKey: 'PUBLICKEY',
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'base-domain', dkimManagement: { '@type': 'Automatic' } }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/set', { updated: { 'base-domain': null } }))
      .mockResolvedValueOnce(registryResponse('x:DkimSignature/set', { updated: { 'dkim-1': null } }))
      .mockResolvedValueOnce(methodResponse())
      .mockResolvedValueOnce(methodResponse());
    const client = new StalwartClient({
      ...config,
      stalwartConfigureCastMail: true,
    }, fetchMock as unknown as typeof fetch);

    await expect(client.ensureCastMailConfiguration()).resolves.toBeUndefined();
    expect(requestBody(fetchMock, 2).methodCalls[0]).toEqual([
      'x:SenderAuth/set',
      expect.objectContaining({
        update: {
          singleton: {
            dkimSignDomain: expect.objectContaining({
              match: expect.objectContaining({ '0': expect.objectContaining({ then: 'sender_domain' }) }),
              else: "'agents.openagent.md'",
            }),
            dkimStrict: true,
          },
        },
      }),
      'openagent',
    ]);
    expect(requestBody(fetchMock, 7).methodCalls[0]).toEqual([
      'x:DkimSignature/set',
      expect.objectContaining({
        update: {
          'dkim-1': { selector: 'cast1' },
        },
      }),
      'openagent',
    ]);
    expect(JSON.stringify(requestBody(fetchMock, 7))).not.toContain('privateKey');
  });

  it('signs mail from a readable label domain with its readable parent key', async () => {
    const signer = (id: string, domainId: string) => registryResponse('x:DkimSignature/get', {
      list: [{ id, '@type': 'Dkim1RsaSha256', selector: 'cast1', domainId, stage: 'active', publicKey: 'KEY' }],
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['base-domain'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['readable-domain'] }))
      .mockResolvedValueOnce(registryResponse('x:SenderAuth/set', { updated: { singleton: null } }))
      .mockResolvedValueOnce(registryResponse('x:DkimSignature/query', { ids: ['dkim-1'] }))
      .mockResolvedValueOnce(signer('dkim-1', 'base-domain'))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', { list: [{ id: 'base-domain', dkimManagement: { '@type': 'Manual' } }] }))
      .mockResolvedValueOnce(registryResponse('x:DkimSignature/query', { ids: ['dkim-2'] }))
      .mockResolvedValueOnce(signer('dkim-2', 'readable-domain'))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', { list: [{ id: 'readable-domain', dkimManagement: { '@type': 'Manual' } }] }))
      .mockResolvedValueOnce(methodResponse())
      .mockResolvedValueOnce(methodResponse());
    const client = new StalwartClient({
      ...config,
      stalwartConfigureCastMail: true,
      customerDomains: {
        ...config.customerDomains,
        organizationMailboxes: {
          stateKeyPrefix: 't:', sendsPerHour: 1, maxSendsPerHour: 1, recipientsPerHour: 1, maxRecipients: 1,
          recipientScopes: { town: 'organization', cast: 'organization', mail: 'organization' },
          externalProducts: new Set(), approvalSecrets: {}, externalRecipientsPerHour: 1,
          organizationExternalRecipientsPerHour: 1,
          feedbackThresholds: { mailboxBounces: 1, mailboxComplaints: 1, organizationBounces: 1, organizationComplaints: 1 },
          readableDomains: { town: 'agents.town.example.com' },
        },
      },
    }, fetchMock as unknown as typeof fetch);

    await expect(client.ensureCastMailConfiguration()).resolves.toBeUndefined();
    const signDomain = (requestBody(fetchMock, 3).methodCalls[0]?.[1] as {
      update: { singleton: { dkimSignDomain: { match: Record<string, { if: string; then: string }> } } };
    }).update.singleton.dkimSignDomain;
    expect(signDomain.match['0']?.if).toContain("ends_with(sender_domain, '.agents.town.example.com')");
    expect(Object.values(signDomain.match)).toContainEqual({
      if: "sender_domain == 'agents.town.example.com' || ends_with(sender_domain, '.agents.town.example.com')",
      then: "'agents.town.example.com'",
    });
    expect(fetchMock).toHaveBeenCalledTimes(12);
  });

  it('creates a tenant-bound workspace domain and tenant-bound mailbox', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/set', {
        created: { workspace: { id: 'tenant-1' } },
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/set', {
        created: { workspace: { id: 'domain-1' } },
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('x:Account/set', {
        created: { mailbox: { id: 'account-1' } },
      }))
      .mockResolvedValueOnce(methodResponse());
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.ensureCastMailbox(input)).resolves.toEqual({
      accountId: 'account-1',
      address: input.permanentAddress,
      aliases: ['sales@wsp-a1b2c3d4.agents.openagent.md'],
      created: true,
      tenantId: 'tenant-1',
      domainId: 'domain-1',
      domain: 'wsp-a1b2c3d4.agents.openagent.md',
      tenantCreated: true,
      domainCreated: true,
      legacyCleanup: [],
    });

    expect(requestBody(fetchMock, 2).methodCalls[0]).toEqual([
      'x:Tenant/set',
      expect.objectContaining({
        accountId: 'admin',
        create: {
          workspace: {
            name: 'cast-workspace:a1b2-c3d4',
            roles: { '@type': 'Default' },
            permissions: { '@type': 'Inherit' },
            quotas: {},
          },
        },
      }),
      'openagent',
    ]);
    expect(requestBody(fetchMock, 1).methodCalls[0]).toEqual([
      'x:Tenant/query',
      expect.objectContaining({
        accountId: 'admin',
        calculateTotal: true,
        position: 0,
        limit: 500,
      }),
      'openagent',
    ]);
    expect(requestBody(fetchMock, 4).methodCalls[0]).toEqual([
      'x:Domain/set',
      expect.objectContaining({
        accountId: 'admin',
        create: {
          workspace: expect.objectContaining({
            name: 'wsp-a1b2c3d4.agents.openagent.md',
            memberTenantId: 'tenant-1',
            isEnabled: true,
            certificateManagement: { '@type': 'Manual' },
            dkimManagement: { '@type': 'Manual' },
            dnsManagement: { '@type': 'Manual' },
          }),
        },
      }),
      'openagent',
    ]);
    expect(requestBody(fetchMock, 6).methodCalls[0]).toEqual([
      'x:Account/set',
      expect.objectContaining({
        accountId: 'admin',
        create: {
          mailbox: expect.objectContaining({
            '@type': 'User',
            name: 'agt-e5f67890',
            domainId: 'domain-1',
            memberTenantId: 'tenant-1',
            aliases: {
              '0': {
                enabled: true,
                name: 'sales',
                domainId: 'domain-1',
                description: 'Cast agent alias',
              },
            },
          }),
        },
      }),
      'openagent',
    ]);
  });

  it('fails closed when the tenant inventory disagrees with its total', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', {
        ids: ['tenant-1'],
        total: 2,
      }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.ensureCastMailbox(input)).rejects.toThrow(
      'tenant inventory is inconsistent with its total',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails closed when multiple tenant records have the exact workspace name', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', {
        ids: ['tenant-1', 'tenant-2'],
        total: 2,
      }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [
          { id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' },
          { id: 'tenant-2', name: 'cast-workspace:a1b2-c3d4' },
        ],
      }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.ensureCastMailbox(input)).rejects.toThrow(
      'multiple records for tenant cast-workspace:a1b2-c3d4',
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('fails closed when Tenant/get does not cover the queried inventory', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', {
        ids: ['tenant-1', 'tenant-2'],
        total: 2,
      }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
        notFound: ['tenant-2'],
      }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.ensureCastMailbox(input)).rejects.toThrow(
      'tenant inventory changed during lookup',
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('removes only the exact tenant-owned legacy mailbox and an empty legacy domain', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-new'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-new', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: ['account-new'] }))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{ id: 'account-new', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/set', { updated: { 'account-new': null } }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-old'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-old', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: ['account-old'] }))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{ id: 'account-old', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/set', { destroyed: ['account-old'] }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/set', { destroyed: ['domain-old'] }))
      .mockResolvedValueOnce(methodResponse());
    const client = new StalwartClient({
      ...config,
      legacyAgentMailDomains: ['agents.visca.ai'],
    }, fetchMock as unknown as typeof fetch);

    await expect(client.ensureCastMailbox(input)).resolves.toMatchObject({
      address: input.permanentAddress,
      legacyCleanup: [{
        baseDomain: 'agents.visca.ai',
        domain: 'wsp-a1b2c3d4.agents.visca.ai',
        address: 'agt-e5f67890@wsp-a1b2c3d4.agents.visca.ai',
        accountRemoved: true,
        domainRemoved: true,
      }],
    });
    expect(requestBody(fetchMock, 12).methodCalls[0]).toEqual([
      'x:Account/set',
      expect.objectContaining({ accountId: 'admin', destroy: ['account-old'] }),
      'openagent',
    ]);
    expect(requestBody(fetchMock, 14).methodCalls[0]).toEqual([
      'x:Domain/set',
      expect.objectContaining({ accountId: 'admin', destroy: ['domain-old'] }),
      'openagent',
    ]);
  });

  it('refuses legacy cleanup when the old domain is owned by another tenant', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-new'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-new', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: ['account-new'] }))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{ id: 'account-new', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/set', { updated: { 'account-new': null } }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-old'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-old', memberTenantId: 'tenant-other' }],
      }));
    const client = new StalwartClient({
      ...config,
      legacyAgentMailDomains: ['agents.visca.ai'],
    }, fetchMock as unknown as typeof fetch);

    await expect(client.ensureCastMailbox(input)).rejects.toThrow(
      'belongs to tenant tenant-other, expected tenant-1',
    );
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  it('updates aliases and reactivates quotas without duplicating existing objects', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-1', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: ['account-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{ id: 'account-1', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/set', { updated: { 'account-1': null } }))
      .mockResolvedValueOnce(methodResponse());
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    const result = await client.ensureCastMailbox(input);
    expect(result.created).toBe(false);
    expect(result.tenantCreated).toBe(false);
    expect(result.domainCreated).toBe(false);
    expect(requestBody(fetchMock, 7).methodCalls[0]?.[1]).toEqual(expect.objectContaining({
      update: {
        'account-1': expect.objectContaining({
          description: 'Sales agent',
          quotas: {},
        }),
      },
    }));
  });

  it('refuses to adopt a workspace domain owned by another tenant', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-1', memberTenantId: 'tenant-2' }],
      }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.ensureCastMailbox(input)).rejects.toThrow(
      'belongs to tenant tenant-2, expected tenant-1',
    );
  });

  it('retires reversibly by blocking new data and disabling aliases', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-1', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: ['account-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{
          id: 'account-1',
          memberTenantId: 'tenant-1',
          aliases: {
            '0': { enabled: true, name: 'sales', domainId: 'domain-1' },
          },
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/set', { updated: { 'account-1': null } }))
      .mockResolvedValueOnce(methodResponse());
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.retireCastMailbox({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      permanentAddress: input.permanentAddress,
    })).resolves.toEqual({
      accountId: 'account-1',
      address: input.permanentAddress,
      retired: true,
    });
    expect(requestBody(fetchMock, 7).methodCalls[0]?.[1]).toEqual(expect.objectContaining({
      update: {
        'account-1': expect.objectContaining({
          aliases: {
            '0': { enabled: false, name: 'sales', domainId: 'domain-1' },
          },
          quotas: {
            maxDiskQuota: 1,
            maxEmails: 0,
            maxEmailSubmissions: 0,
            maxCalendarEvents: 0,
            maxContactCards: 0,
            maxFiles: 0,
          },
        }),
      },
    }));
  });

  it.each(['to', 'cc', 'bcc'] as const)('blocks external %s before uploading when delivery is disabled', async (field) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-1', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: ['account-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{
          id: 'account-1',
          memberTenantId: 'tenant-1',
          aliases: {
            '0': { enabled: true, name: 'sales', domainId: 'domain-1' },
          },
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);
    await expect(client.sendCastMailbox({
      workspaceId: input.workspaceId, agentId: input.agentId,
      from: { address: 'sales@wsp-a1b2c3d4.agents.openagent.md' },
      to: [], cc: [], bcc: [], [field]: ['recipient@delivery-disabled.invalid'],
      subject: 'Blocked external delivery', text: 'Must never upload or enqueue',
      messageId: '<disabled@wsp-a1b2c3d4.agents.openagent.md>',
      references: [], attachments: [],
    })).rejects.toMatchObject({
      code: 'external_delivery_disabled',
      message: expect.stringContaining('External email sending is disabled'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  // Everything a send reads before it decides on external recipients.
  const sendPreamble = (aliases: Record<string, unknown> = {
    '0': { enabled: true, name: 'sales', domainId: 'domain-1' },
  }) => vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify(session)))
    .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
    .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
      list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
    }))
    .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-1'] }))
    .mockResolvedValueOnce(registryResponse('x:Domain/get', {
      list: [{ id: 'domain-1', memberTenantId: 'tenant-1' }],
    }))
    .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: ['account-1'] }))
    .mockResolvedValueOnce(registryResponse('x:Account/get', {
      list: [{ id: 'account-1', memberTenantId: 'tenant-1', aliases }],
    }));
  const externalSend = (overrides: Record<string, unknown> = {}) => ({
    workspaceId: input.workspaceId, agentId: input.agentId,
    from: { address: 'sales@wsp-a1b2c3d4.agents.openagent.md' },
    to: ['buyer@example.com'], cc: [], bcc: [],
    subject: 'Refused external delivery', text: 'Must never upload or enqueue',
    messageId: '<refused@wsp-a1b2c3d4.agents.openagent.md>',
    references: [], attachments: [],
    ...overrides,
  });
  const deliveryOn = (allowlist = '') => ({
    ...config,
    mailPublicDeliveryConfigured: true,
    externalRecipientAllowlist: parseExternalRecipientAllowlist(allowlist),
  });

  it('refuses Cast agent outside mail unless CAST_MAILBOX_EXTERNAL_DELIVERY is on', async () => {
    const fetchMock = sendPreamble()
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }));
    const client = new StalwartClient(
      { ...deliveryOn('buyer@example.com'), castMailboxExternalDelivery: false },
      fetchMock as unknown as typeof fetch,
    );
    await expect(client.sendCastMailbox(externalSend())).rejects.toMatchObject({ code: 'external_delivery_disabled' });
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it('admits no external recipient by default once delivery is on', async () => {
    const fetchMock = sendPreamble()
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }));
    const client = new StalwartClient(deliveryOn(), fetchMock as unknown as typeof fetch);

    const refusal = await client.sendCastMailbox(externalSend()).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ExternalMailRefusedError);
    expect(refusal).toMatchObject({
      code: 'external_recipient_not_allowed',
      recipients: ['buyer@example.com'],
    });
    // Nothing after the recipient lookup: no identity read, upload, import or submission.
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it('refuses the whole message when one external recipient is off the allowed list', async () => {
    const fetchMock = sendPreamble()
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }));
    const client = new StalwartClient(
      deliveryOn('Buyer@Example.com @partner.example'),
      fetchMock as unknown as typeof fetch,
    );

    await expect(client.sendCastMailbox(externalSend({
      to: ['BUYER@example.com', 'other@example.com'],
      cc: ['anyone@partner.example'],
      bcc: ['someone@sub.partner.example'],
    }))).rejects.toMatchObject({
      code: 'external_recipient_not_allowed',
      recipients: ['other@example.com', 'someone@sub.partner.example'],
    });
    // example.com, partner.example and sub.partner.example are each looked up once.
    expect(fetchMock).toHaveBeenCalledTimes(10);
  });

  it('sends to allowed external recipients and counts them', async () => {
    const fetchMock = sendPreamble()
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-9'] }))
      .mockResolvedValueOnce(registryResponse('Identity/get', {
        list: [{ id: 'identity-1', email: 'sales@wsp-a1b2c3d4.agents.openagent.md' }],
      }))
      .mockResolvedValueOnce(registryResponse('Mailbox/query', { ids: ['drafts-1'] }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ blobId: 'blob-1' })))
      .mockResolvedValueOnce(registryResponse('Email/import', {
        created: { outbound: { id: 'email-1' } },
      }))
      .mockResolvedValueOnce(registryResponse('EmailSubmission/set', {
        created: { outbound: { id: 'submission-1' } },
      }));
    const client = new StalwartClient(
      deliveryOn('buyer@example.com'),
      fetchMock as unknown as typeof fetch,
    );

    await expect(client.sendCastMailbox(externalSend({
      cc: ['support@wsp-ffff0000.agents.openagent.md'],
    }))).resolves.toMatchObject({ submissionId: 'submission-1', externalRecipientCount: 1 });
  });

  it('refuses an external send from a workspace-owned sender domain', async () => {
    const fetchMock = sendPreamble({
      '0': { enabled: true, name: 'sales', domainId: 'domain-1' },
      '1': { enabled: true, name: 'sales', domainId: 'domain-2' },
    })
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-2', memberTenantId: 'tenant-1', name: 'agents.customer.example' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }));
    const client = new StalwartClient(
      { ...deliveryOn(), externalRecipientPolicy: 'open' },
      fetchMock as unknown as typeof fetch,
    );

    await expect(client.sendCastMailbox(externalSend({
      from: { address: 'sales@agents.customer.example' },
    }))).rejects.toMatchObject({ code: 'external_sender_not_allowed', recipients: [] });
    expect(fetchMock).toHaveBeenCalledTimes(9);
  });

  it('admits a customer agent sender domain only through the customer sender check', async () => {
    const customerDomainSend = () => sendPreamble({
      '0': { enabled: true, name: 'sales', domainId: 'domain-1' },
      '1': { enabled: true, name: 'sales', domainId: 'domain-2' },
    })
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-2', memberTenantId: 'tenant-1', name: 'agents.customer.example' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }));
    const checks: unknown[][] = [];

    const refusedMock = customerDomainSend();
    const refusing = new StalwartClient(
      { ...deliveryOn(), externalRecipientPolicy: 'open' },
      refusedMock as unknown as typeof fetch,
    );
    refusing.setCustomerSenderCheck(async (...args) => {
      checks.push(args);
      return false;
    });
    await expect(refusing.sendCastMailbox(externalSend({
      from: { address: 'sales@agents.customer.example' },
    }))).rejects.toMatchObject({ code: 'external_sender_not_allowed' });
    // The check is told which tenant owns the sending account, so it can
    // never admit a domain for a tenant other than its owner.
    expect(checks).toEqual([['agents.customer.example', 'cast-workspace:a1b2-c3d4', 'tenant-1']]);
    expect(refusedMock).toHaveBeenCalledTimes(9);

    const admittedMock = customerDomainSend()
      .mockResolvedValueOnce(registryResponse('Identity/get', {
        list: [{ id: 'identity-1', email: 'sales@agents.customer.example' }],
      }))
      .mockResolvedValueOnce(registryResponse('Mailbox/query', { ids: ['drafts-1'] }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ blobId: 'blob-1' })))
      .mockResolvedValueOnce(registryResponse('Email/import', { created: { outbound: { id: 'email-1' } } }))
      .mockResolvedValueOnce(registryResponse('EmailSubmission/set', {
        created: { outbound: { id: 'submission-1' } },
      }));
    const admitting = new StalwartClient(
      { ...deliveryOn(), externalRecipientPolicy: 'open' },
      admittedMock as unknown as typeof fetch,
    );
    admitting.setCustomerSenderCheck(async () => true);
    await expect(admitting.sendCastMailbox(externalSend({
      from: { address: 'sales@agents.customer.example' },
    }))).resolves.toMatchObject({ submissionId: 'submission-1', externalRecipientCount: 1 });
  });

  it('never lets an organization mailbox alias a domain owned by another tenant', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1', 'tenant-2'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'visca-org:default:orgacme' }, { id: 'tenant-2', name: 'visca-org:default:orgother' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-p'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-p', memberTenantId: 'tenant-1', name: 'org-orgacme-default.agents.openagent.md' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-x'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-x', memberTenantId: 'tenant-2', name: 'agents.other.example' }],
      }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);
    const active: string[] = [];
    await expect(client.ensureOrganizationMailbox({
      owner: { tenantId: 'default', organizationId: 'orgacme' },
      mailboxId: 'sales-1',
      product: 'town',
      displayName: 'Sales',
      aliases: ['sales@agents.other.example'],
    }, async (domain) => {
      active.push(domain);
      return true;
    })).rejects.toBeInstanceOf(MailboxAliasRefusedError);
    // Ownership is checked before activity, and nothing is written.
    expect(active).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(fetchMock.mock.calls.every((call) => !String(call[1]?.body).includes('x:Account/set'))).toBe(true);
  });

  it('never creates a customer alias domain for an organization mailbox', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', { list: [{ id: 'tenant-1', name: 'visca-org:default:orgacme' }] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-p'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-p', memberTenantId: 'tenant-1', name: 'org-orgacme-default.agents.openagent.md' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);
    await expect(client.ensureOrganizationMailbox({
      owner: { tenantId: 'default', organizationId: 'orgacme' }, mailboxId: 'sales-1', product: 'town', displayName: 'Sales', aliases: ['sales@agents.unclaimed.example'],
    }, async () => true)).rejects.toBeInstanceOf(MailboxAliasRefusedError);
    expect(fetchMock.mock.calls.every((call) => !String(call[1]?.body).includes('x:Domain/set'))).toBe(true);
  });

  it('refuses more recipients than the relay accepts on an external message', async () => {
    const fetchMock = sendPreamble()
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }));
    const client = new StalwartClient(
      { ...deliveryOn(), externalRecipientPolicy: 'open' },
      fetchMock as unknown as typeof fetch,
    );

    await expect(client.sendCastMailbox(externalSend({
      to: Array.from({ length: 51 }, (_, index) => `buyer${index}@example.com`),
    }))).rejects.toMatchObject({ code: 'external_recipient_limit_exceeded' });
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it('uploads, imports and submits outbound mail as the tenant-bound account', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-1', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: ['account-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{
          id: 'account-1',
          memberTenantId: 'tenant-1',
          aliases: {
            '0': { enabled: true, name: 'sales', domainId: 'domain-1' },
          },
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('Identity/get', {
        list: [{ id: 'identity-1', email: 'sales@wsp-a1b2c3d4.agents.openagent.md' }],
      }))
      .mockResolvedValueOnce(registryResponse('Mailbox/query', { ids: ['drafts-1'] }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ blobId: 'blob-1' })))
      .mockResolvedValueOnce(registryResponse('Email/import', {
        created: { outbound: { id: 'email-1' } },
      }))
      .mockResolvedValueOnce(registryResponse('EmailSubmission/set', {
        created: { outbound: { id: 'submission-1' } },
      }));
    const client = new StalwartClient({ ...config, mailPublicDeliveryConfigured: true, externalRecipientPolicy: 'open' }, fetchMock as unknown as typeof fetch);

    await expect(client.sendCastMailbox({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      from: { address: 'sales@wsp-a1b2c3d4.agents.openagent.md', name: 'Sales Agent' },
      to: ['buyer@example.com'],
      cc: [],
      bcc: ['audit@example.com'],
      subject: 'Hello',
      messageId: '<cast-test@wsp-a1b2c3d4.agents.openagent.md>',
      text: 'Plain body',
      references: [],
      attachments: [{
        filename: 'note.txt',
        contentType: 'text/plain',
        contentBase64: Buffer.from('attachment').toString('base64'),
      }],
    })).resolves.toEqual({
      accountId: 'account-1',
      emailId: 'email-1',
      submissionId: 'submission-1',
      messageId: expect.stringMatching(/^<.+@wsp-a1b2c3d4\.agents\.openagent\.md>$/u),
      externalRecipientCount: 2,
    });

    expect(fetchMock.mock.calls[10]?.[0]).toBe(
      'http://stalwart:8080/jmap/upload/account-1',
    );
    const upload = fetchMock.mock.calls[10]?.[1] as RequestInit;
    expect(upload.headers).toEqual(expect.objectContaining({
      'Content-Type': 'message/rfc5322',
    }));
    const raw = Buffer.from(upload.body as Uint8Array).toString('utf8');
    expect(raw).toContain('From: "Sales Agent" <sales@wsp-a1b2c3d4.agents.openagent.md>');
    expect(raw).toContain('To: buyer@example.com');
    expect(raw).not.toContain('Bcc:');
    expect(raw).toContain("filename*=UTF-8''note.txt");

    expect(requestBody(fetchMock, 11).methodCalls[0]).toEqual([
      'Email/import',
      expect.objectContaining({
        accountId: 'account-1',
        emails: {
          outbound: expect.objectContaining({
            blobId: 'blob-1',
            mailboxIds: { 'drafts-1': true },
            keywords: { '$draft': true },
          }),
        },
      }),
      'openagent',
    ]);
    expect(requestBody(fetchMock, 12).methodCalls[0]).toEqual([
      'EmailSubmission/set',
      expect.objectContaining({
        accountId: 'account-1',
        create: {
          outbound: {
            emailId: 'email-1',
            identityId: 'identity-1',
            envelope: {
              mailFrom: { email: 'sales@wsp-a1b2c3d4.agents.openagent.md' },
              rcptTo: [{ email: 'buyer@example.com' }, { email: 'audit@example.com' }],
            },
          },
        },
      }),
      'openagent',
    ]);
  });

  it('creates an idempotent UTC calendar event in the agent default calendar', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Tenant/query', { ids: ['tenant-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Tenant/get', {
        list: [{ id: 'tenant-1', name: 'cast-workspace:a1b2-c3d4' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/query', { ids: ['domain-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-1', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Account/query', { ids: ['account-1'] }))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{ id: 'account-1', memberTenantId: 'tenant-1' }],
      }))
      .mockResolvedValueOnce(registryResponse('CalendarEvent/query', { ids: [] }))
      .mockResolvedValueOnce(registryResponse('Calendar/get', {
        list: [{ id: 'calendar-1', isDefault: true }],
      }))
      .mockResolvedValueOnce(registryResponse('CalendarEvent/set', {
        created: { event: { id: 'event-1' } },
      }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.createCastCalendarEvent({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      idempotencyKey: 'cast-event-123',
      event: {
        title: 'Customer call',
        startsAt: '2030-01-02T10:00:00+00:00',
        endsAt: '2030-01-02T10:30:00+00:00',
        description: 'Discuss renewal',
        location: 'Video room',
      },
    })).resolves.toEqual({ externalId: 'event-1' });

    expect(requestBody(fetchMock, 9).methodCalls[0]).toEqual([
      'CalendarEvent/set',
      expect.objectContaining({
        accountId: 'account-1',
        create: {
          event: expect.objectContaining({
            '@type': 'Event',
            title: 'Customer call',
            start: '2030-01-02T10:00:00',
            timeZone: 'Etc/UTC',
            duration: 'PT1800S',
            calendarIds: { 'calendar-1': true },
            description: 'Discuss renewal',
            locations: {
              'cast-location': { '@type': 'Location', name: 'Video room' },
            },
          }),
        },
      }),
      'openagent',
    ]);
  });

  it('downloads an inbound raw message and forwards it with a stable source id', async () => {
    const rawMessage = Buffer.from(
      'From: buyer@example.com\r\nTo: sales@example.com\r\nMessage-ID: <incoming@example.com>\r\n\r\nHello',
    );
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{
          id: 'account-1',
          name: 'agt-e5f67890',
          domainId: 'domain-1',
          memberTenantId: 'tenant-1',
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{
          id: 'domain-1',
          name: 'wsp-a1b2c3d4.agents.openagent.md',
          memberTenantId: 'tenant-1',
        }],
      }))
      .mockResolvedValueOnce(registryResponse('Email/get', {
        list: [{ id: 'email-1', blobId: 'blob-1' }],
      }))
      .mockResolvedValueOnce(new Response(rawMessage))
      .mockResolvedValueOnce(new Response(null, { status: 202 }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.forwardInboundMailEvent({
      sourceId: 'mail:account-1:email-1',
      accountId: 'account-1',
      emailId: 'email-1',
      messageId: '<incoming@example.com>',
    })).resolves.toBe('forwarded');

    expect(fetchMock.mock.calls[4]?.[0]).toBe(
      'http://stalwart:8080/jmap/download/account-1/blob-1/message.eml?type=message%2Frfc822',
    );
    expect(fetchMock.mock.calls[5]?.[0]).toBe(
      'http://cast:3000/webhooks/messaging/agent-mail',
    );
    const webhook = fetchMock.mock.calls[5]?.[1] as RequestInit;
    expect(webhook.headers).toEqual(expect.objectContaining({
      'Content-Type': 'message/rfc822',
      'agent-mail-webhook-auth': 'a-long-cast-mailbox-webhook-secret',
      'agent-mail-recipient': 'agt-e5f67890@wsp-a1b2c3d4.agents.openagent.md',
      'agent-mail-source-id': 'mail:account-1:email-1',
      'agent-mail-message-id': '<incoming@example.com>',
    }));
    expect(Buffer.from(webhook.body as Uint8Array)).toEqual(rawMessage);

    await expect(client.forwardInboundMailEvent({
      sourceId: 'mail:account-1:email-1',
      accountId: 'account-1',
      emailId: 'email-1',
    })).resolves.toBe('duplicate');
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('ignores non-Cast and cross-tenant inbound accounts without downloading mail', async () => {
    const outsideFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{
          id: 'account-1',
          name: 'someone',
          domainId: 'domain-1',
          memberTenantId: 'tenant-1',
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{ id: 'domain-1', name: 'example.com', memberTenantId: 'tenant-1' }],
      }));
    const outsideClient = new StalwartClient(config, outsideFetch as unknown as typeof fetch);
    await expect(outsideClient.forwardInboundMailEvent({
      sourceId: 'mail:account-1:email-1',
      accountId: 'account-1',
      emailId: 'email-1',
    })).resolves.toBe('ignored');
    expect(outsideFetch).toHaveBeenCalledTimes(3);

    const crossTenantFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{
          id: 'account-2',
          name: 'agt-e5f67890',
          domainId: 'domain-2',
          memberTenantId: 'tenant-1',
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{
          id: 'domain-2',
          name: 'wsp-a1b2c3d4.agents.openagent.md',
          memberTenantId: 'tenant-2',
        }],
      }));
    const crossTenantClient = new StalwartClient(
      config,
      crossTenantFetch as unknown as typeof fetch,
    );
    await expect(crossTenantClient.forwardInboundMailEvent({
      sourceId: 'mail:account-2:email-2',
      accountId: 'account-2',
      emailId: 'email-2',
    })).resolves.toBe('ignored');
    expect(crossTenantFetch).toHaveBeenCalledTimes(3);
  });

  it('terminally ignores stale inbound account and domain events', async () => {
    const missingAccountFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [],
        notFound: ['account-1'],
      }));
    const missingAccountClient = new StalwartClient(
      config,
      missingAccountFetch as unknown as typeof fetch,
    );
    await expect(missingAccountClient.forwardInboundMailEvent({
      sourceId: 'mail:account-1:email-1',
      accountId: 'account-1',
      emailId: 'email-1',
    })).resolves.toBe('ignored');
    expect(missingAccountFetch).toHaveBeenCalledTimes(2);

    const missingDomainFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{
          id: 'account-2',
          name: 'agt-e5f67890',
          domainId: 'domain-2',
          memberTenantId: 'tenant-1',
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [],
        notFound: ['domain-2'],
      }));
    const missingDomainClient = new StalwartClient(
      config,
      missingDomainFetch as unknown as typeof fetch,
    );
    await expect(missingDomainClient.forwardInboundMailEvent({
      sourceId: 'mail:account-2:email-2',
      accountId: 'account-2',
      emailId: 'email-2',
    })).resolves.toBe('ignored');
    expect(missingDomainFetch).toHaveBeenCalledTimes(3);
  });

  it('treats an oversized raw message as a terminal ignored event', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(session)))
      .mockResolvedValueOnce(registryResponse('x:Account/get', {
        list: [{
          id: 'account-1',
          name: 'agt-e5f67890',
          domainId: 'domain-1',
          memberTenantId: 'tenant-1',
        }],
      }))
      .mockResolvedValueOnce(registryResponse('x:Domain/get', {
        list: [{
          id: 'domain-1',
          name: 'wsp-a1b2c3d4.agents.openagent.md',
          memberTenantId: 'tenant-1',
        }],
      }))
      .mockResolvedValueOnce(registryResponse('Email/get', {
        list: [{ id: 'email-1', blobId: 'blob-1' }],
      }))
      .mockResolvedValueOnce(new Response('too large', {
        headers: { 'Content-Length': String(25 * 1024 * 1024 + 1) },
      }));
    const client = new StalwartClient(config, fetchMock as unknown as typeof fetch);

    await expect(client.forwardInboundMailEvent({
      sourceId: 'mail:account-1:email-1',
      accountId: 'account-1',
      emailId: 'email-1',
    })).resolves.toBe('ignored');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe('organization mailbox addresses (contract v1.5)', () => {
  it('give the same organization id in two tenants different addresses', () => {
    const defaultOwner = organizationMailboxAddress('m1', { tenantId: 'default', organizationId: 'acme' }, 'agents.visca.ai');
    const enterprise = organizationMailboxAddress('m1', { tenantId: 'ent1', organizationId: 'acme' }, 'agents.visca.ai');
    expect(defaultOwner).toBe('mbx-m1@org-acme-default.agents.visca.ai');
    expect(enterprise).toBe('mbx-m1@org-acme-ent1.agents.visca.ai');
  });

  it('refuse ids that would not map one-to-one onto a DNS label', () => {
    for (const owner of [
      { tenantId: 'default', organizationId: 'org_acme' },
      { tenantId: 'de-fault', organizationId: 'acme' },
      { tenantId: 'default', organizationId: 'Acme' },
      { tenantId: 'default', organizationId: 'a'.repeat(60) },
    ]) {
      expect(() => organizationMailboxAddress('m1', owner, 'agents.visca.ai')).toThrow(InvalidMailboxOwnerError);
    }
  });
});
