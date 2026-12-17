import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { delimiter, join } from 'node:path';
import {
  findCloudflared,
  findTailscaleBinary,
  parseFunnelStatus,
  resetDeps,
  setDeps,
  setupHelp,
  startTunnel,
  tunnelStatus,
  type ChildLike,
  type ExecFn,
  type ExecResult,
} from '../src/tunnel.js';

const TS = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

const STATUS_RUNNING = JSON.stringify({
  Version: '1.80.0',
  BackendState: 'Running',
  Self: { ID: 'n1', HostName: 'my-mac', DNSName: 'my-mac.tail1234.ts.net.', Online: true },
  CertDomains: ['my-mac.tail1234.ts.net'],
  CurrentTailnet: { Name: 'user@example.com', MagicDNSSuffix: 'tail1234.ts.net', MagicDNSEnabled: true },
});

const FUNNEL_STATUS_ON = `# Funnel on:
#     - https://my-mac.tail1234.ts.net

https://my-mac.tail1234.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:8787
`;

const ok = (stdout = '', stderr = ''): ExecResult => ({ stdout, stderr, code: 0 });

interface Call {
  file: string;
  args: string[];
}
function fakeExec(handler: (file: string, args: string[]) => ExecResult): { fn: ExecFn; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fn: async (file, args) => {
      calls.push({ file, args });
      return handler(file, args);
    },
  };
}

class FakeChild extends EventEmitter implements ChildLike {
  stdout = new EventEmitter() as unknown as ChildLike['stdout'];
  stderr = new EventEmitter() as unknown as ChildLike['stderr'];
  signals: string[] = [];
  autoExitOn: string | null = 'SIGTERM';
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    if (this.autoExitOn === signal) queueMicrotask(() => this.emit('exit', null, signal));
    return true;
  }
  say(line: string): void {
    (this.stderr as unknown as EventEmitter).emit('data', Buffer.from(line + '\n'));
  }
}

const withTailscale = (): void => setDeps({ exists: (p) => p === TS, env: { PATH: '/nonexistent' } });

beforeEach(() => resetDeps());
afterEach(() => resetDeps());

describe('binary lookup', () => {
  it('finds tailscale in PATH first, then the app bundle, else null', () => {
    const inPath = join('/opt/bin', 'tailscale');
    setDeps({ exists: (p) => p === inPath, env: { PATH: ['/x', '/opt/bin'].join(delimiter) } });
    expect(findTailscaleBinary()).toBe(inPath);
    setDeps({ exists: (p) => p === TS, env: { PATH: '/x' } });
    expect(findTailscaleBinary()).toBe(TS);
    setDeps({ exists: () => false });
    expect(findTailscaleBinary()).toBeNull();
  });
  it('finds cloudflared in ~/.local/bin', () => {
    const local = join('/home/u', '.local', 'bin', 'cloudflared');
    setDeps({ exists: (p) => p === local, env: { PATH: '/x' }, home: '/home/u' });
    expect(findCloudflared()).toBe(local);
    setDeps({ exists: () => false });
    expect(findCloudflared()).toBeNull();
  });
});

describe('none', () => {
  it('returns the local URL and a no-op stop', async () => {
    const t = await startTunnel({ kind: 'none', port: 8787 });
    expect(t.publicUrl).toBe('http://127.0.0.1:8787');
    await t.stop();
    const s = await tunnelStatus({ kind: 'none', port: 8787 });
    expect(s.kind).toBe('none');
  });
});

describe('tailscale', () => {
  it('parses status --json, strips the trailing dot and starts the funnel', async () => {
    withTailscale();
    const ex = fakeExec((_f, a) => (a[0] === 'status' ? ok(STATUS_RUNNING) : ok('Available on the internet:\n')));
    setDeps({ exec: ex.fn });
    const t = await startTunnel({ kind: 'tailscale', port: 8787 });
    expect(t.publicUrl).toBe('https://my-mac.tail1234.ts.net');
    expect(ex.calls[0]).toEqual({ file: TS, args: ['status', '--json'] });
    expect(ex.calls[1]).toEqual({ file: TS, args: ['funnel', '--bg', '8787'] });
  });

  it('stop() runs "funnel --https=443 off"', async () => {
    withTailscale();
    const ex = fakeExec((_f, a) => (a[0] === 'status' ? ok(STATUS_RUNNING) : ok()));
    setDeps({ exec: ex.fn });
    const t = await startTunnel({ kind: 'tailscale', port: 8787 });
    await t.stop();
    expect(ex.calls.at(-1)).toEqual({ file: TS, args: ['funnel', '--https=443', 'off'] });
  });

  it('stop() falls back to "funnel reset" when off is rejected', async () => {
    withTailscale();
    const ex = fakeExec((_f, a) => {
      if (a[0] === 'status') return ok(STATUS_RUNNING);
      if (a.includes('off')) return { stdout: '', stderr: 'unknown', code: 1 };
      return ok();
    });
    setDeps({ exec: ex.fn });
    const t = await startTunnel({ kind: 'tailscale', port: 8787 });
    await t.stop();
    expect(ex.calls.at(-1)?.args).toEqual(['funnel', 'reset']);
  });

  it('errors clearly when Tailscale is not installed', async () => {
    setDeps({ exists: () => false, env: { PATH: '' } });
    const ex = fakeExec(() => ok());
    setDeps({ exec: ex.fn });
    await expect(startTunnel({ kind: 'tailscale', port: 1 })).rejects.toThrow(/Tailscale is not installed/);
    expect(ex.calls).toHaveLength(0);
  });

  it('errors clearly when logged out (NeedsLogin)', async () => {
    withTailscale();
    setDeps({ exec: fakeExec(() => ok(JSON.stringify({ BackendState: 'NeedsLogin', Self: null }))).fn });
    await expect(startTunnel({ kind: 'tailscale', port: 8787 })).rejects.toThrow(/not connected \(state: NeedsLogin\)/);
  });

  it('errors when MagicDNS is off or HTTPS certificates are missing', async () => {
    withTailscale();
    const base = JSON.parse(STATUS_RUNNING) as Record<string, unknown>;
    setDeps({ exec: fakeExec(() => ok(JSON.stringify({ ...base, CurrentTailnet: { MagicDNSEnabled: false } }))).fn });
    await expect(startTunnel({ kind: 'tailscale', port: 8787 })).rejects.toThrow(/MagicDNS is not enabled/);
    setDeps({ exec: fakeExec(() => ok(JSON.stringify({ ...base, CertDomains: [] }))).fn });
    await expect(startTunnel({ kind: 'tailscale', port: 8787 })).rejects.toThrow(/HTTPS certificates are not enabled/);
  });

  it('surfaces the Funnel approval URL', async () => {
    withTailscale();
    const link = 'https://login.tailscale.com/f/funnel?node=nABC123';
    const ex = fakeExec((_f, a) =>
      a[0] === 'status'
        ? ok(STATUS_RUNNING)
        : { stdout: '', stderr: `Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         ${link}\n`, code: 1 },
    );
    setDeps({ exec: ex.fn });
    const err = await startTunnel({ kind: 'tailscale', port: 8787 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(link);
    expect((err as Error).message).toMatch(/Funnel is not enabled/);
  });

  it('parses funnel status', () => {
    expect(parseFunnelStatus(FUNNEL_STATUS_ON, 8787)).toEqual({
      on: true,
      proxiesToPort: true,
      url: 'https://my-mac.tail1234.ts.net',
    });
    expect(parseFunnelStatus(FUNNEL_STATUS_ON, 9999).proxiesToPort).toBe(false);
    expect(parseFunnelStatus('No serve config\n', 8787).on).toBe(false);
    expect(parseFunnelStatus('https://my-mac.tail1234.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:8787\n', 8787).on).toBe(false);
  });

  it('tunnelStatus reports running / not running', async () => {
    withTailscale();
    setDeps({ exec: fakeExec((_f, a) => (a[0] === 'status' ? ok(STATUS_RUNNING) : ok(FUNNEL_STATUS_ON))).fn });
    const s = await tunnelStatus({ kind: 'tailscale', port: 8787 });
    expect(s).toMatchObject({ kind: 'tailscale', running: true, publicUrl: 'https://my-mac.tail1234.ts.net' });
    setDeps({ exec: fakeExec((_f, a) => (a[0] === 'status' ? ok(STATUS_RUNNING) : ok('No serve config\n'))).fn });
    expect((await tunnelStatus({ kind: 'tailscale', port: 8787 })).running).toBe(false);
    setDeps({ exists: () => false, env: { PATH: '' } });
    const missing = await tunnelStatus({ kind: 'tailscale', port: 8787 });
    expect(missing.running).toBe(false);
    expect(missing.detail).toMatch(/not installed/);
  });
});

describe('cloudflare', () => {
  const cfg = { kind: 'cloudflare' as const, port: 8787, cloudflare: { tunnelName: 'icloud', hostname: 'mcp.example.com' } };
  const prep = (child: FakeChild, extra: Partial<Parameters<typeof setDeps>[0]> = {}): { spawned: Call[] } => {
    const spawned: Call[] = [];
    setDeps({
      exists: (p) => p === join('/opt/homebrew/bin', 'cloudflared'),
      env: { PATH: '/x' },
      spawn: (file, args) => {
        spawned.push({ file, args });
        return child;
      },
      ...extra,
    });
    return { spawned };
  };

  it('resolves with the hostname URL once a connection is registered, and stop() sends SIGTERM', async () => {
    const child = new FakeChild();
    const { spawned } = prep(child);
    const p = startTunnel(cfg);
    child.say('INF Starting tunnel');
    child.say('INF Registered tunnel connection connIndex=0');
    const t = await p;
    expect(t.publicUrl).toBe('https://mcp.example.com');
    expect(spawned[0]).toEqual({
      file: join('/opt/homebrew/bin', 'cloudflared'),
      args: ['tunnel', '--no-autoupdate', 'run', '--url', 'http://127.0.0.1:8787', 'icloud'],
    });
    expect((await tunnelStatus(cfg)).running).toBe(true);
    await t.stop();
    expect(child.signals).toEqual(['SIGTERM']);
    expect((await tunnelStatus(cfg)).running).toBe(false);
  });

  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    const child = new FakeChild();
    child.autoExitOn = 'SIGKILL';
    prep(child, { killGraceMs: 20 });
    const p = startTunnel(cfg);
    child.say('Registered tunnel connection');
    const t = await p;
    await t.stop();
    expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('times out and kills the child', async () => {
    const child = new FakeChild();
    prep(child, { readyTimeoutMs: 30 });
    await expect(startTunnel(cfg)).rejects.toThrow(/did not report "Registered tunnel connection"/);
    expect(child.signals).toContain('SIGTERM');
  });

  it('rejects if the child dies before being ready, and reports a later death', async () => {
    const dead = new FakeChild();
    prep(dead);
    const p = startTunnel(cfg);
    dead.say('ERR tunnel not found');
    dead.emit('exit', 1, null);
    await expect(p).rejects.toThrow(/exited before the tunnel was ready.*tunnel not found/);

    const child = new FakeChild();
    prep(child);
    const logs: string[] = [];
    const p2 = startTunnel(cfg, (l) => logs.push(l));
    child.say('Registered tunnel connection');
    const t = await p2;
    const exits: unknown[] = [];
    t.onExit?.((i) => exits.push(i));
    child.emit('exit', 2, null);
    expect(exits).toEqual([{ code: 2, signal: null }]);
    expect(logs.some((l) => l.includes('exited'))).toBe(true);
  });

  it('refuses trycloudflare.com quick tunnels without spawning', async () => {
    const child = new FakeChild();
    const { spawned } = prep(child);
    await expect(
      startTunnel({ ...cfg, cloudflare: { tunnelName: 'x', hostname: 'foo-bar.trycloudflare.com' } }),
    ).rejects.toThrow(/Quick tunnels \(trycloudflare\.com\) are refused/);
    expect(spawned).toHaveLength(0);
  });

  it('errors when cloudflared is missing or the config is incomplete', async () => {
    setDeps({ exists: () => false, env: { PATH: '' } });
    await expect(startTunnel(cfg)).rejects.toThrow(/cloudflared is not installed/);
    await expect(startTunnel({ kind: 'cloudflare', port: 1 })).rejects.toThrow(/requires cloudflare\.tunnelName/);
    await expect(
      startTunnel({ ...cfg, cloudflare: { tunnelName: 'a', hostname: 'https://x.example.com/p' } }),
    ).rejects.toThrow(/Invalid Cloudflare hostname/);
  });
});

describe('setupHelp', () => {
  it('documents each kind', () => {
    expect(setupHelp('tailscale')).toMatch(/MagicDNS[\s\S]*Funnel[\s\S]*icloud-mcp-server serve/);
    const cf = setupHelp('cloudflare');
    expect(cf).toContain('cloudflared tunnel login');
    expect(cf).toContain('cloudflared tunnel create');
    expect(cf).toContain('cloudflared tunnel route dns');
    expect(cf).toMatch(/trycloudflare\.com.*NOT supported/);
    expect(setupHelp('none')).toContain('127.0.0.1');
  });
});
