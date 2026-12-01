import { z } from 'zod';

/**
 * System email templates, owned by the mail service.
 *
 * Products name a template and pass its variables; they never send free-form
 * content as a customer's domain. That keeps every customer domain's mail
 * predictable for receivers and limits what a compromised product can send.
 */

export type Product = 'town' | 'cast' | 'mail';
export const PRODUCTS: readonly Product[] = ['town', 'cast', 'mail'];

export const PRODUCT_DISPLAY_NAMES: Readonly<Record<Product, string>> = {
  town: 'Town',
  cast: 'Cast',
  mail: 'Visca',
};

const httpsUrl = z.string().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && Boolean(url.hostname);
  } catch {
    return false;
  }
}, 'must be an https URL');
const shortText = z.string().trim().min(1).max(128).refine((value) => !/[\r\n<>]/u.test(value), 'invalid text');

export const templateVariables = {
  sign_in_code: z.object({
    code: z.string().regex(/^[A-Za-z0-9-]{4,16}$/u),
    expires_in_minutes: z.number().int().min(1).max(1440),
  }).strict(),
  invitation: z.object({
    inviter_name: shortText,
    organization_name: shortText,
    accept_url: httpsUrl,
  }).strict(),
  email_verification: z.object({ verify_url: httpsUrl }).strict(),
  password_reset: z.object({ reset_url: httpsUrl }).strict(),
} as const;

export type TemplateName = keyof typeof templateVariables;
export const TEMPLATE_NAMES = Object.keys(templateVariables) as TemplateName[];

export type RenderedEmail = { subject: string; text: string; html: string; links: string[] };

export function renderTemplate(template: TemplateName, product: Product, variables: unknown): RenderedEmail {
  const productName = PRODUCT_DISPLAY_NAMES[product];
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
        subject: `${value.inviter_name} invited you to ${value.organization_name} on ${productName}`,
        paragraphs: [
          `${value.inviter_name} invited you to join ${value.organization_name} on ${productName}.`,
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
  }
}

type Paragraph = string | { code: string } | { link: string; label: string };

function compose(input: { subject: string; paragraphs: Paragraph[] }): RenderedEmail {
  const links: string[] = [];
  const text = input.paragraphs.map((paragraph) => {
    if (typeof paragraph === 'string') return paragraph;
    if ('code' in paragraph) return paragraph.code;
    links.push(paragraph.link);
    return `${paragraph.label}: ${paragraph.link}`;
  }).join('\n\n');
  const body = input.paragraphs.map((paragraph) => {
    if (typeof paragraph === 'string') return `<p style="margin:0 0 16px">${escapeHtml(paragraph)}</p>`;
    if ('code' in paragraph) {
      return `<p style="margin:0 0 16px;font-size:24px;font-weight:600;letter-spacing:2px">${escapeHtml(paragraph.code)}</p>`;
    }
    return `<p style="margin:0 0 16px"><a href="${escapeHtml(paragraph.link)}">${escapeHtml(paragraph.label)}</a></p>`;
  }).join('');
  const html = '<!doctype html><html><body style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;'
    + `font-size:15px;line-height:1.5;color:#1a1a1a">${body}</body></html>`;
  return { subject: input.subject, text: `${text}\n`, html, links };
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}
