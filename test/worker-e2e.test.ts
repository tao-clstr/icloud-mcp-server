/* End-to-end test of the Cloudflare Worker, run locally in workerd (wrangler dev --local, no Cloudflare account,
 * no network to Cloudflare). Slow: enable with WORKER_E2E=1. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const ROOT = resolve(import.meta.dirname, '..');
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const OWNER_CODE = 'K7QM-92XD-ABCD';
const FAKE_ID = 'nobody@example.invalid';
const FAKE_PASSWORD = 'abcd-efgh-ijkl-mnop';

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

interface Inst { base: string; proc: ChildProcess; output: string[] }

const EXTRA_REDIRECT = 'cursor://anysphere.cursor-retrieval/oauth/user-mcp/callback';

async function startWorker(state: string, readOnly: boolean): Promise<Inst> {
  const port = await freePort();
  const inspector = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const args = [
    'wrangler', 'dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspector), '--persist-to', join(state, `p${port}`),
    '--var', `ICLOUD_APPLE_ID:${FAKE_ID}`, '--var', `ICLOUD_APP_PASSWORD:${FAKE_PASSWORD}`, '--var', `OWNER_CODE:${OWNER_CODE}`,
    ...(readOnly ? ['--var', 'READ_ONLY:1'] : ['--var', `EXTRA_REDIRECT_URIS:${EXTRA_REDIRECT}`]),
  ];
  const output: string[] = [];
  const proc = spawn('npx', args, {
    cwd: ROOT,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1', NO_COLOR: '1', WRANGLER_LOG_PATH: join(state, 'logs') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (d: Buffer) => output.push(String(d)));
  proc.stderr?.on('data', (d: Buffer) => output.push(String(d)));
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`wrangler exited early:\n${output.join('').slice(-2000)}`);
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`wrangler did not start:\n${output.join('').slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  return { base, proc, output };
}

const b64u = (b: Buffer) => b.toString('base64url');
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();

async function register(base: string): Promise<string> {
  const r = await fetch(`${base}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude <b>test</b>', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
  });
  expect(r.status).toBe(201);
  const j = (await r.json()) as { client_id: string; client_secret?: string };
  expect(j.client_secret).toBeUndefined();
  return j.client_id;
}

/** Runs authorize (GET, wrong code, right code) and returns the tokens. */
async function connect(base: string, wrongFirst: boolean) {
  const clientId = await register(base);
  const verifier = b64u(randomBytes(32));
  const challenge = b64u(createHash('sha256').update(verifier).digest());
  const q = form({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st4te', scope: 'mcp offline_access', resource: `${base}/mcp` });
  const url = `${base}/authorize?${q}`;
  const page = await fetch(url, { redirect: 'manual' });
  expect(page.status).toBe(200);
  const csp = page.headers.get('content-security-policy') ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain('https://claude.ai');
  const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const html = await page.text();
  expect(html).toContain('Pairing code');
  expect(html).toContain('Shown when you ran the deploy command. Lost it? Run it again to set a new one.');
  expect(html).toContain('claude.ai');
  expect(html).not.toContain('<b>test</b>'); // client name is escaped
  expect(html).not.toContain(OWNER_CODE);
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
  const post = (code: string, decision = 'approve') =>
    fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: form({ handle, pairing_code: code, decision }) });

  if (wrongFirst) {
    const bad = await post('WRONG-CODE-1');
    expect(bad.status).toBe(403);
    expect(await bad.text()).toContain('Wrong pairing code.');
  }
  const good = await post(OWNER_CODE.toLowerCase().replace(/-/g, ' '));
  expect(good.status).toBe(302);
  const loc = new URL(good.headers.get('location')!);
  expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
  expect(loc.searchParams.get('state')).toBe('st4te');
  const code = loc.searchParams.get('code')!;
  expect(code).toBeTruthy();

  const tok = await fetch(`${base}/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${base}/mcp` }),
  });
  expect(tok.status).toBe(200);
  const t = (await tok.json()) as { access_token: string; refresh_token: string; token_type: string; expires_in: number };
  expect(t.token_type.toLowerCase()).toBe('bearer');
  expect(t.expires_in).toBeLessThanOrEqual(3600);
  expect(t.refresh_token).toBeTruthy();
  return { clientId, ...t, url, cookie, handle };
}

async function mcpClient(base: string, token: string) {
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

describe.skipIf(!process.env.WORKER_E2E)('Cloudflare Worker (wrangler dev --local)', () => {
  let state = '';
  let rw: Inst;
  let ro: Inst;

  beforeAll(async () => {
    state = mkdtempSync(join(tmpdir(), 'icloud-worker-e2e-'));
    [rw, ro] = await Promise.all([startWorker(state, false), startWorker(state, true)]);
  }, 180_000);

  afterAll(async () => {
    for (const i of [rw, ro]) {
      if (i?.proc && i.proc.exitCode === null) {
        i.proc.kill('SIGTERM');
        await new Promise<void>((r) => { const t = setTimeout(() => { i.proc.kill('SIGKILL'); r(); }, 5000); i.proc.once('exit', () => { clearTimeout(t); r(); }); });
      }
    }
    if (state) rmSync(state, { recursive: true, force: true });
  });

  it('serves the landing and health routes', async () => {
    expect(await (await fetch(`${rw.base}/healthz`)).text()).toBe('ok');
    expect(await (await fetch(rw.base)).text()).toContain(`Add ${rw.base}/mcp as a custom connector in claude.ai.`);
  });

  it('challenges unauthenticated calls and publishes consistent discovery metadata', async () => {
    const r = await fetch(`${rw.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(r.status).toBe(401);
    const www = r.headers.get('www-authenticate') ?? '';
    expect(www).toMatch(/^Bearer /);
    const prmUrl = /resource_metadata="([^"]+)"/.exec(www)![1]!;
    const prm = (await (await fetch(prmUrl)).json()) as { resource: string; authorization_servers: string[] };
    expect(prm.resource).toBe(`${rw.base}/mcp`);
    expect(prm.authorization_servers).toEqual([rw.base]);
    const as = (await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as.issuer).toBe(rw.base);
    expect(as.authorization_endpoint).toBe(`${rw.base}/authorize`);
    expect(as.token_endpoint).toBe(`${rw.base}/token`);
    expect(as.registration_endpoint).toBe(`${rw.base}/register`);
    expect(as.code_challenge_methods_supported).toContain('S256');
    expect(as.grant_types_supported).toContain('refresh_token');
    // A garbage bearer is refused with invalid_token.
    const bad = await fetch(`${rw.base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body: '{}' });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('accepts registrations only for allowed redirect URIs', async () => {
    const reg = (uri: string, base = rw.base) => fetch(`${base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'x', redirect_uris: [uri], token_endpoint_auth_method: 'none' }) });
    for (const u of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost/callback', 'http://127.0.0.1:4321/cb', 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/abc123', EXTRA_REDIRECT]) {
      expect((await reg(u)).status, u).toBe(201);
    }
    for (const u of ['https://evil.example/cb', 'https://chatgpt.com.evil.example/connector/oauth/abc', 'https://chatgpt.com/connector/oauthX', 'javascript:alert(1)', 'cursor://other.app/cb']) {
      expect((await reg(u)).status, u).toBe(400);
    }
    // The extra URI is configured on the read-write Worker only.
    expect((await reg(EXTRA_REDIRECT, ro.base)).status).toBe(400);
  });

  it('full flow: DCR, pairing code (wrong then right), PKCE token, MCP tools, refresh rotation', async () => {
    const c = await connect(rw.base, true);

    // The consent handle is single-use: replaying the approval fails.
    const replay = await fetch(c.url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: c.cookie }, body: form({ handle: c.handle, pairing_code: OWNER_CODE, decision: 'approve' }) });
    expect(replay.status).toBe(400);

    const client = await mcpClient(rw.base, c.access_token);
    const tools = await client.listTools();
    expect(tools.tools).toHaveLength(18);

    // iCloud is unreachable with fake credentials: the tool fails cleanly and leaks nothing.
    const res = (await client.callTool({ name: 'contacts_search', arguments: { query: 'a' } })) as { isError?: boolean; content: { text: string }[] };
    expect(res.isError).toBe(true);
    const text = res.content.map((x) => x.text).join('\n');
    expect(text).toMatch(/^iCloud request failed|credentials|sign/i);
    for (const secret of [FAKE_ID, FAKE_PASSWORD, OWNER_CODE, c.access_token]) expect(text).not.toContain(secret);
    await client.close();

    // GET and DELETE on /mcp: 405.
    for (const method of ['GET', 'DELETE']) {
      const r = await fetch(`${rw.base}/mcp`, { method, headers: { authorization: `Bearer ${c.access_token}` } });
      expect(r.status).toBe(405);
    }

    // Refresh with rotation: new tokens, then the old access token is gone only by expiry, and a bogus refresh is invalid_grant.
    const r1 = await fetch(`${rw.base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.clientId }) });
    expect(r1.status).toBe(200);
    const t1 = (await r1.json()) as { access_token: string; refresh_token: string };
    expect(t1.refresh_token).not.toBe(c.refresh_token);
    expect(t1.access_token).not.toBe(c.access_token);
    const again = await mcpClient(rw.base, t1.access_token);
    expect((await again.listTools()).tools).toHaveLength(18);
    await again.close();
    const r2 = await fetch(`${rw.base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ grant_type: 'refresh_token', refresh_token: 'does-not-exist', client_id: c.clientId }) });
    expect(r2.status).toBe(400);
    expect(((await r2.json()) as { error: string }).error).toBe('invalid_grant');

    // Nothing sensitive in the logs.
    const logs = rw.output.join('');
    for (const secret of [FAKE_PASSWORD, OWNER_CODE, c.access_token, c.refresh_token]) expect(logs).not.toContain(secret);
  }, 120_000);

  it('refreshes right after the token is issued, 10 times in a row, and rotates the refresh token', async () => {
    const refresh = (clientId: string, refreshToken: string) =>
      fetch(`${rw.base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId }) });
    for (let i = 0; i < 10; i++) {
      const c = await connect(rw.base, false);
      const r = await refresh(c.clientId, c.refresh_token); // immediately: no wait, no retry
      const body = (await r.json()) as { refresh_token?: string; error?: string };
      expect(r.status, `iteration ${i}: ${body.error ?? ''}`).toBe(200);
      expect(body.refresh_token).toBeTruthy();
    }
    // Rotation: each refresh returns a new refresh token, usable at once.
    const c = await connect(rw.base, false);
    let current = c.refresh_token;
    const seen = [current];
    for (let i = 0; i < 5; i++) {
      const r = await refresh(c.clientId, current);
      expect(r.status).toBe(200);
      const next = ((await r.json()) as { refresh_token: string }).refresh_token;
      expect(seen).not.toContain(next);
      seen.push(next);
      current = next;
    }
    // The provider tolerates the previous refresh token once (a lost response must not lock the client out)...
    const previous = seen.at(-2)!;
    const tolerated = await refresh(c.clientId, previous);
    expect(tolerated.status).toBe(200);
    // ...but an older one is refused.
    const old = await refresh(c.clientId, seen[0]!);
    expect(old.status).toBe(400);
    expect(((await old.json()) as { error: string }).error).toBe('invalid_grant');
  }, 120_000);

  it('cancel redirects with access_denied', async () => {
    const clientId = await register(rw.base);
    const challenge = b64u(createHash('sha256').update('v'.repeat(43)).digest());
    const url = `${rw.base}/authorize?${form({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 's', scope: 'mcp', resource: `${rw.base}/mcp` })}`;
    const page = await fetch(url, { redirect: 'manual' });
    const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const handle = /name="handle" value="([^"]+)"/.exec(await page.text())![1]!;
    const r = await fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: form({ handle, decision: 'deny', pairing_code: '' }) });
    expect(r.status).toBe(302);
    expect(new URL(r.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
  });

  it('READ_ONLY=1 exposes only the 9 read-only tools', async () => {
    const c = await connect(ro.base, false);
    const cl = await mcpClient(ro.base, c.access_token);
    const names = (await cl.listTools()).tools.map((t) => t.name);
    await cl.close();
    expect(names).toHaveLength(9);
    for (const n of ['mail_send', 'mail_move', 'calendar_create_event', 'calendar_delete_event', 'contacts_create']) expect(names).not.toContain(n);
  }, 60_000);

  it('limits wrong pairing codes (5 per window), even for the right code afterwards', async () => {
    const clientId = await register(ro.base);
    const challenge = b64u(createHash('sha256').update('w'.repeat(43)).digest());
    const url = `${ro.base}/authorize?${form({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 's', scope: 'mcp', resource: `${ro.base}/mcp` })}`;
    const page = await fetch(url, { redirect: 'manual' });
    const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const handle = /name="handle" value="([^"]+)"/.exec(await page.text())![1]!;
    const post = (code: string) => fetch(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: form({ handle, pairing_code: code, decision: 'approve' }) });
    for (let i = 0; i < 5; i++) expect((await post(`BAD-${i}-BAD-BAD`)).status).toBe(403);
    expect((await post(OWNER_CODE)).status).toBe(429);
  }, 60_000);
});
