import { describe, expect, it } from 'vitest';

import type { GatewayConfig } from '../config.js';
import { ExternalMailRefusedError, StalwartClient } from '../stalwart-client.js';
import { ExternalMailControls, ExternalMailPausedError, type FeedbackEvent } from './external-mail.js';
import { FakeStalwart, testConfig } from './fake-stalwart.test-support.js';
import {
  ExternalApprovalRequiredError,
  ExternalSendLimitError,
  OrganizationMailboxSender,
  type OrganizationMailboxSend,
  type SendLimits,
} from './send.js';
import { MemoryMailboxStateStore } from './state-store.js';

const owner = { tenantId: 'default', organizationId: 'orgacme' };
const domain = 'org-orgacme-default.agents.visca.test';
const person = { approval_id: 'apr_1', approved_by: 'usr_1' };
const publicConfig: GatewayConfig = { ...testConfig, mailPublicDeliveryConfigured: true, externalRecipientPolicy: 'open' };

async function setup(options: { config?: GatewayConfig; limits?: Partial<SendLimits> } = {}) {
  const fake = new FakeStalwart();
  const client = new StalwartClient(options.config ?? publicConfig, fake.fetch);
  let now = Date.parse('2026-12-06T10:00:00Z');
  const state = new MemoryMailboxStateStore(() => now);
  const controls = new ExternalMailControls({
    state,
    thresholds: { mailboxBounces: 2, mailboxComplaints: 1, organizationBounces: 3, organizationComplaints: 5 },
    now: () => now,
  });
  const logs: Array<Record<string, unknown>> = [];
  const sender = new OrganizationMailboxSender({
    client,
    state,
    controls,
    log: (entry) => logs.push(entry),
    limits: {
      sendsPerHour: 100,
      recipientsPerHour: 1_000,
      maxRecipients: 20,
      recipientScopes: { town: 'organization', cast: 'organization', mail: 'organization' },
      externalProducts: new Set(['town']),
      externalRecipientsPerHour: 3,
      organizationExternalRecipientsPerHour: 5,
      ...options.limits,
    },
  });
  for (const name of ['ada', 'bob']) {
    await client.ensureOrganizationMailbox({
      owner, mailboxId: name, product: 'town', displayName: name, aliases: [`${name}@${domain}`],
    }, async () => true);
  }
  await client.ensureOrganizationMailbox({ owner, mailboxId: 'cas', product: 'cast', displayName: 'cas', aliases: [] }, async () => true);
  const mail = (overrides: Partial<OrganizationMailboxSend> = {}): OrganizationMailboxSend => ({
    owner, mailboxId: 'ada', product: 'town',
    from: { address: `ada@${domain}` }, to: ['pat@partner.example'], cc: [], bcc: [],
    subject: 'Hello', text: 'Hi', messageId: `<${Math.random().toString(36).slice(2)}@${domain}>`, references: [], attachments: [],
    external_approval: person,
    ...overrides,
  });
  const submissions = () => fake.calls.filter((call) => call === 'EmailSubmission/set').length;
  return { fake, client, sender, controls, state, logs, mail, submissions, advance: (ms: number) => { now += ms; } };
}

const bounce = (id: string, messageId: string, bounceType: FeedbackEvent['bounce_type'] = 'permanent'): FeedbackEvent =>
  ({ id, type: 'bounce', bounce_type: bounceType, message_id: messageId });

describe('outside mail switches', () => {
  it('is refused while public delivery is off, even for an enabled product', async () => {
    const { sender, mail, submissions } = await setup({ config: testConfig });
    await expect(sender.send(mail())).rejects.toMatchObject({ code: 'external_delivery_disabled' });
    expect(submissions()).toBe(0);
  });

  it('is refused for a product not in the switch, and internal mail still works', async () => {
    const { sender, mail, submissions } = await setup();
    const refused = await sender.send(mail({ mailboxId: 'cas', product: 'cast', from: undefined })).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExternalMailRefusedError);
    expect((refused as ExternalMailRefusedError).code).toBe('external_delivery_disabled');
    expect(submissions()).toBe(0);
    await expect(sender.send(mail({ to: [`bob@${domain}`], external_approval: undefined })))
      .resolves.toMatchObject({ externalRecipientCount: 0 });
  });

  it('keeps the platform allowlist in force', async () => {
    const { sender, mail } = await setup({ config: { ...publicConfig, externalRecipientPolicy: 'allowlist' } });
    await expect(sender.send(mail())).rejects.toMatchObject({ code: 'external_recipient_not_allowed' });
  });
});

describe('approval', () => {
  it('requires external_approval for any outside recipient, before counting or queueing', async () => {
    const { sender, mail, submissions } = await setup();
    await expect(sender.send(mail({ external_approval: undefined, cc: [`bob@${domain}`] })))
      .rejects.toBeInstanceOf(ExternalApprovalRequiredError);
    expect(submissions()).toBe(0);
    // Nothing was counted: the full outside allowance is still there.
    await expect(sender.send(mail({ to: ['a@partner.example', 'b@partner.example', 'c@partner.example'] }))).resolves.toBeDefined();
  });

  it('accepts trusted domains only when every outside recipient is in them', async () => {
    const { sender, mail } = await setup();
    const auto = { auto: 'trusted_domain' as const, domains: ['partner.example'] };
    const refused = await sender.send(mail({ to: ['pat@partner.example', 'eve@other.example'], external_approval: auto }))
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ExternalApprovalRequiredError);
    expect((refused as ExternalApprovalRequiredError).recipients).toEqual(['eve@other.example']);
    await expect(sender.send(mail({ to: ['pat@partner.example', `bob@${domain}`], external_approval: auto })))
      .resolves.toMatchObject({ externalRecipientCount: 1 });
  });

  it('writes one audit line per outside send with the approval and domains, never addresses', async () => {
    const { sender, mail, logs } = await setup();
    const sent = await sender.send(mail({ to: ['pat@partner.example'], bcc: ['lee@b.example'] }));
    const audit = logs.filter((entry) => entry.event === 'organization_mailbox.external_send');
    expect(audit).toEqual([{
      level: 'info', event: 'organization_mailbox.external_send', product: 'town',
      tenantId: 'default', organizationId: 'orgacme', mailboxId: 'ada',
      approval: 'person', approvalId: 'apr_1', approvedBy: 'usr_1',
      externalRecipientCount: 2, externalDomains: ['b.example', 'partner.example'],
      messageId: sent.messageId, submissionId: sent.submissionId,
    }]);
    expect(JSON.stringify(logs)).not.toContain('pat@');
    await sender.send(mail({ to: [`bob@${domain}`] }));
    expect(logs.filter((entry) => entry.event === 'organization_mailbox.external_send')).toHaveLength(1);
  });
});

describe('outside caps', () => {
  it('limits outside recipients per mailbox and per organization each hour', async () => {
    const { sender, mail, advance } = await setup();
    await sender.send(mail({ to: ['a@partner.example', 'b@partner.example'] }));
    const mailboxLimit = await sender.send(mail({ to: ['c@partner.example', 'd@partner.example'] })).catch((error: unknown) => error);
    expect(mailboxLimit).toBeInstanceOf(ExternalSendLimitError);
    expect(mailboxLimit).toMatchObject({ scope: 'mailbox', retryAfterSeconds: 7_200 / 2 });
    // Internal mail is not held back by the outside cap.
    await expect(sender.send(mail({ to: [`bob@${domain}`] }))).resolves.toBeDefined();
    // bob has his own mailbox allowance but the organization has 3 left.
    const fromBob = (to: string[]) => mail({ mailboxId: 'bob', from: { address: `bob@${domain}` }, to });
    await sender.send(fromBob(['e@partner.example', 'f@partner.example', 'g@partner.example']));
    await expect(sender.send(mail({ to: ['h@partner.example'] }))).rejects.toMatchObject({ scope: 'organization' });
    advance(3_600_000);
    await expect(sender.send(mail({ to: ['h@partner.example'] }))).resolves.toBeDefined();
  });
});

describe('pauses', () => {
  it('pauses a mailbox or organization until the source that paused it resumes', async () => {
    const { sender, controls, mail, submissions } = await setup();
    await controls.pause({ owner, mailboxId: 'ada' }, 'town', 'reviewing');
    const paused = await sender.send(mail()).catch((error: unknown) => error);
    expect(paused).toBeInstanceOf(ExternalMailPausedError);
    expect(paused).toMatchObject({ scope: 'mailbox', sources: ['town'] });
    expect(submissions()).toBe(0);
    await expect(sender.send(mail({ to: [`bob@${domain}`] }))).resolves.toBeDefined();
    // Another product's resume leaves Town's pause in place.
    expect(await controls.resume({ owner, mailboxId: 'ada' }, 'cast')).toHaveLength(1);
    expect(await controls.resume({ owner, mailboxId: 'ada' }, 'town')).toEqual([]);
    await expect(sender.send(mail())).resolves.toBeDefined();

    await controls.pause({ owner }, 'cast', 'abuse');
    await expect(sender.send(mail({ mailboxId: 'bob', from: { address: `bob@${domain}` } })))
      .rejects.toMatchObject({ scope: 'organization', sources: ['cast'] });
    expect(await controls.pauses({ owner, mailboxId: 'bob' })).toEqual({
      organization: [{ source: 'cast', reason: 'abuse', paused_at: '2026-12-06T10:00:00.000Z' }],
      mailbox: [],
    });
  });
});

describe('bounce and complaint events', () => {
  it('pauses the mailbox past its threshold and the organization past a higher one', async () => {
    const { sender, controls, mail } = await setup({ limits: { externalRecipientsPerHour: 100, organizationExternalRecipientsPerHour: 100 } });
    const fromAda = await sender.send(mail());
    const fromBob = await sender.send(mail({ mailboxId: 'bob', from: { address: `bob@${domain}` } }));

    const first = await controls.ingest([
      bounce('e1', fromAda.messageId),
      bounce('e1', fromAda.messageId),
      bounce('e2', fromAda.messageId, 'transient'),
      bounce('e3', '<never-sent@elsewhere>'),
    ]);
    expect(first).toEqual({ accepted: 2, duplicates: 1, unmatched: 1, paused: [] });

    const second = await controls.ingest([bounce('e4', fromAda.messageId.toUpperCase())]);
    expect(second.paused).toEqual([{ scope: 'mailbox', tenant_id: 'default', organization_id: 'orgacme', mailbox_id: 'ada' }]);
    await expect(sender.send(mail())).rejects.toMatchObject({ scope: 'mailbox', sources: ['feedback'] });
    await expect(sender.send(mail({ mailboxId: 'bob', from: { address: `bob@${domain}` } }))).resolves.toBeDefined();

    // The third permanent bounce in the organization pauses all of it.
    const third = await controls.ingest([bounce('e5', fromBob.messageId)]);
    expect(third.paused).toContainEqual({ scope: 'organization', tenant_id: 'default', organization_id: 'orgacme' });
    await expect(sender.send(mail({ mailboxId: 'bob', from: { address: `bob@${domain}` } })))
      .rejects.toMatchObject({ scope: 'organization', sources: ['feedback'] });

    // A product's resume clears the automatic pause only when asked.
    expect(await controls.resume({ owner }, 'town')).toHaveLength(1);
    expect(await controls.resume({ owner }, 'town', true)).toEqual([]);
  });

  it('pauses on complaints', async () => {
    const { sender, controls, mail } = await setup();
    const sent = await sender.send(mail());
    const result = await controls.ingest([{ id: 'c1', type: 'complaint', message_id: sent.messageId }]);
    expect(result.paused).toEqual([{ scope: 'mailbox', tenant_id: 'default', organization_id: 'orgacme', mailbox_id: 'ada' }]);
    expect((await controls.pauses({ owner, mailboxId: 'ada' })).mailbox?.[0]).toMatchObject({
      source: 'feedback', reason: '1 complaints in 24 hours',
    });
  });
});
