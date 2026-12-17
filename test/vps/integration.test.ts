/* End to end: the Node core of the VPS mode against the REAL Python sidecar, with the in-process fake Apple installed by
 * `sidecar/tests/fake_apple/launcher.py` (SRP, 2FA, session trust, Photos, Notes, Reminders, Drive). Nothing reaches Apple.
 * Skipped, with a message, when the sidecar's virtualenv is missing (`.venv-sidecar/bin/python`). */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createVpsAccount } from '../../src/vps/account.js';
import { createLinkSigner } from '../../src/vps/links.js';
import { createVpsBackend, createVpsServerBuilder } from '../../src/vps/server.js';
import { loadVpsDeps, startVpsServer, type VpsServer } from '../../src/vps/serveVps.js';
import { spawnSidecar, type SpawnedSidecar } from '../../src/vps/sidecar.js';
import { runVpsSetup } from '../../src/vps/setupVps.js';
import { createVpsStore } from '../../src/vps/store.js';
import type { VpsAccount, VpsEnv, VpsStore } from '../../src/vps/types.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PYTHON = join(REPO, '.venv-sidecar/bin/python');
const HAVE_PYTHON = existsSync(PYTHON);
if (!HAVE_PYTHON) console.warn(`[vps integration] SKIPPED: ${PYTHON} does not exist. Create it with: python3.11 -m venv .venv-sidecar && .venv-sidecar/bin/pip install -r sidecar/requirements.lock`);
const suite = HAVE_PYTHON ? describe : describe.skip;

const KEY_HEX = 'ab'.repeat(32);
const KEY = Buffer.from(KEY_HEX, 'hex');
const APPLE_ID = 'fake.user@icloud.com';
const PASSWORD = 'correct horse battery';
const CODE = '123456';
const T = 60_000;

/* ---------------- helpers ---------------- */
interface World {
  dir: string;
  store: VpsStore;
  env: VpsEnv;
  stateFile: string;
  /** Every sidecar started so far (the last one is the live one). */
  sidecars: SpawnedSidecar[];
  account(scenario?: object): VpsAccount;
  /** The fake Apple's own record of the calls it received, asked to the live sidecar. */
  fakeCalls(): Promise<{ calls: string[]; unhandled: string[] }>;
  fakeSet(state: Record<string, unknown>): Promise<void>;
}
const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c().catch(() => undefined))); });
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const envOf = (dir: string, o: Partial<VpsEnv> = {}): VpsEnv => ({ dataDir: join(dir, 'data'), dataKey: KEY, publicUrl: 'https://icloud.example.com', host: '127.0.0.1', port: 0, readOnly: false, toolsets: [], allowSend: true, allowFilesWrite: false, python: PYTHON, keepaliveHours: 0, ...o });

const spawnFake = (scenario: object, stateFile: string): SpawnedSidecar =>
  spawnSidecar({ python: PYTHON, args: ['-m', 'tests.fake_apple.launcher'], env: { FAKE_APPLE_SCENARIO: JSON.stringify(scenario), FAKE_APPLE_STATE_FILE: stateFile } });

function newWorld(o: { dir?: string; env?: Partial<VpsEnv> } = {}): World {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'vps-int-'));
  if (!o.dir) dirs.push(dir);
  const env = envOf(dir, o.env);
  const w: World = {
    dir, env, stateFile: join(dir, 'apple-state.json'), sidecars: [],
    store: createVpsStore(env.dataDir, KEY),
    account(scenario = {}) {
      const a = createVpsAccount({ store: w.store, env, spawn: () => { const sc = spawnFake(scenario, w.stateFile); w.sidecars.push(sc); return sc; } });
      closers.push(() => a.close());
      return a;
    },
    async fakeCalls() {
      const r = await w.sidecars.at(-1)!.call('fake.calls' as never, {} as never) as unknown as { calls: string[]; unhandled: string[] };
      return r;
    },
    async fakeSet(state) { await w.sidecars.at(-1)!.call('fake.set_state' as never, { state } as never); },
  };
  return w;
}
const srpCalls = async (w: World) => (await w.fakeCalls()).calls.filter((c) => /appleauth\/auth\/signin\/(init|complete)/.test(c)).length;
const rejection = async (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as Error);
const until = async (f: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('timeout waiting for a condition');
};
const creds = { appleId: APPLE_ID, password: PASSWORD };

/** JPEG header check: SOI, a start-of-frame with the pixel size, and an EOI at the end. */
function jpegSize(buf: Buffer): { width: number; height: number } {
  expect(buf.subarray(0, 3).toString('hex')).toBe('ffd8ff');
  expect(buf.subarray(buf.length - 2).toString('hex')).toBe('ffd9');
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i += 1; continue; }
    const marker = buf[i + 1]!;
    if (marker === 0xff) { i += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  throw new Error('no start-of-frame marker in the JPEG');
}

/* ---------------- the real entry point, no fake ---------------- */
suite('real sidecar: python -m icloud_mcp_sidecar', () => {
  it('answers ping, then init, and reports that nothing is set up (in process, no network)', async () => {
    const sc = spawnSidecar({ python: PYTHON });
    closers.push(() => sc.close());
    expect(await sc.call('ping' as never, {} as never)).toEqual({ ok: true });
    const init = await sc.call('init', { apple_id: APPLE_ID });
    expect(init.protocol).toBe(1);
    expect(init.pyicloud).toMatch(/^\d{4}\./);
    expect(init.python).toMatch(/^3\.1\d/);
    const status = await sc.call('auth.status', {});
    expect(status.state).toBe('not_set_up');
  }, T);
});

/* ---------------- sign-in, sessions ---------------- */
suite('real sidecar: sign-in and session', () => {
  it('full 2FA walk: needs_2fa, code request, wrong code, right code, encrypted session', async () => {
    const w = newWorld();
    const a = w.account();
    const first = await a.setCredentials(creds);
    expect(first.state).toBe('needs_2fa');

    const sent = await a.requestCode();
    expect(sent.state).toBe('needs_2fa');
    expect(sent.deliveryNotice).toMatch(/SMS|code/i);

    const wrong = await rejection(a.verifyCode('000000'));
    expect(wrong?.message).toMatch(/refused that code/i);
    expect((await a.status()).state).toBe('needs_2fa');

    const done = await a.verifyCode(CODE);
    expect(done.state).toBe('ok');
    const st = await a.status();
    expect(st.state).toBe('ok');
    expect(st.trustedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(st.daysLeft).toBeGreaterThan(55);
    expect(st.appleId).toBe('f***@icloud.com');

    // session.changed notifications are written right away, encrypted.
    await until(() => existsSync(join(w.env.dataDir, 'session.enc')));
    const snapshot = await w.store.loadSession();
    expect(Object.keys(snapshot!.files).length).toBeGreaterThan(0);
    // The decrypted session does hold the cookie (files are base64), which is why the file on disk must not show it.
    const plain = Object.values(snapshot!.files).map((b64) => Buffer.from(b64, 'base64').toString('latin1')).join('\n');
    expect(plain).toContain('X-APPLE-WEBAUTH');
    for (const name of ['session.enc', 'credentials.enc', 'meta.enc']) {
      const raw = readFileSync(join(w.env.dataDir, name));
      expect(raw.includes(PASSWORD), `${name} has the password`).toBe(false);
      expect(raw.includes('X-APPLE-WEBAUTH'), `${name} has a cookie name`).toBe(false);
      expect(raw.includes(APPLE_ID), `${name} has the Apple ID`).toBe(false);
    }
    expect(readFileSync(join(w.env.dataDir, 'session.enc')).subarray(0, 4).toString()).toBe('IMV1');
    expect((await a.call('photos.list_albums', {})).albums.length).toBeGreaterThan(0);
  }, T);

  it('restart: a new account on the same store resumes the session without a code or a login', async () => {
    const w = newWorld();
    const a = w.account();
    await a.setCredentials(creds);
    await a.requestCode();
    expect((await a.verifyCode(CODE)).state).toBe('ok');
    await until(() => existsSync(join(w.env.dataDir, 'session.enc')));
    await a.close();

    // Another process, another account object, a fresh store handle: only the data volume (and Apple's own state) carries over.
    const w2 = newWorld({ dir: w.dir });
    const b = w2.account();
    expect((await b.status({ refresh: true })).state).toBe('ok');
    const albums = await b.call('photos.list_albums', {});
    expect(albums.albums.length).toBeGreaterThan(0);
    const seen = (await w2.fakeCalls()).calls;
    expect(seen.filter((c) => /signin\/(init|complete)/.test(c))).toEqual([]);
    expect(seen.filter((c) => /sms|securitycode|trust/i.test(c))).toEqual([]);
    expect((await w2.fakeCalls()).unhandled).toEqual([]);
  }, T);

  it('expiry: Apple answers 421 to validate, so the state is needs_login with the /auth link and tool calls fail fast without any login', async () => {
    const w = newWorld({ env: { toolsets: ['all'] } });
    const a = w.account({ require_2fa: false });
    expect((await a.setCredentials(creds)).state).toBe('ok');
    await a.call('photos.list_albums', {});
    const before = await srpCalls(w);
    expect(before).toBeGreaterThan(0);

    await w.fakeSet({ validate_status: 421 });
    const st = await a.status({ refresh: true });
    expect(st.state).toBe('needs_login');
    expect(st.authUrl).toBe('https://icloud.example.com/auth');
    expect(st.message).toContain('/auth');

    const t0 = Date.now();
    for (const method of ['photos.list_albums', 'notes.list', 'drive.list'] as const) {
      const e = await rejection(a.call(method, {} as never));
      expect(e?.message).toContain('https://icloud.example.com/auth');
    }
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await srpCalls(w)).toBe(before); // no second SRP login
    expect((await w.fakeCalls()).unhandled).toEqual([]);
  }, T);

  it('503 on signin/init is apple_unavailable, not a bad password', async () => {
    const w = newWorld();
    const a = w.account({ signin_init_status: 503 });
    const r = await a.setCredentials(creds);
    expect(r.state).toBe('apple_unavailable');
    expect(r.retryAfter).toBe(300);
    expect((await a.status()).state).toBe('apple_unavailable');
  }, T);

  it('a wrong password and a locked account come back as states, not as crashes', async () => {
    const w = newWorld();
    const bad = await w.account().setCredentials({ appleId: APPLE_ID, password: 'nope-nope-nope' });
    expect(bad.state).toBe('bad_password');
    const w2 = newWorld();
    const locked = await w2.account({ account_locked: true }).setCredentials(creds);
    expect(locked.state).toBe('locked');
  }, T);

  it('ADP never approved: an ADP message, in bounded time, and the next call fails at once', async () => {
    const w = newWorld({ env: { toolsets: ['all'] } });
    const a = w.account({ require_2fa: false, pcs_mode: 'never' });
    expect((await a.setCredentials(creds)).state).toBe('ok');
    const t0 = Date.now();
    const e = await rejection(a.call('drive.list', {} as never));
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(e?.message).toMatch(/Advanced Data Protection/);
    expect(e?.message).toContain('/auth');
    expect((await a.status()).state).toBe('adp_approval_required');
    const t1 = Date.now();
    const e2 = await rejection(a.call('drive.list', {} as never));
    expect(e2?.message).toMatch(/Advanced Data Protection/);
    expect(Date.now() - t1).toBeLessThan(1000);
  }, T);

  it('logout keeps the connectors secrets and removes the account', async () => {
    const w = newWorld();
    const a = w.account({ require_2fa: false });
    const secrets = await w.store.loadServerSecrets();
    await a.setCredentials(creds);
    await until(() => existsSync(join(w.env.dataDir, 'session.enc')));
    await a.logout();
    expect(await w.store.loadCredentials()).toBeNull();
    expect((await a.status()).state).toBe('not_set_up');
    const after = await w.store.loadServerSecrets();
    expect(after.pairingCode).toBe(secrets.pairingCode);
    expect(after.secret.equals(secrets.secret)).toBe(true);
  }, T);
});

/* ---------------- tools, download route and /auth, on a real HTTP server ---------------- */
const freePort = (): Promise<number> => new Promise((res, rej) => {
  const s = createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); });
});

interface Http { w: World; srv: VpsServer; base: string; env: VpsEnv; client: Client }
async function startHttp(scenario: object, signedIn: boolean, bucket: (() => Promise<void>)[] = closers): Promise<Http> {
  const dir = mkdtempSync(join(tmpdir(), 'vps-int-http-'));
  dirs.push(dir);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const w = newWorld({ dir });
  const deps = await loadVpsDeps();
  const processEnv: NodeJS.ProcessEnv = {
    ICLOUD_MCP_DATA_DIR: join(dir, 'data'), ICLOUD_MCP_DATA_KEY: KEY_HEX, ICLOUD_MCP_PUBLIC_URL: base, ICLOUD_MCP_PORT: String(port),
    ICLOUD_MCP_HOST: '127.0.0.1', ICLOUD_MCP_TOOLSETS: 'all', ICLOUD_MCP_KEEPALIVE_HOURS: '0', ICLOUD_MCP_SIDECAR_PYTHON: PYTHON,
  };
  const env = deps.readVpsEnv(processEnv);
  const srv = await startVpsServer({
    env: processEnv, port, host: '127.0.0.1',
    deps: { ...deps, createVpsAccount: (o) => createVpsAccount({ ...o, spawn: () => { const sc = spawnFake(scenario, w.stateFile); w.sidecars.push(sc); return sc; } }) },
  });
  bucket.push(() => srv.close());
  w.store = srv.store;
  if (signedIn) {
    const r = await srv.account.setCredentials(creds);
    expect(r.state).toBe('ok');
  } else {
    await srv.store.saveCredentials(creds);
  }
  const secrets = await srv.store.loadServerSecrets();
  const links = createLinkSigner(secrets.secret, base);
  const build = await createVpsServerBuilder({ account: srv.account, env, links });
  const backend = await createVpsBackend(srv.account);
  const server = build(backend);
  const [x, y] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'vps-integration', version: '0.0.0' });
  await server.connect(y);
  await client.connect(x);
  bucket.push(() => client.close());
  return { w, srv, base, env, client };
}

const textOf = (r: unknown) => ((r as { content: { type: string; text?: string }[] }).content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
const jsonOf = (r: unknown) => JSON.parse(textOf(r)) as Record<string, any>;
async function tool(c: Client, name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const r = await c.callTool({ name, arguments: args });
  if ((r as { isError?: boolean }).isError) throw new Error(`${name} failed: ${textOf(r)}`);
  return jsonOf(r);
}

suite('real sidecar: MCP tools and the download route', () => {
  let h: Http;
  const shared: (() => Promise<void>)[] = [];
  beforeAll(async () => { h = await startHttp({ require_2fa: false }, true, shared); }, T);
  afterAll(async () => { await Promise.all(shared.splice(0).map((c) => c().catch(() => undefined))); }, T);

  it('account_status reports ok', async () => {
    const s = await tool(h.client, 'account_status');
    expect(s.state).toBe('ok');
  }, T);

  it('photos_list_albums', async () => {
    const r = await tool(h.client, 'photos_list_albums');
    const names = (r.albums as { name: string }[]).map((a) => a.name);
    expect(names).toEqual(expect.arrayContaining(['Voyage Japon']));
  }, T);

  it('photos_search by date and by type', async () => {
    const byDate = await tool(h.client, 'photos_search', { start_date: '2026-03-01', end_date: '2026-06-01' });
    expect((byDate.photos as { filename: string }[]).map((p) => p.filename).sort()).toEqual(['IMG_0002.JPG', 'IMG_0003.MOV', 'IMG_0004.JPG']);
    const videos = await tool(h.client, 'photos_search', { media_type: 'video' });
    expect((videos.photos as { filename: string }[]).map((p) => p.filename)).toEqual(['IMG_0003.MOV']);
    const shots = await tool(h.client, 'photos_search', { media_type: 'screenshot' });
    expect((shots.photos as { filename: string }[]).map((p) => p.filename)).toEqual(['IMG_0005.PNG']);
  }, T);

  it('photos_view returns a decodable JPEG within max_dimension', async () => {
    const found = await tool(h.client, 'photos_search', { filename: 'IMG_0001' });
    const id = (found.photos as { id: string }[])[0]!.id;
    const r = await h.client.callTool({ name: 'photos_view', arguments: { ids: [id], max_dimension: 400 } });
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    const images = (r as { content: { type: string; data?: string; mimeType?: string }[] }).content.filter((b) => b.type === 'image');
    expect(images).toHaveLength(1);
    expect(images[0]!.mimeType).toBe('image/jpeg');
    const { width, height } = jpegSize(Buffer.from(images[0]!.data!, 'base64'));
    expect(Math.max(width, height)).toBeLessThanOrEqual(400);
    expect(Math.max(width, height)).toBeGreaterThan(100);
    expect(width / height).toBeCloseTo(1600 / 1200, 1);
  }, T);

  it('notes: create, read, update, trash', async () => {
    const created = await tool(h.client, 'notes_create', { title: 'Integration note', body: 'first line\nsecond line' });
    const id = (created.id ?? created.note?.id) as string;
    expect(id).toBeTruthy();
    const read = await tool(h.client, 'notes_read', { id });
    expect(JSON.stringify(read)).toContain('first line');
    expect(JSON.stringify(read)).toContain('Integration note');

    const upd = await tool(h.client, 'notes_update', { id, body: 'replaced text' });
    expect(JSON.stringify(upd)).not.toMatch(/"error"/);
    const again = await tool(h.client, 'notes_read', { id });
    expect(JSON.stringify(again)).toContain('replaced text');
    expect(JSON.stringify(again)).not.toContain('second line');

    const trashed = await tool(h.client, 'notes_trash', { id });
    expect(JSON.stringify(trashed)).not.toMatch(/"error"/);
    const listed = await tool(h.client, 'notes_list', { limit: 100 });
    expect((listed.notes as { id: string }[]).map((n) => n.id)).not.toContain(id);
    expect((await h.w.fakeCalls()).unhandled).toEqual([]);
  }, T);

  it('reminders: create with a tag and an alarm, get, and the shared list', async () => {
    const lists = jsonOf(await h.client.callTool({ name: 'reminders_list_lists', arguments: {} })) as { lists: { id: string; name: string }[] };
    const listId = lists.lists.find((l) => l.name === 'Courses')!.id;
    const alarm = '2027-01-05T08:30:00Z';
    const created = await tool(h.client, 'reminders_create', { list_id: listId, title: 'Integration reminder', tags: ['integration'], alarms: [alarm], notes: 'from the test' });
    const rid = (created.id ?? created.reminder?.id) as string;
    expect(rid).toBeTruthy();
    const got = await tool(h.client, 'reminders_get', { id: rid });
    expect(got.title).toBe('Integration reminder');
    expect(got.tags).toEqual(['integration']);
    expect(JSON.stringify(got.alarms)).toContain('2027-01-05T08:30:00');
    expect(got.notes).toBe('from the test');

    const common = await h.client.callTool({ name: 'reminders_list', arguments: { list_id: listId } });
    expect((common as { isError?: boolean }).isError).toBeFalsy();
    expect(textOf(common)).toContain('Integration reminder');
    expect((await h.w.fakeCalls()).unhandled).toEqual([]);
  }, T);

  it('files: list, read text, download link and the bytes behind it', async () => {
    const root = await tool(h.client, 'files_list');
    const names = (root.items as { name: string }[] ?? root.files ?? []).map((i) => i.name);
    expect(names).toEqual(expect.arrayContaining(['Documents', 'data.bin', 'ReadMe.md']));

    const text = await tool(h.client, 'files_read_text', { path: 'Documents/notes.txt' });
    expect(JSON.stringify(text)).toContain('Liste de courses');

    const link = await tool(h.client, 'files_download', { path: 'data.bin' });
    const url = link.download_url as string;
    expect(url.startsWith(`${h.base}/download/`)).toBe(true);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('data.bin');
    const bytes = Buffer.from(await res.arrayBuffer());
    const expected = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from(Array.from({ length: 256 }, (_, i) => i))));
    expect(bytes.equals(expected)).toBe(true);

    const bad = await fetch(url.slice(0, -4) + 'AAAA');
    expect(bad.status).toBe(404);
  }, T);

  it('a photo download link serves the original bytes', async () => {
    const found = await tool(h.client, 'photos_search', { filename: 'IMG_0001' });
    const id = (found.photos as { id: string }[])[0]!.id;
    const link = await tool(h.client, 'photos_download', { id, version: 'original' });
    const res = await fetch(link.download_url as string);
    expect(res.status).toBe(200);
    const buf = Buffer.from(await res.arrayBuffer());
    expect(jpegSize(buf).width).toBe(1600);
  }, T);
});

/* ---------------- the /auth page, end to end ---------------- */
suite('real sidecar: the /auth page', () => {
  it('pairing code, send a code, enter it, state ok', async () => {
    const h = await startHttp({}, false);
    const pairing = (await h.srv.store.loadServerSecrets()).pairingCode;
    let cookie = '';
    const req = async (path: string, form?: Record<string, string>) => {
      const r = await fetch(h.base + path, {
        method: form ? 'POST' : 'GET', redirect: 'manual',
        headers: { ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
        ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      });
      const set = r.headers.getSetCookie();
      if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
      return { status: r.status, text: await r.text() };
    };
    const csrf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;

    const login = await req('/auth');
    expect(login.status).toBe(200);
    const paired = await req('/auth', { csrf: csrf(login.text), pairing_code: pairing });
    expect(paired.status).toBe(303);
    const page = await req('/auth');
    expect(page.status).toBe(200);
    expect(page.text).toMatch(/Send a code to my iPhone/);

    const sent = await req('/auth/send-code', { csrf: csrf(page.text) });
    expect(sent.status).toBe(200);
    expect(sent.text).toMatch(/6 digits|code/i);
    expect(sent.text).not.toContain(PASSWORD);

    const wrong = await req('/auth/verify', { csrf: csrf(sent.text), code: '000000' });
    expect(wrong.text).toMatch(/not accepted/i);

    const verified = await req('/auth/verify', { csrf: csrf(wrong.text), code: CODE });
    expect(verified.status).toBe(200);
    expect((await h.srv.account.status()).state).toBe('ok');
    expect(verified.text).not.toMatch(/not accepted/i);
    const final = await req('/auth');
    expect(final.text).toMatch(/\bok\b|connected|active/i);
    expect((await h.w.fakeCalls()).unhandled).toEqual([]);
  }, T);
});

/* ---------------- Apple's trusted-device bridge cannot be opened (2026-12-17) ---------------- */
suite('real sidecar: trusted-device prompt (HSA2 bridge) that pyicloud cannot open', () => {
  const BRIDGE = { two_fa_mode: 'bridge' };

  it('setup --mode vps: says to tap Allow on the iPhone, asks for the code, signs in', async () => {
    const w = newWorld();
    const account = w.account(BRIDGE);
    const out: string[] = [];
    const asked: string[] = [];
    const prompts = [APPLE_ID, CODE];
    const hidden = [PASSWORD, ''];
    await runVpsSetup({
      io: { out: (s) => out.push(s), prompt: async (q) => { asked.push(q); return prompts.shift() ?? ''; }, promptHidden: async (q) => { asked.push(q); return hidden.shift() ?? ''; } },
      context: async () => ({ account, store: w.store, env: w.env }),
    });
    const text = out.join('\n');
    expect(text).not.toMatch(/Something went wrong/);
    expect(text).toMatch(/Allow/);
    expect(text).toMatch(/State: ok/);
    expect(asked.some((q) => /6-digit code/.test(q))).toBe(true);
    expect((await account.status()).state).toBe('ok');
    expect((await w.fakeCalls()).unhandled).toEqual([]);
  }, T);

  it('setup --mode vps: "sms" still sends a text message', async () => {
    const w = newWorld();
    const account = w.account(BRIDGE);
    const out: string[] = [];
    const prompts = [APPLE_ID, 'sms', CODE];
    const hidden = [PASSWORD, ''];
    await runVpsSetup({
      io: { out: (s) => out.push(s), prompt: async () => prompts.shift() ?? '', promptHidden: async () => hidden.shift() ?? '' },
      context: async () => ({ account, store: w.store, env: w.env }),
    });
    expect(out.join('\n')).toMatch(/SMS/);
    expect((await account.status()).state).toBe('ok');
    expect((await w.fakeCalls()).calls).toContain('PUT idmsa.apple.com/appleauth/auth/verify/phone');
  }, T);

  it('/auth: send a code shows the Allow-then-code notice, and the code signs in', async () => {
    const h = await startHttp(BRIDGE, false);
    const pairing = (await h.srv.store.loadServerSecrets()).pairingCode;
    let cookie = '';
    const req = async (path: string, form?: Record<string, string>) => {
      const r = await fetch(h.base + path, {
        method: form ? 'POST' : 'GET', redirect: 'manual',
        headers: { ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
        ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      });
      const set = r.headers.getSetCookie();
      if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
      return { status: r.status, text: await r.text() };
    };
    const csrf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const login = await req('/auth');
    await req('/auth', { csrf: csrf(login.text), pairing_code: pairing });
    const page = await req('/auth');
    const sent = await req('/auth/send-code', { csrf: csrf(page.text) });
    expect(sent.status).toBe(200);
    expect(sent.text).not.toMatch(/Something went wrong/);
    expect(sent.text).toMatch(/Allow/);
    expect(sent.text).toMatch(/Send it by SMS instead/);
    const verified = await req('/auth/verify', { csrf: csrf(sent.text), code: CODE });
    expect(verified.status).toBe(200);
    expect((await h.srv.account.status()).state).toBe('ok');
    expect((await h.w.fakeCalls()).unhandled).toEqual([]);
  }, T);
});
