import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({ connectError: undefined as unknown, logout: 0 }));

vi.mock('imapflow', () => ({
  ImapFlow: class {
    on() { return this; }
    async connect() { if (state.connectError) throw state.connectError; }
    async logout() { state.logout++; }
    close() {}
  },
}));

import {
  buildImapQuery, clampLimit, formatAddress, formatAddressList, htmlToText, isValidAddress,
  validateOutgoing, mapError, mapSmtpError, verifyImap,
} from '../src/mail.js';
import { UserError } from '../src/types.js';

const creds = { appleId: 'me@example.com', appPassword: 'abcd-efgh-ijkl-mnop' };

describe('buildImapQuery', () => {
  it('maps fields', () => {
    const q = buildImapQuery({ from: 'a', to: 'b', subject: 's', text: 't', since: '2026-01-01', before: '2026-02-01', unseenOnly: true });
    expect(q).toMatchObject({ from: 'a', to: 'b', subject: 's', body: 't', seen: false });
    expect(q.since).toBeInstanceOf(Date);
    expect(q.before).toBeInstanceOf(Date);
  });
  it('empty query is empty', () => { expect(buildImapQuery({})).toEqual({}); });
  it('rejects bad date', () => { expect(() => buildImapQuery({ since: 'nope' })).toThrow(UserError); });
  it('clamps limit', () => {
    expect(clampLimit()).toBe(20);
    expect(clampLimit(500)).toBe(100);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(5.9)).toBe(5);
  });
});

describe('addresses', () => {
  it('formats', () => {
    expect(formatAddress({ name: 'Ann', address: 'a@b.co' })).toBe('Ann <a@b.co>');
    expect(formatAddress({ address: 'a@b.co' })).toBe('a@b.co');
    expect(formatAddress(undefined)).toBe('');
    expect(formatAddressList([{ address: 'a@b.co' }, {}])).toEqual(['a@b.co']);
  });
  it('validates', () => {
    expect(isValidAddress('a@b.co')).toBe(true);
    expect(isValidAddress('a b@c.co')).toBe(false);
    expect(isValidAddress('a@b')).toBe(false);
    expect(isValidAddress('a@b.co\r\nBcc: x@y.zz')).toBe(false);
  });
  it('validateOutgoing blocks header injection and empty recipients', () => {
    const ok = { to: ['a@b.co'], subject: 'hi', text: 'x' };
    expect(() => validateOutgoing(ok)).not.toThrow();
    expect(() => validateOutgoing({ ...ok, subject: 'hi\r\nBcc: x@y.zz' })).toThrow(UserError);
    expect(() => validateOutgoing({ ...ok, to: ['a@b.co\nBcc: x@y.zz'] })).toThrow(UserError);
    expect(() => validateOutgoing({ ...ok, cc: ['bad'] })).toThrow(UserError);
    expect(() => validateOutgoing({ ...ok, to: [] })).toThrow(UserError);
  });
});

describe('htmlToText', () => {
  it('strips tags, script, style and decodes entities', () => {
    const t = htmlToText('<style>p{}</style><p>Hi&nbsp;&amp; bye &lt;3 &#65;&#x42;</p><script>evil()</script><br>next');
    expect(t).toBe('Hi & bye <3 AB\n\nnext');
  });
});

describe('error mapping', () => {
  beforeEach(() => { state.connectError = undefined; state.logout = 0; });

  it('auth failure -> UserError without password', async () => {
    state.connectError = Object.assign(new Error(`Invalid login ${creds.appPassword}`), { authenticationFailed: true, responseText: creds.appPassword });
    const err = await verifyImap(creds).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toContain('app-specific password');
    expect(err.message).not.toContain(creds.appPassword);
    expect(state.logout).toBe(1);
  });
  it('network error -> short UserError', async () => {
    state.connectError = Object.assign(new Error('x'), { code: 'ENOTFOUND' });
    const err = await verifyImap(creds).catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe('Could not reach iCloud Mail.');
  });
  it('success resolves', async () => { await expect(verifyImap(creds)).resolves.toBeUndefined(); });
  it('scrubs password from responseText', () => {
    const e = mapError({ responseText: `bad ${creds.appPassword}` }, creds);
    expect(e.message).not.toContain(creds.appPassword);
  });
  it('smtp 553 -> ICLOUD_SEND_FROM hint', () => {
    expect(mapSmtpError({ responseCode: 553 }, creds).message).toContain('ICLOUD_SEND_FROM');
    expect(mapSmtpError({ code: 'EAUTH' }, creds).message).toContain('app-specific');
  });
});
