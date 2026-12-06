# Organization mailboxes

Agent mailboxes that a product (Town, Cast) creates for an organization. The
gateway owns the rules; the mail server stores the mail.

Callers authenticate with their product token (`PRODUCT_SERVICE_TOKENS`,
`town=<token> cast=<token>`); the token fixes which product is calling. With no
tokens configured every route answers `503 service_not_configured`.

## Addresses

The permanent address is `mbx-<mailbox_id>@org-<organization_id>-<tenant_id>.<OPENAGENT_MAIL_DOMAIN>`.
It never moves and is never given to another mailbox, even after `destroy`.
Aliases may use the organization's platform domain or an active agent domain
of that organization (see `CUSTOMER-DOMAINS.md`).

## Product binding

The first product to `ensure` a mailbox id holds it. The binding is stored on
the mail server account itself (its description:
`Visca mailbox; product=<p>; state=<s>; [limit=<n>;] name=<display name>`),
so it lives and dies with the account.

- Another product's `ensure` of the same id: `409 mailbox_owned_elsewhere`.
- Every other route on another product's mailbox: `404 mailbox_not_found`,
  the same answer as for a mailbox that does not exist.
- An account the gateway did not mark is treated as another product's.

The mail server build that is deployed has no server-side tenant isolation,
so this check in the gateway is the isolation between products.

## Routes

All `POST`, JSON bodies, every body carries `tenant_id`, `organization_id` and `mailbox_id`.

| Route | Body (besides the owner) | Answer |
|---|---|---|
| `ensure` | `display_name`, `aliases[]`, `sends_per_hour?` | `201` created / `200` existing `{accountId, address, aliases, created, tenantId, sendsPerHour?}` |
| `retire` | | `200 {address, retired}`: keeps the mail (still readable), turns aliases off, refuses new mail. `ensure` brings it back. |
| `destroy` | | `200 {address, destroyed}` (below) |
| `send-limit` | `sends_per_hour` (1–10000) | `200 {address, sendsPerHour}` |
| `send` | `from`, `to`, `cc`, `bcc`, `subject`, `text` and/or `html`, `messageId`, `inReplyTo?`, `references[]`, `attachments[]`; header `Idempotency-Key?` | `202 {accountId, emailId, submissionId, messageId, externalRecipientCount}` |
| `messages/list` | `cursor?`, `limit?` (1–50, default 20) | `200 {messages: [summary], next_cursor}` newest first |
| `messages/get` | `message_id` | `200 {summary…, reply_to[], text, message_id, in_reply_to, references[]}` |

A message summary is `{id, mailbox_id, thread_id, direction: inbound|outbound,
from, from_name, to[], cc[], subject, preview, received_at}`. Every message
comes from the named mailbox's own account; `mailbox_id` repeats it so a caller
can check. `direction` is `outbound` for the copy of mail this mailbox sent.
`message_id`, `in_reply_to` and `references` are in header form (`<id@host>`),
ready to send back as `inReplyTo` / `references` on a reply. `text` is the
plain-text parts (an HTML-only message reduced to text), cut at 1 MiB.

Newest first is by the mail server's received time, which it keeps to the
second: messages of the same second may come in either order.

The cursor names the last message of the page, so mail arriving between pages
does not shift them; a cursor whose message is gone is `400 invalid_cursor`
(start again without one).

## Who a mailbox may mail

- **Outside this mail server:** refused while external delivery is off (the
  default), as for every mailbox.
- **On this server:** a product's organization mailboxes may mail only
  addresses of their own organization (its platform domain and its agent
  domains), unless `ORGANIZATION_MAILBOX_RECIPIENT_SCOPES` gives that product
  `server` (`town=organization cast=server`; unnamed products are
  `organization`). Others answer `403 recipient_outside_organization`, before
  anything is counted, uploaded or queued.
- **Per message:** at most `ORGANIZATION_MAILBOX_MAX_RECIPIENTS` (default 20)
  distinct addresses across to, cc and bcc; more is `422 recipient_limit_exceeded`.

## Send idempotency and limits

With an `Idempotency-Key` (1–128 visible ASCII), scoped to (product,
organization, mailbox):

- the first answer is given again for 24 hours, without sending again;
- the same key with another body is `422 idempotency_key_reused`;
- a repeat while the first is still running is `409 idempotency_key_in_flight`
  with `Retry-After: 1` (retry with the same key);
- a failed send frees the key.

Each mailbox has two hourly limits, counted per clock hour, both or neither:

- **Messages:** its own limit (`ensure` `sends_per_hour` or `send-limit`, kept
  on the account, at most `ORGANIZATION_MAILBOX_MAX_SENDS_PER_HOUR`, default
  100; higher is `422 send_limit_too_high`) or `ORGANIZATION_MAILBOX_SENDS_PER_HOUR`
  (default 20).
- **Recipients:** `ORGANIZATION_MAILBOX_RECIPIENTS_PER_HOUR` (default 200)
  distinct addresses reached, every message's to, cc and bcc together.

Only a send that passed every sender and recipient check is counted, and
replays are not. Past either limit, `429 send_limit_reached` with
`Retry-After` (seconds to the next hour).

Both live in Valkey when `MAILBOX_STATE_REDIS_URL` (`redis://` or `rediss://`)
is set, so every gateway replica sees the same keys and counts. Without it they
are per process (each replica counts alone) and the gateway logs
`organization_mailboxes.state_not_shared` at start when product tokens are set.
Keys are prefixed with `MAILBOX_STATE_KEY_PREFIX` (default `mail-gateway:`);
caller values are hashed into key names.

A crash after the mail server accepted a message but before the answer was
stored frees the key after 120 seconds; a retry after that sends again. This
is the only case where a key does not mean exactly once.

## Destroy

`destroy` deletes the mail server account and all its mail, then writes a
tombstone: an empty account at the same permanent address with no aliases and
zero quotas, marked `state=destroyed`. So:

- the mail is gone (the mail server has no undelete in the build we run);
- the permanent address refuses mail and is never reused: `ensure` of the
  same id answers `409 mailbox_destroyed`;
- aliases are freed and another mailbox may take them;
- repeating `destroy` answers `destroyed: true` again;
- a mailbox that never existed answers `destroyed: false` and leaves nothing
  behind, so no product can reserve another product's id by destroying it.

## Errors

| Status | `error` | When |
|---|---|---|
| 400 | `invalid_request` | Body does not match the contract |
| 401 | `invalid_token` | No or unknown product token |
| 400 | `invalid_cursor` | The list cursor's message is gone or the cursor is malformed |
| 404 | `mailbox_not_found` | Missing, destroyed (except `ensure`/`destroy`), or another product's |
| 404 | `message_not_found` | No such message in this mailbox |
| 409 | `idempotency_key_in_flight` | The same key is still being sent (`Retry-After: 1`) |
| 422 | `idempotency_key_reused` | The key was used with another body |
| 429 | `send_limit_reached` | The mailbox's hourly limit is spent (`Retry-After`) |
| 409 | `mailbox_owned_elsewhere` | `ensure` of an id another product holds |
| 409 | `mailbox_destroyed` | `ensure` of a destroyed mailbox |
| 409 | `alias_taken` | An alias is already another account's address |
| 409 | `alias_domain_not_active` | An alias domain is not an active agent domain of the organization |
| 422 | `invalid_owner` | `tenant_id`/`organization_id` cannot form a mail domain label |
| 422 | `sender_not_allowed` | `from` is not an enabled address of this mailbox |
| 403 | `external_*` | A recipient outside the mail server is refused (external delivery is off by default); `recipients` lists refused addresses where there are some |
| 403 | `recipient_outside_organization` | A recipient on this server is outside the product's recipient scope |
| 422 | `recipient_limit_exceeded` | More recipients on one message than the cap |
| 422 | `send_limit_too_high` | `sends_per_hour` above the ceiling |
| 503 | `service_not_configured` | No product tokens |

## Tests

- `npm test`: unit tests, including the routes against an in-memory fake of
  the mail server (`organization-mailboxes/fake-stalwart.test-support.ts`).
- `MAILBOX_STATE_TEST_REDIS_URL=redis://… npm test` also runs the state store
  against Valkey, including two replicas sharing one server.
- `npm run test:organization-mailboxes-live` with
  `ORGANIZATION_MAILBOXES_LIVE_URL`, `…_MAIL_DOMAIN`, `…_TOWN_TOKEN` and
  optionally `…_CAST_TOKEN` runs the whole contract (create, internal send,
  list, read, reply, limit, destroy) against a running gateway.
