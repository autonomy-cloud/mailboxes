/**
 * A small in-memory stand-in for the mail server's JMAP API, enough for the
 * organization-mailbox paths: registry Tenant/Domain/Account objects with the
 * server's address uniqueness, mailboxes, uploaded blobs, imported email and
 * local delivery on submission. Behaviour it copies was checked against the
 * deployed server image (see the live suite in `organization-mailboxes.live.test.ts`).
 */
import type { GatewayConfig } from '../config.js';

type Obj = Record<string, unknown> & { id: string };

type StoredEmail = {
  id: string;
  threadId: string;
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  receivedAt: string;
  raw: string;
};

export class FakeStalwart {
  readonly tenants = new Map<string, Obj>();
  readonly domains = new Map<string, Obj>();
  readonly accounts = new Map<string, Obj>();
  readonly mailboxes = new Map<string, Map<string, { id: string; role?: string; name: string }>>();
  readonly emails = new Map<string, StoredEmail[]>();
  readonly blobs = new Map<string, string>();
  readonly calls: string[] = [];
  #next = 1;
  #clock = Date.parse('2026-12-04T00:00:00Z');

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/.well-known/jmap')) return json(SESSION);
    if (url.includes('/upload/')) {
      const blobId = `blob${this.#id()}`;
      this.blobs.set(blobId, Buffer.from(init?.body as Uint8Array).toString('utf8'));
      return json({ blobId });
    }
    const body = JSON.parse(String(init?.body)) as { methodCalls: Array<[string, Record<string, unknown>, string]> };
    const [method, args, callId] = body.methodCalls[0]!;
    this.calls.push(method);
    try {
      return json({ methodResponses: [[method, { accountId: args.accountId, ...this.#call(method, args) }, callId]] });
    } catch (error) {
      if (error instanceof FakeMethodError) return json({ methodResponses: [['error', { type: error.message }, callId]] });
      throw error;
    }
  }) as typeof fetch;

  #id(): string {
    return (this.#next++).toString(36);
  }

  #call(method: string, args: Record<string, unknown>): Record<string, unknown> {
    const [type, verb] = method.replace(/^x:/u, '').split('/') as [string, string];
    if (method === 'x:Action/set') return { created: { cache: { id: 'action' } } };
    if (method.startsWith('x:')) return this.#registry(type, verb, args);
    const accountId = String(args.accountId);
    switch (method) {
      case 'Identity/get':
        return { list: [...this.addresses(accountId)].map((email, index) => ({ id: `i${index}`, email })) };
      case 'Mailbox/query': {
        const role = (args.filter as { role?: string } | undefined)?.role;
        return { ids: [...this.#mailboxes(accountId).values()].filter((box) => !role || box.role === role).map((box) => box.id) };
      }
      case 'Mailbox/get':
        return { list: [...this.#mailboxes(accountId).values()] };
      case 'Mailbox/set': {
        const created: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(args.create as Record<string, { name: string; role?: string }>)) {
          const id = `mb${this.#id()}`;
          this.#mailboxes(accountId).set(id, { id, name: value.name, ...(value.role ? { role: value.role } : {}) });
          created[key] = { id };
        }
        return { created };
      }
      case 'Email/import': {
        const created: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(args.emails as Record<string, { blobId: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean> }>)) {
          const email = this.#store(accountId, this.blobs.get(value.blobId) ?? '', value.mailboxIds, value.keywords ?? {});
          created[key] = { id: email.id };
        }
        return { created };
      }
      case 'EmailSubmission/set': {
        const created: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(args.create as Record<string, { emailId: string; envelope: { rcptTo: Array<{ email: string }> } }>)) {
          const source = this.emails.get(accountId)?.find((email) => email.id === value.emailId);
          for (const { email } of value.envelope.rcptTo) {
            const target = this.accountByAddress(email);
            if (!target || !source) continue;
            const quotas = target.quotas as Record<string, number> | undefined;
            if (quotas?.maxEmails === 0) continue;
            this.#store(target.id, source.raw, { [this.#inbox(target.id)]: true }, {});
          }
          created[key] = { id: `sub${this.#id()}` };
        }
        return { created };
      }
      case 'Email/query':
        return this.emailQuery(accountId, args);
      case 'Email/get':
        return this.emailGet(accountId, args);
      default:
        throw new Error(`FakeStalwart does not implement ${method}`);
    }
  }

  emailQuery(accountId: string, args: Record<string, unknown>): Record<string, unknown> {
    const sorted = [...(this.emails.get(accountId) ?? [])]
      .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt) || right.id.localeCompare(left.id))
      .map((email) => email.id);
    let start = Number(args.position ?? 0);
    if (typeof args.anchor === 'string') {
      const at = sorted.indexOf(args.anchor);
      if (at < 0) throw new FakeMethodError('anchorNotFound');
      start = at + Number(args.anchorOffset ?? 0);
    }
    return { ids: sorted.slice(start, start + Number(args.limit ?? 256)), position: start };
  }

  emailGet(accountId: string, args: Record<string, unknown>): Record<string, unknown> {
    const ids = args.ids as string[];
    const list = ids.flatMap((id) => {
      const email = this.emails.get(accountId)?.find((entry) => entry.id === id);
      if (!email) return [];
      const { headers, text, html } = parseMessage(email.raw);
      const addresses = (name: string) => (headers.get(name) ?? '').split(',').map((part) => part.trim()).filter(Boolean)
        .map((part) => {
          const match = part.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/u);
          return match ? { name: match[1]?.trim() || null, email: match[2] } : { name: null, email: part };
        });
      const ids = (name: string) => (headers.get(name) ?? '').match(/<[^>]+>/gu)?.map((value) => value.slice(1, -1)) ?? null;
      const parts = [
        ...(text === undefined ? [] : [{ partId: '1', type: 'text/plain', value: text }]),
        ...(html === undefined ? [] : [{ partId: '2', type: 'text/html', value: html }]),
      ];
      const textBody = parts.length > 1 ? parts.filter((part) => part.type === 'text/plain') : parts;
      return [{
        id: email.id,
        threadId: email.threadId,
        mailboxIds: email.mailboxIds,
        keywords: email.keywords,
        receivedAt: email.receivedAt,
        from: addresses('from'),
        to: addresses('to'),
        cc: addresses('cc'),
        replyTo: headers.has('reply-to') ? addresses('reply-to') : null,
        subject: decodeHeader(headers.get('subject') ?? ''),
        preview: (text ?? html ?? '').slice(0, 256),
        messageId: ids('message-id'),
        inReplyTo: ids('in-reply-to'),
        references: ids('references'),
        // The server's trace headers: only on mail received over SMTP.
        'header:Received:all': headers.has('received') ? [headers.get('received')] : [],
        'header:Return-Path:all': headers.has('return-path') ? [headers.get('return-path')] : [],
        // Every Authentication-Results header, top first, as JMAP's `:all` gives them.
        'header:Authentication-Results:all': [...email.raw.split(/\r\n\r\n/u)[0]!.replace(/\r\n[ \t]+/gu, ' ')
          .matchAll(/^Authentication-Results:(.*)$/gimu)].map((match) => match[1]!),
        // Every header field in order, values in raw form (leading space and folding kept), as JMAP's `headers`.
        headers: rawHeaders(email.raw),
        textBody: textBody.map(({ partId, type }) => ({ partId, type })),
        bodyValues: Object.fromEntries(parts.map(({ partId, value }) => [partId, { value }])),
      }];
    });
    return { list, notFound: ids.filter((id) => !list.some((email) => email.id === id)) };
  }

  /** Mail that arrived over SMTP from outside: the server prepends its trace headers. */
  deliverFromOutside(address: string, raw: string, authenticationResults?: string): void {
    const account = this.accountByAddress(address);
    if (!account) throw new Error(`No account for ${address}`);
    const trace = (authenticationResults === undefined ? '' : `Authentication-Results: ${authenticationResults}\r\n`) +
      'Received: from mx.outside.example (mx.outside.example [192.0.2.1])\r\n' +
      '\tby mail.visca.test (Stalwart SMTP) with ESMTPS id 1A2B3C;\r\n\tThu, 3 Dec 2026 10:00:00 +0000\r\n' +
      'Return-Path: <eve@outside.example>\r\n';
    this.#store(String(account.id), trace + raw, { [this.#inbox(String(account.id))]: true }, {});
  }

  /** Mail delivered from another account on this server without SMTP: no trace headers. */
  deliverLocally(address: string, raw: string): void {
    const account = this.accountByAddress(address);
    if (!account) throw new Error(`No account for ${address}`);
    this.#store(String(account.id), raw, { [this.#inbox(String(account.id))]: true }, {});
  }

  /** The raw message of the newest mail in the account holding `address`. */
  latestRaw(address: string): string {
    const account = this.accountByAddress(address);
    const raw = account && this.emails.get(String(account.id))?.at(-1)?.raw;
    if (!raw) throw new Error(`No mail for ${address}`);
    return raw;
  }

  /**
   * Mail a client submitted after logging in (SMTP submission, as a Cast agent
   * mailbox can): the server prepends its `Received ... with ESMTPSA` and adds
   * no `Authentication-Results` of its own, so any in `raw` are the client's.
   */
  submitAuthenticated(address: string, raw: string): void {
    const account = this.accountByAddress(address);
    if (!account) throw new Error(`No account for ${address}`);
    const trace = 'Received: from client.example (client.example [192.0.2.9])\r\n' +
      '\tby mail.visca.test (Stalwart SMTP) with ESMTPSA id 4D5E6F;\r\n\tThu, 3 Dec 2026 10:00:00 +0000\r\n' +
      'Return-Path: <agent@agents.visca.test>\r\n';
    this.#store(String(account.id), trace + raw, { [this.#inbox(String(account.id))]: true }, {});
  }

  #store(accountId: string, raw: string, mailboxIds: Record<string, boolean>, keywords: Record<string, boolean>): StoredEmail {
    this.#clock += 1_000;
    const id = `e${this.#id()}`;
    const email = { id, threadId: `t${id}`, mailboxIds, keywords, receivedAt: new Date(this.#clock).toISOString(), raw };
    const list = this.emails.get(accountId) ?? [];
    list.push(email);
    this.emails.set(accountId, list);
    return email;
  }

  #mailboxes(accountId: string) {
    let boxes = this.mailboxes.get(accountId);
    if (!boxes) {
      boxes = new Map([[`in${accountId}`, { id: `in${accountId}`, name: 'Inbox', role: 'inbox' }]]);
      this.mailboxes.set(accountId, boxes);
    }
    return boxes;
  }

  #inbox(accountId: string): string {
    return [...this.#mailboxes(accountId).values()].find((box) => box.role === 'inbox')!.id;
  }

  addresses(accountId: string): Set<string> {
    const account = this.accounts.get(accountId);
    if (!account) return new Set();
    const domain = this.domains.get(String(account.domainId));
    const addresses = new Set([`${account.name}@${domain?.name}`]);
    for (const alias of Object.values((account.aliases ?? {}) as Record<string, { enabled: boolean; name: string; domainId: string }>)) {
      if (alias.enabled) addresses.add(`${alias.name}@${this.domains.get(alias.domainId)?.name}`);
    }
    return addresses;
  }

  accountByAddress(address: string): Obj | undefined {
    return [...this.accounts.values()].find((account) => this.addresses(account.id).has(address.toLowerCase()));
  }

  #registry(type: string, verb: string, args: Record<string, unknown>): Record<string, unknown> {
    const store = type === 'Tenant' ? this.tenants : type === 'Domain' ? this.domains : type === 'Account' ? this.accounts : undefined;
    if (!store) throw new Error(`FakeStalwart does not implement x:${type}`);
    if (verb === 'query') {
      const filter = (args.filter ?? {}) as Record<string, unknown>;
      const conditions = (filter.conditions as Record<string, unknown>[] | undefined) ?? [filter];
      const ids = [...store.values()]
        .filter((object) => conditions.every((condition) => Object.entries(condition).every(([key, value]) => object[key] === value)))
        .map((object) => object.id);
      const position = Number(args.position ?? 0);
      return { ids: ids.slice(position, position + Number(args.limit ?? 500)), total: ids.length };
    }
    if (verb === 'get') {
      const ids = args.ids as string[];
      return {
        list: ids.filter((id) => store.has(id)).map((id) => ({ ...store.get(id) })),
        notFound: ids.filter((id) => !store.has(id)),
      };
    }
    const created: Record<string, unknown> = {};
    const notCreated: Record<string, unknown> = {};
    const notUpdated: Record<string, unknown> = {};
    for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
      if (type === 'Tenant' && 'description' in value) {
        notCreated[key] = { type: 'invalidPatch', properties: ['description'] };
        continue;
      }
      const id = `${type[0]!.toLowerCase()}${this.#id()}`;
      const conflict = this.#conflict(type, { ...value, id });
      if (conflict) {
        notCreated[key] = conflict;
        continue;
      }
      store.set(id, { ...value, id });
      created[key] = { id };
    }
    for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
      const next = { ...store.get(id)!, ...patch, id };
      const conflict = this.#conflict(type, next);
      if (conflict) notUpdated[id] = conflict;
      else store.set(id, next);
    }
    for (const id of (args.destroy ?? []) as string[]) {
      store.delete(id);
      if (type === 'Account') {
        this.emails.delete(id);
        this.mailboxes.delete(id);
      }
    }
    return { created, notCreated, notUpdated };
  }

  /** Addresses are unique across accounts, the account name and every alias. */
  #conflict(type: string, candidate: Obj): Record<string, unknown> | undefined {
    if (type !== 'Account') return undefined;
    const keys = (account: Obj) => [
      `${account.name}@${account.domainId}`,
      ...Object.values((account.aliases ?? {}) as Record<string, { name: string; domainId: string }>).map((alias) => `${alias.name}@${alias.domainId}`),
    ];
    const wanted = new Set(keys(candidate));
    for (const other of this.accounts.values()) {
      if (other.id === candidate.id) continue;
      if (keys(other).some((key) => wanted.has(key))) {
        return { type: 'primaryKeyViolation', properties: ['aliases'], objectId: { object: 'Account', id: other.id } };
      }
    }
    return undefined;
  }
}

const SESSION = {
  apiUrl: 'http://stalwart:8080/jmap/',
  uploadUrl: 'http://stalwart:8080/jmap/upload/{accountId}/',
  downloadUrl: 'http://stalwart:8080/jmap/download/{accountId}/{blobId}/{name}?accept={type}',
  capabilities: {
    'urn:ietf:params:jmap:mail': {},
    'urn:ietf:params:jmap:submission': {},
  },
  accounts: { admin: { accountCapabilities: { 'urn:stalwart:jmap': {} } } },
  primaryAccounts: { 'urn:ietf:params:jmap:mail': 'admin' },
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
}

/** A gateway configuration for tests against the fake. */
export const testConfig: GatewayConfig = {
  port: 6402,
  mailDomain: 'agents.visca.test',
  legacyAgentMailDomains: [],
  castDkimSelector: 'cast1',
  mailPublicDeliveryConfigured: false,
  castMailboxExternalDelivery: false,
  externalRecipientPolicy: 'allowlist',
  externalRecipientAllowlist: { addresses: new Set(), domains: new Set() },
  mailTelemetryWebhookConfigured: false,
  stalwartBaseUrl: 'http://stalwart:8080',
  stalwartPublicUrl: 'https://mail.visca.test',
  stalwartMailHost: 'mail.visca.test',
  stalwartSmtpSubmissionPort: 465,
  stalwartImapPort: 993,
  stalwartAdminUsername: 'admin',
  stalwartAdminPassword: 'a-long-test-password',
  stalwartServerHostname: 'mail.visca.test',
  stalwartRequestTlsCertificate: false,
  stalwartAutoBootstrap: false,
  stalwartConfigureCastMail: false,
  customerDomains: {
    productServiceTokens: new Map(),
    domainEventsWebhookSecrets: [],
    dkimSelectorPrefix: 'visca',
    mailFromLabel: 'bounce',
    platformDomains: ['agents.visca.test', 'visca.test'],
    provider: { kind: 'disabled' },
    platformFromAddress: 'noreply@send.visca.test',
    systemMailLocalPart: 'noreply',
    systemMailLinkHosts: { town: [], cast: [], mail: [] },
    systemMailBrandWords: ['visca'],
    systemMailBrandNameOwners: new Set<string>(),
    systemMailLimits: { perOwnerPerHour: 1000, perProductWithoutOwnerPerHour: 1000, perRecipientPerHour: 1000 },
  },
};

class FakeMethodError extends Error {}

/** Enough MIME for what the gateway itself writes: base64 text parts, optionally multipart/alternative. */
function parseMessage(raw: string): { headers: Map<string, string>; text?: string; html?: string } {
  const [head = '', ...rest] = raw.split('\r\n\r\n');
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r\n[ \t]+/gu, ' ').split('\r\n')) {
    const at = line.indexOf(':');
    if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  const body = rest.join('\r\n\r\n');
  const result: { headers: Map<string, string>; text?: string; html?: string } = { headers };
  const decodePart = (part: string) => {
    const [partHead = '', ...partBody] = part.split('\r\n\r\n');
    const value = Buffer.from(partBody.join('').replace(/\s+/gu, ''), 'base64').toString('utf8');
    if (/text\/html/iu.test(partHead)) result.html = value;
    else if (/text\/plain/iu.test(partHead)) result.text = value;
  };
  const contentType = headers.get('content-type') ?? '';
  const boundary = contentType.match(/boundary="([^"]+)"/u)?.[1] ?? body.match(/boundary="([^"]+)"/u)?.[1];
  if (boundary) {
    for (const part of body.split(`--${boundary}`)) if (/Content-Type: text\//iu.test(part)) decodePart(part.trim());
  } else {
    // A single part: the gateway writes its headers with the message headers.
    decodePart(`Content-Type: ${contentType}\r\n\r\n${body}`);
  }
  return result;
}

function rawHeaders(raw: string): Array<{ name: string; value: string }> {
  const fields: Array<{ name: string; value: string }> = [];
  for (const line of raw.split('\r\n\r\n')[0]!.split('\r\n')) {
    const last = fields.at(-1);
    if (/^[ \t]/u.test(line) && last) {
      last.value += `\r\n${line}`;
      continue;
    }
    const at = line.indexOf(':');
    if (at > 0) fields.push({ name: line.slice(0, at), value: line.slice(at + 1) });
  }
  return fields;
}

function decodeHeader(value: string): string {
  return value.replace(/=\?UTF-8\?B\?([^?]+)\?=/giu, (_, encoded: string) => Buffer.from(encoded, 'base64').toString('utf8'));
}
