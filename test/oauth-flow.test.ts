import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createSealer } from '../src/crypto.js';
import { startServer } from '../src/serve.js';
import { buildMcpServer } from '../src/mcp.js';
import type { Creds } from '../src/types.js';
import { FAKE_ID, FAKE_PASSWORD, stubBackendFactory } from './stubBackend.js';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const PAIRING = 'K7QM-92XD';
const secret = randomBytes(32);

function buildServer() {
  const s = new McpServer({ name: 'test', version: '0.0.0' });
  s.registerTool('ping', { description: 'ping' }, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return s;
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

interface Inst { base: string; resource: string; close(): Promise<void>; logs: string[]; creds: { current: Creds | null } }
async function start(key = secret): Promise<Inst> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const logs: string[] = [];
  const creds: { current: Creds | null } = { current: { appleId: FAKE_ID, appPassword: FAKE_PASSWORD } };
  const s = await startServer({
    port, publicUrl: base, secret: key, pairingCode: PAIRING,
    credentials: async () => creds.current, backendFactory: stubBackendFactory, buildServer, log: (l) => logs.push(l),
  });
  expect(s.port).toBe(port);
  return { base, resource: `${base}/mcp`, close: s.close, logs, creds };
}

let inst: Inst, base: string;
beforeAll(async () => { inst = await start(); base = inst.base; });
afterAll(async () => { await inst.close(); });

const form = (o: Record<string, string>, headers: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(o).toString(), redirect: 'manual' as const });
const b64u = (b: Buffer) => b.toString('base64url');

async function register(uris = [REDIRECT], origin = base) {
  return fetch(`${origin}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude <b>x</b>', redirect_uris: uris, token_endpoint_auth_method: 'none' }) });
}
function pkce() {
  const verifier = b64u(randomBytes(32));
  return { verifier, challenge: b64u(createHash('sha256').update(verifier).digest()) };
}
async function authorizeGet(client_id: string, challenge: string, over: Record<string, string> = {}, origin = base) {
  const p = new URLSearchParams({ client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'st8', scope: 'mcp offline_access', resource: `${origin}/mcp`, ...over });
  return fetch(`${origin}/authorize?${p}`, { redirect: 'manual' });
}
const txOf = (html: string) => /name="tx" value="([^"]+)"/.exec(html)![1]!;
async function login(client_id: string, challenge: string, code = PAIRING, origin = base, headers: Record<string, string> = {}) {
  const page = await authorizeGet(client_id, challenge, {}, origin);
  expect(page.status).toBe(200);
  const tx = txOf(await page.text());
  return fetch(`${origin}/authorize`, form({ tx, pairing_code: code }, headers));
}
async function fullCode() {
  const reg = await (await register()).json() as { client_id: string };
  const { verifier, challenge } = pkce();
  const r = await login(reg.client_id, challenge);
  expect(r.status).toBe(302);
  const loc = new URL(r.headers.get('location')!);
  return { client_id: reg.client_id, verifier, loc, code: loc.searchParams.get('code')! };
}
const tokenReq = (o: Record<string, string>) => fetch(`${base}/token`, form(o));
const mcpInit = (token?: string, origin = base) => fetch(`${origin}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
});

describe('oauth flow', () => {
  const seen: string[] = [];

  it('runs the whole flow with the MCP SDK client and rotates refresh tokens', async () => {
    const r401 = await mcpInit();
    expect(r401.status).toBe(401);
    const wa = r401.headers.get('www-authenticate')!;
    expect(wa).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource"`);
    expect(wa).toContain('scope="mcp"');
    expect(wa).not.toContain('invalid_token');

    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const prm = await (await fetch(base + path)).json() as Record<string, unknown>;
      expect(prm).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['mcp'], bearer_methods_supported: ['header'] });
    }
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
    expect(as).toMatchObject({ issuer: base, token_endpoint: `${base}/token`, code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true });

    const reg = await register();
    expect(reg.status).toBe(201);
    const regBody = await reg.json() as { client_id: string; token_endpoint_auth_method: string; client_name: string };
    expect(regBody.token_endpoint_auth_method).toBe('none');
    expect(regBody.client_name).not.toContain('<');

    const { verifier, challenge } = pkce();
    const page = await authorizeGet(regBody.client_id, challenge);
    const html = await page.text();
    expect(page.headers.get('content-security-policy')).toContain("form-action 'self' https://claude.ai");
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(html).toContain('Connect Claude to your Mac');
    expect(html).toContain('claude.ai');
    expect(html).toContain('name="pairing_code"');
    expect(html).toContain('placeholder="XXXX-XXXX"');
    expect(html).not.toMatch(/apple[_ ]?id|app_password/i);
    // correct code, lower case, no dash: normalised
    const done = await fetch(`${base}/authorize`, form({ tx: txOf(html), pairing_code: ' k7qm92xd ' }));
    expect(done.status).toBe(302);
    const loc = new URL(done.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get('state')).toBe('st8');
    expect(loc.searchParams.get('iss')).toBe(base);
    seen.push(loc.searchParams.get('code')!);

    const tok = await tokenReq({ grant_type: 'authorization_code', client_id: regBody.client_id, code: loc.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier, resource: `${base}/mcp` });
    expect(tok.status).toBe(200);
    expect(tok.headers.get('cache-control')).toBe('no-store');
    const t = await tok.json() as { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string };
    expect(t).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'mcp offline_access' });
    seen.push(t.access_token, t.refresh_token);

    // payload holds exactly the allowed fields
    const sealer = createSealer(secret);
    const access = sealer.open<Record<string, unknown>>('access', t.access_token);
    expect(Object.keys(access).sort()).toEqual(['aud', 'client_id', 'exp', 'jti', 'scope']);
    expect(access.aud).toBe(`${base}/mcp`);
    const refresh = sealer.open<Record<string, unknown>>('refresh', t.refresh_token);
    expect(Object.keys(refresh).sort()).toEqual(['client_id', 'exp', 'jti', 'resource', 'scope']);

    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${t.access_token}` } } }));
    expect((await client.listTools()).tools.map((x) => x.name)).toEqual(['ping']);
    await client.close();

    const r1 = await tokenReq({ grant_type: 'refresh_token', client_id: regBody.client_id, refresh_token: t.refresh_token });
    expect(r1.status).toBe(200);
    const t2 = await r1.json() as { access_token: string; refresh_token: string };
    seen.push(t2.access_token, t2.refresh_token);
    expect(t2.refresh_token).not.toBe(t.refresh_token);
    expect((await mcpInit(t2.access_token)).status).toBe(200);
    const reuse = await tokenReq({ grant_type: 'refresh_token', client_id: regBody.client_id, refresh_token: t.refresh_token });
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as { error: string }).error).toBe('invalid_grant');

    const asBearer = await mcpInit(t2.refresh_token);
    expect(asBearer.status).toBe(401);
    expect(asBearer.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });

  it('reuses the same pairing code for several clients (not consumed)', async () => {
    await fullCode();
    await fullCode();
  });

  it('refuses a wrong pairing code and never issues an authorization code', async () => {
    const reg = await (await register()).json() as { client_id: string };
    const r = await login(reg.client_id, pkce().challenge, 'K7QM-92XE');
    expect(r.status).toBe(401);
    expect(r.headers.get('location')).toBeNull();
    const html = await r.text();
    expect(html).toContain('Incorrect pairing code.');
    expect(html).not.toContain('K7QM-92XE');
    expect(html).not.toContain(PAIRING);
    expect(txOf(html)).toBeTruthy();
    const empty = await login(reg.client_id, pkce().challenge, '');
    expect(empty.headers.get('location')).toBeNull();
    expect(empty.status).toBe(401);
  });

  it('cancel returns access_denied', async () => {
    const reg = await (await register()).json() as { client_id: string };
    const tx = txOf(await (await authorizeGet(reg.client_id, pkce().challenge)).text());
    const r = await fetch(`${base}/authorize`, form({ tx, deny: '1' }));
    expect(r.status).toBe(302);
    expect(new URL(r.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
  });

  it('locks out after 5 failures from one IP (429), even for the right code', async () => {
    const s = await start();
    try {
      const reg = await (await register([REDIRECT], s.base)).json() as { client_id: string };
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) statuses.push((await login(reg.client_id, pkce().challenge, 'AAAA-BBBB', s.base)).status);
      expect(statuses).toEqual([401, 401, 401, 401, 401]);
      const sixth = await login(reg.client_id, pkce().challenge, 'AAAA-BBBB', s.base);
      expect(sixth.status).toBe(429);
      const right = await login(reg.client_id, pkce().challenge, PAIRING, s.base);
      expect(right.status).toBe(429);
      expect(right.headers.get('location')).toBeNull();
    } finally { await s.close(); }
  });

  it('locks out after 20 failures in total across IPs', async () => {
    const s = await start();
    try {
      const reg = await (await register([REDIRECT], s.base)).json() as { client_id: string };
      for (let i = 0; i < 20; i++) {
        const r = await login(reg.client_id, pkce().challenge, 'AAAA-BBBB', s.base, { 'x-forwarded-for': `203.0.113.${i + 1}` });
        expect(r.status).toBe(401);
      }
      const fresh = await login(reg.client_id, pkce().challenge, PAIRING, s.base, { 'x-forwarded-for': '198.51.100.7' });
      expect(fresh.status).toBe(429);
    } finally { await s.close(); }
  });

  it('refuses a wrong PKCE verifier, and a replayed code', async () => {
    const a = await fullCode();
    const bad = await tokenReq({ grant_type: 'authorization_code', client_id: a.client_id, code: a.code, redirect_uri: REDIRECT, code_verifier: b64u(randomBytes(32)) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe('invalid_grant');

    const b = await fullCode();
    const ok = await tokenReq({ grant_type: 'authorization_code', client_id: b.client_id, code: b.code, redirect_uri: REDIRECT, code_verifier: b.verifier });
    expect(ok.status).toBe(200);
    const replay = await tokenReq({ grant_type: 'authorization_code', client_id: b.client_id, code: b.code, redirect_uri: REDIRECT, code_verifier: b.verifier });
    expect(replay.status).toBe(400);
    const c = await fullCode();
    const other = await (await register()).json() as { client_id: string };
    const wrong = await tokenReq({ grant_type: 'authorization_code', client_id: other.client_id, code: c.code, redirect_uri: REDIRECT, code_verifier: c.verifier });
    expect(wrong.status).toBe(400);
  });

  it('rejects bad token-endpoint requests', async () => {
    expect(((await (await tokenReq({ grant_type: 'password', client_id: 'x' })).json()) as { error: string }).error).toBe('invalid_client');
    const reg = await (await register()).json() as { client_id: string };
    expect(((await (await tokenReq({ grant_type: 'password', client_id: reg.client_id })).json()) as { error: string }).error).toBe('unsupported_grant_type');
    expect(((await (await tokenReq({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: 'nope' })).json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('refuses unlisted redirect URIs at /register and /authorize', async () => {
    expect((await register(['https://evil.example/cb'])).status).toBe(400);
    expect((await register(['http://evil.example/cb'])).status).toBe(400);
    expect((await register([])).status).toBe(400);
    expect((await register([REDIRECT, 'http://127.0.0.1:5555/cb'])).status).toBe(201);
    const reg = await (await register()).json() as { client_id: string };
    const r = await authorizeGet(reg.client_id, pkce().challenge, { redirect_uri: 'https://evil.example/cb' });
    expect(r.status).toBe(400);
    expect(r.headers.get('location')).toBeNull();
    expect((await authorizeGet('garbage', pkce().challenge)).status).toBe(400);
  });

  it('requires PKCE S256 and the right resource', async () => {
    const reg = await (await register()).json() as { client_id: string };
    const noPkce = await authorizeGet(reg.client_id, 'short');
    expect(new URL(noPkce.headers.get('location')!).searchParams.get('error')).toBe('invalid_request');
    const badRes = await authorizeGet(reg.client_id, pkce().challenge, { resource: 'https://other.example/mcp' });
    expect(new URL(badRes.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
    const badScope = await authorizeGet(reg.client_id, pkce().challenge, { scope: 'admin' });
    expect(new URL(badScope.headers.get('location')!).searchParams.get('error')).toBe('invalid_scope');
  });

  it('rejects access tokens with wrong audience, expired, or foreign key', async () => {
    const sealer = createSealer(secret);
    const claims = { client_id: 'x', scope: 'mcp', jti: 'j' };
    expect((await mcpInit(sealer.seal('access', { ...claims, aud: 'https://other.example/mcp' }, 60))).status).toBe(401);
    expect((await mcpInit(sealer.seal('access', { ...claims, aud: inst.resource }, -5))).status).toBe(401);
    expect((await mcpInit(createSealer(randomBytes(32)).seal('access', { ...claims, aud: inst.resource }, 60))).status).toBe(401);
    expect((await mcpInit(sealer.seal('access', { ...claims, aud: inst.resource }, 60))).status).toBe(200);
  });

  it('answers 503 when no credentials are set up', async () => {
    const s = await start();
    try {
      const token = createSealer(secret).seal('access', { client_id: 'x', scope: 'mcp', jti: 'j', aud: s.resource }, 60);
      expect((await mcpInit(token, s.base)).status).toBe(200);
      s.creds.current = null;
      const r = await mcpInit(token, s.base);
      expect(r.status).toBe(503);
      const body = await r.json() as { error: { message: string } };
      expect(body.error.message).toContain('icloud-mcp-server setup');
    } finally { await s.close(); }
  });

  it('exposes only read-only tools in readOnly mode', async () => {
    const mk = async (readOnly: boolean) => {
      const p = await freePort();
      const u = `http://127.0.0.1:${p}`;
      const srv = await startServer({ port: p, publicUrl: u, secret, pairingCode: PAIRING, credentials: async () => ({ appleId: FAKE_ID, appPassword: FAKE_PASSWORD }), backendFactory: stubBackendFactory, buildServer: buildMcpServer, readOnly });
      const token = createSealer(secret).seal('access', { client_id: 'x', scope: 'mcp', jti: 'j', aud: `${u}/mcp` }, 60);
      const c = new Client({ name: 'test', version: '0.0.0' });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${u}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const tools = (await c.listTools()).tools;
      await c.close(); await srv.close();
      return tools;
    };
    const ro = await mk(true);
    expect(ro.length).toBeGreaterThan(0);
    expect(ro.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    const full = await mk(false);
    expect(full.length).toBeGreaterThan(ro.length);
  });

  it('guards /mcp origin and methods, serves health + home', async () => {
    expect((await fetch(`${base}/mcp`)).status).toBe(405);
    expect((await fetch(`${base}/mcp`, { method: 'DELETE' })).status).toBe(405);
    const evil = await fetch(`${base}/mcp`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    expect(evil.status).toBe(403);
    const pre = await fetch(`${base}/mcp`, { method: 'OPTIONS', headers: { origin: 'https://claude.ai' } });
    expect(pre.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');
    expect(await (await fetch(`${base}/healthz`)).text()).toBe('ok');
    expect(await (await fetch(`${base}/`)).text()).toContain(`add ${base}/mcp as a custom connector in claude.ai`);
    expect((await fetch(`${base}/revoke`, form({ token: 'x' }))).status).toBe(200);
  });

  it('never leaks Apple credentials into tokens or logs', () => {
    const sealer = createSealer(secret);
    expect(seen.length).toBeGreaterThan(3);
    const needles = [FAKE_ID, FAKE_PASSWORD, 'appleId', 'appPassword'];
    for (const tok of seen) {
      for (const [kind, ] of [['code'], ['access'], ['refresh']] as const) {
        try {
          const plain = JSON.stringify(sealer.open(kind, tok));
          for (const n of needles) expect(plain).not.toContain(n);
        } catch { /* wrong kind */ }
      }
      for (const n of needles) expect(tok).not.toContain(n);
    }
    const logs = inst.logs.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    for (const n of [...needles, PAIRING, ...seen]) expect(logs).not.toContain(n);
  });
});
