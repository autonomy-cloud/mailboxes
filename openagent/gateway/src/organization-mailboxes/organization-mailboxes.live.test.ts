import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

/**
 * The organization-mailbox contract against a running gateway and mail
 * server. Skipped unless pointed at one, e.g. the local compose stack:
 *
 *   ORGANIZATION_MAILBOXES_LIVE_URL=http://127.0.0.1:6402 \
 *   ORGANIZATION_MAILBOXES_LIVE_MAIL_DOMAIN=agents.visca.ai \
 *   ORGANIZATION_MAILBOXES_LIVE_TOWN_TOKEN=… ORGANIZATION_MAILBOXES_LIVE_CAST_TOKEN=… \
 *   npx vitest run src/organization-mailboxes/organization-mailboxes.live.test.ts
 *
 * Every run uses a fresh organization id, and sends only between its own
 * mailboxes (internal mail). It leaves the organization's tombstones behind.
 */
const base = process.env.ORGANIZATION_MAILBOXES_LIVE_URL;
const mailDomain = process.env.ORGANIZATION_MAILBOXES_LIVE_MAIL_DOMAIN ?? 'agents.visca.ai';
const townToken = process.env.ORGANIZATION_MAILBOXES_LIVE_TOWN_TOKEN ?? '';
const castToken = process.env.ORGANIZATION_MAILBOXES_LIVE_CAST_TOKEN;

describe.skipIf(!base || !townToken)('organization mailboxes against a live gateway', () => {
  const owner = { tenant_id: 'default', organization_id: `live${randomBytes(5).toString('hex')}` };
  const domain = `org-${owner.organization_id}-${owner.tenant_id}.${mailDomain}`;

  async function call(route: string, body: Record<string, unknown>, options: { token?: string; key?: string } = {}) {
    const response = await fetch(`${base}/v1/organization-mailboxes/${route}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.token ?? townToken}`,
        'Content-Type': 'application/json',
        ...(options.key ? { 'Idempotency-Key': options.key } : {}),
      },
      body: JSON.stringify({ ...owner, ...body }),
    });
    return { status: response.status, headers: response.headers, body: await response.json() as Record<string, any> };
  }

  async function waitForMessages(mailboxId: string, count: number) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const listed = await call('messages/list', { mailbox_id: mailboxId, limit: 50 });
      if (listed.body.messages?.length >= count) return listed.body.messages as Array<Record<string, any>>;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`${mailboxId} did not receive ${count} messages`);
  }

  it('creates, sends internally, lists, reads, replies, limits and destroys', { timeout: 60_000 }, async () => {
    expect((await call('ensure', { mailbox_id: 'ada', display_name: 'Ada', aliases: [`ada@${domain}`] })).status).toBe(201);
    expect((await call('ensure', { mailbox_id: 'ada', display_name: 'Ada', aliases: [`ada@${domain}`] })).status).toBe(200);
    expect((await call('ensure', { mailbox_id: 'bob', display_name: 'Bob', aliases: [`ada@${domain}`] })).body.error).toBe('alias_taken');
    expect((await call('ensure', { mailbox_id: 'bob', display_name: 'Bob', aliases: [`bob@${domain}`], sends_per_hour: 5 })).status).toBe(201);
    if (castToken) {
      expect((await call('ensure', { mailbox_id: 'ada', display_name: 'Ada', aliases: [] }, { token: castToken })).body.error)
        .toBe('mailbox_owned_elsewhere');
      expect((await call('messages/list', { mailbox_id: 'ada' }, { token: castToken })).status).toBe(404);
    }

    const key = randomUUID();
    const send = {
      mailbox_id: 'ada', from: { address: `ada@${domain}`, name: 'Ada' }, to: `bob@${domain}`,
      subject: 'Plan', text: 'Line one\nLine two', messageId: `<${key}@${domain}>`,
    };
    const sent = await call('send', send, { key });
    expect(sent.status).toBe(202);
    expect(await call('send', send, { key })).toMatchObject({ status: 202, body: sent.body });
    expect((await call('send', { ...send, subject: 'Other' }, { key })).body.error).toBe('idempotency_key_reused');

    const [received] = await waitForMessages('bob', 1);
    expect(received).toMatchObject({ mailbox_id: 'bob', direction: 'inbound', from: `ada@${domain}`, subject: 'Plan' });
    const read = await call('messages/get', { mailbox_id: 'bob', message_id: received!.id });
    expect(read.body).toMatchObject({ text: 'Line one\nLine two', message_id: `<${key}@${domain}>` });

    const replyKey = randomUUID();
    expect((await call('send', {
      mailbox_id: 'bob', from: `bob@${domain}`, to: read.body.from, subject: `Re: ${read.body.subject}`, text: 'Agreed',
      messageId: `<${replyKey}@${domain}>`, inReplyTo: read.body.message_id, references: [...read.body.references, read.body.message_id],
    }, { key: replyKey })).status).toBe(202);
    const adaMessages = await waitForMessages('ada', 2);
    const reply = adaMessages.find((message) => message.direction === 'inbound')!;
    expect(reply).toMatchObject({ subject: 'Re: Plan', thread_id: expect.any(String) });
    expect((await call('messages/get', { mailbox_id: 'ada', message_id: reply.id })).body.in_reply_to).toBe(`<${key}@${domain}>`);
    expect(adaMessages.find((message) => message.direction === 'outbound')).toMatchObject({ subject: 'Plan' });

    expect((await call('send-limit', { mailbox_id: 'ada', sends_per_hour: 1 })).status).toBe(200);
    const limited = await call('send', { ...send, messageId: `<${randomUUID()}@${domain}>` }, { key: randomUUID() });
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('send_limit_reached');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);

    expect((await call('destroy', { mailbox_id: 'bob' })).body).toEqual({ address: `mbx-bob@${domain}`, destroyed: true });
    expect((await call('destroy', { mailbox_id: 'bob' })).body.destroyed).toBe(true);
    expect((await call('messages/list', { mailbox_id: 'bob' })).status).toBe(404);
    expect((await call('ensure', { mailbox_id: 'bob', display_name: 'Bob', aliases: [] })).body.error).toBe('mailbox_destroyed');
    expect((await call('ensure', { mailbox_id: 'bob2', display_name: 'Bob', aliases: [`bob@${domain}`] })).status).toBe(201);
    await call('destroy', { mailbox_id: 'bob2' });
    await call('destroy', { mailbox_id: 'ada' });
  });
});
