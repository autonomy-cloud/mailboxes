# Organization mailboxes

Agent mailboxes that a product (Town, Cast) creates for an organization. The
gateway owns the rules; the mail server stores the mail.

Callers authenticate with their product token (`PRODUCT_SERVICE_TOKENS`,
`town=<token> cast=<token>`); the token fixes which product is calling. With no
tokens configured every route answers `503 service_not_configured`.

## Addresses

The permanent address is `mbx-<mailbox_id>@org-<organization_id>-<tenant_id>.<OPENAGENT_MAIL_DOMAIN>`.
It never moves and is never given to another mailbox, even after `destroy`.
Aliases may use the organization's platform domain, its readable label
domain, or an active agent domain of that organization (see `CUSTOMER-DOMAINS.md`).

### Readable label domains

A product may have a readable agent mail domain (`PRODUCT_AGENT_MAIL_DOMAINS`,
e.g. `town=agents.town.visca.ai`). An organization claims one label under it,
and its mailboxes then get readable addresses such as
`call-pal@acme.agents.town.visca.ai`:

```http
POST /v1/organization-mailboxes/label
{"tenant_id":"default","organization_id":"orgacme","label":"acme"}
→ 201 {"domain":"acme.agents.town.visca.ai","created":true}   (200 when already held)
```

- The label domain is a mail-server domain in the organization's tenant, so
  the registry decides who holds it: another organization's label is
  `409 label_taken` (the product picks another, such as `acme-2`). An
  organization may hold several labels.
- A label is one lowercase DNS label (letters, digits, inner hyphens, at most
  63), never `org-…`, `xn--…` or a reserved name (`mx`, `mail`, `postmaster`,
  `www`, `bounce`, …): `422 invalid_label`. A product without a readable domain:
  `409 readable_domain_not_configured`. Only a product holding a mailbox of
  the organization may claim one (`404 mailbox_not_found`).
- `ensure` accepts aliases on the organization's own label domains with no
  domain-service check. Outside mail from them counts as platform mail.
- Mail from a label domain is DKIM-signed with the readable domain's own key
  (made at start-up next to the platform domain's, frozen under the same
  selector). `GET /internal/agent-mail-domains/records` (operators' token,
  `MAIL_ADMIN_TOKEN`) lists every record a readable domain needs: apex and
  wildcard MX to the mail host, receive-only SPF and DMARC, and its DKIM key
  (`dkimReady: false` until the key exists).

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
| `aliases/remove` | `alias` | `200 {address, alias, removed}`: takes one alias off (below) |
| `retire` | | `200 {address, retired}`: keeps the mail (still readable), turns aliases off, refuses new mail. `ensure` brings it back. |
| `destroy` | | `200 {address, destroyed}` (below) |
| `send-limit` | `sends_per_hour` (1–10000) | `200 {address, sendsPerHour}` |
| `send` | `from`, `to`, `cc`, `bcc`, `subject`, `text` and/or `html`, `messageId`, `inReplyTo?`, `references[]`, `attachments[]`, `external_approval?` (below); header `Idempotency-Key?` | `202 {accountId, emailId, submissionId, messageId, externalRecipientCount}` |
| `messages/list` | `cursor?`, `limit?` (1–50, default 20) | `200 {messages: [summary], next_cursor}` newest first |
| `messages/get` | `message_id` | `200 {summary…, sender_verification, headers, reply_to[], text, message_id, in_reply_to, references[]}` |
| `external-mail/pause` | `mailbox_id?`, `reason?` (≤200, one line) | `200 {scope, paused, pauses[]}` (below) |
| `external-mail/resume` | `mailbox_id?` | `200 {scope, paused, pauses[]}` |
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

`headers` holds the screening headers a product needs for its automated-mail
screen and loop guard, only those present: `auto-submitted`, `precedence`,
`list-id`, `list-unsubscribe` and `x-auto-response-suppress` (lower-case
names; the first value of each in the message, unfolded, trimmed, at most 256
characters). `in_reply_to` is answered on its own. Any sender can write these
headers, so they only help to stay quiet (a product skips mail that says it is
automated), never to trust a message.

`origin` is `outside` and `unscreened` is `true` for every arrived message the
mail server received over SMTP, which is all mail from outside this server
(see "Mail from outside"). Its `from` is whatever the sender wrote, even an
address of the same organization.

Newest first is by the mail server's received time, which it keeps to the
second: messages of the same second may come in either order.

The cursor names the last message of the page, so mail arriving between pages
does not shift them; a cursor whose message is gone is `400 invalid_cursor`
(start again without one).

## Removing an alias

`ensure` only adds aliases (it merges with what the mailbox has), so a product
takes one off with `aliases/remove`, for example when the organization's agent
domain is degraded or given up. Then leave that alias out of later `ensure`
calls, or `ensure` adds it back.

- `removed: false` when the mailbox does not hold the alias (repeat-safe);
  any mailbox state but destroyed.
- Works whatever the alias domain's state. A removed agent domain stays as a
  disabled tombstone of the organization and is found by name; an alias whose
  domain object is gone altogether is matched by its local part among the
  mailbox's aliases on domains that no longer exist.
- The permanent address is not an alias and is never removed:
  `409 permanent_address`. It stays, so the mailbox always keeps an address.
- Once removed, the alias is free for another mailbox (no `alias_taken`).

The gateway also strips aliases itself: `DELETE /internal/domain-uses/{id}` of
an `agent_mail` use takes every alias on that hostname off every account of
the organization before the domain is tombstoned (a failure leaves the use
active, so the domain service's retry repeats it). So the gap closes even when
the product does not call `aliases/remove`.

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

Off by default. All of these are needed:

- `MAIL_PUBLIC_DELIVERY_CONFIGURED=true`: the platform may deliver outside at
  all;
- `ORGANIZATION_MAILBOX_EXTERNAL_PRODUCTS` names the product (`town`,
  `town cast`; empty by default);
- `ORGANIZATION_MAILBOX_APPROVAL_SECRETS` holds the product's approval signing
  secret (`town=<secret>[,<next secret>]`, each ≥ 32 characters);
- shared state (`MAILBOX_STATE_REDIS_URL`): pauses, caps and single-use
  approvals must hold across replicas, so per-process state refuses outside mail.

Cast's own agent mailboxes (`/v1/cast/mailboxes/send`) have none of the
controls below, so they never mail outside unless
`CAST_MAILBOX_EXTERNAL_DELIVERY=true` (default `false`); outside agent mail
goes through organization mailboxes.

Otherwise any outside to, cc or bcc refuses the whole send with
`403 external_delivery_disabled`. The platform checks of every external send
stay in force (`README.md`): the sender is a platform address or an active,
verified agent domain of the organization (`external_sender_not_allowed`), at
most 50 recipients (`external_recipient_limit_exceeded`) and the platform
allowlist (`MAIL_EXTERNAL_RECIPIENT_ALLOWLIST`, or `MAIL_EXTERNAL_RECIPIENT_POLICY=open`;
`external_recipient_not_allowed`).

Then, in this order, before anything is counted, uploaded or queued:

1. **Approval.** A token the product's backend signs after a person approved
   (or after checking the organization administrators' trusted domains).
   Agents never hold the secret.

   ```
   external_approval = base64url(JSON payload) "." base64url(HMAC-SHA256(secret, <first part>))
   payload = { "v": 1, "approval_id": "apr_…", "kind": "person" | "trusted_domain",
               "approved_by": "usr_…" (person: required), "domains": ["partner.com"] (trusted_domain: required),
               "tenant_id", "organization_id", "mailbox_id", "digest": "<hex>", "exp": <unix seconds> }
   ```

   The gateway refuses (`403 external_approval_invalid`, the reason in
   `message`) a token that is not signed with the product's secret, has
   expired, lives longer than 15 minutes, names another mailbox, has another
   `digest`, was already used, or (trusted domain) does not hold every outside
   recipient's domain (`recipients` lists those). No token:
   `403 external_approval_required`. A token is used once (per product and
   `approval_id`); a send that then fails frees it. Ignored on internal-only
   sends.

   `digest` binds the approval to the message: the hex SHA-256 of these lines
   joined by `\n`, each free-text field hashed on its own:

   ```
   visca-outside-mail-v1
   from=<from address, lower case; empty when the request leaves it out>
   to=<to: trimmed, lower case, distinct, sorted, joined by ",">
   cc=<the same>
   bcc=<the same>
   subject=<hex sha256 of subject>
   text=<hex sha256 of text; empty when absent>
   html=<hex sha256 of html; empty when absent>
   attachments=<hex sha256 of each contentBase64 as sent, in order, joined by ",">
   ```

   Reference vector (`external-mail.test.ts`): from `Ada@Org-Acme-Default.agents.visca.ai`,
   to `Pat@Partner.com, pat@partner.com, amy@partner.com`, bcc `boss@acme.com`,
   subject `Quote`, text `Hello\nPat`, one attachment `aGk=` gives
   `11aac0783157fa8c1d86398f3106a61e8c0737c207227916870efe9394f8bcfa`.

   The gateway cannot read a product's trusted-domain list, so the signed
   `trusted_domain` token is the product backend's statement that `domains`
   is that list; the gateway still checks every recipient against it.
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
with product, owner, mailbox, `approval: person|trusted_domain`, `approvalId`,
`approvedBy`, `externalRecipientCount`, `externalDomains` (never addresses),
`messageId` and `submissionId`.

The gateway makes the Message-ID of every outside message itself (a random
id at the sender's domain), ignoring the request's `messageId`; use the
answer's `messageId`. Bounce and complaint events are matched by it, so no
caller can choose an id another organization's message will have.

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
  product's own mailboxes; the organization scope only an organization in
  which the product holds a mailbox (`404 mailbox_not_found` otherwise, for
  all three routes).
- `external-mail/resume` clears the calling product's own pause. Another
  product's pause and the automatic one (`source: feedback`) stay.
- The automatic pause is cleared only by an operator:
  `POST /internal/external-mail/clear-automatic` with `Authorization: Bearer <MAIL_ADMIN_TOKEN>`
  and `{tenant_id, organization_id, mailbox_id?, cleared_by, reason}`
  (logged as `organization_mailbox.external_mail_automatic_pause_cleared`;
  503 without the token).
- `external-mail/status` shows both scopes and `external_enabled` (both
  switches on for the calling product).

A pause entry is `{source, reason, paused_at}`. Internal mail is never paused.

**Bounces and complaints.** The sending provider's events reach
`POST /internal/mail-feedback-events` (not a product route), signed like domain
events (`Visca-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">` with
a `MAIL_FEEDBACK_WEBHOOK_SECRET`, several during a rotation) or with a service
token from the same issuer and audience as `DOMAIN_USES_JWT_*` carrying scope
`MAIL_FEEDBACK_JWT_SCOPE` (default `mail:feedback-events`) from exactly the
client `MAIL_FEEDBACK_JWT_CLIENT_ID` (service tokens are refused without it).
With neither configured it answers 503.

```json
{ "events": [ { "id": "evt-1", "type": "bounce", "bounce_type": "permanent",
                "message_id": "<…@org-….agents.visca.ai>", "occurred_at": "2026-12-06T10:00:00Z" } ] }
→ 202 { "accepted": 1, "duplicates": 0, "unmatched": 0, "paused": [ { "scope": "mailbox", "tenant_id": …, "organization_id": …, "mailbox_id": … } ] }
```

1–100 events per call; `type` is `bounce` or `complaint`; `message_id` is the
sent message's Message-ID header (the gateway remembers each outside send's
id for 14 days and finds the mailbox by it). An event id counts once (7 days);
it is remembered after it was counted, so a call that failed part-way is
counted when retried.
Only permanent bounces and complaints count, per fixed 24-hour window (UTC
days; outside caps are per clock hour, like the other limits): at
`ORGANIZATION_MAILBOX_EXTERNAL_PAUSE_BOUNCES` (5) or `…_COMPLAINTS` (2) for one
mailbox the mailbox is paused, at `ORGANIZATION_EXTERNAL_PAUSE_BOUNCES` (20)
or `…_COMPLAINTS` (5) for the organization the organization is paused
(`source: feedback`, reason like `5 bounces in 24 hours`). The gateway logs
`organization_mailbox.external_mail_auto_paused`. Turning provider events into
this call is the deployment's job (the provider's event stream to a small
signer); it is not built here.

Pauses, counts and the remembered message ids live in Valkey with the other
state (`MAILBOX_STATE_REDIS_URL`); without it they are per replica, so a pause
set on one replica is not seen by the others, which is why outside mail is
refused without it. A Valkey flush clears pauses.

## Mail from outside

Mail from outside senders to an organization mailbox is accepted (any
address of the mailbox, on the platform domain or an agent domain). Every such
message is `origin: outside`, `unscreened: true`: the mail server prepends
`Received`, `Return-Path` and `Authentication-Results` to every message it
takes over SMTP and to none it delivers from its own accounts, and a sender can
add those headers but not remove the server's. A message is `internal` only
when it has none of them (checked against the deployed mail-server image).
Mail an agent sends through a client over SMTP submission is therefore also
`outside`: the safe direction. For such a session the server writes `with
ESMTPA` or `ESMTPSA` in its `Received` (the client logged in, RFC 3848) and
adds no `Authentication-Results` of its own, so any there are the client's. Products must treat unscreened mail as high
risk (unverified sender even when `from` is a colleague, links and
attachments unchecked).

### Sender verification

`messages/get` also answers `sender_verification` for an arrived message. It
reads the message's header fields in order (the mail server's JMAP `headers`
property), never only the presence or absence of trace headers:

- `organization`: the message carries exactly one `X-Visca-Sender` mark that
  this gateway wrote and signed when it sent the message from a mailbox of
  the reading mailbox's own tenant and organization (below).
- `dmarc_aligned`: both of these, each the first header of its name in the
  message:
  - the first `Received` is this server's own for this hop (`by
    <STALWART_SERVER_HOSTNAME>`), from an unauthenticated SMTP session (`with
    SMTP`, `ESMTP` or `ESMTPS`). Anything else, a protocol ending in `A`
    (`ESMTPA`, `ESMTPSA`, `LMTPA`: a client that logged in, such as a Cast
    agent mailbox with submission credentials) or none, is refused;
  - the first `Authentication-Results` names this server (its authserv-id is
    `STALWART_SERVER_HOSTNAME`) and says `dmarc=pass` with `header.from`
    equal to the `from` domain.
- `none`: anything else, and every outbound copy.

`dmarc_aligned` relies on the mail server prepending its own
`Authentication-Results` to every message of an unauthenticated SMTP session:
a sender can add more of those headers but only below the server's, while a
client that logged in can put its own on top, which is why the `Received`
check comes first. The deployment repository does not pin that setting yet
(the mail server's default adds it); a server without it would let the first
`Authentication-Results` be the sender's own, so pin it before relying on
`dmarc_aligned`.

**The organization mark.** When the gateway submits an organization-mailbox
send whose every recipient is an address of the sender's own organization, it
adds

```
X-Visca-Sender: v1; t=<tenant_id>; o=<organization_id>; m=<mailbox_id>; s=<hex>
```

where `s` is HMAC-SHA256 over `v1|<tenant_id>|<organization_id>|<mailbox_id>|<Message-ID>`
(the Message-ID without angle brackets). The key is HKDF-SHA256 of the mail
server admin password (`STALWART_ADMIN_PASSWORD`) with info
`visca-organization-sender-v1`: every gateway replica already holds that
password and no product ever sees it, so no new secret is deployed, and HKDF
keeps the MAC key apart from the password itself. Changing the password turns
earlier marks into `none`, the safe direction.

- Products send JSON, never raw headers, so only the gateway writes the mark.
  A client submitting over SMTP can write the header but cannot compute `s`.
- A mark copied onto a message with another Message-ID, a mark of another
  organization, two marks, or none: `none`.
- Mail that also goes to anyone outside the organization carries no mark, so
  a mark never reaches someone who could resend it with its Message-ID.
  Its organization recipients read it as `none`.

`origin` and `unscreened` are unchanged and still come from the trace headers.

It says who sent the message, not whether its content is safe. A product still
screens the content, and decides on its own whether that sender may reach its
agent.

## New-mail notices

When the mail server reports a message delivered into an organization mailbox
(its `message-ingest.*` event to `POST /v1/mail-events/ingest`, the same signed
hook Cast's agent mailboxes use), the gateway tells the product that holds the
mailbox. Only an `active` mailbox is announced, only to the product its marker
names, and only when the account, its domain and the organization's tenant
agree; anything else is ignored.

```http
POST <ORGANIZATION_MAILBOX_EVENT_URLS[product]>
Content-Type: application/json
X-Visca-Mail-Timestamp: 1800000000
X-Visca-Mail-Signature: sha256=<hex HMAC-SHA256 over "<timestamp>.<body>">

{"event":"message.received","event_id":"mail:<account>:<email>","tenant_id":"…",
 "organization_id":"…","mailbox_id":"…","message_id":"…"}
```

The notice says which message arrived, nothing of its content. The product
reads it back through `messages/get` with its product token, so a forged or
replayed notice reaches only mail the product could already read. Receivers
refuse a timestamp more than five minutes away and dedupe on `event_id`.

Each event is delivered on its own, within 10 seconds, and one failing does
not stop the others in the batch (or Cast forwarding):

- **2xx**: done.
- **4xx** (but 408 and 429), for example 401 for a wrong secret: permanent.
  The gateway logs `organization_mailbox.new_mail_dead_letter` with
  `product`, `organizationId`, `mailboxId` and `status` (no addresses) and
  treats the event as done; it is not sent again.
- **5xx, 408, 429, a redirect, a timeout or a network error**: for now. The
  event stays not done.

After every event of the batch, the ingest answers `503` (with the counts,
`retry` the events failed for now) when any event failed for now, so the mail
server redelivers the batch; otherwise `202 {accepted, forwarded, notified,
dead_lettered, ignored, duplicates, retry: 0}`. Events already done are
answered as duplicates for an hour (per replica), so a redelivery sends only
what failed. A malformed event refuses the whole batch with 400 before any is
handed on. The ingest route answers 503 `service_not_configured` when neither
Cast forwarding nor any product endpoint is configured.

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
   `ORGANIZATION_MAILBOX_APPROVAL_SECRETS`, Valkey, and the allowlist holding only a test inbox, send one message and check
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
| 409 | `permanent_address` | `aliases/remove` named the permanent address |
| 409 | `alias_taken` | An alias is already another account's address |
| 409 | `alias_domain_not_active` | An alias domain is not an active agent domain of the organization |
| 422 | `invalid_owner` | `tenant_id`/`organization_id` cannot form a mail domain label |
| 422 | `sender_not_allowed` | `from` is not an enabled address of this mailbox |
| 403 | `external_*` | A recipient outside the mail server is refused (external delivery is off by default); `recipients` lists refused addresses where there are some |
| 403 | `recipient_outside_organization` | A recipient on this server is outside the product's recipient scope |
| 422 | `recipient_limit_exceeded` | More recipients on one message than the cap |
| 422 | `send_limit_too_high` | `sends_per_hour` above the ceiling |
| 403 | `external_approval_required` | An outside recipient without `external_approval` |
| 403 | `external_approval_invalid` | The token is not valid for this send (reason in `message`; `recipients` for trusted domains) |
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
| `PRODUCT_AGENT_MAIL_DOMAINS` | empty | `town=agents.town.visca.ai`: each product's readable agent mail domain; must not overlap `OPENAGENT_MAIL_DOMAIN` or each other |
| `ORGANIZATION_MAILBOX_APPROVAL_SECRETS` | empty | `town=<secret>[,<next>]`: approval signing secrets; none means no outside mail for that product |
| `CAST_MAILBOX_EXTERNAL_DELIVERY` | `false` | Cast's own agent mailboxes may mail outside (no approval, caps or pauses there) |
| `MAIL_ADMIN_TOKEN` | unset | operators' token for clearing automatic pauses |
| `ORGANIZATION_MAILBOX_EVENT_URLS` | empty | `town=<url>`: where each product is told of new mail; none means the product is not told |
| `ORGANIZATION_MAILBOX_EVENT_SECRETS` | empty | `town=<secret>[,<next>]`: notice signing secrets (≥ 32 characters, the first signs); required for every product with a URL |
| `ORGANIZATION_MAILBOX_EXTERNAL_RECIPIENTS_PER_HOUR` | `10` | outside recipients per mailbox per hour |
| `ORGANIZATION_EXTERNAL_RECIPIENTS_PER_HOUR` | `50` | outside recipients per organization per hour |
| `ORGANIZATION_MAILBOX_EXTERNAL_PAUSE_BOUNCES` / `_COMPLAINTS` | `5` / `2` | per mailbox per 24 hours |
| `ORGANIZATION_EXTERNAL_PAUSE_BOUNCES` / `_COMPLAINTS` | `20` / `5` | per organization per 24 hours |
| `MAIL_FEEDBACK_WEBHOOK_SECRET` | unset | event signing secret(s), ≥ 32 characters, comma-separated |
| `MAIL_FEEDBACK_JWT_SCOPE` | `mail:feedback-events` | service-token scope (issuer and audience from `DOMAIN_USES_JWT_*`) |
| `MAIL_FEEDBACK_JWT_CLIENT_ID` | unset | the one client whose service tokens are accepted (required for them) |
