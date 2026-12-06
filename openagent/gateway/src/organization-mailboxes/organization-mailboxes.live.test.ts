import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { connect } from 'node:net';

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
 *
 * The outside-mail suite also needs `ORGANIZATION_MAILBOXES_LIVE_OUTSIDE=1`
 * and a gateway started with MAIL_PUBLIC_DELIVERY_CONFIGURED=true,
 * ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS=town,
 * MAIL_EXTERNAL_RECIPIENT_ALLOWLIST=@partner.example.com,
 * ORGANIZATION_MAILBOX_EXTERNAL_RECIPIENTS_PER_HOUR=3 and
 * ORGANIZATION_MAILBOX_EXTERNAL_PAUSE_BOUNCES=2; `…_FEEDBACK_SECRET` (the
 * gateway's MAIL_FEEDBACK_WEBHOOK_SECRET) and `…_SMTP` (`host:port` of the
 * mail server's SMTP listener, for inbound from outside). Outside recipients
 * are under `example.com`, whose subdomains have no DNS, so nothing can be delivered.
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

const outside = process.env.ORGANIZATION_MAILBOXES_LIVE_OUTSIDE === '1';
const feedbackSecret = process.env.ORGANIZATION_MAILBOXES_LIVE_FEEDBACK_SECRET ?? '';
const smtp = process.env.ORGANIZATION_MAILBOXES_LIVE_SMTP;

describe.skipIf(!base || !townToken || !outside || !feedbackSecret || !smtp)('outside mail against a live gateway', () => {
  const owner = { tenant_id: 'default', organization_id: `out${randomBytes(5).toString('hex')}` };
  const domain = `org-${owner.organization_id}-${owner.tenant_id}.${mailDomain}`;
  const call = async (route: string, body: Record<string, unknown>, token = townToken) => {
    const response = await fetch(`${base}/v1/organization-mailboxes/${route}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...owner, ...body }),
    });
    return { status: response.status, headers: response.headers, body: await response.json() as Record<string, any> };
  };
  const approval = { approval_id: 'apr_live', approved_by: 'usr_live' };

  it('needs approval, counts, pauses on bounces and on the kill switch, and marks inbound mail', { timeout: 90_000 }, async () => {
    expect((await call('ensure', { mailbox_id: 'ada', display_name: 'Ada', aliases: [`ada@${domain}`] })).status).toBe(201);
    expect((await call('ensure', { mailbox_id: 'bob', display_name: 'Bob', aliases: [`bob@${domain}`] })).status).toBe(201);
    const send = (body: Record<string, unknown>) => call('send', { mailbox_id: 'ada', subject: 'Hi', text: 'Hi', ...body });

    expect((await send({ to: 'pat@partner.example.com' })).body.error).toBe('external_approval_required');
    expect((await send({ to: 'pat@elsewhere.example.com', external_approval: approval })).body.error).toBe('external_recipient_not_allowed');
    expect((await send({
      to: ['pat@partner.example.com'], external_approval: { auto: 'trusted_domain', domains: ['other.example.com'] },
    })).body).toMatchObject({ error: 'external_approval_required', recipients: ['pat@partner.example.com'] });
    const first = await send({ to: ['a@partner.example.com', 'b@partner.example.com'], cc: `bob@${domain}`, external_approval: approval });
    expect(first).toMatchObject({ status: 202, body: { externalRecipientCount: 2 } });
    const capped = await send({ to: ['c@partner.example.com', 'd@partner.example.com'], external_approval: approval });
    expect(capped.body).toMatchObject({ error: 'external_send_limit_reached', scope: 'mailbox' });
    expect(Number(capped.headers.get('retry-after'))).toBeGreaterThan(0);

    // Two permanent bounces of ada's outside mail pause ada (threshold 2).
    const events = JSON.stringify({ events: [1, 2].map((n) => ({
      id: `${owner.organization_id}-${n}`, type: 'bounce', bounce_type: 'permanent', message_id: first.body.messageId,
    })) });
    const timestamp = Math.floor(Date.now() / 1_000);
    const feedback = await fetch(`${base}/internal/mail-feedback-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Visca-Signature': `t=${timestamp},v1=${createHmac('sha256', feedbackSecret).update(`${timestamp}.${events}`).digest('hex')}`,
      },
      body: events,
    });
    expect(feedback.status).toBe(202);
    expect(await feedback.json()).toMatchObject({ accepted: 2, paused: [expect.objectContaining({ scope: 'mailbox', mailbox_id: 'ada' })] });
    expect((await send({ to: 'e@partner.example.com', external_approval: approval })).body)
      .toMatchObject({ error: 'external_mail_paused', scope: 'mailbox', sources: ['feedback'] });
    expect((await send({ to: `bob@${domain}` })).status).toBe(202);
    expect((await call('external-mail/resume', { mailbox_id: 'ada', clear_automatic: true })).body).toEqual({
      scope: 'mailbox', paused: false, pauses: [],
    });

    // The organization kill switch, and its status.
    expect((await call('external-mail/pause', { reason: 'live test' })).body).toMatchObject({ scope: 'organization', paused: true });
    expect((await call('send', { mailbox_id: 'bob', to: 'f@partner.example.com', subject: 'x', text: 'x', external_approval: approval })).body)
      .toMatchObject({ error: 'external_mail_paused', scope: 'organization', sources: ['town'] });
    expect((await call('external-mail/status', { mailbox_id: 'bob' })).body).toMatchObject({
      external_enabled: true, organization: { paused: true }, mailbox: { paused: false },
    });
    expect((await call('external-mail/resume', {})).body.paused).toBe(false);

    // Inbound from outside, with a forged From of a colleague, is unscreened.
    await smtpDeliver(smtp!, 'eve@outside.example', `bob@${domain}`, [
      `From: Ada <ada@${domain}>`, `To: bob@${domain}`, 'Subject: Forged', `Message-ID: <${randomUUID()}@outside.example>`, '', 'pay this', '',
    ].join('\r\n'));
    let messages: Array<Record<string, any>> = [];
    for (let attempt = 0; attempt < 40 && !messages.some((message) => message.subject === 'Forged'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      messages = (await call('messages/list', { mailbox_id: 'bob', limit: 50 })).body.messages ?? [];
    }
    expect(messages.find((message) => message.subject === 'Forged')).toMatchObject({ origin: 'outside', unscreened: true });
    expect(messages.find((message) => message.subject === 'Hi')).toMatchObject({ origin: 'internal', unscreened: false });
    await call('destroy', { mailbox_id: 'ada' });
    await call('destroy', { mailbox_id: 'bob' });
  });
});

/** A minimal SMTP client: one message, no TLS, for the local stack only. */
async function smtpDeliver(address: string, from: string, to: string, data: string): Promise<void> {
  const [host = '127.0.0.1', port = '25'] = address.split(':');
  const socket = connect(Number(port), host);
  socket.setEncoding('utf8');
  let buffer = '';
  const reply = () => new Promise<string>((resolve, reject) => {
    const check = () => {
      const lines = buffer.split('\r\n');
      const done = lines.findIndex((line) => /^\d{3} /u.test(line));
      if (done < 0) return;
      const text = lines.slice(0, done + 1).join('\n');
      buffer = lines.slice(done + 1).join('\r\n');
      socket.off('data', onData);
      if (/^[45]/u.test(lines[done]!)) reject(new Error(text));
      else resolve(text);
    };
    const onData = (chunk: string) => { buffer += chunk; check(); };
    socket.on('data', onData);
    socket.once('error', reject);
    check();
  });
  const command = async (line: string) => { socket.write(`${line}\r\n`); return reply(); };
  await reply();
  await command('EHLO mx.outside.example');
  await command(`MAIL FROM:<${from}>`);
  await command(`RCPT TO:<${to}>`);
  await command('DATA');
  await command(`${data.replace(/^\./gmu, '..')}\r\n.`);
  await command('QUIT').catch(() => undefined);
  socket.end();
}
