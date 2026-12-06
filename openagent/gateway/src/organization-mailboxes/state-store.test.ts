import { randomUUID } from 'node:crypto';

import { afterAll, describe, expect, it } from 'vitest';

import {
  MemoryMailboxStateStore,
  RedisMailboxStateStore,
  type MailboxStateStore,
} from './state-store.js';

// The Valkey store runs only with a server, e.g.
//   docker run -d -p 127.0.0.1:6493:6379 valkey/valkey:9.2.1-alpine
//   MAILBOX_STATE_TEST_REDIS_URL=redis://127.0.0.1:6493 npm test
const redisUrl = process.env.MAILBOX_STATE_TEST_REDIS_URL;
const stores: Array<[string, () => MailboxStateStore]> = [
  ['memory', () => new MemoryMailboxStateStore()],
  ...(redisUrl ? [['valkey', () => RedisMailboxStateStore.fromUrl(redisUrl, `test-${randomUUID()}:`)] as [string, () => MailboxStateStore]] : []),
];
const opened: MailboxStateStore[] = [];
afterAll(async () => {
  await Promise.all(opened.map((store) => store.close()));
});

describe.each(stores)('%s mailbox state store', (_name, make) => {
  const store = () => {
    const created = make();
    opened.push(created);
    return created;
  };

  it('claims once, replays the completed answer and refuses another body', async () => {
    const state = store();
    const claim = await state.claim('k', 'f1');
    expect(claim.kind).toBe('claimed');
    expect(await state.claim('k', 'f1')).toEqual({ kind: 'in_flight' });
    await state.complete('k', (claim as { claim: string }).claim, { id: 'm1', list: [] });
    expect(await state.claim('k', 'f1')).toEqual({ kind: 'replay', result: { id: 'm1', list: [] } });
    expect(await state.claim('k', 'f2')).toEqual({ kind: 'mismatch' });
  });

  it('frees a key only for the claim that holds it', async () => {
    const state = store();
    const first = await state.claim('k', 'f1') as { claim: string };
    await state.release('k', 'someone-else');
    expect((await state.claim('k', 'f1')).kind).toBe('in_flight');
    await state.release('k', first.claim);
    expect((await state.claim('k', 'f1')).kind).toBe('claimed');
  });

  it('counts weights per hour and refuses past the limit', async () => {
    const state = store();
    const one = (key: string, limit: number, weight = 1) => state.takeHourly([{ key, limit, weight }]);
    expect(await one('mbx', 2)).toEqual({ ok: true });
    expect(await one('mbx', 2)).toEqual({ ok: true });
    const refused = await one('mbx', 2);
    expect(refused).toMatchObject({ ok: false, key: 'mbx' });
    expect((refused as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
    expect(await one('other', 2)).toEqual({ ok: true });
    expect(await one('heavy', 5, 4)).toEqual({ ok: true });
    expect((await one('heavy', 5, 2)).ok).toBe(false);
  });

  it('takes every bucket or none', async () => {
    const state = store();
    const both = (weight: number) => state.takeHourly([
      { key: 'messages', limit: 10, weight: 1 },
      { key: 'recipients', limit: 5, weight },
    ]);
    expect(await both(4)).toEqual({ ok: true });
    expect(await both(2)).toMatchObject({ ok: false, key: 'recipients' });
    // The refused attempt counted nothing in either bucket.
    expect(await state.takeHourly([{ key: 'messages', limit: 2, weight: 1 }])).toEqual({ ok: true });
    expect(await state.takeHourly([{ key: 'messages', limit: 2, weight: 1 }])).toMatchObject({ ok: false });
    expect(await both(1)).toEqual({ ok: true });
  });

  it('keeps flags per field until cleared', async () => {
    const state = store();
    await state.setFlag('pause:a', 'town', '{"reason":"x"}');
    await state.setFlag('pause:a', 'feedback', '{}');
    expect(await state.flags(['pause:a', 'pause:b'])).toEqual([{ town: '{"reason":"x"}', feedback: '{}' }, {}]);
    await state.clearFlag('pause:a', 'town');
    await state.clearFlag('pause:b', 'town');
    expect(await state.flags(['pause:a'])).toEqual([{ feedback: '{}' }]);
  });

  it('remembers a value once and counts in windows', async () => {
    const state = store();
    expect(await state.remember('evt', 'v1', 60)).toBe(true);
    expect(await state.remember('evt', 'v2', 60)).toBe(false);
    expect(await state.recall('evt')).toBe('v1');
    expect(await state.recall('other')).toBeUndefined();
    expect(await state.countWindow('bounces', 86_400, 1)).toBe(1);
    expect(await state.countWindow('bounces', 86_400, 2)).toBe(3);
    expect(await state.countWindow('bounces', 3_600, 1)).toBe(1);
  });
});

it('shares counts between two gateway replicas on one Valkey', async () => {
  if (!redisUrl) return;
  const prefix = `test-${randomUUID()}:`;
  const left = RedisMailboxStateStore.fromUrl(redisUrl, prefix);
  const right = RedisMailboxStateStore.fromUrl(redisUrl, prefix);
  opened.push(left, right);
  expect(await left.takeHourly([{ key: 'mbx', limit: 1, weight: 1 }])).toEqual({ ok: true });
  expect((await right.takeHourly([{ key: 'mbx', limit: 1, weight: 1 }])).ok).toBe(false);
  const claim = await left.claim('k', 'f');
  expect(await right.claim('k', 'f')).toEqual({ kind: 'in_flight' });
  await left.complete('k', (claim as { claim: string }).claim, { ok: 1 });
  expect(await right.claim('k', 'f')).toEqual({ kind: 'replay', result: { ok: 1 } });
});
