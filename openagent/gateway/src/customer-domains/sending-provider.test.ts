import {
  AlreadyExistsException,
  CreateEmailIdentityCommand,
  CreateTenantCommand,
  CreateTenantResourceAssociationCommand,
  GetEmailIdentityCommand,
  GetTenantCommand,
  NotFoundException,
  PutEmailIdentityDkimSigningAttributesCommand,
  PutEmailIdentityMailFromAttributesCommand,
  SendEmailCommand,
} from '@aws-sdk/client-sesv2';
import { describe, expect, it } from 'vitest';

import { identityReady, SesSendingProvider } from './sending-provider.js';

const settings = { region: 'ap-southeast-2', accountId: '123456789012', configurationSetName: 'visca-system', tenantPrefix: 'visca-org-' };

function client(handlers: Record<string, (input: Record<string, unknown>) => unknown>) {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  return {
    sent,
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = command.constructor.name;
      sent.push({ name, input: command.input });
      const handler = handlers[name];
      return handler ? handler(command.input) : {};
    },
  };
}

const notFound = () => {
  throw new NotFoundException({ message: 'not found', $metadata: {} });
};

describe('SesSendingProvider', () => {
  it('creates a BYODKIM identity, custom MAIL FROM, per-organization tenant and associations', async () => {
    const ses = client({ GetEmailIdentityCommand: notFound });
    const provider = new SesSendingProvider(settings, ses as never);
    const outcome = await provider.ensureIdentity({
      hostname: 'send.acme.com',
      owner: { tenantId: 'default', organizationId: 'org_acme' },
      selector: 'visca1',
      key: { privateKeyPkcs8Base64: 'KEY' },
      mailFromHostname: 'bounce.send.acme.com',
    });
    expect(outcome).toBe('ready');
    expect(ses.sent.map((call) => call.name)).toEqual([
      GetEmailIdentityCommand.name,
      CreateEmailIdentityCommand.name,
      PutEmailIdentityMailFromAttributesCommand.name,
      CreateTenantCommand.name,
      CreateTenantResourceAssociationCommand.name,
      CreateTenantResourceAssociationCommand.name,
    ]);
    expect(ses.sent[1]?.input).toMatchObject({
      EmailIdentity: 'send.acme.com',
      DkimSigningAttributes: { DomainSigningSelector: 'visca1', DomainSigningPrivateKey: 'KEY' },
      ConfigurationSetName: 'visca-system',
    });
    const tenantName = provider.tenantName({ tenantId: 'default', organizationId: 'org_acme' });
    expect(tenantName).toMatch(/^visca-org-[0-9a-f]{40}$/u);
    expect(tenantName).not.toBe(provider.tenantName({ tenantId: 'enterprise1', organizationId: 'org_acme' }));
    expect(ses.sent[3]?.input).toMatchObject({
      TenantName: tenantName,
      Tags: [{ Key: 'visca:tenant', Value: 'default' }, { Key: 'visca:organization', Value: 'org_acme' }],
      SuppressionAttributes: { SuppressionScope: 'TENANT' },
    });
    expect(ses.sent[4]?.input.ResourceArn).toBe('arn:aws:ses:ap-southeast-2:123456789012:identity/send.acme.com');
    expect(provider.feedbackMxHost).toBe('feedback-smtp.ap-southeast-2.amazonses.com');
  });

  it('asks for a key instead of guessing when the identity is missing or uses another selector', async () => {
    const missing = new SesSendingProvider(settings, client({ GetEmailIdentityCommand: notFound }) as never);
    expect(await missing.ensureIdentity({
      hostname: 'send.acme.com', owner: { tenantId: 'default', organizationId: 'o' }, selector: 'visca1', mailFromHostname: 'bounce.send.acme.com',
    })).toBe('key_required');

    const other = client({
      GetEmailIdentityCommand: () => ({ DkimAttributes: { SigningAttributesOrigin: 'EXTERNAL', Tokens: ['visca1'] } }),
    });
    const provider = new SesSendingProvider(settings, other as never);
    expect(await provider.ensureIdentity({
      hostname: 'send.acme.com', owner: { tenantId: 'default', organizationId: 'o' }, selector: 'visca2', mailFromHostname: 'bounce.send.acme.com',
    })).toBe('key_required');
    expect(await provider.ensureIdentity({
      hostname: 'send.acme.com', owner: { tenantId: 'default', organizationId: 'o' }, selector: 'visca2', mailFromHostname: 'bounce.send.acme.com',
      key: { privateKeyPkcs8Base64: 'KEY2' },
    })).toBe('ready');
    expect(other.sent.find((call) => call.name === PutEmailIdentityDkimSigningAttributesCommand.name)?.input)
      .toMatchObject({ SigningAttributesOrigin: 'EXTERNAL', SigningAttributes: { DomainSigningSelector: 'visca2' } });
  });

  it('treats existing tenants and associations as done', async () => {
    const exists = () => {
      throw new AlreadyExistsException({ message: 'exists', $metadata: {} });
    };
    const ses = client({
      GetEmailIdentityCommand: () => ({ DkimAttributes: { SigningAttributesOrigin: 'EXTERNAL', Tokens: ['visca1'] } }),
      CreateTenantCommand: exists,
      CreateTenantResourceAssociationCommand: exists,
    });
    const provider = new SesSendingProvider(settings, ses as never);
    expect(await provider.ensureIdentity({
      hostname: 'send.acme.com', owner: { tenantId: 'default', organizationId: 'o' }, selector: 'visca1', mailFromHostname: 'bounce.send.acme.com',
    })).toBe('ready');
  });

  it('is ready only with verification, DKIM and MAIL FROM all successful', async () => {
    const respond = (dkim: string, mailFrom: string, verified = true) => new SesSendingProvider(settings, client({
      GetEmailIdentityCommand: () => ({
        VerifiedForSendingStatus: verified,
        DkimAttributes: { Status: dkim, SigningAttributesOrigin: 'EXTERNAL', Tokens: ['visca1'] },
        MailFromAttributes: { MailFromDomainStatus: mailFrom },
      }),
    }) as never);
    expect(identityReady(await respond('SUCCESS', 'SUCCESS').identityStatus('x'))).toBe(true);
    expect(identityReady(await respond('SUCCESS', 'PENDING').identityStatus('x'))).toBe(false);
    expect(identityReady(await respond('PENDING', 'SUCCESS').identityStatus('x'))).toBe(false);
    expect(identityReady(await respond('SUCCESS', 'SUCCESS', false).identityStatus('x'))).toBe(false);
  });

  it('sends with the organization tenant and reports a paused tenant', async () => {
    const ses = client({
      SendEmailCommand: () => ({ MessageId: 'ses-1' }),
      GetTenantCommand: () => ({ Tenant: { SendingStatus: 'DISABLED' } }),
    });
    const provider = new SesSendingProvider(settings, ses as never);
    await provider.send({
      owner: { tenantId: 'default', organizationId: 'org_acme' },
      from: { address: 'noreply@send.acme.com', name: 'Acme "HQ"' },
      to: 'a@example.com',
      subject: 's',
      text: 't',
      html: 'h',
      tags: { product: 'town' },
    });
    expect(ses.sent.find((call) => call.name === SendEmailCommand.name)?.input).toMatchObject({
      FromEmailAddress: '"Acme \\"HQ\\"" <noreply@send.acme.com>',
      TenantName: provider.tenantName({ tenantId: 'default', organizationId: 'org_acme' }),
      ConfigurationSetName: 'visca-system',
      EmailTags: [{ Name: 'product', Value: 'town' }],
    });
    expect(await provider.organizationSendingPaused({ tenantId: 'default', organizationId: 'org_acme' })).toBe(true);
    expect(ses.sent.at(-1)?.name).toBe(GetTenantCommand.name);
  });
});
