import { dkimTxtValue } from './dkim.js';
import type { MailPurpose } from './hostnames.js';

export type DnsRecord = {
  type: 'MX' | 'TXT';
  name: string;
  value: string;
  priority?: number;
};

export type RecordSettings = {
  /** Inbound mail host for agent mailboxes. */
  mailHost: string;
  /** Label of the bounce (envelope sender) host under each mail hostname. */
  mailFromLabel: string;
  /** SPF mechanism of the sending provider, e.g. `include:amazonses.com`. */
  spfInclude: string;
  /** MX host that takes bounces for the sending provider. */
  feedbackMxHost: string;
  /** Optional aggregate-report address for DMARC (`rua=mailto:`). */
  dmarcReportAddress?: string;
  /**
   * No sending provider is configured, so an agent mail host only receives:
   * it publishes MX, an SPF that allows no sender and a rejecting DMARC. The
   * DKIM key is kept (it is published once sending is configured).
   */
  receiveOnly?: boolean;
};

/**
 * Every record one mail use needs, all under the use's own hostname so the
 * customer's apex and its MX are never touched.
 *
 * - DKIM: our key, selector `<sel>._domainkey.<host>`, `d=<host>` aligned.
 * - Envelope sender `bounce.<host>`: provider feedback MX and SPF, so SPF
 *   aligns with the From domain under relaxed alignment.
 * - SPF on the host itself for the provider only, `-all`.
 * - DMARC on the host itself: strict DKIM, relaxed SPF. System mail is only
 *   ever sent by us, so it rejects; agent mail quarantines while customers
 *   learn the new address.
 * - MX only for agent mail, which receives. System mail has no inbox.
 *
 * Receive-only agent mail (no sending provider configured) publishes only MX,
 * `v=spf1 -all` and `p=reject`: nobody may send as the host until a provider
 * is configured, and then the full set above is returned.
 */
export function mailUseRecords(input: {
  hostname: string;
  purpose: MailPurpose;
  selector: string;
  publicKeyBase64: string;
  settings: RecordSettings;
}): DnsRecord[] {
  const { hostname, purpose, settings } = input;
  if (purpose === 'agent_mail' && settings.receiveOnly) {
    const dmarc = ['v=DMARC1', 'p=reject', ...(settings.dmarcReportAddress ? [`rua=mailto:${settings.dmarcReportAddress}`] : [])];
    return [
      { type: 'MX', name: hostname, value: settings.mailHost, priority: 10 },
      { type: 'TXT', name: hostname, value: 'v=spf1 -all' },
      { type: 'TXT', name: `_dmarc.${hostname}`, value: dmarc.join('; ') },
    ];
  }
  const bounceHost = `${settings.mailFromLabel}.${hostname}`;
  const spf = `v=spf1 ${settings.spfInclude} -all`;
  const dmarcPolicy = purpose === 'system_mail' ? 'reject' : 'quarantine';
  const dmarc = [
    'v=DMARC1',
    `p=${dmarcPolicy}`,
    'adkim=s',
    'aspf=r',
    ...(settings.dmarcReportAddress ? [`rua=mailto:${settings.dmarcReportAddress}`] : []),
  ].join('; ');
  const records: DnsRecord[] = [];
  if (purpose === 'agent_mail') {
    records.push({ type: 'MX', name: hostname, value: settings.mailHost, priority: 10 });
  }
  records.push(
    { type: 'TXT', name: hostname, value: spf },
    { type: 'TXT', name: `${input.selector}._domainkey.${hostname}`, value: dkimTxtValue(input.publicKeyBase64) },
    { type: 'TXT', name: `_dmarc.${hostname}`, value: dmarc },
    { type: 'MX', name: bounceHost, value: settings.feedbackMxHost, priority: 10 },
    { type: 'TXT', name: bounceHost, value: spf },
  );
  return records;
}
