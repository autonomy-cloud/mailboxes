# Customer-domain mail

Every Visca organization can send and receive mail on its own domain without
manual steps. The domain service (shared contract:
`customer-domains-contract.md`, "Records providers") owns domains and
verification; this gateway owns the mail side:

- `agent_mail` on `agents.<domain>`: agent mailboxes, received by our mail server.
- `system_mail` on `send.<domain>`: invites, sign-in codes and other product
  mail, sent as `noreply@send.<domain>`.

Nothing touches the customer's apex or its MX.

## Sending path: decision

**Amazon SES (API v2) signs and sends, with our own DKIM key per use, one SES
tenant per Visca organization.** Our mail server keeps receiving agent mail and
keeps signing agent mail itself.

| Option | Why not / why |
|---|---|
| Our mail server delivers straight to recipients' MX | Rejected. The cluster's egress addresses carry no sending reputation, cloud providers commonly block outbound port 25, every customer would share our IPs' reputation, and we would have to run feedback loops, bounce processing and IP warm-up ourselves. |
| Current relay (Cloudflare Email Sending) | Rejected for customer domains. It has no onboarding API and only sends for zones on our own account (see Cast's `CUSTOM_EMAIL_DOMAIN.md`), so it cannot serve arbitrary customer domains. It stays as the agents' platform relay until the relay route is switched. |
| Amazon SES with provider-generated keys (Easy DKIM) | Rejected: three provider CNAMEs per domain tie every customer's DNS to SES forever; moving providers would need every customer to change DNS again. |
| **Amazon SES with our key (BYODKIM) + custom MAIL FROM + tenants** | Chosen. Full API for identities, so any domain on any DNS host works. We generate and hold the key, so the TXT record customers publish is provider-neutral and the same key signs on our own mail server. SES tenants give each organization its own reputation metrics, its own suppression list (`SuppressionScope: TENANT`) and automatic pausing, so one customer cannot damage another's or the platform's sending. Bounces and complaints are handled by SES (suppression) and arrive as configuration-set events. Town already sends through SES v2. Cost is per message with no per-domain fee. |

Deliverability: DKIM `d=send.<domain>` (strict alignment), envelope sender
`bounce.send.<domain>` (SPF, relaxed alignment), DMARC on the sending host, a
template-only content model (products cannot send free-form mail, as a customer
domain or as the platform), and links limited to the product's own hosts and the
organization's own active web hostnames.

Fallback: whenever an organization's sending host is not provisioned here, not
`active` at the domain service for that same organization, or not fully
verified by SES (identity, DKIM and MAIL FROM all `SUCCESS`), mail goes from the
platform sender `SYSTEM_MAIL_PLATFORM_FROM`. A lookup failure also falls back;
it can delay branding, never spoof. An organization that SES paused for
reputation gets no system mail at all (`409 organization_sending_paused`),
whichever sender would have been used: it is never moved onto the platform's
reputation. The pause is checked first for every request that names an owner,
and a failed check refuses the send.

## Abuse limits

- **Sender name.** The platform sender always carries the product's name
  (`Town`, `Cast`, `Visca`); `sender_name` is used only on the organization's
  own verified `send.<domain>`. The answer's `sender.name` says which was used.
- **Text variables** are plain, one line (except `message_preview`) and
  length-capped (names 64, titles 128, notes 160, summaries 200, preview 500).
  All refuse markup (`<`, `>`) and control, zero-width or direction-changing
  characters (`400 invalid_request`).
  - *Names* (people, teams, organizations, titles, `sender_name`) allow a dotted
    word (`Acme.io`, `Studio 2.0`) but refuse what makes a working link or
    address: a scheme, `www.`, `@`, `/ \ ? # % =`, or a word over 32 characters
    (`paypal.com/login`, `a@b.co`).
    Fullwidth and look-alike dots, slashes, colons and at signs count as
    their ASCII forms. In HTML a zero-width space follows each
    dot inside a word, so clients do not link `Acme.io`; names are never links.
  - *Free text* (`invitee_note`, `summary`, `message_preview`, `starts`) also
    refuses any dotted name ending in letters (`acme.io`).
  - Addresses are only accepted in typed fields (`requester_email`, `reply_to`).
- **Brand words.** No caller-written name or text (`sender_name`, names,
  titles, notes, summaries, previews) may use a word from
  `SYSTEM_MAIL_BRAND_WORDS` (default `visca`) unless the owner is listed in
  `SYSTEM_MAIL_BRAND_NAME_OWNERS` (the platform's own organizations). The match
  is on the word, after folding case, accents, width, Cyrillic/Greek look-alikes
  and digit swaps (`VISCA`, `Vísca`, `V1SCA`, `ViscaSupport`, `visca-billing`), not
  on letters inside another word (`Viscacha`, `Viscardi`). Refused with
  `422 brand_name_not_allowed`; the message names the field. Retrying cannot
  help: the person must choose another name.
- **Links** (URL variables only, https, no credentials, and no whitespace,
  controls, quotes, `<`, `>`, `\` or `{}|^`): the parsed URL's `href` is what is
  checked and what goes into `href`, the text part and `List-Unsubscribe`, never
  the raw input. A link may point to an exact host from
  `SYSTEM_MAIL_LINK_HOSTS` for the calling product, or a hostname the domain
  service resolves as `purpose: web`, `status: active`, for the same tenant,
  organization and product. On the platform sender only the owner's
  `kind: platform` hostnames (`<label>.town.visca.ai`) qualify; the owner's custom
  hostnames need the owner's own sending host. Anything else is
  `422 link_not_allowed`.
- **Rate limits** per hour, per gateway replica: per owner across products, per
  product for mail without an owner, and per recipient address across everything.
  Over budget is `429 rate_limited` with `Retry-After`; refused sends spend nothing.
  With two replicas the effective limit is up to twice the setting.
- **Per replica.** Rate-limit counts and `Idempotency-Key` answers live in each
  gateway process. Follow-up: keep both in the cluster's shared Valkey
  (`INCR` + `EXPIRE` per bucket; `SET NX` with a 24-hour expiry per key) so
  every replica shares them.

## Records

`POST /internal/domain-uses` returns, for hostname `H` and selector `visca<n>`:

| Type | Name | Value | Purpose |
|---|---|---|---|
| MX 10 | `H` | `STALWART_MAIL_HOST` | agent_mail only (receiving) |
| TXT | `H` | `v=spf1 include:amazonses.com -all` | both |
| TXT | `visca<n>._domainkey.H` | `v=DKIM1; k=rsa; h=sha256; p=…` | both; our 2048-bit key |
| TXT | `_dmarc.H` | `v=DMARC1; p=reject` (system) / `p=quarantine` (agent)`; adkim=s; aspf=r[; rua=…]` | both |
| MX 10 | `bounce.H` | `feedback-smtp.<region>.amazonses.com` | both; custom MAIL FROM |
| TXT | `bounce.H` | `v=spf1 include:amazonses.com -all` | both |

**Receive-only agent mail** (`MAIL_AGENT_DOMAINS_RECEIVE_ONLY=true`, default
`false`). While `SYSTEM_MAIL_PROVIDER=disabled` (no sending provider), an
`agent_mail` use then returns only what receiving needs, and forbids sending as
the host. Records are computed when read, so turning the switch on changes
every existing agent mail domain's records on its next read (the domain
service must offer customers the change); leave it off where domains were
already published with the full set:

| Type | Name | Value |
|---|---|---|
| MX 10 | `H` | `STALWART_MAIL_HOST` |
| TXT | `H` | `v=spf1 -all` |
| TXT | `_dmarc.H` | `v=DMARC1; p=reject` (`; rua=…` when set) |

The DKIM key is still generated and kept, but not published; there is no
provider SPF include and no `bounce.H` rows. Once a sending provider is
configured, the same use returns the full set above (provision again or read
`GET /internal/domain-uses/{use_id}`), and the domain service should offer the
customer the changed records. `system_mail` uses always return the full set.

Domain Connect: the domain service's one-click templates match this TXT/MX set.
Delegating DKIM by CNAME into a mail-owned zone (rotation without customer DNS
changes) remains an open decision; it needs mail to write that zone.

## State and isolation

Every owner is an Identity tenant plus an organization in it (contract v1.5):
`{tenant_id, organization_id}`. Organization ids are unique only inside a tenant, so
every stored object, comparison, cache key and provider resource uses the pair;
`organization` below always means the pair.

The mail server's registry is the system of record; the gateway holds no state.

- Owner → mail-server tenant `visca-org:<tenant_id>:<organization_id>`.
- Use → tenant-owned `Domain` object named `H`, with `dkimManagement: Manual`
  and a marker in its description (`use`, `tenant`, `org`, `purpose`, `state`).
- Key → tenant-owned `Dkim1RsaSha256` signature imported with its private key.
  The private key is handed to SES once at creation and never read back. If SES
  lost it (a failure between the two steps), the next call rotates to the next
  selector instead.
- A hostname belongs to one organization forever: `DELETE` removes the SES
  identity and keys, takes every alias on the hostname off the
  organization's mailboxes (`agent_mail`), and leaves a disabled tombstone in
  that tenant. Another
  organization, a Cast workspace domain or any unmarked domain is never adopted
  (`409 hostname_owned_elsewhere`). A use id is bound to one
  (organization, hostname, purpose) (`409 use_conflict`). Hostnames must be the
  derived name of their purpose and never under `PLATFORM_DOMAINS` (`422`).
- One provisioning flow per hostname at a time within a gateway process. The
  domain service must not call one use id concurrently from several workers.

## APIs

Records provider (domain service; `Authorization: Bearer` with a Visca Identity
client-credentials token for `DOMAIN_USES_JWT_AUDIENCE` carrying scope
`mail:domain-uses`, or the shared `DOMAIN_USES_TOKEN` for local stacks):

```http
POST   /internal/domain-uses            {use_id, tenant_id, organization_id, hostname, purpose}  → 201|200 {records}
GET    /internal/domain-uses/{use_id}   → {use_id, tenant_id, organization_id, …, state, sending: ready|pending|failed|disabled, records}
DELETE /internal/domain-uses/{use_id}   → 204 (idempotent)
POST   /v1/domain-events                Visca-Signature-signed contract events → cache invalidation
```

Products (`Authorization: Bearer <token>` from `PRODUCT_SERVICE_TOKENS`, which
also fixes which product is calling):

```http
POST /v1/system-mail/send
Idempotency-Key: <optional, 1-128 visible ASCII>
{ "tenant_id": "default", "organization_id": "org_…", "template": "<see below>",
  "to": "person@example.com", "variables": {…}, "sender_name"?: "Acme", "sender_hostname"?: "send.acme.com",
  "reply_to"?: "inviter@example.com" }
→ 202 { "message_id": "…", "sender": { "address": "noreply@send.acme.com", "name": "Acme", "kind": "custom", "hostname": "send.acme.com" } }
→ 409 organization_sending_paused | 422 link_not_allowed | brand_name_not_allowed | owner_incomplete | idempotency_key_reused | 429 rate_limited

POST /v1/organization-mailboxes/ensure  {tenant_id, organization_id, mailbox_id, display_name, aliases[]}
POST /v1/organization-mailboxes/retire  {tenant_id, organization_id, mailbox_id}
POST /v1/organization-mailboxes/destroy {tenant_id, organization_id, mailbox_id}
POST /v1/organization-mailboxes/send    {tenant_id, organization_id, mailbox_id, from, to, cc, bcc, subject, text|html, messageId, …}
```

Organization mailboxes are bound to the product that created them; the full
contract, errors and destroy semantics are in `ORGANIZATION-MAILBOXES.md`.
Outside mail from organization mailboxes (approval, caps, kill switches,
bounce and complaint pauses, unscreened inbound) and the checklist of records
the platform agents domain needs for it are there too.

Templates and their variables (`templates.ts`; all URL variables https):

| Template | Variables |
|---|---|
| `sign_in_code` | `code`, `expires_in_minutes` |
| `invitation` | `inviter_name`, `organization_name`, `accept_url`, `reminder?` (subject "Reminder: "), `invitee_note?` |
| `email_verification` / `password_reset` | `verify_url` / `reset_url` |
| `agent_invitation` | `inviter_name`, `organization_name`, `accept_url`, `sdk_guide_url` |
| `colleague_joined` | `colleague_name`, `organization_name`, `signup_url` |
| `referral_invitation` | `inviter_name`, `signup_url` |
| `conversation_invitation` | `inviter_name`, `conversation_name?` (absent: direct message), `message_preview?` (multi-line), `open_url` |
| `call_invitation` | `inviter_name`, `call_title`, `join_url` |
| `calendar_reminder` | `event_title`, `starts` |
| `notification_digest` | `count`, `items[≤20] {actor_name, summary, url}`, `more_count`, `unsubscribe_url` (also sent as `List-Unsubscribe`) |
| `account_merge_code` | `code`, `requester_email` |
| `agent_setup_link` / `continue_on_desktop` | `setup_url` / `continue_url` |

`Idempotency-Key`: the first answer for (product, key) is given again for 24
hours and concurrent repeats wait for it; another body with the same key is
`422`; a failed send frees the key. It is kept in the gateway process, so a
retry that reaches another replica can still send twice.

`tenant_id` and `organization_id` come together or not at all: system mail
without either uses the platform sender; half an owner is 422 `owner_incomplete`.
A `GET /hostnames` answer counts as active only when its `tenant_id`,
`organization_id` and purpose all match; an answer without `tenant_id` never
matches. SES tenants are named `<SES_TENANT_PREFIX><40 hex of sha256(tenant, organization)>`
and tagged `visca:tenant` / `visca:organization`, so reputation, suppression and
pausing are per pair. Service tokens (domain service and products) are always
issued by the `default` Identity tenant.

Organization mailboxes are the product-neutral form of Cast's agent mailboxes:
permanent address `mbx-<mailbox>@org-<organization>-<tenant>.<OPENAGENT_MAIL_DOMAIN>`
(both ids must be lowercase letters and digits so the label maps one-to-one;
otherwise 422 `invalid_owner`),
aliases only on that platform domain or on an `agents.<domain>` the organization
owns here and the domain service resolves as active. Unlike the Cast path, it
never creates a customer domain. An external send from a customer agent domain
is admitted only for the owning organization's tenant, once that domain is
active and verified by SES; every other external-mail rule is unchanged.

## Configuration

| Variable | Default | |
|---|---|---|
| `DOMAIN_USES_JWT_ISSUER`, `DOMAIN_USES_JWT_AUDIENCE` (+ `_JWKS_URL` default `<issuer>/jwks`, `_SCOPE` default `mail:domain-uses`, `_CLIENT_ID` to pin the caller) | unset | domain service tokens (ES256/ES384/RS256) |
| `DOMAIN_USES_TOKEN` | unset | shared bearer alternative; with neither set the records provider answers 503 |
| `DOMAIN_EVENTS_WEBHOOK_SECRET` | unset (503) | contract event signing secret(s), comma-separated; any one verifies, so a rotation adds the new secret here first |
| `PRODUCT_SERVICE_TOKENS` | empty (503) | `town=<token> cast=<token>`, each ≥ 32 chars |
| `MAILBOX_STATE_REDIS_URL` | unset (per process) | Valkey for organization-mailbox send idempotency and hourly limits, shared by replicas |
| `MAILBOX_STATE_KEY_PREFIX` | `mail-gateway:` | key prefix in that Valkey |
| `ORGANIZATION_MAILBOX_SENDS_PER_HOUR` | `20` | hourly send limit of a mailbox without its own |
| `ORGANIZATION_MAILBOX_MAX_SENDS_PER_HOUR` | `100` | highest hourly send limit a product may set |
| `ORGANIZATION_MAILBOX_RECIPIENTS_PER_HOUR` | `200` | recipients one mailbox may reach per hour |
| `ORGANIZATION_MAILBOX_MAX_RECIPIENTS` | `20` | recipients per message |
| `ORGANIZATION_MAILBOX_RECIPIENT_SCOPES` | every product `organization` | `<product>=organization\|server`: whose mailboxes on this server a product's mailboxes may mail |
| `SYSTEM_MAIL_PROVIDER` | `disabled` | `ses` needs `SES_REGION`, `SES_ACCOUNT_ID`, `SES_CONFIGURATION_SET` |
| `SES_TENANT_PREFIX` | `visca-org-` | SES tenant per organization |
| `SYSTEM_MAIL_PLATFORM_FROM` | `noreply@send.visca.ai` | fallback sender; must be under `PLATFORM_DOMAINS`; its display name is always the product's |
| `SYSTEM_MAIL_LINK_HOSTS` | `town=town.visca.ai,town-gateway.visca.ai cast=cast.latticeruntime.com` | exact link hosts per product; Stage: `town=town.stage.visca.ai,town-gateway.stage.visca.ai cast=workspace.stage.latticeruntime.com` |
| `SYSTEM_MAIL_BRAND_WORDS` | `visca` | words callers may not use in names or text |
| `SYSTEM_MAIL_BRAND_NAME_OWNERS` | empty | `<tenant_id>:<organization_id>` pairs (Visca's own organizations) allowed to use them |
| `SYSTEM_MAIL_LIMIT_PER_ORGANIZATION` / `_PER_PRODUCT_WITHOUT_ORGANIZATION` / `_PER_RECIPIENT` | `500` / `2000` / `20` | per hour, per replica |
| `SYSTEM_MAIL_LOCAL_PART` | `noreply` | customer sender local part |
| `MAIL_DKIM_SELECTOR_PREFIX` / `MAIL_FROM_LABEL` | `visca` / `bounce` | |
| `MAIL_DMARC_REPORT_ADDRESS` | unset | adds `rua=mailto:` |
| `PLATFORM_DOMAINS` | `visca.ai` (+ `OPENAGENT_MAIL_DOMAIN`) | never customer domains |
| `DOMAIN_SERVICE_URL`, `DOMAIN_SERVICE_TOKEN_URL`, `DOMAIN_SERVICE_CLIENT_ID`, `DOMAIN_SERVICE_CLIENT_SECRET`, `DOMAIN_SERVICE_RESOURCE` | unset | `GET /hostnames/{h}` with scope `domains:resolve`; unset means no customer domain is ever active |

Agreed values with the domain service: `DOMAIN_USES_JWT_AUDIENCE` =
`https://mail.visca.ai/internal` (Stage `https://mail.stage.visca.ai/internal`),
equal to its `DOMAINS_MAIL_RESOURCE`; scope `mail:domain-uses`. `DOMAIN_SERVICE_URL`
= `http://domains.lrai-domains.svc:8080/v1` with `DOMAIN_SERVICE_RESOURCE` =
`https://api.visca.ai` on Release; on Stage `http://domains.lrai-domains-stage.svc:8080/v1`
with `https://api.stage.visca.ai` (Stage accepts only Stage-resource tokens). Its webhook endpoint for mail is
`{mail}/v1/domain-events`, purposes `agent_mail` and `system_mail`, secret
`DOMAIN_EVENTS_WEBHOOK_SECRET`. The domain service's Domain Connect templates carry
this exact TXT/MX record set.

AWS credentials come from the SDK's default chain (for the Azure cluster: web
identity federation, `AWS_ROLE_ARN` + `AWS_WEB_IDENTITY_TOKEN_FILE`). SES must
be in the project's selected Region.

## Product call sites (not changed here)

- Town: `crates/notification/src/outbound/email.rs` (`EmailAdapter`, fixed
  `env::SENDER_ADDRESS`, wired in `services/notification_service/src/main.rs`),
  `crates/ses_client/src/send_email.rs`, and the authentication service's
  `api/email/generate_email_link.rs`, `api/mobile_welcome_email.rs`,
  `api/merge/create_merge_request.rs`. Sign-in links and invites move to
  `POST /v1/system-mail/send` with the team's linked organization id.
- Cast: `EmailingDomainService.getWorkspaceSenderAddress` and its callers
  `reset-password.service.ts`, `workspace-invitation.service.ts` (and the
  unwired `email-verification.service.ts`); the manual Cloudflare/SES drivers
  in `emailing-domain/drivers` retire. Cast's custom agent domains
  (`/v1/cast/mail-domains/ensure`) move to organization uses; existing
  `agents.<domain>` objects in Cast workspace tenants block an organization use
  of the same hostname until migrated.
