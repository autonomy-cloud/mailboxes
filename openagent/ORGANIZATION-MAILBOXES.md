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
| `send` | `from`, `to`, `cc`, `bcc`, `subject`, `text` and/or `html`, `messageId`, `inReplyTo?`, `references[]`, `attachments[]`, `external_approval?` (below); header `Idempotency-Key?` | `202 {accountId, emailId, submissionId, messageId, externalRecipientCount}` |
| `messages/list` | `cursor?`, `limit?` (1–50, default 20) | `200 {messages: [summary], next_cursor}` newest first |
| `messages/get` | `message_id` | `200 {summary…, reply_to[], text, message_id, in_reply_to, references[]}` |
| `external-mail/pause` | `mailbox_id?`, `reason?` (≤200, one line) | `200 {scope, paused, pauses[]}` (below) |
| `external-mail/resume` | `mailbox_id?`, `clear_automatic?` | `200 {scope, paused, pauses[]}` |
| `external-mail/status` | `mailbox_id?` | `200 {external_enabled, organization: {paused, pauses[]}, mailbox?: {paused, pauses[]}}` |

The `external-mail/*` routes take `mailbox_id` optionally: without it they act
on the whole organization.

A message summary is `{id, mailbox_id, thread_id, direction: inbound|outbound,
origin: internal|outside, unscreened, from, from_name, to[], cc[], subject,
preview, received_at}`. Every message
comes from the named mailbox's own account; `mailbox_id` repeats it so a caller
can check. `direction` is `outbound` for the copy of mail this mailbox sent.
`message_id`, `in_reply_to` and `references` are in header form (`<id@host>`),
ready to send back as `inReplyTo` / `references` on a reply. `text` is the
plain-text parts (an HTML-only message reduced to text), cut at 1 MiB.

`origin` is `outside` and `unscreened` is `true` for every arrived message the
mail server received over SMTP, which is all mail from outside this server
(see "Mail from outside"). Its `from` is whatever the sender wrote, even an
address of the same organization.

Newest first is by the mail server's received time, which it keeps to the
second: messages of the same second may come in either order.

The cursor names the last message of the page, so mail arriving between pages
does not shift them; a cursor whose message is gone is `400 invalid_cursor`
(start again without one).

## Who a mailbox may mail

- **Outside this mail server:** refused while external delivery is off (the
  default), as for every mailbox; when it is on, see "Outside mail".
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

## Outside mail

Off by default, at two switches, both needed:

- `MAIL_PUBLIC_DELIVERY_CONFIGURED=true`: the platform may deliver outside at
  all (every mailbox, every product);
- `ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS` names the product (`town`,
  `town cast`; empty by default).

Otherwise any outside to, cc or bcc refuses the whole send with
`403 external_delivery_disabled`. The platform checks of every external send
stay in force (`README.md`): the sender is a platform address or an active,
verified agent domain of the organization (`external_sender_not_allowed`), at
most 50 recipients (`external_recipient_limit_exceeded`) and the platform
allowlist (`MAIL_EXTERNAL_RECIPIENT_ALLOWLIST`, or `MAIL_EXTERNAL_RECIPIENT_POLICY=open`;
`external_recipient_not_allowed`).

Then, in this order, before anything is counted, uploaded or queued:

1. **Approval.** The product has already asked a person (or applied its
   organization's trusted domains); the request carries the record:

   ```json
   "external_approval": { "approval_id": "apr_123", "approved_by": "usr_456" }
   "external_approval": { "auto": "trusted_domain", "domains": ["partner.com"] }
   ```

   ids are 1–128 of `A-Z a-z 0-9 _ -`; `domains` 1–20 domain names. Missing,
   or a trusted-domain approval whose `domains` do not hold every outside
   recipient's domain: `403 external_approval_required` (`recipients` lists
   the uncovered ones). Ignored on internal-only sends. It is part of the
   `Idempotency-Key` body.
2. **Pauses.** The mailbox or its organization is paused:
   `409 external_mail_paused` with `scope: mailbox|organization` and
   `sources` (who paused it).
3. **Caps**, per clock hour in the same store as the other limits, outside
   recipients only (each address once per message):
   `ORGANIZATION_MAILBOX_EXTERNAL_RECIPIENTS_PER_HOUR` per mailbox (default 10)
   and `ORGANIZATION_EXTERNAL_RECIPIENTS_PER_HOUR` per organization, every
   mailbox together (default 50). Past either: `429 external_send_limit_reached`
   with `scope` and `Retry-After`. All limits are taken together or not at all.

Every outside send writes one audit line, `organization_mailbox.external_send`,
with product, owner, mailbox, `approval: person|trusted_domain`, `approvalId`
and `approvedBy` (person), `externalRecipientCount`, `externalDomains` (never
addresses), `messageId` and `submissionId`.

### How it leaves

Through the mail server, as internal mail does: the gateway submits it, the
mail server signs it with the platform's (or the agent domain's) DKIM key,
keeps the copy in the mailbox and hands outside recipients to its relay
route, which points at the sending provider's SMTP endpoint. We chose this
over calling the sending provider's API from the gateway because it is one
path for internal and outside mail (cc/bcc mixing both, attachments,
threading headers, the sent copy that `messages/list` shows), the DKIM keys
already live in the mail server, and the provider API path in
`customer-domains/sending-provider.ts` is built for one-recipient template
mail. The provider's per-organization reputation and suppression still apply
to agent domains once their identity is verified.

### Kill switches and automatic pauses

A pause is kept per scope (mailbox or organization) and per source, and never
expires:

- `external-mail/pause` sets the calling product's pause (`source` is the
  product), with an optional `reason`. A mailbox scope reaches only the
  product's own mailboxes (`404 mailbox_not_found` otherwise).
- `external-mail/resume` clears the calling product's own pause. Another
  product's pause stays; the automatic one (`source: feedback`) is cleared only
  with `clear_automatic: true`.
- `external-mail/status` shows both scopes and `external_enabled` (both
  switches on for the calling product).

A pause entry is `{source, reason, paused_at}`. Internal mail is never paused.

**Bounces and complaints.** The sending provider's events reach
`POST /internal/mail-feedback-events` (not a product route), signed like domain
events (`Visca-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">` with
a `MAIL_FEEDBACK_WEBHOOK_SECRET`, several during a rotation) or with a service
token from the same issuer and audience as `DOMAIN_USES_JWT_*` carrying scope
`MAIL_FEEDBACK_JWT_SCOPE` (default `mail:feedback-events`; pin the client with
`MAIL_FEEDBACK_JWT_CLIENT_ID`). With neither configured it answers 503.

```json
{ "events": [ { "id": "evt-1", "type": "bounce", "bounce_type": "permanent",
                "message_id": "<…@org-….agents.visca.ai>", "occurred_at": "2026-12-06T10:00:00Z" } ] }
→ 202 { "accepted": 1, "duplicates": 0, "unmatched": 0, "paused": [ { "scope": "mailbox", "tenant_id": …, "organization_id": …, "mailbox_id": … } ] }
```

1–100 events per call; `type` is `bounce` or `complaint`; `message_id` is the
sent message's Message-ID header (the gateway remembers each outside send's
id for 14 days and finds the mailbox by it). An event id counts once (7 days).
Only permanent bounces and complaints count, per 24-hour window: at
`ORGANIZATION_MAILBOX_EXTERNAL_PAUSE_BOUNCES` (5) or `…_COMPLAINTS` (2) for one
mailbox the mailbox is paused, at `ORGANIZATION_EXTERNAL_PAUSE_BOUNCES` (20)
or `…_COMPLAINTS` (5) for the organization the organization is paused
(`source: feedback`, reason like `5 bounces in 24 hours`). The gateway logs
`organization_mailbox.external_mail_auto_paused`. Turning provider events into
this call is the deployment's job (the provider's event stream to a small
signer); it is not built here.

Pauses, counts and the remembered message ids live in Valkey with the other
state (`MAILBOX_STATE_REDIS_URL`); without it they are per replica, so a pause
set on one replica is not seen by the others. Do not turn outside mail on
without shared state. A Valkey flush clears pauses.

## Mail from outside

Mail from outside senders to an organization mailbox is accepted (any
address of the mailbox, on the platform domain or an agent domain). Every such
message is `origin: outside`, `unscreened: true`: the mail server prepends
`Received`, `Return-Path` and `Authentication-Results` to every message it
takes over SMTP and to none it delivers from its own accounts, and a sender can
add those headers but not remove the server's. A message is `internal` only
when it has none of them (checked against the deployed mail-server image).
Mail an agent sends through a client over SMTP submission is therefore also
`outside`: the safe direction. Products must treat unscreened mail as high
risk (unverified sender even when `from` is a colleague, links and
attachments unchecked).

## Platform agents domain: records for outside delivery (checklist)

Nothing here is published yet; these are the records `OPENAGENT_MAIL_DOMAIN`
(`agents.visca.ai`, Stage `agents.stage.visca.ai`) needs before
`MAIL_PUBLIC_DELIVERY_CONFIGURED=true`. Organization mailboxes send as
`…@org-<organization>-<tenant>.agents.visca.ai`, a subdomain per
organization, so every record must also cover those subdomains.

1. **DKIM.** `cast1._domainkey.agents.visca.ai TXT` = the `txtValue` from
   `GET /v1/cast/mail/dkim` (with `STALWART_CONFIGURE_CAST_MAIL=true`). The
   mail server signs `d=agents.visca.ai; s=cast1`, which aligns (relaxed) with
   every `org-*.agents.visca.ai` sender.
2. **Sending provider.** Verify `agents.visca.ai` as a sending domain at the
   provider and confirm it accepts its subdomains as senders. Give it a custom
   envelope sender (bounce) domain `bounce.agents.visca.ai`.
3. **Envelope sender.** `bounce.agents.visca.ai MX 10` = the provider's feedback
   host, and `bounce.agents.visca.ai TXT` = `v=spf1 include:<provider SPF domain> -all`.
4. **SPF on the domain.** `agents.visca.ai TXT` = `v=spf1 include:<provider SPF domain> -all`.
5. **DMARC.** `_dmarc.agents.visca.ai TXT` =
   `v=DMARC1; p=quarantine; sp=quarantine; adkim=r; aspf=r; rua=mailto:<report address>`
   (start with reports and `quarantine`; `reject` once reports are clean).
   Receivers that follow RFC 7489 look up `org-*.agents.visca.ai` at the
   organizational domain, `_dmarc.visca.ai`, not at `agents.visca.ai`: check
   that record's `sp=` (subdomain policy) and `rua` too.
6. **Inbound.** `agents.visca.ai MX` and `*.agents.visca.ai MX` = the mail
   host (already needed for internal routing of outside replies); confirm
   both exist.
7. **Relay route.** Point the mail server's outbound relay at the provider's
   SMTP endpoint with its credentials (deployment repository).
8. **Probe.** With one test mailbox, `ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS=town`
   and the allowlist holding only a test inbox, send one message and check
   its headers: DKIM `pass` with `d=agents.visca.ai`, SPF `pass` on
   `bounce.agents.visca.ai`, DMARC `pass`. Then set
   `MAIL_PUBLIC_DELIVERY_CONFIGURED=true` for real use, and widen the
   allowlist (or set `MAIL_EXTERNAL_RECIPIENT_POLICY=open`) only after that.
9. **Feedback events.** Route the provider's bounce and complaint events to
   `POST /internal/mail-feedback-events` before widening the allowlist.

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
| 403 | `external_approval_required` | An outside recipient without `external_approval`, or outside its trusted `domains` (`recipients`) |
| 409 | `external_mail_paused` | Outside mail is paused for the mailbox or organization (`scope`, `sources`) |
| 429 | `external_send_limit_reached` | Outside recipients past the hourly cap (`scope`, `Retry-After`) |
| 503 | `service_not_configured` | No product tokens |

## Tests

- `npm test`: unit tests, including the routes against an in-memory fake of
  the mail server (`organization-mailboxes/fake-stalwart.test-support.ts`).
- `MAILBOX_STATE_TEST_REDIS_URL=redis://… npm test` also runs the state store
  against Valkey, including two replicas sharing one server.
- `npm run test:organization-mailboxes-live` with
  `ORGANIZATION_MAILBOXES_LIVE_URL`, `…_MAIL_DOMAIN`, `…_TOWN_TOKEN` and
  optionally `…_CAST_TOKEN` runs the whole contract (create, internal send,
  list, read, reply, limit, destroy) against a running gateway. With
  `…_OUTSIDE=1`, `…_FEEDBACK_SECRET` and `…_SMTP` it also runs outside mail
  (approval, caps, bounce pause, kill switch, unscreened inbound); the
  gateway settings it needs are at the top of the test file.

## Configuration (outside mail)

| Variable | Default | |
|---|---|---|
| `ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS` | empty | products whose mailboxes may mail outside (`town cast`) |
| `ORGANIZATION_MAILBOX_EXTERNAL_RECIPIENTS_PER_HOUR` | `10` | outside recipients per mailbox per hour |
| `ORGANIZATION_EXTERNAL_RECIPIENTS_PER_HOUR` | `50` | outside recipients per organization per hour |
| `ORGANIZATION_MAILBOX_EXTERNAL_PAUSE_BOUNCES` / `_COMPLAINTS` | `5` / `2` | per mailbox per 24 hours |
| `ORGANIZATION_EXTERNAL_PAUSE_BOUNCES` / `_COMPLAINTS` | `20` / `5` | per organization per 24 hours |
| `MAIL_FEEDBACK_WEBHOOK_SECRET` | unset | event signing secret(s), ≥ 32 characters, comma-separated |
| `MAIL_FEEDBACK_JWT_SCOPE` | `mail:feedback-events` | service-token scope (issuer and audience from `DOMAIN_USES_JWT_*`) |
| `MAIL_FEEDBACK_JWT_CLIENT_ID` | unset | pins the calling client |
