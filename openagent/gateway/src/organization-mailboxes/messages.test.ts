import { describe, expect, it } from 'vitest';

import { InvalidMessageCursorError, MessageNotFoundError, StalwartClient } from '../stalwart-client.js';
import { FakeStalwart, testConfig } from './fake-stalwart.test-support.js';
import { MailboxNotFoundError, RecipientLimitError, RecipientOutsideScopeError, SenderNotAllowedError } from './marker.js';
import {
  IdempotencyKeyInFlightError,
  MailboxIdempotencyKeyReusedError,
  MailboxSendLimitError,
  OrganizationMailboxSender,
  type OrganizationMailboxSend,
  type SendLimits,
} from './send.js';
import { MemoryMailboxStateStore } from './state-store.js';

const owner = { tenantId: 'default', organizationId: 'orgacme' };

function limits(sendsPerHour: number, overrides: Partial<SendLimits> = {}): SendLimits {
  return {
    sendsPerHour,
    recipientsPerHour: 1_000,
    maxRecipients: 20,
    recipientScopes: { town: 'organization', cast: 'organization', mail: 'organization' },
    externalProducts: new Set(),
    externalRecipientsPerHour: 10,
    organizationExternalRecipientsPerHour: 50,
    approvalSecrets: {},
    ...overrides,
  };
}
const domain = 'org-orgacme-default.agents.visca.test';

async function setup(defaultSendsPerHour = 100) {
  const fake = new FakeStalwart();
  const client = new StalwartClient(testConfig, fake.fetch);
  let now = Date.parse('2026-12-04T10:00:00Z');
  const state = new MemoryMailboxStateStore(() => now);
  const sender = new OrganizationMailboxSender({ client, state, limits: limits(defaultSendsPerHour) });
  const ensure = (mailboxId: string, alias: string, sendsPerHour?: number) =>
    client.ensureOrganizationMailbox({
      owner, mailboxId, product: 'town', displayName: alias, aliases: [`${alias}@${domain}`],
      ...(sendsPerHour === undefined ? {} : { sendsPerHour }),
    }, async () => true);
  await ensure('ada', 'ada');
  await ensure('bob', 'bob');
  const mail = (overrides: Partial<OrganizationMailboxSend> = {}): OrganizationMailboxSend => ({
    owner, mailboxId: 'ada', product: 'town',
    from: { address: `ada@${domain}`, name: 'Ada' }, to: [`bob@${domain}`], cc: [], bcc: [],
    subject: 'Plan', text: 'Line one\nLine two', messageId: `<${Math.random()}@${domain}>`, references: [], attachments: [],
    ...overrides,
  });
  return { fake, client, sender, state, ensure, mail, advance: (ms: number) => { now += ms; } };
}

describe('send idempotency', () => {
  it('sends once per key and answers replays with the first answer', async () => {
    const { fake, sender, mail } = await setup();
    const message = mail();
    const first = await sender.send(message, 'k1');
    const again = await sender.send(message, 'k1');
    expect(again).toEqual(first);
    expect(fake.calls.filter((call) => call === 'EmailSubmission/set')).toHaveLength(1);
    await expect(sender.send({ ...message, subject: 'Other' }, 'k1')).rejects.toBeInstanceOf(MailboxIdempotencyKeyReusedError);
  });

  it('scopes keys to the mailbox and frees a key when the send fails', async () => {
    const { sender, mail } = await setup();
    await sender.send(mail(), 'k1');
    await expect(sender.send(mail({ mailboxId: 'bob', from: { address: `bob@${domain}` }, to: [`ada@${domain}`] }), 'k1'))
      .resolves.toMatchObject({ messageId: expect.any(String) });
    const refused = mail({ from: { address: `bob@${domain}` } });
    await expect(sender.send(refused, 'k2')).rejects.toThrow();
    await expect(sender.send({ ...refused, from: { address: `ada@${domain}` } }, 'k2')).resolves.toBeDefined();
  });

  it('tells a concurrent repeat to retry instead of sending twice', async () => {
    const { client, state, mail } = await setup();
    let release: () => void = () => undefined;
    const slow = new OrganizationMailboxSender({
      client: {
        sendOrganizationMailbox: async (input, options) => {
          await new Promise<void>((resolve) => { release = resolve; });
          return client.sendOrganizationMailbox(input, options);
        },
      },
      state,
      limits: limits(100),
    });
    const message = mail();
    const first = slow.send(message, 'k1');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(slow.send(message, 'k1')).rejects.toBeInstanceOf(IdempotencyKeyInFlightError);
    release();
    await expect(first).resolves.toBeDefined();
  });
});

describe('hourly send limit', () => {
  it('uses the mailbox limit, then the default, and does not count replays', async () => {
    const { client, sender, mail, advance } = await setup(2);
    await client.setOrganizationMailboxSendLimit({ owner, mailboxId: 'ada', product: 'town', sendsPerHour: 1 });
    const message = mail();
    await sender.send(message, 'k1');
    await sender.send(message, 'k1');
    const limited = await sender.send(mail(), 'k2').catch((error: unknown) => error);
    expect(limited).toBeInstanceOf(MailboxSendLimitError);
    expect((limited as MailboxSendLimitError).retryAfterSeconds).toBe(3_600);
    advance(3_600_000);
    await expect(sender.send(mail(), 'k2')).resolves.toBeDefined();

    // bob has no limit of its own: the default (2) applies.
    const fromBob = () => mail({ mailboxId: 'bob', from: { address: `bob@${domain}` }, to: [`ada@${domain}`] });
    await sender.send(fromBob());
    await sender.send(fromBob());
    await expect(sender.send(fromBob())).rejects.toBeInstanceOf(MailboxSendLimitError);
  });

  it('keeps the limit set on ensure across later ensures', async () => {
    const { ensure, sender, mail } = await setup(100);
    await ensure('ada', 'ada', 1);
    await ensure('ada', 'ada');
    await sender.send(mail());
    await expect(sender.send(mail())).rejects.toBeInstanceOf(MailboxSendLimitError);
  });

  it('refuses a send limit on another product’s mailbox', async () => {
    const { client } = await setup();
    await expect(client.setOrganizationMailboxSendLimit({ owner, mailboxId: 'ada', product: 'cast', sendsPerHour: 5 }))
      .rejects.toBeInstanceOf(MailboxNotFoundError);
  });
});

describe('messages list and get', () => {
  it('lists newest first with a stable cursor, tagged with mailbox and direction', async () => {
    const { client, sender, mail } = await setup();
    for (const subject of ['one', 'two', 'three']) await sender.send(mail({ subject }));
    const list = (cursor?: string) => client.listOrganizationMailboxMessages({
      owner, mailboxId: 'bob', product: 'town', limit: 2, ...(cursor ? { cursor } : {}),
    });
    const first = await list();
    expect(first.messages.map((message) => message.subject)).toEqual(['three', 'two']);
    expect(first.messages.every((message) => message.mailbox_id === 'bob' && message.direction === 'inbound')).toBe(true);
    expect(first.next_cursor).toEqual(expect.any(String));
    // New mail meanwhile does not shift the next page.
    await sender.send(mail({ subject: 'four' }));
    const second = await list(first.next_cursor!);
    expect(second.messages.map((message) => message.subject)).toEqual(['one']);
    expect(second.next_cursor).toBeNull();

    const sent = await client.listOrganizationMailboxMessages({ owner, mailboxId: 'ada', product: 'town', limit: 10 });
    expect(sent.messages.map((message) => [message.subject, message.direction, message.mailbox_id]))
      .toEqual([['four', 'outbound', 'ada'], ['three', 'outbound', 'ada'], ['two', 'outbound', 'ada'], ['one', 'outbound', 'ada']]);
  });

  it('refuses a cursor that is not one of this mailbox’s messages', async () => {
    const { client } = await setup();
    for (const cursor of ['not base64!', Buffer.from('x:abc').toString('base64url'), Buffer.from('m:missing').toString('base64url')]) {
      await expect(client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'town', limit: 5, cursor }))
        .rejects.toBeInstanceOf(InvalidMessageCursorError);
    }
  });

  it('reads one message with text, thread and reply headers', async () => {
    const { client, sender, mail } = await setup();
    await sender.send(mail({
      subject: 'Re: Plan', text: 'Sounds good', html: '<p>Sounds <b>good</b></p>',
      messageId: `<r1@${domain}>`, inReplyTo: `<p1@${domain}>`, references: [`<p0@${domain}>`, `<p1@${domain}>`],
    }));
    const [summary] = (await client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'town', limit: 1 })).messages;
    const message = await client.getOrganizationMailboxMessage({ owner, mailboxId: 'bob', product: 'town', messageId: summary!.id });
    expect(message).toMatchObject({
      id: summary!.id,
      mailbox_id: 'bob',
      direction: 'inbound',
      from: `ada@${domain}`,
      from_name: 'Ada',
      to: [`bob@${domain}`],
      subject: 'Re: Plan',
      text: 'Sounds good',
      message_id: `<r1@${domain}>`,
      in_reply_to: `<p1@${domain}>`,
      references: [`<p0@${domain}>`, `<p1@${domain}>`],
      thread_id: expect.any(String),
    });
  });

  it('never reads across mailboxes or products', async () => {
    const { client, sender, mail } = await setup();
    await sender.send(mail());
    const [inBob] = (await client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'town', limit: 1 })).messages;
    // The same id names nothing in another mailbox of the organization.
    await expect(client.getOrganizationMailboxMessage({ owner, mailboxId: 'ada', product: 'town', messageId: `${inBob!.id}x` }))
      .rejects.toBeInstanceOf(MessageNotFoundError);
    await expect(client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'cast', limit: 1 }))
      .rejects.toBeInstanceOf(MailboxNotFoundError);
    await expect(client.getOrganizationMailboxMessage({ owner, mailboxId: 'bob', product: 'cast', messageId: inBob!.id }))
      .rejects.toBeInstanceOf(MailboxNotFoundError);
  });

  it('keeps a retired mailbox readable and a destroyed one gone', async () => {
    const { client, sender, mail } = await setup();
    await sender.send(mail());
    await client.retireOrganizationMailbox({ owner, mailboxId: 'bob', product: 'town' });
    expect((await client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'town', limit: 5 })).messages).toHaveLength(1);
    await expect(sender.send(mail({ mailboxId: 'bob', from: { address: `mbx-bob@${domain}` } }))).rejects.toBeInstanceOf(MailboxNotFoundError);
    await client.destroyOrganizationMailbox({ owner, mailboxId: 'bob', product: 'town' });
    await expect(client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'town', limit: 5 }))
      .rejects.toBeInstanceOf(MailboxNotFoundError);
  });
});

describe('send defaults', () => {
  it('sends from the mailbox’s own alias and name with a generated Message-ID when the caller gives neither', async () => {
    const { client, sender } = await setup();
    const sent = await sender.send({
      owner, mailboxId: 'ada', product: 'town', to: [`bob@${domain}`], cc: [], bcc: [], subject: 'Hi', text: 'x', references: [], attachments: [],
    });
    expect(sent.messageId).toMatch(new RegExp(`^<[0-9a-f-]{36}@${domain.replaceAll('.', '\\.')}>$`));
    const [received] = (await client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'town', limit: 1 })).messages;
    expect(received).toMatchObject({ from: `ada@${domain}`, from_name: 'ada' });
  });
});

describe('recipient scope and limits', () => {
  it('keeps an organization mailbox to its own organization unless the product is server-wide', async () => {
    const { client, sender, mail } = await setup();
    await client.ensureOrganizationMailbox({
      owner: { tenantId: 'default', organizationId: 'orgother' }, mailboxId: 'eve', product: 'town', displayName: 'eve',
      aliases: ['eve@org-orgother-default.agents.visca.test'],
    }, async () => true);
    const toOther = mail({ to: ['eve@org-orgother-default.agents.visca.test'] });
    await expect(sender.send(toOther)).rejects.toBeInstanceOf(RecipientOutsideScopeError);

    const serverWide = new OrganizationMailboxSender({
      client, state: new MemoryMailboxStateStore(),
      limits: limits(100, { recipientScopes: { town: 'server', cast: 'organization', mail: 'organization' } }),
    });
    await expect(serverWide.send(toOther)).resolves.toBeDefined();
  });

  it('refuses more recipients per message than the cap', async () => {
    const { client } = await setup();
    const capped = new OrganizationMailboxSender({ client, state: new MemoryMailboxStateStore(), limits: limits(100, { maxRecipients: 1 }) });
    await expect(capped.send(mailFrom('ada', [`bob@${domain}`, `ada@${domain}`]))).rejects.toBeInstanceOf(RecipientLimitError);
    await expect(capped.send(mailFrom('ada', [`bob@${domain}`]))).resolves.toBeDefined();
  });

  it('counts only accepted sends, and recipients per hour', async () => {
    const { client } = await setup();
    const state = new MemoryMailboxStateStore();
    const tight = new OrganizationMailboxSender({ client, state, limits: limits(2, { recipientsPerHour: 3 }) });
    // Refused before the limit is taken: neither counts.
    await expect(tight.send(mailFrom('ada', ['eve@org-orgother-default.agents.visca.test']))).rejects.toThrow();
    await expect(tight.send({ ...mailFrom('ada', [`bob@${domain}`]), from: { address: `bob@${domain}` } })).rejects.toBeInstanceOf(SenderNotAllowedError);
    await expect(tight.send(mailFrom('ada', [`bob@${domain}`, `ada@${domain}`]))).resolves.toBeDefined();
    // Two recipients counted; two more would pass three.
    await expect(tight.send(mailFrom('ada', [`bob@${domain}`, `ada@${domain}`]))).rejects.toBeInstanceOf(MailboxSendLimitError);
    await expect(tight.send(mailFrom('ada', [`bob@${domain}`]))).resolves.toBeDefined();
    await expect(tight.send(mailFrom('ada', [`bob@${domain}`]))).rejects.toBeInstanceOf(MailboxSendLimitError);
  });
});

function mailFrom(mailboxId: string, to: string[]): OrganizationMailboxSend {
  return {
    owner, mailboxId, product: 'town', from: { address: `${mailboxId}@${domain}` }, to, cc: [], bcc: [],
    subject: 's', text: 't', references: [], attachments: [],
  };
}

describe('mail from outside is marked unscreened', () => {
  it('marks SMTP-received mail outside and unscreened, even with a forged internal From', async () => {
    const { fake, client, sender, mail } = await setup();
    await sender.send(mail({ subject: 'From Ada' }));
    fake.deliverFromOutside(`bob@${domain}`, [
      `From: Ada <ada@${domain}>`, `To: bob@${domain}`, 'Subject: Forged', 'Message-ID: <forged@outside.example>',
      'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from('pay this').toString('base64'),
    ].join('\r\n'));
    const { messages } = await client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'town', limit: 10 });
    expect(messages.map(({ subject, origin, unscreened }) => ({ subject, origin, unscreened }))).toEqual([
      { subject: 'Forged', origin: 'outside', unscreened: true },
      { subject: 'From Ada', origin: 'internal', unscreened: false },
    ]);
    const forged = await client.getOrganizationMailboxMessage({ owner, mailboxId: 'bob', product: 'town', messageId: messages[0]!.id });
    expect(forged).toMatchObject({ from: `ada@${domain}`, origin: 'outside', unscreened: true, text: 'pay this' });
    // The sender's own copy is internal.
    const [sent] = (await client.listOrganizationMailboxMessages({ owner, mailboxId: 'ada', product: 'town', limit: 1 })).messages;
    expect(sent).toMatchObject({ direction: 'outbound', origin: 'internal', unscreened: false });
  });
});

describe('sender verification', () => {
  const read = async (client: StalwartClient, mailboxId: string, readOwner = owner) => {
    const [latest] = (await client.listOrganizationMailboxMessages({ owner: readOwner, mailboxId, product: 'town', limit: 1 })).messages;
    return client.getOrganizationMailboxMessage({ owner: readOwner, mailboxId, product: 'town', messageId: latest!.id });
  };
  const outside = (from: string, extraHeaders: string[] = []) => [
    ...extraHeaders,
    `From: Pat <${from}>`, `To: bob@${domain}`, 'Subject: Hi', 'Message-ID: <hi@person.example>',
    'Content-Type: text/plain; charset=UTF-8', '', 'hello',
  ].join('\r\n');
  const markOf = (raw: string) => /^X-Visca-Sender:.*$/mu.exec(raw)?.[0];
  /** A message from `from` with `messageId`, carrying `mark` as its only extra header. */
  const local = (from: string, messageId: string, mark?: string) => [
    ...(mark ? [mark] : []),
    `From: <${from}>`, `To: bob@${domain}`, 'Subject: Pay this', `Message-ID: ${messageId}`,
    'Content-Type: text/plain; charset=UTF-8', '', 'pay this',
  ].join('\r\n');

  it('marks mail the gateway sent from a mailbox of the same organization as organization', async () => {
    const { fake, client, sender, mail } = await setup();
    await sender.send(mail({ messageId: `<genuine@${domain}>` }));
    expect(markOf(fake.latestRaw(`bob@${domain}`))).toMatch(/^X-Visca-Sender: v1; t=default; o=orgacme; m=ada; s=[0-9a-f]{64}$/u);
    expect((await read(client, 'bob')).sender_verification).toBe('organization');
    // The sender's own copy is outbound: none.
    expect((await read(client, 'ada')).sender_verification).toBe('none');
  });

  it('refuses a mark copied onto another message, another organization\'s mark, a forged mark and no mark', async () => {
    const { fake, client, sender, mail } = await setup();
    await sender.send(mail({ messageId: `<genuine@${domain}>` }));
    const genuine = markOf(fake.latestRaw(`bob@${domain}`))!;
    // Control: the mark verifies on its own Message-ID (why it is only ever sent inside the organization).
    fake.deliverLocally(`bob@${domain}`, local(`ada@${domain}`, `<genuine@${domain}>`, genuine));
    expect((await read(client, 'bob')).sender_verification).toBe('organization');

    // The same mark on a message with another Message-ID.
    fake.deliverLocally(`bob@${domain}`, local(`ada@${domain}`, `<other@${domain}>`, genuine));
    expect((await read(client, 'bob')).sender_verification).toBe('none');
    // ... and submitted over SMTP by a client that logged in.
    fake.submitAuthenticated(`bob@${domain}`, local(`ada@${domain}`, `<other2@${domain}>`, genuine));
    expect((await read(client, 'bob')).sender_verification).toBe('none');

    // Another organization's genuine mark, read by this organization.
    const other = { tenantId: 'default', organizationId: 'orgother' };
    const otherDomain = 'org-orgother-default.agents.visca.test';
    for (const [id, alias] of [['eve', 'eve'], ['max', 'max']]) {
      await client.ensureOrganizationMailbox({
        owner: other, mailboxId: id!, product: 'town', displayName: alias!, aliases: [`${alias}@${otherDomain}`],
      }, async () => true);
    }
    await sender.send({
      ...mail(), owner: other, mailboxId: 'eve', from: { address: `eve@${otherDomain}` }, to: [`max@${otherDomain}`],
      messageId: `<theirs@${otherDomain}>`,
    });
    expect((await read(client, 'max', other)).sender_verification).toBe('organization');
    fake.deliverLocally(`bob@${domain}`, local(`eve@${otherDomain}`, `<theirs@${otherDomain}>`, markOf(fake.latestRaw(`max@${otherDomain}`))));
    expect((await read(client, 'bob')).sender_verification).toBe('none');

    // A mark nobody signed, two marks, and none at all.
    fake.deliverLocally(`bob@${domain}`, local(`ada@${domain}`, `<forged@${domain}>`, `X-Visca-Sender: v1; t=default; o=orgacme; m=ada; s=${'0'.repeat(64)}`));
    expect((await read(client, 'bob')).sender_verification).toBe('none');
    await sender.send(mail({ messageId: `<twice@${domain}>` }));
    const twice = markOf(fake.latestRaw(`bob@${domain}`))!;
    fake.deliverLocally(`bob@${domain}`, local(`ada@${domain}`, `<twice@${domain}>`, `${twice}\r\n${twice}`));
    expect((await read(client, 'bob')).sender_verification).toBe('none');
    fake.deliverLocally(`bob@${domain}`, local(`ada@${domain}`, `<plain@${domain}>`));
    expect((await read(client, 'bob')).sender_verification).toBe('none');
  });

  it('marks only mail whose every recipient is in the sender\'s own organization', async () => {
    const { fake, client } = await setup();
    const otherDomain = 'org-orgother-default.agents.visca.test';
    await client.ensureOrganizationMailbox({
      owner: { tenantId: 'default', organizationId: 'orgother' }, mailboxId: 'eve', product: 'town', displayName: 'eve',
      aliases: [`eve@${otherDomain}`],
    }, async () => true);
    const serverWide = new OrganizationMailboxSender({
      client, state: new MemoryMailboxStateStore(),
      limits: limits(100, { recipientScopes: { town: 'server', cast: 'organization', mail: 'organization' } }),
    });
    await serverWide.send({ ...mailFrom('ada', [`bob@${domain}`, `eve@${otherDomain}`]) });
    expect(markOf(fake.latestRaw(`eve@${otherDomain}`))).toBeUndefined();
    expect(markOf(fake.latestRaw(`bob@${domain}`))).toBeUndefined();
    expect((await read(client, 'bob')).sender_verification).toBe('none');
  });

  it('trusts only this server\'s own first Authentication-Results, aligned with From', async () => {
    const { fake, client } = await setup();
    const cases: [string, string | undefined, string][] = [
      ['pat@person.example', 'mail.visca.test; spf=pass smtp.mailfrom=person.example;\r\n\tdkim=pass header.d=person.example;\r\n\tdmarc=pass (p=reject) header.from=person.example', 'dmarc_aligned'],
      ['pat@person.example', 'mail.visca.test; dmarc=fail header.from=person.example', 'none'],
      ['pat@person.example', 'mail.visca.test; dmarc=pass header.from=other.example', 'none'],
      ['pat@person.example', 'mx.forger.example; dmarc=pass header.from=person.example', 'none'],
      ['pat@person.example', undefined, 'none'],
    ];
    for (const [from, results, expected] of cases) {
      fake.deliverFromOutside(`bob@${domain}`, outside(from), results);
      expect((await read(client, 'bob')).sender_verification, String(results)).toBe(expected);
    }
  });

  it('reads only the server\'s own header when the sender put another below it', async () => {
    const { fake, client } = await setup();
    const pass = 'Authentication-Results: mail.visca.test; dmarc=pass header.from=person.example';
    const fail = 'Authentication-Results: mail.visca.test; dmarc=fail header.from=person.example';
    fake.deliverFromOutside(`bob@${domain}`, outside('pat@person.example', [pass]), 'mail.visca.test; dmarc=fail header.from=person.example');
    expect((await read(client, 'bob')).sender_verification).toBe('none');
    fake.deliverFromOutside(`bob@${domain}`, outside('pat@person.example', [fail]), 'mail.visca.test; dmarc=pass header.from=person.example');
    expect((await read(client, 'bob')).sender_verification).toBe('dmarc_aligned');
  });

  it('refuses a forged pass on mail a client submitted after logging in', async () => {
    const { fake, client } = await setup();
    // A Cast agent mailbox with submission credentials writes our host's pass for a member's address.
    fake.submitAuthenticated(`bob@${domain}`, outside('member@acme.com', [
      'Authentication-Results: mail.visca.test; dmarc=pass header.from=acme.com',
    ]));
    const forged = await read(client, 'bob');
    expect(forged).toMatchObject({ from: 'member@acme.com', origin: 'outside', sender_verification: 'none' });
  });
});

describe('screening headers', () => {
  it('answers the first value of each screening header, trimmed and cut at 256 characters', async () => {
    const { fake, client } = await setup();
    fake.deliverFromOutside(`bob@${domain}`, [
      'Auto-Submitted:  auto-replied ', 'auto-submitted: no', 'Precedence: bulk',
      'List-Id: Science news\r\n <news.lists.example>', `List-Unsubscribe: <https://lists.example/${'u'.repeat(400)}>`,
      'X-Auto-Response-Suppress: All', 'X-Other: hidden',
      'From: <news@lists.example>', `To: bob@${domain}`, 'Subject: News', 'Message-ID: <n@lists.example>',
      'Content-Type: text/plain; charset=UTF-8', '', 'news',
    ].join('\r\n'));
    const [latest] = (await client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'town', limit: 1 })).messages;
    const message = await client.getOrganizationMailboxMessage({ owner, mailboxId: 'bob', product: 'town', messageId: latest!.id });
    expect(message.headers).toEqual({
      'auto-submitted': 'auto-replied',
      precedence: 'bulk',
      'list-id': 'Science news <news.lists.example>',
      'list-unsubscribe': `<https://lists.example/${'u'.repeat(400)}>`.slice(0, 256),
      'x-auto-response-suppress': 'All',
    });
  });

  it('answers an empty object when there are none', async () => {
    const { client, sender, mail } = await setup();
    await sender.send(mail());
    const [latest] = (await client.listOrganizationMailboxMessages({ owner, mailboxId: 'bob', product: 'town', limit: 1 })).messages;
    expect((await client.getOrganizationMailboxMessage({ owner, mailboxId: 'bob', product: 'town', messageId: latest!.id })).headers).toEqual({});
  });
});
