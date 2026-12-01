import { z } from 'zod';

/**
 * System email templates, owned by the mail service.
 *
 * Products name a template and pass its variables; they never send free-form
 * content as a customer's domain or as the platform. Every text variable is
 * short, plain and link-free, so a caller (or a customer whose names a product
 * passes through) cannot turn a template into arbitrary content: no markup, no
 * control or direction-changing characters, nothing a mail client would turn
 * into a link. Links come only from URL variables, which the sender checks
 * against its allow-list.
 */

export type Product = 'town' | 'cast' | 'mail';
export const PRODUCTS: readonly Product[] = ['town', 'cast', 'mail'];

/** The display name every platform-sender mail of a product carries. */
export const PRODUCT_DISPLAY_NAMES: Readonly<Record<Product, string>> = {
  town: 'Town',
  cast: 'Cast',
  mail: 'Visca',
};

// Characters a URL variable may never hold, because they would end an
// `href`, a header value or a `<…>` list entry, or be read differently by
// a parser: whitespace, controls, quotes, angle brackets, backslash.
const URL_UNSAFE = /[\s\u0000-\u001f\u007f-\u009f<>"'`\\{}|^]/u;

/**
 * An https URL without credentials. The value used everywhere (link check,
 * `href`, text, headers) is the parsed URL's `href`, never the raw input.
 */
const httpsUrl = z.string().max(2048)
  .refine((value) => !URL_UNSAFE.test(value), 'must not contain whitespace, quotes, brackets or backslashes')
  .transform((value, context) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      context.addIssue({ code: 'custom', message: 'must be an https URL' });
      return z.NEVER;
    }
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) {
      context.addIssue({ code: 'custom', message: 'must be an https URL without credentials' });
      return z.NEVER;
    }
    return url.href;
  });

// C0/C1 controls, zero-width characters and bidirectional overrides/isolates.
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/u;
// Markup a mail client or a product could interpret.
const MARKUP = /[<>]/u;
// Anything a mail client would link: a scheme, `www.`, an address, or a
// dotted name ending in a letters-only label (`acme.com`, `login.acme.co`).
// Checked token by token, without nested quantifiers.
const SCHEME_OR_ADDRESS = /:\/\/|@/u;
const LETTERS_LABEL = /^\p{L}{2,63}$/u;

/** Folds fullwidth and look-alike dots, slashes, colons and at signs to ASCII. */
function foldLookalikes(value: string): string {
  return value.normalize('NFKC').replace(/[\u3002\uff0e\uff61\u2024]/gu, '.').replace(/[\u2215\u2044]/gu, '/');
}

export function looksLikeLink(input: string): boolean {
  const value = foldLookalikes(input);
  if (SCHEME_OR_ADDRESS.test(value)) return true;
  for (const raw of value.toLowerCase().split(/[^\p{L}\p{N}.-]+/u)) {
    // `evil.example.` is still a domain name.
    let token = raw;
    while (token.endsWith('.')) token = token.slice(0, -1);
    if (token.startsWith('www.')) return true;
    const labels = token.split('.');
    if (labels.length < 2) continue;
    const last = labels[labels.length - 1] ?? '';
    const before = labels.slice(0, -1);
    if (LETTERS_LABEL.test(last) && before.length > 0 && before.every((label) => label.length > 0)) return true;
  }
  return false;
}

/** Short plain text: one line, no markup, nothing link-like. */
export function plainText(max: number, options: { multiLine?: boolean } = {}) {
  return z.string().trim().min(1).max(max)
    .refine((value) => options.multiLine || !/[\r\n]/u.test(value), 'must be one line')
    .refine((value) => !INVISIBLE.test(value), 'contains control or invisible characters')
    .refine((value) => !MARKUP.test(value), 'must not contain markup')
    .refine((value) => !looksLikeLink(value), 'must not contain links, addresses or domain names');
}

// What turns a name into a working link or address: a scheme, `www.`, `@`,
// path or query characters, or a long run without spaces.
const LINK_PARTS = /:\/\/|\bwww\.|[@/\\?#%=]/iu;
const LONGEST_WORD = 32;

/**
 * A name (person, team, organization, title): plain one-line text where a
 * dotted word such as `Acme.io` or `Studio 2.0` is fine, but nothing that
 * makes a working link or address. Free-text variables use `plainText`.
 * Rendered HTML also breaks dotted words so clients do not link them.
 */
export function nameText(max: number) {
  return z.string().trim().min(1).max(max)
    .refine((value) => !/[\r\n]/u.test(value), 'must be one line')
    .refine((value) => !INVISIBLE.test(value), 'contains control or invisible characters')
    .refine((value) => !MARKUP.test(value), 'must not contain markup')
    .refine((value) => !LINK_PARTS.test(foldLookalikes(value)), 'must not contain a link or an address')
    .refine((value) => !/visca/iu.test(foldLookalikes(value)), 'must not name the platform')
    .refine((value) => value.split(/\s+/u).every((word) => word.length <= LONGEST_WORD), 'contains a word that is too long');
}

export const emailAddress = z.string().trim().toLowerCase().max(254).refine(
  (value) => /^[^\s@<>(),;:"\\[\]]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(value),
  'invalid email address',
);

const personName = nameText(64);
const organizationName = nameText(64);
const title = nameText(128);
const code = z.string().regex(/^[A-Za-z0-9-]{4,16}$/u);

export const templateVariables = {
  sign_in_code: z.object({
    code,
    expires_in_minutes: z.number().int().min(1).max(1440),
  }).strict(),
  invitation: z.object({
    inviter_name: personName,
    organization_name: organizationName,
    accept_url: httpsUrl,
    reminder: z.boolean().optional(),
    invitee_note: plainText(160).optional(),
  }).strict(),
  email_verification: z.object({ verify_url: httpsUrl }).strict(),
  password_reset: z.object({ reset_url: httpsUrl }).strict(),
  agent_invitation: z.object({
    inviter_name: personName,
    organization_name: organizationName,
    accept_url: httpsUrl,
    sdk_guide_url: httpsUrl,
  }).strict(),
  colleague_joined: z.object({
    colleague_name: personName,
    organization_name: organizationName,
    signup_url: httpsUrl,
  }).strict(),
  referral_invitation: z.object({
    inviter_name: personName,
    signup_url: httpsUrl,
  }).strict(),
  conversation_invitation: z.object({
    inviter_name: personName,
    conversation_name: title.optional(),
    message_preview: plainText(500, { multiLine: true }).optional(),
    open_url: httpsUrl,
  }).strict(),
  call_invitation: z.object({
    inviter_name: personName,
    call_title: title,
    join_url: httpsUrl,
  }).strict(),
  calendar_reminder: z.object({
    event_title: title,
    starts: plainText(64),
  }).strict(),
  notification_digest: z.object({
    count: z.number().int().min(1).max(10_000),
    items: z.array(z.object({
      actor_name: personName,
      summary: plainText(200),
      url: httpsUrl,
    }).strict()).min(1).max(20),
    more_count: z.number().int().min(0).max(10_000),
    unsubscribe_url: httpsUrl,
  }).strict(),
  account_merge_code: z.object({
    code,
    requester_email: emailAddress,
  }).strict(),
  agent_setup_link: z.object({ setup_url: httpsUrl }).strict(),
  continue_on_desktop: z.object({ continue_url: httpsUrl }).strict(),
} as const;

export type TemplateName = keyof typeof templateVariables;
export const TEMPLATE_NAMES = Object.keys(templateVariables) as TemplateName[];

export type RenderedEmail = {
  subject: string;
  text: string;
  html: string;
  links: string[];
  headers: Record<string, string>;
};

export function renderTemplate(template: TemplateName, product: Product, variables: unknown): RenderedEmail {
  const productName = PRODUCT_DISPLAY_NAMES[product];
  const ignore = 'If you weren\'t expecting this, you can ignore this email.';
  switch (template) {
    case 'sign_in_code': {
      const value = templateVariables.sign_in_code.parse(variables);
      return compose({
        subject: `Your ${productName} sign-in code: ${value.code}`,
        paragraphs: [
          `Use this code to sign in to ${productName}:`,
          { code: value.code },
          `It expires in ${value.expires_in_minutes} minutes. If you didn't try to sign in, you can ignore this email.`,
        ],
      });
    }
    case 'invitation': {
      const value = templateVariables.invitation.parse(variables);
      return compose({
        subject: `${value.reminder ? 'Reminder: ' : ''}${value.inviter_name} invited you to ${value.organization_name} on ${productName}`,
        paragraphs: [
          `${value.inviter_name} invited you to join ${value.organization_name} on ${productName}.`,
          ...(value.invitee_note ? [value.invitee_note] : []),
          { link: value.accept_url, label: 'Accept invitation' },
          'If you weren\'t expecting this invitation, you can ignore this email.',
        ],
      });
    }
    case 'email_verification': {
      const value = templateVariables.email_verification.parse(variables);
      return compose({
        subject: `Confirm your email for ${productName}`,
        paragraphs: [
          `Confirm this email address to finish setting up ${productName}.`,
          { link: value.verify_url, label: 'Confirm email' },
          'If you didn\'t ask for this, you can ignore this email.',
        ],
      });
    }
    case 'password_reset': {
      const value = templateVariables.password_reset.parse(variables);
      return compose({
        subject: `Reset your ${productName} password`,
        paragraphs: [
          `Someone asked to reset the password for your ${productName} account.`,
          { link: value.reset_url, label: 'Reset password' },
          'If it wasn\'t you, ignore this email and your password stays the same.',
        ],
      });
    }
    case 'agent_invitation': {
      const value = templateVariables.agent_invitation.parse(variables);
      return compose({
        subject: `${value.inviter_name} invited your agent to ${value.organization_name} on ${productName}`,
        paragraphs: [
          `${value.inviter_name} invited an agent account to join ${value.organization_name} on ${productName}.`,
          { link: value.accept_url, label: 'Accept invitation' },
          { link: value.sdk_guide_url, label: 'Agent setup guide' },
          ignore,
        ],
      });
    }
    case 'colleague_joined': {
      const value = templateVariables.colleague_joined.parse(variables);
      return compose({
        subject: `${value.colleague_name} set up ${value.organization_name} on ${productName}`,
        paragraphs: [
          `${value.colleague_name} created a team for ${value.organization_name} on ${productName}. You can join it.`,
          { link: value.signup_url, label: 'Join your team' },
          ignore,
        ],
      });
    }
    case 'referral_invitation': {
      const value = templateVariables.referral_invitation.parse(variables);
      return compose({
        subject: `${value.inviter_name} invited you to ${productName}`,
        paragraphs: [
          `${value.inviter_name} invited you to try ${productName}.`,
          { link: value.signup_url, label: 'Sign up' },
          ignore,
        ],
      });
    }
    case 'conversation_invitation': {
      const value = templateVariables.conversation_invitation.parse(variables);
      const where = value.conversation_name ? `${value.conversation_name}` : 'a direct message';
      return compose({
        subject: `${value.inviter_name} invited you to ${where} on ${productName}`,
        paragraphs: [
          `${value.inviter_name} invited you to ${where} on ${productName}.`,
          ...(value.message_preview ? [{ quote: value.message_preview }] : []),
          { link: value.open_url, label: 'Open conversation' },
          ignore,
        ],
      });
    }
    case 'call_invitation': {
      const value = templateVariables.call_invitation.parse(variables);
      return compose({
        subject: `${value.inviter_name} invited you to a call: ${value.call_title}`,
        paragraphs: [
          `${value.inviter_name} invited you to join the call ${value.call_title} on ${productName}.`,
          { link: value.join_url, label: 'Join call' },
          ignore,
        ],
      });
    }
    case 'calendar_reminder': {
      const value = templateVariables.calendar_reminder.parse(variables);
      return compose({
        subject: `${value.event_title}: ${value.starts}`,
        paragraphs: [`${value.event_title}`, `${value.starts}.`],
      });
    }
    case 'notification_digest': {
      const value = templateVariables.notification_digest.parse(variables);
      return compose({
        subject: `${value.count} new ${value.count === 1 ? 'notification' : 'notifications'} on ${productName}`,
        paragraphs: [
          `You have ${value.count} new ${value.count === 1 ? 'notification' : 'notifications'} on ${productName}.`,
          ...value.items.flatMap((item): Paragraph[] => [
            `${item.actor_name}: ${item.summary}`,
            { link: item.url, label: 'Open' },
          ]),
          ...(value.more_count > 0 ? [`And ${value.more_count} more.`] : []),
          { link: value.unsubscribe_url, label: 'Unsubscribe from these emails' },
        ],
        headers: { 'List-Unsubscribe': `<${value.unsubscribe_url}>` },
      });
    }
    case 'account_merge_code': {
      const value = templateVariables.account_merge_code.parse(variables);
      return compose({
        subject: `Confirm merging your ${productName} accounts`,
        paragraphs: [
          `${value.requester_email} asked to merge their ${productName} account with this one. Use this code to confirm:`,
          { code: value.code },
          'If you didn\'t ask for this, don\'t share the code and ignore this email.',
        ],
      });
    }
    case 'agent_setup_link': {
      const value = templateVariables.agent_setup_link.parse(variables);
      return compose({
        subject: `Finish setting up your ${productName} agent account`,
        paragraphs: [
          `Use this link to finish setting up your agent account on ${productName}.`,
          { link: value.setup_url, label: 'Set up agent account' },
          ignore,
        ],
      });
    }
    case 'continue_on_desktop': {
      const value = templateVariables.continue_on_desktop.parse(variables);
      return compose({
        subject: `Continue setting up ${productName} on your computer`,
        paragraphs: [
          `Open this link on your computer to continue setting up ${productName}.`,
          { link: value.continue_url, label: `Continue on desktop` },
          ignore,
        ],
      });
    }
  }
}

type Paragraph = string | { code: string } | { quote: string } | { link: string; label: string };

function compose(input: { subject: string; paragraphs: Paragraph[]; headers?: Record<string, string> }): RenderedEmail {
  const links: string[] = [];
  const text = input.paragraphs.map((paragraph) => {
    if (typeof paragraph === 'string') return paragraph;
    if ('code' in paragraph) return paragraph.code;
    if ('quote' in paragraph) return paragraph.quote.split(/\r?\n/u).map((line) => `> ${line}`).join('\n');
    links.push(paragraph.link);
    return `${paragraph.label}: ${paragraph.link}`;
  }).join('\n\n');
  const body = input.paragraphs.map((paragraph) => {
    if (typeof paragraph === 'string') return `<p style="margin:0 0 16px">${unlinkable(escapeHtml(paragraph))}</p>`;
    if ('code' in paragraph) {
      return `<p style="margin:0 0 16px;font-size:24px;font-weight:600;letter-spacing:2px">${escapeHtml(paragraph.code)}</p>`;
    }
    if ('quote' in paragraph) {
      return '<blockquote style="margin:0 0 16px;padding-left:12px;border-left:3px solid #ddd;color:#555">'
        + `${escapeHtml(paragraph.quote).replace(/\r?\n/gu, '<br>')}</blockquote>`;
    }
    return `<p style="margin:0 0 16px"><a href="${escapeHtml(paragraph.link)}">${escapeHtml(paragraph.label)}</a></p>`;
  }).join('');
  const html = '<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;'
    + `font-size:15px;line-height:1.5;color:#1a1a1a">${body}</body></html>`;
  return { subject: input.subject, text: `${text}\n`, html, links, headers: input.headers ?? {} };
}

/** A zero-width space after each dot between letters or digits keeps mail clients from linking `Acme.io`. */
function unlinkable(html: string): string {
  return html.replace(/([\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, '$1.&#8203;');
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}
