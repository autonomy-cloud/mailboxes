import { describe, expect, it } from 'vitest';

import { StalwartClient } from '../stalwart-client.js';
import { FakeStalwart, testConfig } from './fake-stalwart.test-support.js';
import {
  AliasTakenError,
  decodeMailboxMarker,
  encodeMailboxMarker,
  MailboxDestroyedError,
  MailboxNotFoundError,
  MailboxOwnedElsewhereError,
  PermanentAddressError,
  SenderNotAllowedError,
} from './marker.js';


const owner = { tenantId: 'default', organizationId: 'orgacme' };
const domain = 'org-orgacme-default.agents.visca.test';
const allowAll = async () => true;

function setup() {
  const fake = new FakeStalwart();
  const client = new StalwartClient(testConfig, fake.fetch);
  const ensure = (mailboxId: string, product: 'town' | 'cast' = 'town', aliases: string[] = []) =>
    client.ensureOrganizationMailbox({ owner, mailboxId, product, displayName: `Agent ${mailboxId}`, aliases }, allowAll);
  return { fake, client, ensure };
}

describe('mailbox marker', () => {
  it('round-trips and keeps any display name text', () => {
    const marker = { product: 'town' as const, state: 'active' as const, sendsPerHour: 10, displayName: 'Ada; name=Eve' };
    expect(decodeMailboxMarker(encodeMailboxMarker(marker))).toEqual(marker);
    expect(decodeMailboxMarker(encodeMailboxMarker({ product: 'cast', state: 'destroyed', displayName: '' })))
      .toEqual({ product: 'cast', state: 'destroyed', displayName: '' });
  });

  it('rejects descriptions this service did not write', () => {
    for (const description of [
      undefined,
      'Ada',
      'Retired organization mailbox m1',
      'Visca mailbox; product=other; state=active; name=x',
      'Visca mailbox; product=town; state=gone; name=x',
      'Visca mailbox; product=town; state=active; limit=0; name=x',
      'Visca mailbox; product=town; state=active',
    ]) expect(decodeMailboxMarker(description)).toBeUndefined();
  });
});

describe('organization mailboxes are bound to their product', () => {
  it('creates a new organization, binds the mailbox to the caller and sends no Tenant description', async () => {
    const { fake, ensure } = setup();
    const created = await ensure('m1');
    expect(created).toMatchObject({ address: `mbx-m1@${domain}`, created: true });
    expect([...fake.tenants.values()][0]).not.toHaveProperty('description');
    expect(decodeMailboxMarker(fake.accounts.get(created.accountId)?.description))
      .toEqual({ product: 'town', state: 'active', displayName: 'Agent m1' });
    expect(await ensure('m1')).toMatchObject({ accountId: created.accountId, created: false });
  });

  it('refuses another product without writing anything', async () => {
    const { fake, ensure } = setup();
    await ensure('m1', 'town');
    const before = JSON.stringify([...fake.accounts.values()]);
    await expect(ensure('m1', 'cast')).rejects.toBeInstanceOf(MailboxOwnedElsewhereError);
    expect(JSON.stringify([...fake.accounts.values()])).toBe(before);
  });

  it('refuses to adopt an account this service did not mark', async () => {
    const { fake, ensure } = setup();
    const created = await ensure('m1');
    fake.accounts.get(created.accountId)!.description = 'Ada';
    await expect(ensure('m1')).rejects.toBeInstanceOf(MailboxOwnedElsewhereError);
  });

  it('answers alias_taken for an alias another mailbox holds', async () => {
    const { ensure } = setup();
    await ensure('m1', 'town', [`ada@${domain}`]);
    await expect(ensure('m2', 'town', [`ada@${domain}`])).rejects.toBeInstanceOf(AliasTakenError);
    await expect(ensure('m2', 'cast', [`ada@${domain}`])).rejects.toBeInstanceOf(AliasTakenError);
    await expect(ensure('m2', 'town', [`bob@${domain}`])).resolves.toMatchObject({ created: true });
  });

  it('hides other products’ mailboxes from send, retire and destroy', async () => {
    const { client, ensure } = setup();
    await ensure('m1', 'town');
    const ref = { owner, mailboxId: 'm1', product: 'cast' as const };
    await expect(client.retireOrganizationMailbox(ref)).rejects.toBeInstanceOf(MailboxNotFoundError);
    await expect(client.destroyOrganizationMailbox(ref)).rejects.toBeInstanceOf(MailboxNotFoundError);
    await expect(client.sendOrganizationMailbox({
      ...ref, from: { address: `mbx-m1@${domain}` }, to: [`mbx-m1@${domain}`], cc: [], bcc: [],
      subject: 's', text: 't', messageId: '<a@b>', references: [], attachments: [],
    })).rejects.toBeInstanceOf(MailboxNotFoundError);
  });

  it('refuses a sender that is not an address of the mailbox', async () => {
    const { client, ensure } = setup();
    await ensure('m1');
    await ensure('m2', 'town', [`bob@${domain}`]);
    await expect(client.sendOrganizationMailbox({
      owner, mailboxId: 'm1', product: 'town', from: { address: `bob@${domain}` }, to: [`bob@${domain}`], cc: [], bcc: [],
      subject: 's', text: 't', messageId: '<a@b>', references: [], attachments: [],
    })).rejects.toBeInstanceOf(SenderNotAllowedError);
  });

  it('keeps the binding through retire and brings the mailbox back on ensure', async () => {
    const { fake, client, ensure } = setup();
    const created = await ensure('m1', 'town', [`ada@${domain}`]);
    await expect(client.retireOrganizationMailbox({ owner, mailboxId: 'm1', product: 'town' }))
      .resolves.toMatchObject({ retired: true });
    expect(decodeMailboxMarker(fake.accounts.get(created.accountId)?.description)?.state).toBe('retired');
    await expect(ensure('m1', 'cast')).rejects.toBeInstanceOf(MailboxOwnedElsewhereError);
    await expect(ensure('m1', 'town', [`ada@${domain}`])).resolves.toMatchObject({ created: false });
    expect(decodeMailboxMarker(fake.accounts.get(created.accountId)?.description)?.state).toBe('active');
  });
});

describe('destroy', () => {
  it('deletes the account and its mail, leaves a tombstone and frees aliases', async () => {
    const { fake, client, ensure } = setup();
    const created = await ensure('m1', 'town', [`ada@${domain}`]);
    await client.sendOrganizationMailbox({
      owner, mailboxId: 'm1', product: 'town', from: { address: `ada@${domain}` }, to: [`ada@${domain}`], cc: [], bcc: [],
      subject: 's', text: 't', messageId: '<a@b>', references: [], attachments: [],
    });
    expect(fake.emails.get(created.accountId)?.length).toBe(2);

    await expect(client.destroyOrganizationMailbox({ owner, mailboxId: 'm1', product: 'town' }))
      .resolves.toEqual({ address: `mbx-m1@${domain}`, destroyed: true });
    expect(fake.accounts.has(created.accountId)).toBe(false);
    expect(fake.emails.has(created.accountId)).toBe(false);
    const tombstone = fake.accountByAddress(`mbx-m1@${domain}`)!;
    expect(decodeMailboxMarker(tombstone.description)).toMatchObject({ product: 'town', state: 'destroyed' });
    expect(tombstone.aliases).toEqual({});
    expect(tombstone.quotas).toMatchObject({ maxEmails: 0, maxEmailSubmissions: 0 });

    // Repeating succeeds; the address is never reused; the alias is free again.
    await expect(client.destroyOrganizationMailbox({ owner, mailboxId: 'm1', product: 'town' }))
      .resolves.toMatchObject({ destroyed: true });
    await expect(ensure('m1')).rejects.toBeInstanceOf(MailboxDestroyedError);
    await expect(ensure('m2', 'town', [`ada@${domain}`])).resolves.toMatchObject({ created: true });
    await expect(client.sendOrganizationMailbox({
      owner, mailboxId: 'm1', product: 'town', from: { address: `mbx-m1@${domain}` }, to: [`ada@${domain}`], cc: [], bcc: [],
      subject: 's', text: 't', messageId: '<a@b>', references: [], attachments: [],
    })).rejects.toBeInstanceOf(MailboxNotFoundError);
  });

  it('succeeds for a mailbox that never existed and leaves nothing that blocks another product', async () => {
    const { fake, client, ensure } = setup();
    await expect(client.destroyOrganizationMailbox({ owner: { tenantId: 'default', organizationId: 'orgnone' }, mailboxId: 'm1', product: 'town' }))
      .resolves.toMatchObject({ destroyed: false });
    await ensure('m1');
    await expect(client.destroyOrganizationMailbox({ owner, mailboxId: 'm9', product: 'town' }))
      .resolves.toMatchObject({ destroyed: false });
    expect(fake.accountByAddress(`mbx-m9@${domain}`)).toBeUndefined();
    await expect(ensure('m9', 'cast')).resolves.toMatchObject({ created: true });
  });
});

describe('alias removal', () => {
  it('takes one alias off, idempotently, and never the permanent address', async () => {
    const { fake, client, ensure } = setup();
    const created = await ensure('m1', 'town', [`ada@${domain}`, `scout@${domain}`]);
    const ref = { owner, mailboxId: 'm1', product: 'town' as const };
    expect(await client.removeOrganizationMailboxAlias({ ...ref, alias: `Scout@${domain}` }))
      .toEqual({ address: `mbx-m1@${domain}`, alias: `scout@${domain}`, removed: true });
    expect([...fake.addresses(created.accountId)].sort()).toEqual([`ada@${domain}`, `mbx-m1@${domain}`]);
    expect((await client.removeOrganizationMailboxAlias({ ...ref, alias: `scout@${domain}` })).removed).toBe(false);
    await expect(client.removeOrganizationMailboxAlias({ ...ref, alias: `mbx-m1@${domain}` })).rejects.toBeInstanceOf(PermanentAddressError);
    // Another product's mailbox, or a missing one, is not found.
    await expect(client.removeOrganizationMailboxAlias({ ...ref, product: 'cast', alias: `ada@${domain}` }))
      .rejects.toBeInstanceOf(MailboxNotFoundError);
    await expect(client.removeOrganizationMailboxAlias({ ...ref, mailboxId: 'none', alias: `ada@${domain}` }))
      .rejects.toBeInstanceOf(MailboxNotFoundError);
    // The freed alias can go to another mailbox.
    await expect(ensure('m2', 'town', [`scout@${domain}`])).resolves.toMatchObject({ created: true });
  });

  it('removes an alias whose domain no longer exists, matched by its local part', async () => {
    const { fake, client, ensure } = setup();
    const created = await ensure('m1', 'town', [`ada@${domain}`]);
    const account = fake.accounts.get(created.accountId)!;
    const aliases = account.aliases as Record<string, Record<string, unknown>>;
    aliases['9'] = { enabled: true, name: 'scout', domainId: 'gone', description: 'x' };
    const removed = await client.removeOrganizationMailboxAlias({ owner, mailboxId: 'm1', product: 'town', alias: 'scout@agents.gone.example' });
    expect(removed.removed).toBe(true);
    expect(Object.values(fake.accounts.get(created.accountId)!.aliases as Record<string, { name: string }>).map((alias) => alias.name))
      .toEqual(['ada']);
  });
});
