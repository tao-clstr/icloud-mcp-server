import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { authRouter, SETUP_COMMAND } from '../../src/vps/authPage.js';
import type { AuthState, AuthStatus } from '../../src/vps/protocol.js';
import type { AccountStatus, VpsAccount } from '../../src/vps/types.js';

const SECRET = Buffer.alloc(32, 7);
const PAIR = 'ABCD-2345';

interface Fake {
  account: VpsAccount;
  state: AuthState;
  statusCalls: { refresh?: boolean }[];
  login: ReturnType<typeof vi.fn>;
  requestCode: ReturnType<typeof vi.fn>;
  verifyCode: ReturnType<typeof vi.fn>;
}
function fakeAccount(initial: AuthState, extra: Partial<AccountStatus> = {}): Fake {
  const f = { state: initial } as Fake;
  f.statusCalls = [];
  f.login = vi.fn(async (): Promise<AuthStatus> => ({ state: 'needs_2fa' }));
  f.requestCode = vi.fn(async (): Promise<AuthStatus> => { f.state = 'needs_2fa'; return { state: 'needs_2fa', delivery: 'trusted_device', deliveryNotice: 'A code was sent to your trusted devices.' }; });
  f.verifyCode = vi.fn(async (): Promise<AuthStatus> => { f.state = 'ok'; return { state: 'ok', trusted: true }; });
  f.account = {
    status: async (o) => { f.statusCalls.push({ refresh: o?.refresh }); return { state: f.state, appleId: 'j***@icloud.com', trustedAt: '2026-11-01T10:00:00Z', estimatedExpiry: '2026-12-31T10:00:00Z', daysLeft: 14, message: 'm', mailCalendarContacts: true, ...extra }; },
    setCredentials: vi.fn(), login: f.login, requestCode: f.requestCode, verifyCode: f.verifyCode,
    logout: vi.fn(), call: vi.fn(), protocolCreds: vi.fn(), close: vi.fn(),
  } as unknown as VpsAccount;
  return f;
}

let server: Server; let base: string; let logs: string[]; let clock: number;
async function start(f: Fake, publicUrl = 'https://icloud.example.com') {
  logs = [];
  const app = express();
  app.set('trust proxy', 1);
  app.use('/auth', authRouter({ account: f.account, pairingCode: PAIR, secret: SECRET, publicUrl, log: (l) => logs.push(l), now: () => clock }));
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
beforeEach(() => { clock = Date.now(); });
afterEach(async () => { await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }); });

interface Res { status: number; text: string; headers: Headers; cookies: string[] }
async function http(path: string, o: { method?: string; form?: Record<string, string>; cookie?: string; ip?: string } = {}): Promise<Res> {
  const r = await fetch(base + path, {
    method: o.method ?? (o.form ? 'POST' : 'GET'), redirect: 'manual',
    headers: { ...(o.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...(o.cookie ? { Cookie: o.cookie } : {}), ...(o.ip ? { 'X-Forwarded-For': o.ip } : {}) },
    ...(o.form ? { body: new URLSearchParams(o.form).toString() } : {}),
  });
  return { status: r.status, text: await r.text(), headers: r.headers, cookies: r.headers.getSetCookie() };
}
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
const cookieOf = (r: Res) => r.cookies[0]!.split(';')[0]!;

async function login(): Promise<{ cookie: string; page: Res }> {
  const g = await http('/auth');
  const p = await http('/auth', { form: { csrf: csrfOf(g.text), pairing_code: PAIR } });
  expect(p.status).toBe(303);
  const cookie = cookieOf(p);
  return { cookie, page: await http('/auth', { cookie }) };
}
const post = async (cookie: string, page: Res, path: string, form: Record<string, string> = {}) =>
  http(path, { cookie, form: { csrf: csrfOf(page.text), ...form } });

describe('/auth is never open', () => {
  it('shows only the pairing-code form without a session, and never calls Apple', async () => {
    const f = fakeAccount('ok'); await start(f);
    const r = await http('/auth');
    expect(r.status).toBe(200);
    expect(r.text).toContain('Pairing code');
    expect(r.text).not.toContain('Apple ID');
    expect(f.statusCalls).toHaveLength(0);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(r.headers.get('content-security-policy')).not.toMatch(/script-src/);
    expect(r.text).not.toMatch(/<script/i);
  });

  it('every action refuses a request without a cookie', async () => {
    const f = fakeAccount('needs_login'); await start(f);
    const csrf = csrfOf((await http('/auth')).text);
    for (const p of ['/auth/send-code', '/auth/send-sms', '/auth/verify', '/auth/logout']) {
      const r = await http(p, { form: { csrf, code: '123456' } });
      expect(r.status).toBe(401);
      expect(r.text).toContain('Pairing code');
    }
    expect(f.login).not.toHaveBeenCalled();
    expect(f.requestCode).not.toHaveBeenCalled();
    expect(f.verifyCode).not.toHaveBeenCalled();
  });

  it('a wrong code is refused with no cookie; a missing CSRF token is refused', async () => {
    const f = fakeAccount('ok'); await start(f);
    const csrf = csrfOf((await http('/auth')).text);
    const bad = await http('/auth', { form: { csrf, pairing_code: 'WRONG-CODE' } });
    expect(bad.status).toBe(401);
    expect(bad.cookies).toEqual([]);
    const noCsrf = await http('/auth', { form: { pairing_code: PAIR } });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.cookies).toEqual([]);
    expect(f.statusCalls).toHaveLength(0);
  });

  it('a forged, tampered or expired cookie shows the login form', async () => {
    const f = fakeAccount('ok'); await start(f);
    const { cookie } = await login();
    const forged = cookie.slice(0, -4) + 'AAAA';
    expect((await http('/auth', { cookie: forged })).text).toContain('Pairing code');
    expect((await http('/auth', { cookie: 'icloud_mcp_auth=v1.garbage' })).text).toContain('Pairing code');
    clock += 16 * 60_000;
    expect((await http('/auth', { cookie })).text).toContain('Pairing code');
  });

  it('limits attempts: 5 per IP per 15 minutes, even the right code is then refused', async () => {
    const f = fakeAccount('ok'); await start(f);
    const csrf = csrfOf((await http('/auth')).text);
    for (let i = 0; i < 5; i++) expect((await http('/auth', { form: { csrf, pairing_code: 'NOPE-0000' }, ip: '203.0.113.9' })).status).toBe(401);
    const locked = await http('/auth', { form: { csrf, pairing_code: PAIR }, ip: '203.0.113.9' });
    expect(locked.status).toBe(429);
    expect(locked.cookies).toEqual([]);
    // another address is not blocked by the per-IP limit
    expect((await http('/auth', { form: { csrf, pairing_code: PAIR }, ip: '198.51.100.7' })).status).toBe(303);
    clock += 16 * 60_000;
    expect((await http('/auth', { form: { csrf: csrfOf((await http('/auth')).text), pairing_code: PAIR }, ip: '203.0.113.9' })).status).toBe(303);
  });

  it('limits attempts overall: 20 per hour across addresses', async () => {
    const f = fakeAccount('ok'); await start(f);
    const csrf = csrfOf((await http('/auth')).text);
    for (let i = 0; i < 20; i++) await http('/auth', { form: { csrf, pairing_code: 'NOPE-0000' }, ip: `10.0.${Math.floor(i / 4)}.${i}` });
    expect((await http('/auth', { form: { csrf, pairing_code: PAIR }, ip: '192.0.2.200' })).status).toBe(429);
  });
});

describe('session cookie', () => {
  it('is sealed, HttpOnly, SameSite=Strict, Path=/, 15 minutes, Secure with an https public URL', async () => {
    const f = fakeAccount('ok'); await start(f);
    const csrf = csrfOf((await http('/auth')).text);
    const r = await http('/auth', { form: { csrf, pairing_code: 'abcd 2345' } });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/auth');
    const c = r.cookies[0]!;
    expect(c).toMatch(/^__Host-icloud_mcp_auth=v1\./);
    for (const a of ['HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=900', 'Secure']) expect(c).toContain(a);
    expect(c).not.toContain('Domain');
  });

  it('is not Secure on a loopback http URL (tests only)', async () => {
    const f = fakeAccount('ok'); await start(f, 'http://127.0.0.1:3000');
    const csrf = csrfOf((await http('/auth')).text);
    const c = (await http('/auth', { form: { csrf, pairing_code: PAIR } })).cookies[0]!;
    expect(c).toMatch(/^icloud_mcp_auth=/);
    expect(c).not.toContain('Secure');
    expect(c).toContain('HttpOnly');
  });

  it('logout clears the cookie and the old cookie stops working', async () => {
    const f = fakeAccount('ok'); await start(f);
    const { cookie, page } = await login();
    const out = await post(cookie, page, '/auth/logout');
    expect(out.cookies[0]).toContain('Max-Age=0');
    expect(out.text).toContain('Pairing code');
    expect((await http('/auth', { cookie })).text).toContain('Pairing code');
  });
});

describe('CSRF', () => {
  it('refuses a POST without a token, with a token of the login form, or with a forged one', async () => {
    const f = fakeAccount('needs_login'); await start(f);
    const { cookie, page } = await login();
    const loginCsrf = csrfOf((await http('/auth')).text);
    for (const form of [{}, { csrf: loginCsrf }, { csrf: 'v1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }]) {
      const r = await http('/auth/send-code', { cookie, form });
      expect(r.status).toBe(403);
    }
    expect(f.login).not.toHaveBeenCalled();
    expect((await post(cookie, page, '/auth/send-code')).status).toBe(200);
    expect(f.login).toHaveBeenCalledTimes(1);
  });

  it('every POST form of every state carries a token', async () => {
    for (const s of ['ok', 'needs_login', 'needs_2fa', 'adp_approval_required', 'bad_password'] as AuthState[]) {
      const f = fakeAccount(s, { daysLeft: 3 }); await start(f);
      const { page } = await login();
      const forms = page.text.match(/<form [^>]*method="post"[^>]*>[^]*?<\/form>/g) ?? [];
      expect(forms.length).toBeGreaterThan(0);
      for (const form of forms) expect(form).toContain('name="csrf"');
      await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
    }
    await start(fakeAccount('ok')); // afterEach closes it
  });
});

describe('states', () => {
  const view = async (state: AuthState, extra: Partial<AccountStatus> = {}) => {
    const f = fakeAccount(state, extra); await start(f);
    const { page } = await login();
    expect(f.statusCalls.at(-1)).toEqual({ refresh: true });
    return { f, html: page.text };
  };

  it('ok: masked Apple ID, trusted since, estimated expiry, days left; no action', async () => {
    const { html } = await view('ok');
    for (const t of ['Signed in', 'j***@icloud.com', '2026-11-01', '2026-12-31', '14']) expect(html).toContain(t);
    expect(html).not.toContain('name="code"');
    expect(html).not.toContain('Send a code');
  });
  it('ok with a week left offers an early renewal', async () => {
    const { html } = await view('ok', { daysLeft: 5 });
    expect(html).toContain('Send a code to my iPhone');
  });
  it('needs_login: send a code button and the SMS link', async () => {
    const { html } = await view('needs_login');
    expect(html).toContain('Send a code to my iPhone');
    expect(html).toContain('Send it by SMS instead');
    expect(html).not.toContain('name="code"');
  });
  it('needs_2fa: the 6-digit field, a new code and SMS', async () => {
    const { html } = await view('needs_2fa');
    expect(html).toContain('name="code"');
    expect(html).toContain('autocomplete="one-time-code"');
    expect(html).toContain('Send it by SMS instead');
  });
  it('adp_approval_required: the Settings path and a retry', async () => {
    const { html } = await view('adp_approval_required');
    expect(html).toContain('Access iCloud Data on the Web');
    expect(html).toContain('Settings');
    expect(html).toContain('iCloud');
    expect(html).toMatch(/Approve the request/);
  });
  it.each(['bad_password', 'not_set_up'] as AuthState[])('%s: the exact console command', async (s) => {
    const { html } = await view(s);
    expect(html).toContain(SETUP_COMMAND);
    expect(SETUP_COMMAND).toBe('docker compose exec -it icloud-mcp node dist/index.js setup --mode vps');
    expect(html).not.toContain('name="code"');
  });
  it('apple_unavailable: try again later', async () => {
    const { html } = await view('apple_unavailable');
    expect(html).toMatch(/try again in a few minutes/i);
  });
  it('locked: points at iforgot.apple.com', async () => {
    const { html } = await view('locked');
    expect(html).toContain('iforgot.apple.com');
  });
  it('a failing status read is a generic 502, not a stack trace', async () => {
    const f = fakeAccount('ok'); await start(f);
    const { cookie } = await login();
    f.account.status = async () => { throw new Error('secret detail /data/x'); };
    const r = await http('/auth', { cookie });
    expect(r.status).toBe(502);
    expect(r.text).not.toContain('secret detail');
  });
});

describe('actions', () => {
  it('send-code: login then requestCode, then the code field with the delivery notice', async () => {
    const f = fakeAccount('needs_login'); await start(f);
    const { cookie, page } = await login();
    const r = await post(cookie, page, '/auth/send-code');
    expect(f.login).toHaveBeenCalledTimes(1);
    expect(f.requestCode).toHaveBeenCalledWith(undefined);
    expect(r.text).toContain('A code was sent to your trusted devices.');
    expect(r.text).toContain('name="code"');
  });
  it('send-code when Apple needs no code: signed in', async () => {
    const f = fakeAccount('needs_login'); await start(f);
    f.login.mockResolvedValue({ state: 'ok', trusted: true });
    const { cookie, page } = await login();
    const r = await post(cookie, page, '/auth/send-code');
    expect(f.requestCode).not.toHaveBeenCalled();
    expect(r.text).toContain('Done');
  });
  it('send-code with a challenge already open does not log in again', async () => {
    const f = fakeAccount('needs_2fa'); await start(f);
    const { cookie, page } = await login();
    await post(cookie, page, '/auth/send-code');
    expect(f.login).not.toHaveBeenCalled();
    expect(f.requestCode).toHaveBeenCalledTimes(1);
  });
  it('send-sms asks for the SMS', async () => {
    const f = fakeAccount('needs_login'); await start(f);
    const { cookie, page } = await login();
    const r = await post(cookie, page, '/auth/send-sms');
    expect(f.requestCode).toHaveBeenCalledWith({ sms: true });
    expect(r.status).toBe(200);
  });
  it('adp state after login is shown with its instructions', async () => {
    const f = fakeAccount('needs_login'); await start(f);
    f.login.mockResolvedValue({ state: 'adp_approval_required' });
    const { cookie, page } = await login();
    const r = await post(cookie, page, '/auth/send-code');
    expect(r.text).toContain('Access iCloud Data on the Web');
    expect(f.requestCode).not.toHaveBeenCalled();
  });
  it('verify calls verifyCode with the 6 digits (spaces and dashes removed) and shows success', async () => {
    const f = fakeAccount('needs_2fa'); await start(f);
    const { cookie, page } = await login();
    const r = await post(cookie, page, '/auth/verify', { code: '123 456' });
    expect(f.verifyCode).toHaveBeenCalledWith('123456');
    expect(r.text).toContain('Done');
    expect(r.text).toContain('2026-12-31');
  });
  it('verify refuses a malformed code without calling Apple', async () => {
    const f = fakeAccount('needs_2fa'); await start(f);
    const { cookie, page } = await login();
    for (const code of ['12345', '1234567', 'abcdef', '']) {
      const r = await post(cookie, page, '/auth/verify', { code });
      expect(r.text).toContain('The code has 6 digits.');
    }
    expect(f.verifyCode).not.toHaveBeenCalled();
  });
  it('a refused code (thrown bad_code) keeps the code field and says so', async () => {
    const f = fakeAccount('needs_2fa'); await start(f);
    f.verifyCode.mockRejectedValue(Object.assign(new Error('Apple refused the code.'), { kind: 'bad_code' }));
    const { cookie, page } = await login();
    const r = await post(cookie, page, '/auth/verify', { code: '000000' });
    expect(r.status).toBe(200);
    expect(r.text).toContain('That code was not accepted');
    expect(r.text).toContain('name="code"');
  });
  it('a refused code (returned needs_2fa) is shown with its message', async () => {
    const f = fakeAccount('needs_2fa'); await start(f);
    f.verifyCode.mockResolvedValue({ state: 'needs_2fa', message: 'Wrong code, try again.' });
    const { cookie, page } = await login();
    const r = await post(cookie, page, '/auth/verify', { code: '000000' });
    expect(r.text).toContain('Wrong code, try again.');
  });
  it('an unexpected exception shows a generic message, not its text', async () => {
    const f = fakeAccount('needs_login'); await start(f);
    f.login.mockRejectedValue(new Error('boom /data/credentials.enc password=hunter2'));
    const { cookie, page } = await login();
    const r = await post(cookie, page, '/auth/send-code');
    expect(r.text).toContain('Something went wrong');
    expect(r.text).not.toContain('hunter2');
    expect(logs.join('\n')).not.toContain('hunter2');
  });
  it('limits the calls to Apple (12 per 15 minutes)', async () => {
    const f = fakeAccount('needs_2fa'); await start(f);
    const { cookie, page } = await login();
    let last = 200;
    for (let i = 0; i < 14; i++) last = (await post(cookie, page, '/auth/send-sms')).status;
    expect(last).toBe(429);
    expect(f.requestCode.mock.calls.length).toBe(12);
  });
});

describe('logs', () => {
  it('never hold the pairing code, the 2FA code, the cookie or a token', async () => {
    const f = fakeAccount('needs_login'); await start(f);
    const g = await http('/auth');
    await http('/auth', { form: { csrf: csrfOf(g.text), pairing_code: 'WRONG-CODE' } });
    const p = await http('/auth', { form: { csrf: csrfOf(g.text), pairing_code: PAIR } });
    const cookie = cookieOf(p);
    const page = await http('/auth', { cookie });
    await post(cookie, page, '/auth/send-code');
    await post(cookie, page, '/auth/verify', { code: '654321' });
    await post(cookie, page, '/auth/logout');
    const all = logs.join('\n');
    expect(all.length).toBeGreaterThan(0);
    for (const s of [PAIR, 'WRONG-CODE', '654321', cookie.split('=')[1]!, csrfOf(page.text), 'ABCD2345']) expect(all).not.toContain(s);
  });
});
