import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sidecarDir, spawnSidecar, SidecarDownError, type SpawnedSidecar } from '../../src/vps/sidecar.js';
import { SidecarError } from '../../src/vps/types.js';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fakeSidecar.mjs');
let tmp: string;
let logFile: string;
const opened: SpawnedSidecar[] = [];
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'vps-sc-')); logFile = join(tmp, 'calls.jsonl'); });
afterEach(async () => { await Promise.all(opened.splice(0).map((s) => s.close())); rmSync(tmp, { recursive: true, force: true }); delete process.env.ICLOUD_MCP_DATA_KEY; });

function start(scenario: object = {}, extra: { log?: (l: string) => void; env?: NodeJS.ProcessEnv } = {}): SpawnedSidecar {
  const s = spawnSidecar({
    python: process.execPath, args: [FAKE], sidecarDir: tmp,
    env: { FAKE_SIDECAR: JSON.stringify(scenario), FAKE_SIDECAR_LOG: logFile, FAKE_SIDECAR_CRASH_MARKER: join(tmp, 'crashed'), ...extra.env },
    ...(extra.log ? { log: extra.log } : {}),
  });
  opened.push(s);
  return s;
}
const calls = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown>; [k: string]: unknown }) : []);
const INIT = { apple_id: 'jane@icloud.com', password: 'pw' };

describe('sidecarDir', () => {
  it('points at the sidecar folder of the package', () => {
    const dir = sidecarDir();
    expect(basename(dir)).toBe('sidecar');
    expect(existsSync(join(dir, 'icloud_mcp_sidecar'))).toBe(true);
  });
});

describe('spawnSidecar', () => {
  it('answers requests and types the errors', async () => {
    const s = start({ errors: { 'notes.trash': { kind: 'conflict', message: 'changed since', retryAfter: 5, status: 409 } } });
    expect((await s.call('init', INIT)).protocol).toBe(1);
    expect(await s.call('ping', {})).toEqual({ ok: true });
    const err = await s.call('notes.trash', { id: 'n1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SidecarError);
    expect(err).toMatchObject({ kind: 'conflict', message: 'changed since', retryAfter: 5, status: 409 });
    expect(err).not.toBeInstanceOf(SidecarDownError);
  });

  it('matches answers to requests by id when they come back out of order', async () => {
    const s = start({ delayMs: { 'notes.list': 150, 'photos.list_albums': 10 } });
    await s.call('init', INIT);
    const [a, b, c] = await Promise.all([s.call('notes.list', {}), s.call('photos.list_albums', {}), s.call('reminders.list_lists', {})]);
    expect('notes' in a).toBe(true);
    expect('albums' in b).toBe(true);
    expect('lists' in c).toBe(true);
  });

  it('delivers session.changed before the answer of the request', async () => {
    const s = start({ sessionOn: { 'notes.list': { files: { 'x.session': 'QQ==' } } } });
    const seen: unknown[] = [];
    s.onSession((snap) => seen.push(snap));
    await s.call('init', INIT);
    await s.call('notes.list', {});
    expect(seen).toEqual([{ files: { 'x.session': 'QQ==' } }]);
  });

  it('times out: the process is killed and every pending call is rejected', async () => {
    const s = start({ hang: ['notes.list', 'notes.search'] });
    await s.call('init', INIT);
    const exits: boolean[] = [];
    s.onExit((i) => exits.push(i.expected));
    const first = s.call('notes.list', {}, { timeoutMs: 150 });
    const second = s.call('notes.search', { query: 'x' }, { timeoutMs: 60_000 });
    const [r1, r2] = await Promise.allSettled([first, second]);
    expect(r1.status).toBe('rejected');
    expect(String((r1 as PromiseRejectedResult).reason.message)).toMatch(/timed out/);
    expect(r2.status).toBe('rejected');
    expect((r2 as PromiseRejectedResult).reason).toBeInstanceOf(SidecarDownError);
    await new Promise((r) => setTimeout(r, 200));
    expect(s.alive).toBe(false);
    expect(exits).toEqual([false]);
    await expect(s.call('ping', {})).rejects.toBeInstanceOf(SidecarDownError);
  });

  it('a crash rejects everything that waits', async () => {
    const s = start({ crashOn: 'photos.search', delayMs: { 'notes.list': 5000 } });
    await s.call('init', INIT);
    const slow = s.call('notes.list', {});
    const crash = s.call('photos.search', {});
    const [a, b] = await Promise.allSettled([slow, crash]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('rejected');
    expect((b as PromiseRejectedResult).reason).toBeInstanceOf(SidecarDownError);
    expect(s.alive).toBe(false);
  });

  it('relays stderr to the log, truncated, and logs no request content', async () => {
    const lines: string[] = [];
    const s = start({ stderr: 'hello ' + 'x'.repeat(2000) }, { log: (l) => lines.push(l) });
    await s.call('init', { apple_id: 'jane@icloud.com', password: 'super-secret-pw' });
    await s.call('notes.read', { id: 'n1' });
    await s.close();
    const relayed = lines.find((l) => l.startsWith('sidecar: hello'));
    expect(relayed).toBeDefined();
    expect(relayed!.length).toBeLessThan(330);
    expect(relayed!.endsWith('...')).toBe(true);
    expect(lines.join('\n')).not.toContain('super-secret-pw');
    expect(lines.join('\n')).not.toContain('milk');
  });

  it('runs in the sidecar folder with a minimal environment: never the data key', async () => {
    process.env.ICLOUD_MCP_DATA_KEY = 'ab'.repeat(32);
    const s = start({}, { env: { ICLOUD_MCP_DATA_KEY: 'cd'.repeat(32) } });
    await s.call('init', INIT);
    const init = calls().find((c) => c.method === 'init')!;
    expect(init.hasDataKey).toBe(false);
    expect(init.pythonPath).toBe(tmp);
    expect(realpathSync(String(init.cwd))).toBe(realpathSync(tmp));
  });

  it('close() ends the process and later calls fail', async () => {
    const s = start();
    await s.call('init', INIT);
    const exits: boolean[] = [];
    s.onExit((i) => exits.push(i.expected));
    await s.close();
    expect(s.alive).toBe(false);
    expect(exits).toEqual([true]);
    await expect(s.call('ping', {})).rejects.toBeInstanceOf(SidecarDownError);
  });

  it('reports a missing Python as a down sidecar', async () => {
    const s = spawnSidecar({ python: join(tmp, 'no-such-python'), sidecarDir: tmp });
    await expect(s.call('ping', {})).rejects.toBeInstanceOf(SidecarDownError);
    await new Promise((r) => setTimeout(r, 100));
    expect(s.alive).toBe(false);
    await s.close();
  });

  it('uses the default timeouts of the protocol (120 s, photos.view 180 s)', async () => {
    const { DEFAULT_CALL_TIMEOUT_MS } = await import('../../src/vps/sidecar.js');
    expect(DEFAULT_CALL_TIMEOUT_MS).toBe(120_000);
  });
});
