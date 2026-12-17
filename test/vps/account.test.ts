import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVpsAccount } from '../../src/vps/account.js';
import { createVpsStore } from '../../src/vps/store.js';
import { spawnSidecar } from '../../src/vps/sidecar.js';
import { UserError } from '../../src/types.js';
import type { VpsAccount, VpsCredentials, VpsEnv, VpsStore } from '../../src/vps/types.js';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fakeSidecar.mjs');
const CREDS: VpsCredentials = { appleId: 'jane@icloud.com', password: 'pw-secret-1' };
const key = Buffer.alloc(32, 3);

let tmp: string;
let logFile: string;
let clock: number;
let spawned: number;
let store: VpsStore;
const accounts: VpsAccount[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'vps-acc-'));
  logFile = join(tmp, 'calls.jsonl');
  clock = Date.parse('2026-02-01T00:00:00Z');
  spawned = 0;
  store = createVpsStore(join(tmp, 'data'), key);
});
afterEach(async () => { vi.useRealTimers(); await Promise.all(accounts.splice(0).map((a) => a.close())); rmSync(tmp, { recursive: true, force: true }); });

const envOf = (o: Partial<VpsEnv> = {}): VpsEnv => ({ dataDir: join(tmp, 'data'), dataKey: key, publicUrl: 'https://icloud.example.com', host: '0.0.0.0', port: 3000, readOnly: false, toolsets: [], allowSend: true, allowFilesWrite: false, python: process.execPath, keepaliveHours: 0, ...o });

function make(scenario: object = {}, o: { env?: Partial<VpsEnv>; python?: string; logLines?: string[] } = {}) {
  const account = createVpsAccount({
    store, env: envOf(o.env), now: () => clock, log: (l) => o.logLines?.push(l),
    spawn: () => {
      spawned += 1;
      return spawnSidecar({ python: o.python ?? process.execPath, args: o.python ? ['x'] : [FAKE], sidecarDir: tmp, env: { FAKE_SIDECAR: JSON.stringify(scenario), FAKE_SIDECAR_LOG: logFile, FAKE_SIDECAR_CRASH_MARKER: join(tmp, 'crashed') } });
    },
  });
  accounts.push(account);
  return account;
}
const calls = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: Record<string, any> }) : []);
const count = (method: string) => calls().filter((c) => c.method === method).length;
const appleCalls = () => calls().filter((c) => c.method !== 'init' && c.method !== 'ping').length;
const rejection = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as Error);

describe('status and calls', () => {
  it('not set up: answers from what it knows, never starts the sidecar, and says where to go', async () => {
    const a = make();
    const s = await a.status({ refresh: true });
    expect(s).toMatchObject({ state: 'not_set_up', authUrl: 'https://icloud.example.com/auth', mailCalendarContacts: false });
    expect(s.appleId).toBeUndefined();
    const e = await rejection(a.call('notes.list', {}));
    expect(e).toBeInstanceOf(UserError);
    expect(e!.message).toContain('https://icloud.example.com/auth');
    expect(spawned).toBe(0);
  });

  it('picks up an account stored later by another process (setup run while the server is up)', async () => {
    const a = make();
    expect((await a.status()).state).toBe('not_set_up');
    expect(await rejection(a.call('notes.list', {}))).toBeInstanceOf(UserError);
    await createVpsStore(join(tmp, 'data'), key).saveCredentials(CREDS); // the setup command, in its own process
    expect((await a.status()).state).not.toBe('not_set_up');
    expect((await a.call('notes.list', {})).notes).toHaveLength(1);
    expect((await a.status()).state).toBe('ok');
  });

  it('a sidecar message that only says "the /auth page" still gets the full link', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ errors: { 'photos.search': { kind: 'needs_login', message: 'The iCloud session expired. Sign in again on the /auth page.' } } });
    const e = await rejection(a.call('photos.search', {}));
    expect(e!.message).toContain('https://icloud.example.com/auth');
  });

  it('starts the sidecar on demand with the credentials and the last session', async () => {
    await store.saveCredentials(CREDS);
    await store.saveSession({ files: { 'a.cookiejar': 'QQ==' } });
    const a = make();
    expect(spawned).toBe(0);
    const r = await a.call('notes.list', {});
    expect(r.notes).toHaveLength(1);
    await a.call('notes.list', {});
    expect(spawned).toBe(1);
    const init = calls().find((c) => c.method === 'init')!;
    expect(init.params).toMatchObject({ apple_id: 'jane@icloud.com', session: { files: { 'a.cookiejar': 'QQ==' } } });
  });

  it('stores every session.changed encrypted', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ sessionOn: { 'notes.list': { files: { 'x.session': 'Wg==' } } } });
    await a.call('notes.list', {});
    expect(await store.loadSession()).toEqual({ files: { 'x.session': 'Wg==' } });
    expect(readFileSync(join(tmp, 'data', 'session.enc')).includes('Wg==')).toBe(false);
  });

  it('status is cached; refresh asks Apple at most once a minute', async () => {
    await store.saveCredentials({ ...CREDS, appPassword: 'abcd-efgh-ijkl-mnop' });
    const a = make();
    const s0 = await a.status();
    expect(s0.state).toBe('needs_login'); // nothing known yet
    expect(count('auth.status')).toBe(0);
    expect(spawned).toBe(0);
    const s1 = await a.status({ refresh: true });
    expect(s1).toMatchObject({ state: 'ok', appleId: 'j***@icloud.com', mailCalendarContacts: true, trusted: true });
    expect(s1.authUrl).toBeUndefined();
    await a.status({ refresh: true });
    await a.status({ refresh: true });
    expect(count('auth.status')).toBe(1);
    clock += 61_000;
    await a.status({ refresh: true });
    expect(count('auth.status')).toBe(2);
    await a.status();
    expect(count('auth.status')).toBe(2);
  });

  it('the cached state survives a restart of the server', async () => {
    await store.saveCredentials(CREDS);
    const a = make();
    await a.call('notes.list', {});
    await a.close();
    const b = make();
    expect(await b.status()).toMatchObject({ state: 'ok' });
  });

  it('masks the Apple ID and never leaks the password', async () => {
    await store.saveCredentials({ ...CREDS, appleId: 'x@me.com' });
    const a = make();
    const s = await a.status();
    expect(s.appleId).toBe('x***@me.com');
    expect(JSON.stringify(s)).not.toContain('pw-secret-1');
  });

  it('estimates the expiry at trustedAt + 60 days', async () => {
    await store.saveCredentials(CREDS);
    await store.saveMeta({ trustedAt: '2026-01-01T00:00:00.000Z', lastState: 'ok' });
    const a = make();
    const s = await a.status();
    expect(s.trustedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(s.estimatedExpiry).toBe('2026-03-02T00:00:00.000Z');
    expect(s.daysLeft).toBe(29);
    clock = Date.parse('2026-04-01T00:00:00Z');
    expect((await a.status()).daysLeft).toBe(0);
  });

  it('protocolCreds returns the app-specific password only when stored', async () => {
    await store.saveCredentials(CREDS);
    const a = make();
    expect(await a.protocolCreds()).toBeNull();
    await store.saveCredentials({ ...CREDS, appPassword: 'abcd-efgh-ijkl-mnop' });
    const b = make();
    expect(await b.protocolCreds()).toEqual({ appleId: 'jane@icloud.com', appPassword: 'abcd-efgh-ijkl-mnop' });
  });
});

describe('when a person has to act', () => {
  it('stops at the first needs_login and makes no further call to Apple: no reconnect loop', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ state: 'needs_login' });
    const e1 = await rejection(a.call('photos.search', {}));
    expect(e1).toBeInstanceOf(UserError);
    expect(e1!.message).toContain('https://icloud.example.com/auth');
    expect(appleCalls()).toBe(1);
    for (let i = 0; i < 10; i++) {
      clock += 10_000;
      const e = await rejection(a.call('photos.search', {}));
      expect(e).toBeInstanceOf(UserError);
      expect(e!.message).toContain('/auth');
    }
    expect(appleCalls()).toBe(1);
    expect(count('auth.login')).toBe(0);
    expect(count('auth.request_code')).toBe(0);
    const s = await a.status();
    expect(s).toMatchObject({ state: 'needs_login', authUrl: 'https://icloud.example.com/auth' });
    expect((await store.loadMeta()).lastState).toBe('needs_login');
  });

  it('re-checks with auth.status at most every 5 minutes, and resumes when the session is back', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ state: 'needs_2fa' });
    await rejection(a.call('notes.list', {}));
    expect(count('auth.status')).toBe(0);
    clock += 4 * 60_000;
    await rejection(a.call('notes.list', {}));
    expect(count('auth.status')).toBe(0);
    clock += 61_000; // 5 min 1 s since the first block, but the recheck clock started at the first call after the block
    await rejection(a.call('notes.list', {}));
    expect(count('auth.status')).toBe(1);
    await rejection(a.call('notes.list', {}));
    await rejection(a.call('notes.list', {}));
    expect(count('auth.status')).toBe(1);
    expect(count('notes.list')).toBe(1);
  });

  it('a 421 expiry in the middle of use becomes needs_login in the meta and the status', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ expireAfterCalls: 1 });
    await a.call('notes.list', {});
    const e = await rejection(a.call('notes.list', {}));
    expect(e!.message).toMatch(/session has ended/);
    expect(e!.message).toContain('/auth');
    expect((await store.loadMeta()).lastState).toBe('needs_login');
    expect((await a.status()).authUrl).toBe('https://icloud.example.com/auth');
    const e2 = await rejection(a.call('notes.list', {}));
    expect(e2).toBeInstanceOf(UserError);
    expect(count('notes.list')).toBe(2);
  });

  it('without a public url the message still points at /auth', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ state: 'locked' }, { env: { publicUrl: undefined } });
    const e = await rejection(a.call('notes.list', {}));
    expect(e!.message).toMatch(/\/auth page/);
    expect((await a.status()).authUrl).toBeUndefined();
  });

  it('ADP approval is reported with the link but does not block later calls', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ state: 'adp_approval_required' });
    const e = await rejection(a.call('photos.search', {}));
    expect(e!.message).toMatch(/Advanced Data Protection/);
    expect(e!.message).toContain('/auth');
    await rejection(a.call('photos.search', {}));
    expect(count('photos.search')).toBe(2);
    expect(await a.status()).toMatchObject({ state: 'adp_approval_required', authUrl: 'https://icloud.example.com/auth' });
  });

  it('apple_unavailable (503) does not block and says how long to wait', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ unavailable: true });
    const e = await rejection(a.call('notes.list', {}));
    expect(e).toBeInstanceOf(UserError);
    expect(e!.message).toMatch(/not answering/);
    expect(e!.message).toMatch(/30 seconds/);
    expect(e!.message).not.toContain('/auth');
    await rejection(a.call('notes.list', {}));
    expect(count('notes.list')).toBe(2);
    const s = await a.status();
    expect(s.state).toBe('apple_unavailable');
    expect(s.authUrl).toBeUndefined();
  });

  it('other sidecar errors reach the model as UserError with the sidecar message', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ errors: { 'notes.read': { kind: 'not_found', message: 'Note not found.' } } });
    const e = await rejection(a.call('notes.read', { id: 'zz' }));
    expect(e).toBeInstanceOf(UserError);
    expect(e!.message).toBe('Note not found.');
    expect((await a.status({ refresh: true })).state).toBe('ok');
  });
});

describe('signing in', () => {
  it('login, wrong code, right code: the trust date is kept and calls work', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ state: 'needs_login', trustedAt: '2026-02-01T00:00:00.000Z' });
    const l = await a.login();
    expect(l).toMatchObject({ state: 'needs_2fa', delivery: 'trusted_device' });
    expect(await a.status()).toMatchObject({ state: 'needs_2fa', authUrl: 'https://icloud.example.com/auth' });
    expect(await a.requestCode({ sms: true })).toMatchObject({ delivery: 'sms' });
    const bad = await rejection(a.verifyCode('000000'));
    expect(bad).toBeInstanceOf(UserError);
    expect(bad!.message).toMatch(/refused that code/);
    expect((bad as { kind?: string }).kind).toBe('bad_code'); // what the /auth page and setup switch on
    const okRes = await a.verifyCode('123456');
    expect(okRes.state).toBe('ok');
    const s = await a.status();
    expect(s).toMatchObject({ state: 'ok', trustedAt: '2026-02-01T00:00:00.000Z', estimatedExpiry: '2026-04-02T00:00:00.000Z', daysLeft: 60 });
    expect((await store.loadMeta()).trustedAt).toBe('2026-02-01T00:00:00.000Z');
    expect((await a.call('notes.list', {})).notes).toHaveLength(1);
    expect(JSON.stringify(calls().filter((c) => c.method === 'auth.verify_code'))).not.toContain('123456');
  });

  it('login failures come back as a status the page can show', async () => {
    await store.saveCredentials(CREDS);
    expect(await make({ state: 'bad_password' }).login()).toMatchObject({ state: 'bad_password' });
    expect(await make({ unavailable: true }).login()).toMatchObject({ state: 'apple_unavailable', retryAfter: 30 });
  });

  it('setCredentials stores them, forgets the session of another Apple ID and logs in', async () => {
    await store.saveCredentials(CREDS);
    await store.saveSession({ files: { old: 'AA==' } });
    await store.saveMeta({ trustedAt: '2025-01-01T00:00:00.000Z' });
    const a = make({ state: 'needs_login' });
    const r = await a.setCredentials({ appleId: 'other@icloud.com', password: 'p2', appPassword: 'abcd-efgh-ijkl-mnop' });
    expect(r.state).toBe('needs_2fa');
    expect(await store.loadCredentials()).toMatchObject({ appleId: 'other@icloud.com' });
    expect(await store.loadSession()).toEqual({ files: {} });
    expect((await store.loadMeta()).trustedAt).toBeUndefined();
    expect(calls().find((c) => c.method === 'init')!.params.session).toEqual({ files: {} });
  });

  it('setCredentials with the same Apple ID keeps the trusted session', async () => {
    await store.saveCredentials(CREDS);
    await store.saveSession({ files: { keep: 'AA==' } });
    const a = make({ state: 'ok' });
    await a.setCredentials({ ...CREDS, appPassword: 'abcd-efgh-ijkl-mnop' });
    expect(calls().find((c) => c.method === 'init')!.params.session).toEqual({ files: { keep: 'AA==' } });
    expect(a.hasAppPassword()).toBe(true);
  });

  it('logout wipes the account files but keeps the server secrets, and the account is not set up any more', async () => {
    await store.saveCredentials(CREDS);
    await store.saveSession({ files: { a: 'AA==' } });
    await store.saveMeta({ trustedAt: '2026-01-01T00:00:00Z' });
    const secrets = await store.loadServerSecrets();
    const a = make();
    await a.call('notes.list', {});
    await a.logout();
    expect(await store.loadCredentials()).toBeNull();
    expect(await store.loadSession()).toBeNull();
    expect(await store.loadMeta()).toEqual({});
    const kept = await store.loadServerSecrets();
    expect(kept.secret.equals(secrets.secret)).toBe(true);
    expect(kept.pairingCode).toBe(secrets.pairingCode);
    expect((await a.status()).state).toBe('not_set_up');
    expect(count('auth.logout')).toBe(1);
  });
});

describe('crashes and restarts', () => {
  it('restarts after a crash, with a wait, and hands the session back', async () => {
    await store.saveCredentials(CREDS);
    await store.saveSession({ files: { s: 'AA==' } });
    const a = make({ crashOn: 'notes.list' });
    const e1 = await rejection(a.call('notes.list', {}));
    expect(e1).toBeInstanceOf(UserError);
    expect(e1!.message).toMatch(/restarts by itself/);
    expect(spawned).toBe(1);
    const e2 = await rejection(a.call('notes.list', {}));
    expect(e2!.message).toMatch(/Try again in 1 seconds/);
    expect(spawned).toBe(1);
    clock += 1000;
    expect((await a.call('notes.list', {})).notes).toHaveLength(1);
    expect(spawned).toBe(2);
    expect(calls().filter((c) => c.method === 'init')).toHaveLength(2);
  });

  it('the wait grows from 1 s to 60 s while it keeps failing, and resets after a success', async () => {
    await store.saveCredentials(CREDS);
    const a = make({}, { python: join(tmp, 'missing-python') });
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const first = await rejection(a.call('notes.list', {}));
      expect(first).toBeInstanceOf(UserError);
      const wait = await rejection(a.call('notes.list', {}));
      waits.push(Number(/in (\d+) seconds/.exec(wait!.message)?.[1]));
      clock += waits.at(-1)! * 1000;
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
    expect(spawned).toBe(9);
  });

  it('a 2FA challenge lost in a restart becomes needs_login', async () => {
    await store.saveCredentials(CREDS);
    const a = make({ state: 'needs_login', crashOn: 'auth.request_code' });
    expect((await a.login()).state).toBe('needs_2fa');
    await rejection(a.requestCode());
    await vi.waitFor(async () => { expect((await a.status()).state).toBe('needs_login'); });
    expect((await a.status()).message).toMatch(/interrupted/);
  });
});

describe('keepalive', () => {
  it('checks the session every keepaliveHours with an unref timer, and stops on close', async () => {
    await store.saveCredentials(CREDS);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const a = make({}, { env: { keepaliveHours: 2 } });
    expect(count('auth.status')).toBe(0);
    clock += 2 * 3_600_000;
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    await vi.waitFor(() => { expect(count('auth.status')).toBe(1); });
    clock += 2 * 3_600_000;
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    await vi.waitFor(() => { expect(count('auth.status')).toBe(2); });
    await a.close();
    await vi.advanceTimersByTimeAsync(10 * 3_600_000);
    expect(count('auth.status')).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keepalive on a session that needs a person does not log in', async () => {
    await store.saveCredentials(CREDS);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    make({ state: 'needs_login' }, { env: { keepaliveHours: 1 } });
    clock += 3_600_000;
    await vi.advanceTimersByTimeAsync(3_600_000);
    await vi.waitFor(() => { expect(count('auth.status')).toBe(1); });
    expect(count('auth.login')).toBe(0);
    expect(count('auth.request_code')).toBe(0);
  });

  it('is off with keepaliveHours 0', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    make({}, { env: { keepaliveHours: 0 } });
    expect(vi.getTimerCount()).toBe(0);
  });
});
