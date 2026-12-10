import { describe, expect, it } from 'vitest';

import { dmarcAligned, organizationMarked, receivedUnauthenticatedBy, senderMark, senderMarkKey } from './sender-verification.js';

const host = 'mail.visca.test';

describe('the first Received header', () => {
  it('accepts only this server, in an unauthenticated SMTP session', () => {
    const received = (clauses: string) => ` from mx.example (mx.example [192.0.2.1])\r\n\t${clauses};\r\n\tThu, 3 Dec 2026 10:00:00 +0000`;
    for (const protocol of ['SMTP', 'ESMTP', 'ESMTPS', 'esmtps']) {
      expect(receivedUnauthenticatedBy(received(`by ${host} (Stalwart SMTP) with ${protocol} id 1`), host), protocol).toBe(true);
    }
    for (const clauses of [
      `by ${host} (Stalwart SMTP) with ESMTPA id 1`,
      `by ${host} (Stalwart SMTP) with ESMTPSA id 1`,
      `by ${host} (Stalwart SMTP) with LMTPA id 1`,
      `by ${host} (Stalwart SMTP) with UTF8SMTPSA id 1`,
      `by ${host} (Stalwart SMTP) id 1`,
      'by mx.forger.example with ESMTP id 1',
    ]) {
      expect(receivedUnauthenticatedBy(received(clauses), host), clauses).toBe(false);
    }
  });

  it('reads a HELO name as a value, never as a keyword', () => {
    expect(receivedUnauthenticatedBy(` from with (x [192.0.2.1]) by ${host} with ESMTPSA id 1; date`, host)).toBe(false);
    expect(receivedUnauthenticatedBy(` from by (x [192.0.2.1]) by ${host} with ESMTPSA id 1; date`, host)).toBe(false);
  });
});

describe('dmarc_aligned', () => {
  const received = { name: 'Received', value: ` from mx.example by ${host} with ESMTPS id 1; date` };
  const results = (value: string) => ({ name: 'Authentication-Results', value: ` ${value}` });

  it('needs the server\'s unauthenticated Received and its own pass, both first', () => {
    const pass = results(`${host}; dmarc=pass header.from=person.example`);
    expect(dmarcAligned([pass, received], host, 'person.example')).toBe(true);
    expect(dmarcAligned([pass], host, 'person.example')).toBe(false);
    expect(dmarcAligned([received], host, 'person.example')).toBe(false);
    expect(dmarcAligned([results(`${host}; dmarc=fail header.from=person.example`), received, pass], host, 'person.example')).toBe(false);
    expect(dmarcAligned([pass, { name: 'Received', value: ` from c by ${host} with ESMTPSA id 1; date` }, received], host, 'person.example')).toBe(false);
  });
});

describe('the organization sender mark', () => {
  const key = senderMarkKey('a-long-test-password');
  const owner = { tenantId: 'default', organizationId: 'orgacme' };
  const header = (value: string) => [{ name: 'X-Visca-Sender', value: ` ${value}` }];

  it('verifies for its own Message-ID and organization only', () => {
    const mark = senderMark(key, owner, 'ada', '<m1@example>');
    expect(organizationMarked(key, header(mark), ['m1@example'], owner)).toBe(true);
    expect(organizationMarked(key, header(mark), ['m2@example'], owner)).toBe(false);
    expect(organizationMarked(key, header(mark), ['m1@example'], { ...owner, organizationId: 'orgother' })).toBe(false);
    expect(organizationMarked(senderMarkKey('another-password'), header(mark), ['m1@example'], owner)).toBe(false);
    expect(organizationMarked(key, header(mark.replace('m=ada', 'm=bob')), ['m1@example'], owner)).toBe(false);
    expect(organizationMarked(key, [], ['m1@example'], owner)).toBe(false);
    expect(organizationMarked(key, header(mark), null, owner)).toBe(false);
  });
});
