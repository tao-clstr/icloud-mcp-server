// Tunnel helpers: expose the local HTTP server to claude.ai through a FREE tunnel
// with a STABLE public URL (Tailscale Funnel by default, named Cloudflare tunnel as
// an alternative). Every external call goes through execFile / spawn (never a shell)
// and both are injectable so tests never run anything real.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export type TunnelKind = 'tailscale' | 'cloudflare' | 'none';
export interface TunnelConfig {
  kind: TunnelKind;
  port: number;
  cloudflare?: { tunnelName: string; hostname: string };
}
export interface RunningTunnel {
  publicUrl: string;
  stop(): Promise<void>;
  /** Optional: called if the underlying process dies on its own (cloudflare). */
  onExit?(cb: (info: { code: number | null; signal: string | null }) => void): void;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** Exit code; null when the process could not be started or was killed. */
  code: number | null;
  /** Set when the binary could not be started (e.g. ENOENT). */
  spawnError?: string;
}
export type ExecFn = (file: string, args: string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>;

/** Minimal child-process surface used here (a fake can implement it in tests). */
export interface ChildLike {
  stdout: { on(ev: 'data', cb: (b: Buffer | string) => void): unknown } | null;
  stderr: { on(ev: 'data', cb: (b: Buffer | string) => void): unknown } | null;
  on(ev: 'exit', cb: (code: number | null, signal: string | null) => void): unknown;
  on(ev: 'error', cb: (e: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}
export type SpawnFn = (file: string, args: string[]) => ChildLike;

interface Deps {
  exec: ExecFn;
  spawn: SpawnFn;
  exists: (p: string) => boolean;
  env: NodeJS.ProcessEnv;
  home: string;
  readyTimeoutMs: number;
  killGraceMs: number;
}

const defaultExec: ExecFn = (file, args, opts) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: opts?.timeoutMs ?? 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: String(stdout), stderr: String(stderr), code: 0 });
      const e = err as NodeJS.ErrnoException & { code?: number | string };
      if (typeof e.code === 'number') return resolve({ stdout: String(stdout), stderr: String(stderr), code: e.code });
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code: null, spawnError: e.message });
    });
  });

const defaultSpawn: SpawnFn = (file, args) =>
  spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false }) as unknown as ChildProcess as unknown as ChildLike;

const realDeps = (): Deps => ({
  exec: defaultExec,
  spawn: defaultSpawn,
  exists: existsSync,
  env: process.env,
  home: homedir(),
  readyTimeoutMs: 30_000,
  killGraceMs: 5_000,
});
let deps: Deps = realDeps();

/** Replace the command executor (tests). */
export function setExec(fn: ExecFn): void {
  deps.exec = fn;
}
/** Override any dependency (tests). */
export function setDeps(partial: Partial<Deps>): void {
  deps = { ...deps, ...partial };
}
/** Restore the real dependencies. */
export function resetDeps(): void {
  deps = realDeps();
  active.clear();
}

const TAILSCALE_APP = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

/** File names a binary can have: on Windows an executable carries `.exe`; the bare name is always tried last. */
const binNames = (name: string): string[] => (process.platform === 'win32' ? [`${name}.exe`, name] : [name]);

function findInPath(name: string): string | null {
  for (const dir of (deps.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const n of binNames(name)) {
      const p = join(dir, n);
      if (deps.exists(p)) return p;
    }
  }
  return null;
}

export function findTailscaleBinary(): string | null {
  const fromPath = findInPath('tailscale');
  if (fromPath) return fromPath;
  return deps.exists(TAILSCALE_APP) ? TAILSCALE_APP : null;
}

export function findCloudflared(): string | null {
  const fromPath = findInPath('cloudflared');
  if (fromPath) return fromPath;
  for (const dir of [join(deps.home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']) {
    for (const n of binNames('cloudflared')) {
      const p = join(dir, n);
      if (deps.exists(p)) return p;
    }
  }
  return null;
}

function checkPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${String(port)}`);
}

const combined = (r: ExecResult): string => `${r.stdout}\n${r.stderr}`.trim();
const URL_RE = /https?:\/\/[^\s"'<>)]+/g;

// ---------------------------------------------------------------- Tailscale

interface TailscaleInfo {
  bin: string;
  dnsName: string;
  publicUrl: string;
}

async function tailscaleInfo(): Promise<TailscaleInfo> {
  const bin = findTailscaleBinary();
  if (!bin) throw new Error('Tailscale is not installed. ' + setupHelp('tailscale'));
  const r = await deps.exec(bin, ['status', '--json']);
  if (r.spawnError) throw new Error(`Could not run Tailscale (${r.spawnError}).`);
  let st: {
    BackendState?: string;
    Self?: { DNSName?: string };
    CurrentTailnet?: { MagicDNSEnabled?: boolean };
    CertDomains?: string[] | null;
  };
  try {
    st = JSON.parse(r.stdout) as typeof st;
  } catch {
    throw new Error(`Tailscale returned unreadable status output (exit ${String(r.code)}): ${combined(r).slice(0, 300)}`);
  }
  if (st.BackendState !== 'Running') {
    throw new Error(
      `Tailscale is not connected (state: ${st.BackendState ?? 'unknown'}). Open the Tailscale app and sign in / connect, then retry.`,
    );
  }
  const dns = (st.Self?.DNSName ?? '').replace(/\.$/, '');
  if (!dns || st.CurrentTailnet?.MagicDNSEnabled === false) {
    throw new Error(
      'MagicDNS is not enabled for this tailnet. Enable MagicDNS and HTTPS certificates in the Tailscale admin console (DNS page).',
    );
  }
  if (Array.isArray(st.CertDomains) && st.CertDomains.length === 0) {
    throw new Error(
      'HTTPS certificates are not enabled for this tailnet. Enable "HTTPS Certificates" in the Tailscale admin console (DNS page).',
    );
  }
  return { bin, dnsName: dns, publicUrl: `https://${dns}` };
}

export interface FunnelStatus {
  on: boolean;
  proxiesToPort: boolean;
  url?: string;
}

/** Parse the text output of `tailscale funnel status`. */
export function parseFunnelStatus(text: string, port: number, dnsName?: string): FunnelStatus {
  const lines = text.split(/\r?\n/);
  let url: string | undefined;
  let on = false;
  let proxies = false;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(https:\/\/[^\s]+?)(?::443)?\s+\(Funnel on\)/.exec(lines[i]);
    if (!m) continue;
    if (dnsName && m[1].toLowerCase() !== `https://${dnsName.toLowerCase()}`) continue;
    on = true;
    url = m[1];
    // The handlers follow the URL line until the next blank line / next URL block.
    for (let j = i + 1; j < lines.length && lines[j].trim() !== '' && !/^\s*https?:\/\//.test(lines[j]); j++) {
      const p = /proxy\s+https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/.exec(lines[j]);
      if (p && Number(p[1]) === port) proxies = true;
    }
    break;
  }
  return { on, proxiesToPort: proxies, url };
}

async function startTailscale(cfg: TunnelConfig, log: (l: string) => void): Promise<RunningTunnel> {
  const info = await tailscaleInfo();
  log(`Tailscale: starting Funnel for ${info.publicUrl} -> http://127.0.0.1:${cfg.port}`);
  const r = await deps.exec(info.bin, ['funnel', '--bg', String(cfg.port)], { timeoutMs: 30_000 });
  const out = combined(r);
  if (r.spawnError) throw new Error(`Could not run "tailscale funnel" (${r.spawnError}).`);
  if (/funnel is not enabled|not enabled on your tailnet/i.test(out) || (r.code !== 0 && /login\.tailscale\.com\/f\/funnel/.test(out))) {
    const link = out.match(URL_RE)?.find((u) => /tailscale\.com/.test(u));
    throw new Error(
      'Funnel is not enabled on your tailnet. Open this link yourself to approve it (one-time action), then run the command again' +
        (link ? `: ${link}` : ' (see https://tailscale.com/kb/1223/funnel).'),
    );
  }
  if (/https.*not enabled|enable https|HTTPS (certificates )?(is|are) not enabled/i.test(out)) {
    throw new Error(
      'HTTPS certificates are not enabled for this tailnet. Enable MagicDNS and HTTPS in the Tailscale admin console, then retry.\n' +
        out.slice(0, 400),
    );
  }
  if (r.code !== 0) throw new Error(`"tailscale funnel --bg ${cfg.port}" failed (exit ${String(r.code)}): ${out.slice(0, 500)}`);
  log(`Tailscale: Funnel active at ${info.publicUrl}`);
  return {
    publicUrl: info.publicUrl,
    async stop() {
      // `off` is the long-standing syntax; `funnel --help` of recent versions only
      // lists `reset`, so fall back to it if `off` is rejected.
      const off = await deps.exec(info.bin, ['funnel', '--https=443', 'off']);
      if (!off.spawnError && off.code === 0) return;
      const reset = await deps.exec(info.bin, ['funnel', 'reset']);
      if (reset.spawnError || reset.code !== 0) {
        throw new Error(`Could not stop Funnel: ${combined(reset).slice(0, 300) || reset.spawnError || 'unknown error'}`);
      }
    },
  };
}

async function statusTailscale(cfg: TunnelConfig): Promise<{ running: boolean; publicUrl?: string; detail: string }> {
  let info: TailscaleInfo;
  try {
    info = await tailscaleInfo();
  } catch (e) {
    return { running: false, detail: (e as Error).message };
  }
  const r = await deps.exec(info.bin, ['funnel', 'status']);
  if (r.spawnError) return { running: false, detail: `Could not run "tailscale funnel status" (${r.spawnError}).` };
  const fs = parseFunnelStatus(r.stdout, cfg.port, info.dnsName);
  if (fs.on && fs.proxiesToPort) {
    return { running: true, publicUrl: info.publicUrl, detail: `Funnel on, ${info.publicUrl} -> 127.0.0.1:${cfg.port}` };
  }
  if (fs.on) {
    return { running: false, publicUrl: info.publicUrl, detail: `Funnel is on for ${info.publicUrl} but does not proxy to 127.0.0.1:${cfg.port}.` };
  }
  return { running: false, publicUrl: info.publicUrl, detail: 'Funnel is not active. Run "icloud-mcp-server serve" to start it.' };
}

// --------------------------------------------------------------- Cloudflare

interface ActiveCf {
  child: ChildLike;
  exited: boolean;
}
const active = new Map<string, ActiveCf>();

function validateCloudflare(cfg: TunnelConfig): { tunnelName: string; hostname: string } {
  const c = cfg.cloudflare;
  if (!c || !c.tunnelName || !c.hostname) {
    throw new Error('Cloudflare tunnel requires cloudflare.tunnelName and cloudflare.hostname. ' + setupHelp('cloudflare'));
  }
  const host = c.hostname.trim().toLowerCase();
  if (/trycloudflare\.com$/.test(host) || /trycloudflare\.com/.test(c.tunnelName.toLowerCase())) {
    throw new Error(
      'Quick tunnels (trycloudflare.com) are refused: their URL changes at every start, which breaks the claude.ai connector. ' +
        'Use a NAMED tunnel with your own hostname. ' + setupHelp('cloudflare'),
    );
  }
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(host)) {
    throw new Error(`Invalid Cloudflare hostname "${c.hostname}": expected a bare host name such as mcp.example.com.`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(c.tunnelName)) {
    throw new Error(`Invalid Cloudflare tunnel name "${c.tunnelName}".`);
  }
  return { tunnelName: c.tunnelName, hostname: host };
}

function startCloudflare(cfg: TunnelConfig, log: (l: string) => void): Promise<RunningTunnel> {
  const { tunnelName, hostname } = validateCloudflare(cfg);
  const bin = findCloudflared();
  if (!bin) throw new Error('cloudflared is not installed. ' + setupHelp('cloudflare'));
  const args = ['tunnel', '--no-autoupdate', 'run', '--url', `http://127.0.0.1:${cfg.port}`, tunnelName];
  log(`cloudflared: starting named tunnel "${tunnelName}" for https://${hostname}`);
  const child = deps.spawn(bin, args);
  const state: ActiveCf = { child, exited: false };
  const key = `${tunnelName}:${cfg.port}`;
  const exitCbs: Array<(i: { code: number | null; signal: string | null }) => void> = [];
  const tail: string[] = [];

  return new Promise<RunningTunnel>((resolve, reject) => {
    let ready = false;
    let settled = false;
    const readyTimeoutMs = deps.readyTimeoutMs;
    const killGraceMs = deps.killGraceMs;
    const onData = (b: Buffer | string): void => {
      for (const line of String(b).split(/\r?\n/)) {
        if (!line.trim()) continue;
        tail.push(line);
        if (tail.length > 20) tail.shift();
        log(`cloudflared: ${line}`);
        if (!ready && /Registered tunnel connection/i.test(line)) {
          ready = true;
          settled = true;
          clearTimeout(timer);
          active.set(key, state);
          resolve(running);
        }
      }
    };
    const kill = (): Promise<void> =>
      new Promise<void>((res) => {
        if (state.exited) return res();
        const grace = setTimeout(() => {
          if (!state.exited) child.kill('SIGKILL');
        }, killGraceMs);
        child.on('exit', () => {
          clearTimeout(grace);
          res();
        });
        child.kill('SIGTERM');
      });
    const running: RunningTunnel = {
      publicUrl: `https://${hostname}`,
      async stop() {
        await kill();
        active.delete(key);
      },
      onExit(cb) {
        exitCbs.push(cb);
      },
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void kill();
      reject(
        new Error(
          `cloudflared did not report "Registered tunnel connection" within ${Math.round(readyTimeoutMs / 1000)} s. ` +
            `Check that the tunnel exists, is routed to ${hostname} and that you ran "cloudflared tunnel login". Last output: ${tail.slice(-5).join(' | ')}`,
        ),
      );
    }, readyTimeoutMs);

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (e) => {
      state.exited = true;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Could not start cloudflared: ${e.message}`));
    });
    child.on('exit', (code, signal) => {
      state.exited = true;
      active.delete(key);
      log(`cloudflared: exited (code ${String(code)}, signal ${String(signal)})`);
      for (const cb of exitCbs) cb({ code, signal });
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`cloudflared exited before the tunnel was ready (code ${String(code)}). Last output: ${tail.slice(-5).join(' | ')}`));
    });
  });
}

function statusCloudflare(cfg: TunnelConfig): { running: boolean; publicUrl?: string; detail: string } {
  let v: { tunnelName: string; hostname: string };
  try {
    v = validateCloudflare(cfg);
  } catch (e) {
    return { running: false, detail: (e as Error).message };
  }
  if (!findCloudflared()) return { running: false, detail: 'cloudflared is not installed. ' + setupHelp('cloudflare') };
  const a = active.get(`${v.tunnelName}:${cfg.port}`);
  if (a && !a.exited) return { running: true, publicUrl: `https://${v.hostname}`, detail: `cloudflared named tunnel "${v.tunnelName}" is running in this process.` };
  return { running: false, publicUrl: `https://${v.hostname}`, detail: 'cloudflared is not running in this process (it is started by "serve").' };
}

// ------------------------------------------------------------------- public

export async function startTunnel(cfg: TunnelConfig, log: (l: string) => void = () => {}): Promise<RunningTunnel> {
  checkPort(cfg.port);
  switch (cfg.kind) {
    case 'none':
      return { publicUrl: `http://127.0.0.1:${cfg.port}`, stop: async () => {} };
    case 'tailscale':
      return startTailscale(cfg, log);
    case 'cloudflare':
      return startCloudflare(cfg, log);
    default:
      throw new Error(`Unknown tunnel kind: ${String((cfg as { kind: unknown }).kind)}`);
  }
}

export async function tunnelStatus(
  cfg: TunnelConfig,
): Promise<{ kind: TunnelKind; running: boolean; publicUrl?: string; detail: string }> {
  if (cfg.kind === 'none') {
    return { kind: 'none', running: false, publicUrl: `http://127.0.0.1:${cfg.port}`, detail: 'No tunnel: local access only.' };
  }
  if (cfg.kind === 'tailscale') return { kind: 'tailscale', ...(await statusTailscale(cfg)) };
  if (cfg.kind === 'cloudflare') return { kind: 'cloudflare', ...statusCloudflare(cfg) };
  return { kind: cfg.kind, running: false, detail: 'Unknown tunnel kind.' };
}

export function setupHelp(kind: TunnelKind): string {
  switch (kind) {
    case 'tailscale':
      return [
        'Tailscale Funnel (free, stable https URL):',
        '  1. Install the Tailscale app: https://tailscale.com/download',
        '  2. Sign in / connect the Mac to your tailnet.',
        '  3. In the Tailscale admin console (DNS page) enable MagicDNS and HTTPS certificates for the tailnet.',
        '  4. On the first start, approve Funnel for your tailnet when asked (a one-time action: open the link that is printed).',
        '  5. Run: icloud-mcp-server serve',
        'The public URL is https://<machine>.<tailnet>.ts.net and stays the same across restarts.',
      ].join('\n');
    case 'cloudflare':
      return [
        'Named Cloudflare tunnel (free, stable URL on your own domain):',
        '  Prerequisites: a domain added to Cloudflare, and cloudflared installed (brew install cloudflared).',
        '  1. cloudflared tunnel login',
        '  2. cloudflared tunnel create <name>',
        '  3. cloudflared tunnel route dns <name> <hostname>   (e.g. mcp.example.com)',
        '  4. Configure the tunnel name and hostname, then run: icloud-mcp-server serve',
        'Quick tunnels (trycloudflare.com) are NOT supported: their URL changes at every start, which breaks the claude.ai connector.',
        'See https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/',
      ].join('\n');
    default:
      return 'No tunnel: the server is reachable only at http://127.0.0.1:<port> (local use and tests).';
  }
}
