/* Client of the Python sidecar: spawns it and speaks JSON-RPC 2.0 over stdio, one JSON object per line (see protocol.ts).
 * The sidecar is trusted with the Apple credentials (sent by `init`), never with ICLOUD_MCP_DATA_KEY: its environment is a short
 * allow-list. Its stderr is relayed to the log, cut short; nothing here logs a request or a result. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { ParamsOf, ResultOf, RpcMethod, SessionSnapshot } from './protocol.js';
import { SidecarError, type Sidecar, type SidecarCallOptions } from './types.js';

export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const METHOD_TIMEOUT_MS: Partial<Record<RpcMethod, number>> = { 'photos.view': 180_000 };
const MAX_LOG_LINE = 300;
const MAX_STDOUT_LINE = 128 * 1024 * 1024;

/** The sidecar is gone (crashed, killed after a timeout, never started, closed): the caller may start a new one. */
export class SidecarDownError extends SidecarError {
  constructor(message: string) { super('internal', message); }
}

export interface SpawnedSidecar extends Sidecar {
  /** Called once when the process ends. `expected` is true after close(). */
  onExit(cb: (info: { expected: boolean }) => void): void;
  readonly alive: boolean;
}

/** The `sidecar/` folder of the package, whether this file runs from `src/vps/` or from `dist/vps/`. */
export function sidecarDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../sidecar', '../sidecar', '../../../sidecar']) {
    const dir = join(here, rel);
    if (existsSync(join(dir, 'icloud_mcp_sidecar')) || existsSync(join(dir, 'tests'))) return dir;
  }
  return join(here, '../../sidecar');
}

/** Variables the sidecar needs to run and to reach Apple (proxy, certificates). Everything else is left out. */
const PASS_THROUGH = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
];
const NEVER = new Set(['ICLOUD_MCP_DATA_KEY']);

function sidecarEnv(dir: string, extra: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of PASS_THROUGH) if (process.env[k] !== undefined) out[k] = process.env[k];
  Object.assign(out, { PYTHONPATH: dir, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' });
  for (const [k, v] of Object.entries(extra ?? {})) if (!NEVER.has(k) && v !== undefined) out[k] = v;
  return out;
}

interface Pending { method: string; resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }

export function spawnSidecar(o: { python: string; sidecarDir?: string; args?: string[]; env?: NodeJS.ProcessEnv; log?: (l: string) => void }): SpawnedSidecar {
  const dir = o.sidecarDir ?? sidecarDir();
  const log = o.log ?? (() => undefined);
  const args = o.args ?? ['-m', 'icloud_mcp_sidecar'];
  const pending = new Map<number, Pending>();
  const sessionCbs: ((s: SessionSnapshot) => void)[] = [];
  const exitCbs: ((i: { expected: boolean }) => void)[] = [];
  let nextId = 1;
  let alive = true;
  let closing = false;
  let child: ChildProcessWithoutNullStreams;

  const rejectAll = (err: Error) => {
    for (const [id, p] of pending) { clearTimeout(p.timer); pending.delete(id); p.reject(err); }
  };
  const end = (why: string) => {
    if (!alive) return;
    alive = false;
    rejectAll(new SidecarDownError(why));
    for (const cb of exitCbs) { try { cb({ expected: closing }); } catch { /* a listener must not break the others */ } }
  };

  try {
    child = spawn(o.python, args, { cwd: dir, env: sidecarEnv(dir, o.env), stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    alive = false;
    child = undefined as never;
  }
  if (!child) {
    const down = new SidecarDownError('The iCloud helper could not be started.');
    return deadSidecar(down);
  }

  child.on('error', (e: NodeJS.ErrnoException) => {
    log(`sidecar: cannot start (${e.code ?? 'error'})`);
    end(e.code === 'ENOENT' ? 'The iCloud helper could not be started: Python was not found (ICLOUD_MCP_SIDECAR_PYTHON).' : 'The iCloud helper could not be started.');
  });
  child.on('exit', (code, signal) => {
    log(`sidecar: exited (${signal ?? code})`);
    end('The iCloud helper stopped.');
  });
  child.stdin.on('error', () => undefined); // EPIPE after a crash: the exit handler reports it

  createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', (l) => {
    const line = l.trim();
    if (line) log('sidecar: ' + (line.length > MAX_LOG_LINE ? line.slice(0, MAX_LOG_LINE) + '...' : line));
  });

  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (!line.trim() || line.length > MAX_STDOUT_LINE) return;
    let msg: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { message?: unknown; data?: { kind?: unknown; retryAfter?: unknown; retry_after?: unknown; status?: unknown } } };
    try { msg = JSON.parse(line) as typeof msg; } catch { log('sidecar: unreadable line ignored'); return; }
    if (typeof msg !== 'object' || msg === null) return;
    if (msg.id === undefined || msg.id === null) {
      if (msg.method === 'session.changed' && msg.params && typeof msg.params === 'object') {
        const files = (msg.params as { files?: unknown }).files;
        if (files && typeof files === 'object') for (const cb of sessionCbs) { try { cb({ files: files as Record<string, string> }); } catch { /* ignore */ } }
      } else if (msg.method === 'log') {
        const text = (msg.params as { message?: unknown } | undefined)?.message;
        if (typeof text === 'string') log('sidecar: ' + text.slice(0, MAX_LOG_LINE));
      }
      return;
    }
    const p = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
    if (!p) return;
    pending.delete(msg.id as number);
    clearTimeout(p.timer);
    if (msg.error) {
      const d = msg.error.data;
      const kind = typeof d?.kind === 'string' ? d.kind : 'internal';
      const retry = typeof d?.retryAfter === 'number' ? d.retryAfter : typeof d?.retry_after === 'number' ? d.retry_after : undefined;
      p.reject(new SidecarError(kind as never, typeof msg.error.message === 'string' ? msg.error.message : 'The iCloud helper failed.', retry, typeof d?.status === 'number' ? d.status : undefined));
    } else {
      p.resolve(msg.result);
    }
  });

  const kill = () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } };

  return {
    get alive() { return alive; },
    onExit(cb) { exitCbs.push(cb); },
    onSession(cb) { sessionCbs.push(cb); },
    call<M extends RpcMethod>(method: M, params: ParamsOf<M>, opts?: SidecarCallOptions): Promise<ResultOf<M>> {
      if (!alive || closing) return Promise.reject(new SidecarDownError('The iCloud helper is not running.'));
      const id = nextId++;
      const timeoutMs = opts?.timeoutMs ?? METHOD_TIMEOUT_MS[method] ?? DEFAULT_CALL_TIMEOUT_MS;
      return new Promise<ResultOf<M>>((resolve, reject) => {
        const timer = setTimeout(() => {
          // A late answer could be mistaken for the next one's, and the sidecar is single-threaded: start over.
          log(`sidecar: ${method} timed out after ${Math.round(timeoutMs / 1000)}s, stopping it`);
          pending.delete(id);
          reject(new SidecarDownError(`The iCloud request timed out after ${Math.round(timeoutMs / 1000)} seconds.`));
          rejectAll(new SidecarDownError('The iCloud helper was stopped after a request timed out.'));
          kill();
        }, timeoutMs);
        timer.unref();
        pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', (err) => {
            if (err) { const p = pending.get(id); if (p) { pending.delete(id); clearTimeout(p.timer); p.reject(new SidecarDownError('The iCloud helper stopped.')); } }
          });
        } catch {
          const p = pending.get(id);
          if (p) { pending.delete(id); clearTimeout(p.timer); p.reject(new SidecarDownError('The iCloud helper stopped.')); }
        }
      });
    },
    async close() {
      if (!alive) return;
      closing = true;
      await new Promise<void>((resolve) => {
        exitCbs.push(() => resolve());
        const t = setTimeout(kill, 2000);
        t.unref();
        child.once('exit', () => clearTimeout(t));
        try { child.stdin.end(); } catch { kill(); }
      });
    },
  };
}

/** What spawnSidecar returns when the process could not even be created. */
function deadSidecar(err: SidecarDownError): SpawnedSidecar {
  return {
    alive: false,
    onExit: () => undefined,
    onSession: () => undefined,
    call: () => Promise.reject(err),
    close: async () => undefined,
  };
}
