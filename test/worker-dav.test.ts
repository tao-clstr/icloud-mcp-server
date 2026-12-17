/* End-to-end proof under workerd: runs the real services inside `wrangler dev --local` against a fake
 * CalDAV/CardDAV server on 127.0.0.1. Opt-in: WORKER_E2E=1 npx vitest run test/worker-dav.test.ts */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { card, createFakeDav, smallState } from './helpers/fakeDav.js';

/* ------------------------------------------------------------------ fake DAV server over HTTP */
export interface FakeDavHttp { url: string; hits: string[]; setCard(name: string, data: string | null): void; setReminders(on: boolean): void; setExtraCalendars(n: number): void; close(): Promise<void> }
/** Kept under its old name for the other tests that import it. */
export type FakeDav = FakeDavHttp;

export async function startFakeDav(): Promise<FakeDavHttp> {
  const full = smallState();
  const state = smallState();
  const dav = createFakeDav(state, { latencyMs: 15 }); // latency, so that parallel requests really overlap
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const method = req.method ?? 'GET';
    const r = await dav.handle(new Request(`http://${req.headers.host}${req.url}`, {
      method, headers: req.headers as Record<string, string>, body: method === 'GET' || method === 'HEAD' || body.length === 0 ? undefined : body,
    }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const reminders = full.calendars.find((c) => c.comps.includes('VTODO'))!;
  return {
    url: `http://127.0.0.1:${port}`,
    get hits() { return dav.summary(); },
    setCard: (name, data) => { const objs = state.books[0]!.objects; const i = objs.findIndex((o) => o.name === name); if (i >= 0) objs.splice(i, 1); if (data !== null) objs.push({ name, data }); },
    setReminders: (on) => { state.calendars = state.calendars.filter((c) => !c.comps.includes('VTODO')); if (on) state.calendars.push(reminders); },
    setExtraCalendars: (n) => {
      state.calendars = state.calendars.filter((c) => !c.href.startsWith('/cal/extra'));
      for (let i = 0; i < n; i++) state.calendars.push({ href: `/cal/extra${i}/`, name: `Extra ${i}`, comps: ['VEVENT'], objects: [] });
    },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/* ------------------------------------------------------------------ harness */
const CONFIG = join(import.meta.dirname, 'helpers', 'wrangler.probe.jsonc');
const REPO = join(import.meta.dirname, '..');

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
  });
}

interface ProbeResult { tool: string; ok: boolean; result?: any; error?: string; requests: { count: number; maxConcurrent: number; log: string[] }; ms?: number }

describe.skipIf(!process.env.WORKER_E2E)('DAV services under workerd (wrangler dev --local)', () => {
  let fake: FakeDav;
  let child: ChildProcess | undefined;
  let tmp = '';
  let base = '';
  let output = '';
  const counts: Record<string, number> = {};
  let scenario = 'baseline';

  const probe = async (tool: string, extra = ''): Promise<ProbeResult> => {
    const res = await fetch(`${base}/probe?tool=${tool}${extra}`);
    const json = await res.json() as ProbeResult;
    counts[`${scenario} | ${tool}`] = json.requests?.count;
    return json;
  };

  beforeAll(async () => {
    fake = await startFakeDav();
    tmp = mkdtempSync(join(tmpdir(), 'dav-probe-'));
    const envFile = join(tmp, 'vars.env');
    writeFileSync(envFile, `ICLOUD_APPLE_ID=probe@example.com\nICLOUD_APP_PASSWORD=aaaa-bbbb-cccc-dddd\nDAV_BASE=${fake.url}\n`, { mode: 0o600 });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn('npx', ['wrangler', 'dev', '--local', '--config', CONFIG, '--port', String(port), '--ip', '127.0.0.1', '--env-file', envFile, '--persist-to', join(tmp, 'state')], {
      cwd: REPO,
      detached: true, // own process group so the whole npx -> wrangler -> workerd tree can be killed
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', WRANGLER_LOG_PATH: join(tmp, 'logs'), CI: '1', NO_COLOR: '1' },
    });
    child.stdout?.on('data', (d) => { output += String(d); });
    child.stderr?.on('data', (d) => { output += String(d); });
    const deadline = Date.now() + 120_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`wrangler dev exited early (${child.exitCode}):\n${output.slice(-2000)}`);
      try { await fetch(`${base}/ping`); break; } catch { /* not listening yet */ }
      if (Date.now() > deadline) throw new Error(`wrangler dev did not start:\n${output.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }, 150_000);

  afterAll(async () => {
    if (child?.pid) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } }
    await new Promise((r) => setTimeout(r, 500));
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
    await fake?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    console.log('sub-requests per tool call (workerd):', JSON.stringify(counts, null, 1));
  });

  it('workerd can reach the local fake server', async () => {
    const r = await probe('calendar_list_calendars');
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
  });

  it('calendar_list_calendars lists VEVENT calendars only', async () => {
    const r = await probe('calendar_list_calendars');
    expect(r.result.map((c: { name: string }) => c.name)).toEqual(['Home']);
    expect(r.requests.count).toBeLessThanOrEqual(50);
    expect(r.requests.maxConcurrent).toBeLessThanOrEqual(6);
  });

  it('calendar_list_events expands the recurrence inside the window', async () => {
    const r = await probe('calendar_list_events', '&start=2026-12-14T00:00:00Z&end=2027-01-04T00:00:00Z');
    expect(r.error).toBeUndefined();
    const titles = r.result.map((e: { title: string }) => e.title);
    expect(titles.filter((t: string) => t === 'Weekly standup')).toHaveLength(3);
    expect(titles).toContain("Dinner at Zoé's");
    expect(r.requests.count).toBeLessThanOrEqual(50);
    expect(r.requests.maxConcurrent).toBeLessThanOrEqual(6);
  });

  it('contacts_search finds a contact (accents folded) and skips groups', async () => {
    const r = await probe('contacts_search', '&query=elodie');
    expect(r.error).toBeUndefined();
    expect(r.result.map((c: { fullName: string }) => c.fullName)).toEqual(['Élodie Martin']);
    const all = await probe('contacts_search', '&query=martin');
    expect(all.result.map((c: { fullName: string }) => c.fullName)).toEqual(['Élodie Martin']);
    expect(r.requests.count).toBeLessThanOrEqual(50);
  });

  it('reminders_list_lists / reminders_list with a VTODO collection', async () => {
    const lists = await probe('reminders_list_lists');
    expect(lists.result.lists.map((l: { name: string }) => l.name)).toEqual(['Reminders']);
    const items = await probe('reminders_list');
    expect(items.result.map((r: { title: string }) => r.title)).toEqual(['Buy milk']);
    expect(lists.requests.count).toBeLessThanOrEqual(50);
    expect(items.requests.count).toBeLessThanOrEqual(50);
  });

  it('reminders: no VTODO list gives an explanation, not a crash', async () => {
    fake.setReminders(false);
    scenario = 'no VTODO list';
    try {
      const lists = await probe('reminders_list_lists');
      expect(lists.result.lists).toEqual([]);
      expect(lists.result.unavailableReason).toMatch(/no CalDAV reminder lists/);
      const items = await probe('reminders_list');
      expect(items.ok).toBe(false);
      expect(items.error).toMatch(/no CalDAV reminder lists/);
    } finally { fake.setReminders(true); scenario = 'baseline'; }
  });

  it('many calendars: stays under 50 sub-requests and 6 concurrent connections', async () => {
    fake.setExtraCalendars(15); // 16 event calendars + 1 todo list
    scenario = '16 event calendars';
    try {
      const lists = await probe('calendar_list_calendars');
      expect(lists.result).toHaveLength(16);
      const ev = await probe('calendar_list_events', '&start=2026-12-14T00:00:00Z&end=2027-01-04T00:00:00Z');
      expect(ev.ok).toBe(true);
      expect(ev.result.length).toBeGreaterThan(0);
      for (const r of [lists, ev]) {
        expect(r.requests.count).toBeLessThanOrEqual(50);
        expect(r.requests.maxConcurrent).toBeLessThanOrEqual(6);
      }
      expect(ev.requests.maxConcurrent).toBeGreaterThan(1); // the throttle is queueing real parallel work
      expect(lists.requests.count).toBe(3); // discovery does not depend on the number of calendars
    } finally { fake.setExtraCalendars(0); scenario = 'baseline'; }
  });

  it('an account too large for the sub-request budget fails with a clear message', async () => {
    fake.setExtraCalendars(60);
    scenario = '61 event calendars';
    try {
      const r = await probe('calendar_list_events');
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/too many iCloud round-trips/);
      expect(r.requests.count).toBeLessThanOrEqual(50);
    } finally { fake.setExtraCalendars(0); scenario = 'baseline'; }
  });
});

describe.skipIf(!process.env.WORKER_E2E)('metadata cache in the Durable Object under workerd', () => {
  let fake: FakeDav;
  let child: ChildProcess | undefined;
  let tmp = '';
  let base = '';
  let output = '';

  const probe = async (tool: string, extra = ''): Promise<ProbeResult> => (await fetch(`${base}/probe?tool=${tool}${extra}`)).json() as Promise<ProbeResult>;
  const win = '&start=2026-12-14T00:00:00Z&end=2027-01-04T00:00:00Z';

  beforeAll(async () => {
    fake = await startFakeDav();
    tmp = mkdtempSync(join(tmpdir(), 'dav-probe-do-'));
    const envFile = join(tmp, 'vars.env');
    writeFileSync(envFile, `ICLOUD_APPLE_ID=probe@example.com\nICLOUD_APP_PASSWORD=aaaa-bbbb-cccc-dddd\nDAV_BASE=${fake.url}\n`, { mode: 0o600 });
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn('npx', ['wrangler', 'dev', '--local', '--config', CONFIG, '--port', String(port), '--ip', '127.0.0.1', '--env-file', envFile, '--persist-to', join(tmp, 'state')], {
      cwd: REPO, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', WRANGLER_LOG_PATH: join(tmp, 'logs'), CI: '1', NO_COLOR: '1' },
    });
    child.stdout?.on('data', (d) => { output += String(d); });
    child.stderr?.on('data', (d) => { output += String(d); });
    const deadline = Date.now() + 120_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`wrangler dev exited early (${child.exitCode}):\n${output.slice(-2000)}`);
      try { await fetch(`${base}/ping`); break; } catch { /* not listening yet */ }
      if (Date.now() > deadline) throw new Error(`wrangler dev did not start:\n${output.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }, 150_000);

  afterAll(async () => {
    if (child?.pid) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } }
    await new Promise((r) => setTimeout(r, 500));
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
    await fake?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it('a warm call skips the discovery: 1 request instead of 3 or 4', async () => {
    const cold = await probe('calendar_list_events', `${win}&cache=do&reset=1`);
    expect(cold.ok).toBe(true);
    expect(cold.requests.count).toBe(4);
    const warm = await probe('calendar_list_events', `${win}&cache=do`);
    expect(warm.ok).toBe(true);
    expect(warm.requests.count).toBe(1);
    expect(warm.result.map((e: { title: string }) => e.title)).toEqual(cold.result.map((e: { title: string }) => e.title));
    console.log('sub-requests with the Durable Object cache: cold', cold.requests.count, 'warm', warm.requests.count);
  });

  it('the cache is shared by every tool of the account and by contacts', async () => {
    await probe('calendar_list_calendars', '&cache=do&reset=1');
    const lists = await probe('reminders_list_lists', '&cache=do');
    expect(lists.requests.count).toBe(1);
    const contacts = await probe('contacts_search', '&query=elodie&cache=do');
    expect(contacts.requests.count).toBe(4); // first contact call discovers the address book
    const again = await probe('contacts_search', '&query=elodie&cache=do');
    expect(again.requests.count).toBe(1);
  });

  it('number search through the phone index of the Durable Object: found across the formatting, kept fresh by sync-collection', async () => {
    const reports = (): number => fake.hits.filter((h) => h === 'REPORT /card/main/').length;
    const ph = (q: string, extra = '') => probe('contacts_search', `&query=${encodeURIComponent(q)}&cache=do&phone=do${extra}`);
    const names = (r: ProbeResult): string[] => r.result.map((c: { fullName: string }) => c.fullName);
    // first call: the Durable Object builds the index (sync + query), the Worker reads the hit by multiget
    let before = reports();
    const first = await ph('2233');
    expect(first.error).toBeUndefined();
    expect(names(first)).toEqual(['Élodie Martin']);
    expect(reports() - before).toBe(4); // name filter, sync-collection, query of every FN/TEL, multiget of the hit
    // a number written with another layout and a trunk 0 find the same card
    before = reports();
    expect(names(await ph('0611'))).toEqual(['Élodie Martin']);
    expect(names(await ph('+33 6 11 22'))).toEqual(['Élodie Martin']);
    expect(names(await ph('06 11 22'))).toEqual(['Élodie Martin']);
    expect(reports() - before).toBe(3 + 2 + 2); // warm: one sync + one multiget (+ the name filter for the one-word query)
    // a change made on the server shows up at the next search (incremental sync), a deletion too
    fake.setCard('n.vcf', card('n', 'Nora Neuve', 'TEL:+33 7 98 76 54 32\r\n'));
    expect(names(await ph('7654'))).toEqual(['Nora Neuve']);
    fake.setCard('n.vcf', null);
    expect(names(await ph('7654'))).toEqual([]);
    // a number nobody has
    expect(names(await ph('999999'))).toEqual([]);
  });
});
