import { PRODUCTS, type Product } from '../customer-domains/templates.js';

/**
 * Which product owns an organization mailbox, and what state it is in.
 *
 * The mail server's registry is the system of record: the marker is the
 * account's description, so it lives and dies with the account and needs no
 * second store. A product may act only on mailboxes whose marker names it.
 *
 * - `active`: usable.
 * - `retired`: kept with its mail, aliases off and no new mail; `ensure`
 *   by the same product brings it back.
 * - `destroyed`: a tombstone. The account and its mail were deleted and an
 *   empty account with no aliases and zero quotas holds the permanent
 *   address, so it is never given to another mailbox.
 */
export type MailboxState = 'active' | 'retired' | 'destroyed';

export type MailboxMarker = {
  product: Product;
  state: MailboxState;
  /** The mailbox's own hourly send cap, when the product set one. */
  sendsPerHour?: number;
  displayName: string;
};

const PREFIX = 'Visca mailbox;';
const STATES: readonly MailboxState[] = ['active', 'retired', 'destroyed'];
export const MAX_SENDS_PER_HOUR = 10_000;

/** `Visca mailbox; product=town; state=active; limit=10; name=Sales`. The name is last and may hold any text. */
export function encodeMailboxMarker(marker: MailboxMarker): string {
  return [
    'Visca mailbox',
    `product=${marker.product}`,
    `state=${marker.state}`,
    ...(marker.sendsPerHour === undefined ? [] : [`limit=${marker.sendsPerHour}`]),
    `name=${marker.displayName.replace(/[\r\n]/gu, ' ')}`,
  ].join('; ');
}

/** The marker, or undefined for a description this service did not write. */
export function decodeMailboxMarker(description: unknown): MailboxMarker | undefined {
  if (typeof description !== 'string' || !description.startsWith(PREFIX)) return undefined;
  const nameAt = description.indexOf('; name=');
  if (nameAt < 0) return undefined;
  const displayName = description.slice(nameAt + '; name='.length);
  const fields = new Map<string, string>();
  for (const part of description.slice(PREFIX.length, nameAt).split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf('=');
    if (separator < 0) return undefined;
    fields.set(trimmed.slice(0, separator), trimmed.slice(separator + 1));
  }
  const product = fields.get('product') as Product | undefined;
  const state = fields.get('state') as MailboxState | undefined;
  if (!product || !PRODUCTS.includes(product) || !state || !STATES.includes(state)) return undefined;
  const limit = fields.get('limit');
  let sendsPerHour: number | undefined;
  if (limit !== undefined) {
    if (!/^\d{1,5}$/u.test(limit)) return undefined;
    sendsPerHour = Number(limit);
    if (sendsPerHour < 1 || sendsPerHour > MAX_SENDS_PER_HOUR) return undefined;
  }
  return { product, state, displayName, ...(sendsPerHour === undefined ? {} : { sendsPerHour }) };
}

/** The mailbox does not exist, is a tombstone, or belongs to another product. Never says which. */
export class MailboxNotFoundError extends Error {
  constructor() {
    super('No such mailbox');
  }
}

/** `ensure` named a mailbox id another product already holds in this organization. */
export class MailboxOwnedElsewhereError extends Error {
  constructor() {
    super('This mailbox id is held by another product');
  }
}

/** `ensure` named a mailbox that was destroyed; its address is never reused. */
export class MailboxDestroyedError extends Error {
  constructor() {
    super('This mailbox was destroyed and its address is not reused');
  }
}

/** An alias is already an address of another account. */
export class AliasTakenError extends Error {
  constructor(readonly alias?: string) {
    super(alias ? `The address ${alias} is taken` : 'An alias is already taken');
  }
}

/** The `from` address is not an enabled address of this mailbox. */
export class SenderNotAllowedError extends Error {
  constructor() {
    super('The sender is not an enabled address of this mailbox');
  }
}

/** A recipient's mailbox is on this server but outside the sender's allowed scope. */
export class RecipientOutsideScopeError extends Error {
  constructor() {
    super('A recipient is outside the organization this mailbox may mail');
  }
}

/** More recipients on one message than an organization mailbox may send to. */
export class RecipientLimitError extends Error {
  constructor(readonly limit: number) {
    super(`A message from an organization mailbox can have at most ${limit} recipients`);
  }
}

/** A product asked for an hourly send limit above the gateway's ceiling. */
export class SendLimitTooHighError extends Error {
  constructor(readonly limit: number) {
    super(`A mailbox's hourly send limit can be at most ${limit}`);
  }
}

/** The permanent address is not an alias; it is never removed. */
export class PermanentAddressError extends Error {
  constructor() {
    super('The permanent address is not an alias and cannot be removed');
  }
}
