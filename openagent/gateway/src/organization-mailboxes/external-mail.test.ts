import { describe, expect, it } from 'vitest';

import type { GatewayConfig } from '../config.js';
import { ExternalMailRefusedError, StalwartClient } from '../stalwart-client.js';
import { ExternalMailControls, ExternalMailPausedError, type FeedbackEvent } from './external-mail.js';
import { FakeStalwart, testConfig } from './fake-stalwart.test-support.js';
import { ExternalApprovalError, outsideMailDigest, signApproval, type ApprovalPayload } from './approval.js';
import {
  ExternalSendLimitError,
  OrganizationMailboxSender,
  type OrganizationMailboxSend,
  type SendLimits,
} from './send.js';
import { MemoryMailboxStateStore } from './state-store.js';

const owner = { tenantId: 'default', organizationId: 'orgacme' };
const domain = 'org-orgacme-default.agents.visca.test';
const approvalSecret = 's'.repeat(40);
let approvals = 0;
/** The product's signed approval for exactly this message. */
function approve(message: OrganizationMailboxSend, overrides: Partial<ApprovalPayload> = {}, secret = approvalSecret): string {
  approvals += 1;
  return signApproval({
    v: 1, approval_id: `apr_${approvals}`, kind: 'person', approved_by: 'usr_1',
    tenant_id: message.owner.tenantId, organization_id: message.owner.organizationId, mailbox_id: message.mailboxId,
    digest: outsideMailDigest(message), exp: Math.floor(Date.parse('2026-12-06T10:00:00Z') / 1_000) + 600,
    ...overrides,
  } as ApprovalPayload, secret);
}
const publicConfig: GatewayConfig = { ...testConfig, mailPublicDeliveryConfigured: true, externalRecipientPolicy: 'open' };

async function setup(options: { config?: GatewayConfig; limits?: Partial<SendLimits>; shared?: boolean } = {}) {
  const fake = new FakeStalwart();
  const client = new StalwartClient(options.config ?? publicConfig, fake.fetch);
  let now = Date.parse('2026-12-06T10:00:00Z');
  const state = new MemoryMailboxStateStore(() => now, options.shared ?? true);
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
    now: () => now,
    limits: {
      sendsPerHour: 100,
      recipientsPerHour: 1_000,
      maxRecipients: 20,
      recipientScopes: { town: 'organization', cast: 'organization', mail: 'organization' },
      externalProducts: new Set(['town']),
      externalRecipientsPerHour: 3,
      organizationExternalRecipientsPerHour: 5,
      approvalSecrets: { town: [approvalSecret] },
      ...options.limits,
    },
  });
  for (const name of ['ada', 'bob']) {
    await client.ensureOrganizationMailbox({
      owner, mailboxId: name, product: 'town', displayName: name, aliases: [`${name}@${domain}`],
    }, async () => true);
  }
  await client.ensureOrganizationMailbox({ owner, mailboxId: 'cas', product: 'cast', displayName: 'cas', aliases: [] }, async () => true);
  // Signed for the final message unless the test passes its own (or `undefined`).
  const mail = (overrides: Partial<OrganizationMailboxSend> = {}, approval: Partial<ApprovalPayload> = {}): OrganizationMailboxSend => {
    const message: OrganizationMailboxSend = {
      owner, mailboxId: 'ada', product: 'town',
      from: { address: `ada@${domain}` }, to: ['pat@partner.example'], cc: [], bcc: [],
      subject: 'Hello', text: 'Hi', messageId: `<${Math.random().toString(36).slice(2)}@${domain}>`, references: [], attachments: [],
      ...overrides,
    };
    return 'external_approval' in overrides ? message : { ...message, external_approval: approve(message, approval) };
  };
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

  it('sends approved outside mail from the organization readable label address as platform mail', async () => {
    const readable: GatewayConfig = {
      ...publicConfig,
      customerDomains: {
        ...publicConfig.customerDomains,
        organizationMailboxes: { ...publicConfig.customerDomains.organizationMailboxes!, readableDomains: { town: 'agents.town.test' } },
      },
    };
    const { client, sender, mail, submissions } = await setup({ config: readable });
    await client.claimReadableLabel({ owner, product: 'town', label: 'acme' });
    await client.ensureOrganizationMailbox({
      owner, mailboxId: 'ada', product: 'town', displayName: 'ada', aliases: [`ada@${domain}`, 'ada@acme.agents.town.test'],
    }, async (hostname) => client.isReadableLabelDomain(hostname, 'town'));
    await expect(sender.send(mail({ from: { address: 'ada@acme.agents.town.test' } })))
      .resolves.toMatchObject({ externalRecipientCount: 1 });
    expect(submissions()).toBe(1);
  });

  it('keeps the platform allowlist in force', async () => {
    const { sender, mail } = await setup({ config: { ...publicConfig, externalRecipientPolicy: 'allowlist' } });
    await expect(sender.send(mail())).rejects.toMatchObject({ code: 'external_recipient_not_allowed' });
  });
});

describe('approval', () => {
  it('requires a signed approval for any outside recipient, before counting or queueing', async () => {
    const { sender, mail, submissions } = await setup();
    await expect(sender.send(mail({ external_approval: undefined, cc: [`bob@${domain}`] })))
      .rejects.toMatchObject({ code: 'external_approval_required' });
    expect(submissions()).toBe(0);
    // Nothing was counted: the full outside allowance is still there.
    await expect(sender.send(mail({ to: ['a@partner.example', 'b@partner.example', 'c@partner.example'] }))).resolves.toBeDefined();
  });

  it('refuses a forged, expired, long-lived or misbound approval', async () => {
    const { sender, mail, submissions } = await setup();
    const base = mail();
    const invalid = async (message: OrganizationMailboxSend, reason: RegExp) => {
      const error = await sender.send(message).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ExternalApprovalError);
      expect(error).toMatchObject({ code: 'external_approval_invalid', message: expect.stringMatching(reason) });
    };
    await invalid({ ...base, external_approval: approve(base, {}, 'x'.repeat(40)) }, /not a valid/u);
    await invalid({ ...base, external_approval: approve(base, { exp: 1_700_000_000 }) }, /expired/u);
    await invalid({ ...base, external_approval: approve(base, { exp: Math.floor(Date.parse('2026-12-06T12:00:00Z') / 1_000) }) }, /15 minutes/u);
    await invalid({ ...base, external_approval: approve({ ...base, mailboxId: 'bob' }) }, /another mailbox/u);
    // Approved for one text, sent with another; or one more recipient.
    await invalid({ ...base, text: 'Changed', external_approval: approve(base) }, /another message/u);
    await invalid({ ...base, bcc: ['lee@partner.example'], external_approval: approve(base) }, /another message/u);
    expect(submissions()).toBe(0);
  });

  it('is used once; a send that fails frees it', async () => {
    const { sender, mail, controls } = await setup();
    const message = mail();
    await sender.send(message);
    await expect(sender.send({ ...message })).rejects.toMatchObject({ message: expect.stringContaining('already used') });
    const second = mail({ to: ['kim@partner.example'] });
    await controls.pause({ owner, mailboxId: 'ada' }, 'town', 'x');
    await expect(sender.send(second)).rejects.toBeInstanceOf(ExternalMailPausedError);
    await controls.resume({ owner, mailboxId: 'ada' }, 'town');
    await expect(sender.send(second)).resolves.toMatchObject({ externalRecipientCount: 1 });
  });

  it('checks trusted-domain approvals against every outside recipient', async () => {
    const { sender, mail } = await setup();
    const auto = { kind: 'trusted_domain' as const, approved_by: undefined, domains: ['partner.example'] };
    const refused = await sender.send(mail({ to: ['pat@partner.example', 'eve@other.example'] }, auto)).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'external_approval_invalid', recipients: ['eve@other.example'] });
    await expect(sender.send(mail({ to: ['pat@partner.example', `bob@${domain}`] }, auto)))
      .resolves.toMatchObject({ externalRecipientCount: 1 });
  });

  it('needs shared state and the product\'s approval secret', async () => {
    const unshared = await setup({ shared: false });
    await expect(unshared.sender.send(unshared.mail())).rejects.toMatchObject({ code: 'external_delivery_disabled' });
    const noSecret = await setup({ limits: { approvalSecrets: {} } });
    await expect(noSecret.sender.send(noSecret.mail())).rejects.toMatchObject({ code: 'external_delivery_disabled' });
  });

  it('makes the Message-ID of outside mail itself and audits each outside send without addresses', async () => {
    const { sender, mail, logs } = await setup();
    const message = mail({ to: ['pat@partner.example'], bcc: ['lee@b.example'], messageId: `<chosen@${domain}>` });
    const sent = await sender.send(message);
    expect(sent.messageId).not.toBe(`<chosen@${domain}>`);
    expect(sent.messageId).toMatch(new RegExp(`^<[0-9a-f-]{36}@${domain.replace(/\./gu, '\\.')}>$`, 'u'));
    const audit = logs.filter((entry) => entry.event === 'organization_mailbox.external_send');
    expect(audit).toEqual([{
      level: 'info', event: 'organization_mailbox.external_send', product: 'town',
      tenantId: 'default', organizationId: 'orgacme', mailboxId: 'ada',
      approval: 'person', approvalId: expect.stringMatching(/^apr_/u), approvedBy: 'usr_1',
      externalRecipientCount: 2, externalDomains: ['b.example', 'partner.example'],
      messageId: sent.messageId, submissionId: sent.submissionId,
    }]);
    expect(JSON.stringify(logs)).not.toContain('pat@');
    // Internal mail keeps the caller's Message-ID and writes no audit line.
    const internal = await sender.send(mail({ to: [`bob@${domain}`], messageId: `<kept@${domain}>`, external_approval: undefined }));
    expect(internal.messageId).toBe(`<kept@${domain}>`);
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
    await expect(sender.send(mail({ to: [`bob@${domain}`], external_approval: undefined }))).resolves.toBeDefined();
    // bob has his own mailbox allowance but the organization has 3 left.
    const fromBob = (to: string[]) => mail({ mailboxId: 'bob', from: { address: `bob@${domain}` }, to });
    await sender.send(fromBob(['e@partner.example', 'f@partner.example', 'g@partner.example']));
    await expect(sender.send(mail({ to: ['h@partner.example'] }))).rejects.toMatchObject({ scope: 'organization' });
    advance(3_600_000);
    const nextHour = Math.floor(Date.parse('2026-12-06T11:00:00Z') / 1_000) + 600;
    await expect(sender.send(mail({ to: ['h@partner.example'] }, { exp: nextHour }))).resolves.toBeDefined();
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
    await expect(sender.send(mail({ to: [`bob@${domain}`], external_approval: undefined }))).resolves.toBeDefined();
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

    // A product's resume leaves the automatic pause; only `feedback` (the admin route) clears it.
    expect(await controls.resume({ owner }, 'town')).toHaveLength(1);
    expect(await controls.resume({ owner }, 'feedback')).toEqual([]);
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

describe('approval token format (reference vector for products)', () => {
  it('digests and signs as documented', () => {
    const digest = outsideMailDigest({
      from: { address: 'Ada@Org-Acme-Default.agents.visca.ai' },
      to: ['Pat@Partner.com', 'pat@partner.com', 'amy@partner.com'], cc: [], bcc: ['boss@acme.com'],
      subject: 'Quote', text: 'Hello\nPat',
      attachments: [{ filename: 'a.txt', contentType: 'text/plain', contentBase64: 'aGk=' }],
    });
    expect(digest).toBe('11aac0783157fa8c1d86398f3106a61e8c0737c207227916870efe9394f8bcfa');
    expect(signApproval({
      v: 1, approval_id: 'apr_1', kind: 'person', approved_by: 'usr_1',
      tenant_id: 'default', organization_id: 'acme', mailbox_id: 'ada', digest, exp: 1796558400,
    }, 'k'.repeat(32)).split('.')[1]).toBe('2BwRtR5e_VRdbVaVXrmoAuO7ae-N1oK9RSKWdTOLUGc');
  });
});
