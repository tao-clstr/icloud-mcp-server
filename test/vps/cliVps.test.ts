import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CliEnv } from '../../src/cli.js';
import type { VpsDeps } from '../../src/vps/serveVps.js';
import type { AccountStatus, VpsAccount, VpsStore } from '../../src/vps/types.js';
import { UserError } from '../../src/types.js';

const m = vi.hoisted(() => ({ runVps: vi.fn(async (..._a: unknown[]) => 0), connect: vi.fn(async () => undefined), transport: vi.fn() }));
vi.mock('../../src/vps/cliVps.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/vps/cliVps.js')>('../../src/vps/cliVps.js');
  return { ...actual, runVps: m.runVps };
});
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class { constructor() { m.transport(); } } }));

import { HELP, run } from '../../src/cli.js';
const real = await vi.importActual<typeof import('../../src/vps/cliVps.js')>('../../src/vps/cliVps.js');

let out: string[]; let err: string[];
const mkEnv = (o: { tty?: boolean; env?: NodeJS.ProcessEnv } = {}): CliEnv => ({ out: (s) => out.push(s), err: (s) => err.push(s), stdinIsTTY: !!o.tty, env: o.env ?? {} });
beforeEach(() => { out = []; err = []; m.runVps.mockClear(); m.connect.mockClear(); m.transport.mockClear(); });

describe('routing in cli.ts', () => {
  it.each([
    [['vps', 'serve', '--port', '0'], ['serve', '--port', '0']],
    [['vps', 'status'], ['status']],
    [['vps'], []],
    [['setup', '--mode', 'vps'], ['setup']],
    [['setup', '--mode=vps', '--apple-id', 'a@icloud.com'], ['setup', '--apple-id', 'a@icloud.com']],
    [['setup', '--apple-id', 'a@icloud.com', '--mode', 'vps'], ['setup', '--apple-id', 'a@icloud.com']],
    [['deploy', 'vps', '--print', '--proxy', 'none'], ['deploy', '--print', '--proxy', 'none']],
    [['serve', '--mode', 'vps', '--port', '3001'], ['serve', '--port', '3001']],
    [['serve', '--mode=vps'], ['serve']],
  ])('%j goes to vps %j', async (argv, expected) => {
    const e = mkEnv();
    expect(await run(argv, e)).toBe(0);
    expect(m.runVps).toHaveBeenCalledTimes(1);
    expect(m.runVps).toHaveBeenCalledWith(expected, e);
  });

  it('other modes and commands are not routed to vps', async () => {
    expect(await run(['setup', '--mode', 'icloud'], mkEnv())).toBe(1);
    expect(await run(['deploy', 'nowhere'], mkEnv())).toBe(1);
    expect(m.runVps).not.toHaveBeenCalled();
    expect(real.vpsAlias(['setup'])).toBeUndefined();
    expect(real.vpsAlias(['serve', '--mode', 'x'])).toBeUndefined();
    expect(real.vpsAlias(['status'])).toBeUndefined();
    expect(real.vpsAlias(['deploy', 'cloudflare'])).toBeUndefined();
    expect(real.vpsAlias(['setup', '--mode'])).toBeUndefined();
  });

  it('help lists the vps commands', async () => {
    const e = mkEnv();
    expect(await run(['help'], e)).toBe(0);
    for (const t of ['vps serve', 'vps stdio', 'vps setup', 'vps status', 'vps pairing-code [--rotate]', 'vps logout [--yes]', 'vps healthcheck', 'deploy vps [--out DIR] [--proxy caddy|tailscale|cloudflare|none] [--domain D] [--image NAME] [--force] [--print]', 'setup --mode vps', 'serve --mode vps']) {
      expect(HELP).toContain(t);
    }
    expect(real.VPS_HELP).toContain('vps healthcheck');
  });
});

/* ---------- the commands, with fakes ---------- */
function fakeDeps(over: { status?: Partial<AccountStatus>; creds?: boolean } = {}) {
  const calls: string[] = [];
  const store = {
    loadServerSecrets: async () => ({ secret: Buffer.alloc(32, 1), pairingCode: 'ABCD-2345' }),
    rotatePairingCode: async () => { calls.push('rotate'); return 'NEW0-9999'; },
    wipe: async () => { calls.push('wipe'); },
    wipeAccount: async () => { calls.push('wipeAccount'); },
  } as unknown as VpsStore;
  const account = {
    status: vi.fn(async (): Promise<AccountStatus> => ({ state: 'ok', appleId: 'j***@icloud.com', trustedAt: '2026-12-01T00:00:00Z', estimatedExpiry: '2027-01-30T00:00:00Z', daysLeft: 44, lastOkAt: '2026-12-17T09:00:00Z', authUrl: 'https://x.example/auth', message: 'All good.', mailCalendarContacts: true, ...over.status })),
    logout: vi.fn(async () => { calls.push('logout'); }),
    close: vi.fn(async () => { calls.push('close'); }),
    setCredentials: vi.fn(async () => ({ state: 'ok' as const })),
  } as unknown as VpsAccount;
  const builderOpts: unknown[] = [];
  const server = { connect: m.connect };
  const deps: VpsDeps = {
    readVpsEnv: (env) => { if (!env.ICLOUD_MCP_DATA_KEY) throw new UserError('ICLOUD_MCP_DATA_KEY must be 32 random bytes'); return { dataDir: '/x', dataKey: Buffer.alloc(32), publicUrl: 'https://x.example', host: '0.0.0.0', port: 3000, readOnly: env.ICLOUD_MCP_READ_ONLY === '1', toolsets: [], allowSend: true, allowFilesWrite: false, python: 'python3', keepaliveHours: 6 }; },
    createVpsStore: () => store,
    createVpsAccount: () => account,
    createLinkSigner: () => ({ create: () => ({ token: 't', expiresAt: '' }), open: () => { throw new Error('x'); } }),
    createVpsBackend: async () => ({}) as never,
    createVpsServerBuilder: async () => (_b, o) => { builderOpts.push(o); return server as never; },
  };
  return { deps, calls, account, store, builderOpts };
}
const ENV = { ICLOUD_MCP_DATA_KEY: 'ab'.repeat(32) };

describe('vps commands', () => {
  it('help and unknown commands', async () => {
    expect(await real.runVps([], mkEnv())).toBe(0);
    expect(out.join('\n')).toContain('vps healthcheck');
    await expect(real.runVps(['nope'], mkEnv(), { deps: fakeDeps().deps })).rejects.toThrow(/Unknown command: vps nope/);
  });

  it('status prints the state and the estimate; --refresh asks Apple', async () => {
    const f = fakeDeps();
    expect(await real.runVps(['status'], mkEnv({ env: ENV }), { deps: f.deps })).toBe(0);
    const text = out.join('\n');
    for (const t of ['State: ok', 'Apple ID: j***@icloud.com', 'Trusted since: 2026-12-01', 'Estimated expiry: 2027-01-30 (44 days left, an estimate)', 'Mail, Calendar, Contacts: on', 'Sign-in page: https://x.example/auth']) expect(text).toContain(t);
    expect(f.account.status).toHaveBeenLastCalledWith(undefined);
    await real.runVps(['status', '--refresh'], mkEnv({ env: ENV }), { deps: f.deps });
    expect(f.account.status).toHaveBeenLastCalledWith({ refresh: true });
    expect(f.calls).toEqual(['close', 'close']);
  });

  it('a missing data key is a clear error', async () => {
    await expect(real.runVps(['status'], mkEnv(), { deps: fakeDeps().deps })).rejects.toThrow('ICLOUD_MCP_DATA_KEY');
  });

  it('pairing-code prints the code; --rotate prints the new one and says to restart', async () => {
    const f = fakeDeps();
    await real.runVps(['pairing-code'], mkEnv({ env: ENV }), { deps: f.deps });
    expect(out).toEqual(['ABCD-2345']);
    out.length = 0;
    await real.runVps(['pairing-code', '--rotate'], mkEnv({ env: ENV }), { deps: f.deps });
    expect(out).toEqual(['NEW0-9999']);
    expect(err.join('\n')).toContain('Restart the server');
  });

  it('logout refuses without --yes when there is no TTY, and deletes nothing', async () => {
    const f = fakeDeps();
    await expect(real.runVps(['logout'], mkEnv({ env: ENV }), { deps: f.deps })).rejects.toThrow(/Re-run with --yes/);
    expect(f.calls).toEqual([]);
  });
  it('logout --yes signs out, then wipes the store', async () => {
    const f = fakeDeps();
    expect(await real.runVps(['logout', '--yes'], mkEnv({ env: ENV }), { deps: f.deps })).toBe(0);
    expect(f.calls).toEqual(['logout', 'close', 'wipe']);
    expect(out.join('\n')).toContain('deleted everything');
  });
  it('logout on a TTY asks first; no cancels', async () => {
    const f = fakeDeps();
    await real.runVps(['logout'], mkEnv({ env: ENV, tty: true }), { deps: f.deps, confirm: async () => false });
    expect(f.calls).toEqual([]);
    expect(out).toEqual(['Cancelled.']);
    await real.runVps(['logout'], mkEnv({ env: ENV, tty: true }), { deps: f.deps, confirm: async () => true });
    expect(f.calls).toContain('wipe');
  });
  it('logout still wipes when Apple cannot be reached', async () => {
    const f = fakeDeps();
    (f.account.logout as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('offline'));
    await real.runVps(['logout', '--yes'], mkEnv({ env: ENV }), { deps: f.deps });
    expect(f.calls).toContain('wipe');
  });

  it('serve forwards the port, the host, the environment and the dependencies', async () => {
    const f = fakeDeps();
    const runServer = vi.fn(async () => ({}) as never);
    await real.runVps(['serve', '--port', '4000', '--host', '127.0.0.1'], mkEnv({ env: ENV }), { deps: f.deps, runServer });
    expect(runServer).toHaveBeenCalledWith(expect.objectContaining({ env: ENV, port: 4000, host: '127.0.0.1', deps: f.deps }));
    await real.runVps(['serve'], mkEnv({ env: ENV }), { deps: f.deps, runServer });
    expect(runServer.mock.calls[1]![0]).not.toHaveProperty('port');
    await expect(real.runVps(['serve', '--port', 'abc'], mkEnv({ env: ENV }), { deps: f.deps, runServer })).rejects.toThrow(/port number/);
    await expect(real.runVps(['serve', '--bogus'], mkEnv({ env: ENV }), { deps: f.deps, runServer })).rejects.toThrow(/Unknown option|bogus/);
  });

  it('stdio builds the same server and connects it to stdio, read-only from the environment', async () => {
    const f = fakeDeps();
    await real.runVps(['stdio'], mkEnv({ env: { ...ENV, ICLOUD_MCP_READ_ONLY: '1' } }), { deps: f.deps });
    expect(f.builderOpts).toEqual([{ readOnly: true }]);
    expect(m.transport).toHaveBeenCalledTimes(1);
    expect(m.connect).toHaveBeenCalledTimes(1);
    expect(out).toEqual([]);
  });

  it('setup runs the console flow against the account', async () => {
    const f = fakeDeps();
    const asked: string[] = [];
    const io = { out: (s: string) => out.push(s), prompt: async (q: string) => { asked.push(q); return ''; }, promptHidden: async (q: string) => { asked.push(q); return /^Apple ID password/.test(q) ? 'pw-123' : ''; } };
    expect(await real.runVps(['setup', '--apple-id', 'a@icloud.com'], mkEnv({ env: ENV }), { deps: f.deps, setupIO: io })).toBe(0);
    expect(f.account.setCredentials).toHaveBeenCalledWith({ appleId: 'a@icloud.com', password: 'pw-123' });
    expect(out.join('\n')).toContain('State: ok');
    expect(out.join('\n')).toContain('Pairing code: ABCD-2345');
    expect(f.calls).toContain('close');
    expect(out.join('\n')).not.toContain('pw-123');
  });
});

describe('vps deploy', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), 'icmcp-clivps-'));
    mkdirSync(path.join(tmp, 'pkg', 'docker'), { recursive: true });
    for (const [k, v] of Object.entries({ 'docker-compose.yml': 'services:\n  a:\n    build:\n      context: ..\n    image: i:l\n', 'compose.cloudflared.yml': 'x: 1\n', '.env.example': 'ICLOUD_MCP_DATA_KEY=\nICLOUD_MCP_PUBLIC_URL=\n' })) writeFileSync(path.join(tmp, 'pkg', 'docker', k), v);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('writes the folder under --out (relative to the working directory)', async () => {
    await real.runVps(['deploy', '--out', 'here', '--proxy', 'cloudflare', '--domain', 'mcp.example.com'], mkEnv(), { deploy: { packageRoot: path.join(tmp, 'pkg'), cwd: tmp } });
    expect(readdirSync(path.join(tmp, 'here')).sort()).toEqual(['.env', 'compose.cloudflared.yml', 'docker-compose.yml']);
    expect(out.join('\n')).toContain('docker compose up -d --build');
  });
  it('--print writes nothing', async () => {
    await real.runVps(['deploy', '--print', '--proxy', 'none'], mkEnv(), { deploy: { packageRoot: path.join(tmp, 'pkg'), cwd: tmp } });
    expect(existsSync(path.join(tmp, 'icloud-mcp-vps'))).toBe(false);
    expect(readFileSync(path.join(tmp, 'pkg', 'docker', '.env.example'), 'utf8')).toBe('ICLOUD_MCP_DATA_KEY=\nICLOUD_MCP_PUBLIC_URL=\n');
    expect(out.join('\n')).toContain('--- .env (mode 600) ---');
  });
  it('rejects an unknown proxy', async () => {
    await expect(real.runVps(['deploy', '--proxy', 'nginx'], mkEnv(), { deploy: { packageRoot: path.join(tmp, 'pkg'), cwd: tmp } })).rejects.toThrow(/--proxy must be one of/);
  });
});

describe('vps healthcheck', () => {
  let srv: Server | undefined;
  afterEach(async () => { await new Promise<void>((r) => srv ? (srv.close(() => r()), srv.closeAllConnections()) : r()); srv = undefined; });
  const listen = (status: number) => new Promise<number>((resolve) => { srv = createServer((req, res) => { res.statusCode = req.url === '/healthz' ? status : 404; res.end('ok'); }).listen(0, '127.0.0.1', () => resolve((srv!.address() as AddressInfo).port)); });

  it('exits 0 when /healthz answers', async () => {
    const port = await listen(200);
    expect(await real.runVps(['healthcheck'], mkEnv({ env: { ICLOUD_MCP_PORT: String(port) } }))).toBe(0);
    expect(out).toEqual(['ok']);
  });
  it('reads PORT when ICLOUD_MCP_PORT is not set', async () => {
    const port = await listen(200);
    expect(await real.runVps(['healthcheck'], mkEnv({ env: { PORT: String(port) } }))).toBe(0);
  });
  it('exits 1 on a bad status and when nothing listens', async () => {
    const port = await listen(503);
    expect(await real.runVps(['healthcheck'], mkEnv({ env: { ICLOUD_MCP_PORT: String(port) } }))).toBe(1);
    expect(err.join('\n')).toContain('503');
    await new Promise<void>((r) => { srv!.close(() => r()); srv!.closeAllConnections(); }); srv = undefined;
    expect(await real.runVps(['healthcheck'], mkEnv({ env: { ICLOUD_MCP_PORT: String(port) } }))).toBe(1);
    expect(err.join('\n')).toContain('nothing answers');
  });
  it('uses the injected fetch and 127.0.0.1:3000 by default, and needs no data key', async () => {
    const fetchFn = vi.fn(async () => new Response('ok', { status: 200 }));
    expect(await real.runVps(['healthcheck'], mkEnv(), { fetch: fetchFn as unknown as typeof fetch })).toBe(0);
    expect(fetchFn.mock.calls[0]![0]).toBe('http://127.0.0.1:3000/healthz');
  });
});
