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
| `ensure` | `display_name`, `aliases[]` | `201` created / `200` existing `{accountId, address, aliases, created, tenantId}` |
| `retire` | | `200 {address, retired}`: keeps the mail, turns aliases off, refuses new mail. `ensure` brings it back. |
| `destroy` | | `200 {address, destroyed}` (below) |
| `send` | `from`, `to`, `cc`, `bcc`, `subject`, `text` and/or `html`, `messageId`, `inReplyTo?`, `references[]`, `attachments[]` | `202 {accountId, emailId, submissionId, messageId, externalRecipientCount}` |

## Destroy

`destroy` deletes the mail server account and all its mail, then writes a
tombstone: an empty account at the same permanent address with no aliases and
zero quotas, marked `state=destroyed`. So:

- the mail is gone (the mail server has no undelete in the build we run);
- the permanent address refuses mail and is never reused: `ensure` of the
  same id answers `409 mailbox_destroyed`;
- aliases are freed and another mailbox may take them;
- repeating `destroy` answers `destroyed: true` again;
- a mailbox that never existed answers `destroyed: false` when its
  organization has no mail domain yet, and is tombstoned otherwise.

## Errors

| Status | `error` | When |
|---|---|---|
| 400 | `invalid_request` | Body does not match the contract |
| 401 | `invalid_token` | No or unknown product token |
| 404 | `mailbox_not_found` | Missing, destroyed (except `ensure`/`destroy`), or another product's |
| 409 | `mailbox_owned_elsewhere` | `ensure` of an id another product holds |
| 409 | `mailbox_destroyed` | `ensure` of a destroyed mailbox |
| 409 | `alias_taken` | An alias is already another account's address |
| 409 | `alias_domain_not_active` | An alias domain is not an active agent domain of the organization |
| 422 | `invalid_owner` | `tenant_id`/`organization_id` cannot form a mail domain label |
| 422 | `sender_not_allowed` | `from` is not an enabled address of this mailbox |
| 403 | `external_*` | A recipient outside the mail server is refused (external delivery is off by default) |
| 503 | `service_not_configured` | No product tokens |
