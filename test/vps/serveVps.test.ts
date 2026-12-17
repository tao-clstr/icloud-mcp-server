import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createSealer } from '../../src/crypto.js';
import { readVpsEnv } from '../../src/vps/env.js';
import { createLinkSigner } from '../../src/vps/links.js';
import { NOT_SET_UP_MESSAGE, runVpsServer, startVpsServer, type VpsDeps, type VpsServer } from '../../src/vps/serveVps.js';
import type { VpsCredentials, VpsStore, VpsAccount } from '../../src/vps/types.js';
import type { Backend } from '../../src/types.js';

const SECRET = Buffer.alloc(32, 5);
const PAIR = 'WXYZ-2345';
const PUBLIC = 'http://127.0.0.1:3999';
const ENV = { ICLOUD_MCP_DATA_KEY: 'ab'.repeat(32), ICLOUD_MCP_PUBLIC_URL: PUBLIC, ICLOUD_MCP_DATA_DIR: '/nonexistent-never-used' };

function fakes(creds: VpsCredentials | null = null) {
  const state = { creds, accountClosed: 0, builderCalls: [] as unknown[], storeCreated: 0 };
  const store: VpsStore = {
    loadCredentials: async () => state.creds, saveCredentials: async () => undefined, loadSession: async () => null, saveSession: async () => undefined,
    loadMeta: async () => ({}), saveMeta: async () => undefined,
    loadServerSecrets: async () => ({ secret: SECRET, pairingCode: PAIR }), rotatePairingCode: async () => 'NEW0-0000', wipe: async () => undefined, wipeAccount: async () => undefined,
  };
  const account = {
    status: async () => ({ state: 'needs_login', message: '', mailCalendarContacts: false }),
    close: async () => { state.accountClosed++; }, call: vi.fn(), login: vi.fn(), requestCode: vi.fn(), verifyCode: vi.fn(), setCredentials: vi.fn(), logout: vi.fn(), protocolCreds: vi.fn(),
  } as unknown as VpsAccount;
  const backend = { verify: async () => undefined } as unknown as Backend;
  const deps: VpsDeps = {
    readVpsEnv,
    createVpsStore: () => { state.storeCreated++; return store; },
    createVpsAccount: () => account,
    createLinkSigner,
    createVpsBackend: async () => backend,
    createVpsServerBuilder: async () => (_b, o) => { state.builderCalls.push(o); return new McpServer({ name: 't', version: '1' }); },
  };
  return { state, deps };
}

let running: VpsServer | undefined;
afterEach(async () => { await running?.close(); running = undefined; });

const accessToken = () => createSealer(SECRET).seal('access', { client_id: 'c', aud: `${PUBLIC}/mcp`, scope: 'mcp', jti: 'j' }, 600);

describe('startVpsServer', () => {
  it('listens on a free port of 127.0.0.1 and serves healthz, /, /auth, /download and the OAuth metadata', async () => {
    const { deps } = fakes();
    const lines: string[] = [];
    running = await startVpsServer({ env: ENV, port: 0, host: '127.0.0.1', deps, log: (l) => lines.push(l) });
    expect(running.host).toBe('127.0.0.1');
    expect(running.port).toBeGreaterThan(0);
    const base = `http://127.0.0.1:${running.port}`;
    const h = await fetch(base + '/healthz');
    expect([h.status, await h.text()]).toEqual([200, 'ok']);
    const auth = await fetch(base + '/auth');
    expect(auth.status).toBe(200);
    const html = await auth.text();
    expect(html).toContain('Pairing code');
    expect(html).not.toContain('Apple ID');
    expect((await fetch(base + '/download/not-a-token')).status).toBe(404);
    const prm = await (await fetch(base + '/.well-known/oauth-protected-resource')).json() as { resource: string };
    expect(prm.resource).toBe(`${PUBLIC}/mcp`);
    const as = await (await fetch(base + '/.well-known/oauth-authorization-server')).json() as { issuer: string };
    expect(as.issuer).toBe(PUBLIC);
    expect(lines.join('\n')).toContain('listening on 127.0.0.1:');
    expect(lines.join('\n')).not.toContain(PAIR);
  });

  it('/mcp answers 401 with a WWW-Authenticate header without a token, and with a bad one', async () => {
    const { deps } = fakes();
    running = await startVpsServer({ env: ENV, port: 0, host: '127.0.0.1', deps });
    const url = `http://127.0.0.1:${running.port}/mcp`;
    const none = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toContain(`resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`);
    const bad = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer nope' }, body: '{}' });
    expect(bad.status).toBe(401);
  });

  it('/mcp answers 503 with the VPS message while nothing is set up (no Keychain involved)', async () => {
    const { deps, state } = fakes(null);
    running = await startVpsServer({ env: ENV, port: 0, host: '127.0.0.1', deps });
    const r = await fetch(`http://127.0.0.1:${running.port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken()}` }, body: '{}' });
    expect(r.status).toBe(503);
    const j = await r.json() as { error: { message: string } };
    expect(j.error.message).toBe(NOT_SET_UP_MESSAGE);
    expect(j.error.message).toContain('node dist/index.js setup --mode vps');
    expect(j.error.message).not.toContain('Mac');
    expect(state.builderCalls).toEqual([]);
  });

  it('/mcp serves an authorized request once credentials are stored, with the read-only flag', async () => {
    const { deps, state } = fakes({ appleId: 'a@icloud.com', password: 'pw' });
    running = await startVpsServer({ env: { ...ENV, ICLOUD_MCP_READ_ONLY: '1' }, port: 0, host: '127.0.0.1', deps });
    const r = await fetch(`http://127.0.0.1:${running.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${accessToken()}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    });
    expect(r.status).toBe(200);
    expect(state.builderCalls).toEqual([{ readOnly: true }]);
  });

  it('the pairing code of the store opens /auth', async () => {
    const { deps } = fakes();
    running = await startVpsServer({ env: ENV, port: 0, host: '127.0.0.1', deps });
    const base = `http://127.0.0.1:${running.port}`;
    const csrf = /name="csrf" value="([^"]+)"/.exec(await (await fetch(base + '/auth')).text())![1]!;
    const r = await fetch(base + '/auth', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, pairing_code: PAIR.toLowerCase() }).toString() });
    expect(r.status).toBe(303);
    expect(r.headers.getSetCookie()[0]).toContain('HttpOnly');
  });

  it('refuses to start without ICLOUD_MCP_PUBLIC_URL and creates nothing', async () => {
    const { deps, state } = fakes();
    await expect(startVpsServer({ env: { ICLOUD_MCP_DATA_KEY: ENV.ICLOUD_MCP_DATA_KEY }, deps })).rejects.toThrow(/ICLOUD_MCP_PUBLIC_URL is not set/);
    expect(state.storeCreated).toBe(0);
  });

  it('refuses a missing data key with a message that names it', async () => {
    const { deps } = fakes();
    await expect(startVpsServer({ env: { ICLOUD_MCP_PUBLIC_URL: PUBLIC }, deps })).rejects.toThrow(/ICLOUD_MCP_DATA_KEY/);
  });

  it('closes the account when it cannot listen (port taken)', async () => {
    const a = fakes(); running = await startVpsServer({ env: ENV, port: 0, host: '127.0.0.1', deps: a.deps });
    const b = fakes();
    await expect(startVpsServer({ env: ENV, port: running.port, host: '127.0.0.1', deps: b.deps })).rejects.toThrow(/EADDRINUSE/);
    expect(b.state.accountClosed).toBe(1);
  });

  it('close stops listening and closes the account once', async () => {
    const { deps, state } = fakes();
    const srv = await startVpsServer({ env: ENV, port: 0, host: '127.0.0.1', deps });
    const port = srv.port;
    await srv.close();
    expect(state.accountClosed).toBe(1);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });

  it('uses the host and port of the environment by default', async () => {
    const { deps } = fakes();
    running = await startVpsServer({ env: { ...ENV, ICLOUD_MCP_HOST: '127.0.0.1', ICLOUD_MCP_PORT: '0' }, deps });
    expect(running.host).toBe('127.0.0.1');
    expect((await fetch(`http://127.0.0.1:${running.port}/healthz`)).status).toBe(200);
  });
});

describe('runVpsServer', () => {
  it('prints the connector and /auth URLs but not the pairing code, and exits cleanly on SIGTERM', async () => {
    const { deps, state } = fakes();
    const out: string[] = [];
    const exit = vi.fn();
    const before = process.listenerCount('SIGTERM');
    const intBefore = process.listeners('SIGINT');
    running = await runVpsServer({ env: ENV, port: 0, host: '127.0.0.1', deps, out: (s) => out.push(s), exit });
    const text = out.join('\n');
    expect(text).toContain(`Connector URL: ${PUBLIC}/mcp`);
    expect(text).toContain(`${PUBLIC}/auth`);
    expect(text).not.toContain(PAIR);
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    process.emit('SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(state.accountClosed).toBe(1);
    running = undefined;
    for (const l of process.listeners('SIGINT')) if (!intBefore.includes(l)) process.off('SIGINT', l);
  });
});
