/* Reproducible CPU profile of the pure-JavaScript part of every DAV tool call and of the MCP request path.
 *
 *   npx tsx test/bench/profile-cpu.ts            # table of CPU ms per call (first call, then median of the warm ones)
 *   node --cpu-prof --cpu-prof-dir=/tmp/prof --import tsx test/bench/profile-cpu.ts   # + V8 CPU profile
 *
 * The DAV server is an in-process fake answering from pre-built strings, so the numbers are the CPU the Worker
 * itself spends (XML, iCalendar, vCard, JSON, MCP/zod), never the network wait. `process.cpuUsage()` counts both
 * user and system time of the process; the first call of each scenario is reported separately because a Worker
 * isolate runs mostly cold code.
 *
 *   BENCH_ONLY=contacts npx tsx test/bench/profile-cpu.ts   # only the 2 000-card contacts_search comparison (before/after the server filter)
 *   BENCH_ONLY=contacts node --jitless --import tsx test/bench/profile-cpu.ts   # same without the JIT (pessimistic bound)
 *   BENCH_ONLY=phone npx tsx test/bench/profile-cpu.ts   # number search on 2 000 cards: Worker CPU vs Durable Object CPU, index construction, refreshes (also with --jitless)
 * The number of sub-requests is the number of requests the fake saw. */
import { createFakeDav, fakeFetch, realisticState } from '../helpers/fakeDav.js';
import { createCalendarService } from '../../src/calendar.js';
import { createContactsService } from '../../src/contacts.js';
import { createRemindersService } from '../../src/reminders.js';
import { buildMcpServer } from '../../src/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { stubBackendFactory } from '../stubBackend.js';
import { SEARCH_PROPS } from '../../src/contacts.js';
import { addressbookQueryBody } from '../../src/dav/queries.js';
import { objectsOf } from '../../src/dav/objects.js';
import { isGroupCard, matchRank, parseVCard } from '../../src/vcard.js';
import type { Contact } from '../../src/types.js';
import { memoryPersistence, PhoneIndexEngine } from '../../src/phoneIndex.js';
import type { PhoneIndexer, PhoneSearchRequest } from '../../src/phoneIndex.js';
import { card } from '../helpers/fakeDav.js';

const WARM = Number(process.env.BENCH_ITERATIONS ?? 15);
const creds = { appleId: 'bench@example.com', appPassword: 'aaaa-bbbb-cccc-dddd' };
const dav = createFakeDav(realisticState());
const fetchImpl = fakeFetch(dav);

interface Sample { cpu: number; wall: number; requests: number }

async function sample(fn: () => Promise<unknown>): Promise<Sample> {
  dav.reset();
  const c0 = process.cpuUsage(), t0 = performance.now();
  await fn();
  const c = process.cpuUsage(c0);
  return { cpu: (c.user + c.system) / 1000, wall: performance.now() - t0, requests: dav.hits.length };
}

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const rows: Array<[string, Sample, number, number, number]> = [];

async function scenario(name: string, fn: () => Promise<unknown>): Promise<void> {
  const first = await sample(fn);
  const warm: Sample[] = [];
  for (let i = 0; i < WARM; i++) warm.push(await sample(fn));
  rows.push([name, first, median(warm.map((w) => w.cpu)), Math.min(...warm.map((w) => w.cpu)), warm[warm.length - 1]!.requests]);
}

// shared by every call that wants it (set by the new implementation; ignored by the old one)
const cache = process.env.BENCH_CACHE === '0' ? undefined : new (class { m = new Map<string, string>(); async get(k: string) { return this.m.get(k) ?? null; } async put(k: string, v: string) { this.m.set(k, v); } async delete(k: string) { this.m.delete(k); } })();
const opts = { fetch: fetchImpl, caldavUrl: 'https://caldav.icloud.com', carddavUrl: 'https://contacts.icloud.com', ...(cache ? { cache } : {}) };

const week = ['2026-12-14T00:00:00Z', '2026-12-21T00:00:00Z'] as const;

const ONLY = process.env.BENCH_ONLY === 'contacts' || process.env.BENCH_ONLY === 'phone';
if (!ONLY) {
await scenario('calendar_list_calendars', () => createCalendarService(creds, opts).listCalendars());
  await scenario('calendar_list_events (1 week, 5 cals)', () => createCalendarService(creds, opts).listEvents(undefined, week[0], week[1]));
  await scenario('calendar_list_events (1 month)', () => createCalendarService(creds, opts).listEvents(undefined, '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z'));
  await scenario('contacts_search (400 cards)', () => createContactsService(creds, opts).search('famille3', 20));
  await scenario('reminders_list_lists', () => createRemindersService(creds, opts).listLists());
  await scenario('reminders_list', () => createRemindersService(creds, opts).list(undefined, false));
  
  const jsonRpc = (method: string, params: unknown, id = 1): Request => new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  async function mcp(method: string, params: unknown): Promise<void> {
    const server = buildMcpServer(stubBackendFactory(creds));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const res = await transport.handleRequest(jsonRpc(method, params));
    await res.text();
  }
  const initParams = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } };
  await scenario('mcp initialize (build server + handle)', () => mcp('initialize', initParams));
  await scenario('mcp tools/list', () => mcp('tools/list', {}));
  await scenario('mcp tools/call calendar_list_calendars (stub)', () => mcp('tools/call', { name: 'calendar_list_calendars', arguments: {} }));
}

if (!ONLY) {
  console.log(`\nCPU per call, ms (first call in the process | median of ${WARM} warm calls | min) and sub-requests`);
  const w = Math.max(...rows.map((r) => r[0].length));
  for (const [name, first, med, min, warmRequests] of rows) {
    console.log(`${name.padEnd(w)}  first ${first.cpu.toFixed(1).padStart(7)}  warm ${med.toFixed(2).padStart(7)}  min ${min.toFixed(2).padStart(7)}  requests ${first.requests} (warm cache: ${warmRequests})`);
  }
}

/* contacts_search on 2 000 cards, before and after the server-side addressbook-query filter.
 * "Before" re-implements the previous search (unfiltered partial REPORT, parse every card, matchRank, sort) on the same fake.
 * "After" is the current service. The fake answers from memory so that its own work (filtering, building the XML) is not
 * counted: only the Worker-side CPU (XML, vCard parsing, ranking) is. */
if (process.env.BENCH_ONLY !== 'phone' && (ONLY || process.env.BENCH_CONTACTS === '1')) {
  const N = Number(process.env.BENCH_CALLS ?? 30);
  const big = realisticState({ contacts: 2000, calendars: 0 });
  const memo = (dav: ReturnType<typeof createFakeDav>): typeof fetch => {
    const store = new Map<string, { status: number; headers: [string, string][]; text: string }>();
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      const key = `${req.method} ${req.url} ${await req.clone().text()}`;
      let hit = store.get(key);
      if (!hit) { const r = await dav.handle(req); hit = { status: r.status, headers: [...r.headers.entries()], text: await r.text() }; store.set(key, hit); }
      return new Response(hit.status === 204 || hit.status === 301 || hit.status === 302 ? null : hit.text, { status: hit.status, headers: hit.headers });
    }) as typeof fetch;
  };
  const after = createFakeDav(big, { accentSensitive: true }), legacyDav = createFakeDav(big, { accentSensitive: true }); // iCloud compares case only (i;unicode-casemap)
  const bcache = (): typeof opts.cache => new (class { m = new Map<string, string>(); async get(k: string) { return this.m.get(k) ?? null; } async put(k: string, v: string) { this.m.set(k, v); } async delete(k: string) { this.m.delete(k); } })();
  const legacyFetch = memo(legacyDav);
  const legacy = { async search(q: string, limit: number) {
    const r = await legacyFetch('https://contacts.icloud.com/card/main/', { method: 'REPORT', headers: { authorization: 'Basic eA==', depth: '1' }, body: addressbookQueryBody(SEARCH_PROPS) });
    const found = objectsOf(await r.text(), 'https://contacts.icloud.com/card/main/', 'address-data').filter((o) => o.data.includes('BEGIN:VCARD') && !isGroupCard(o.data)).map((o) => parseVCard(o.data, { id: o.url }));
    const ranked: Array<{ c: Contact; r: number }> = [];
    for (const c of found) { const k = matchRank(c, q); if (k >= 0) ranked.push({ c, r: k }); }
    ranked.sort((a, b) => a.r - b.r || a.c.fullName.localeCompare(b.c.fullName, undefined, { sensitivity: 'base' }));
    return ranked.slice(0, limit).map((x) => x.c);
  } };
  const mk = (dav: ReturnType<typeof createFakeDav>) => createContactsService(creds, { ...opts, fetch: memo(dav), cache: bcache() });
  const p90 = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * 0.9) - 1)]!;
  const queries: Array<[string, string]> = [
    ['rare name', 'contact1234'], ['common first name (~50 cards)', 'famille7'],
    ['number, formatted (no index: whole book)', '+33 6 07 22'], ['number, digits only (no index: whole book)', '33607223344'],
  ];
  console.log(`\ncontacts_search, 2000 cards, ${N} warm calls each (CPU ms of the process, median | p90 | max) ${process.execArgv.includes('--jitless') ? '[--jitless]' : ''}`);
  for (const [label, q] of queries) {
    const res: string[] = [];
    for (const [name, svc] of [['before', legacy], ['after ', mk(after)]] as const) {
      let hits = 0;
      for (let i = 0; i < 6; i++) hits = (await svc.search(q, 20)).length; // warm the JIT, the memo and the collections cache
      const xs: number[] = [];
      for (let i = 0; i < N; i++) { const c0 = process.cpuUsage(); await svc.search(q, 20); const c = process.cpuUsage(c0); xs.push((c.user + c.system) / 1000); }
      res.push(`${name} median ${median(xs).toFixed(2).padStart(6)}  p90 ${p90(xs).toFixed(2).padStart(6)}  max ${Math.max(...xs).toFixed(2).padStart(6)} (${hits} results)`);
    }
    console.log(`${label.padEnd(44)} ${q.padEnd(14)}\n  ${res.join('\n  ')}`);
  }
}


/* Number search on 2 000 cards, split in the two places it runs in the Worker deployment:
 *  - "Worker": what the Worker invocation does (the 10 ms CPU budget of the free plan): the RPC call (modelled as free: an answer prepared
 *    by the real index beforehand, so only what the Worker itself computes is counted), the multiget of the hits, parsing them, matchRank.
 *  - "Durable Object": the index (sync-collection request, XML, substring scan); built and refreshed there, outside that budget.
 * The fake DAV server answers from a memo (its own filtering work is never counted), except the sync / ETag / multiget requests of the
 * refresh scenarios, which depend on the data and are computed by the fake (they are cheap: 20 cards). Process CPU, user + system. */
if (process.env.BENCH_ONLY === 'phone' || process.env.BENCH_PHONE === '1') {
  const N = Number(process.env.BENCH_CALLS ?? 30);
  const state = realisticState({ contacts: 2000, calendars: 0 });
  const dav2 = createFakeDav(state, { accentSensitive: true });
  let live = false; // true: nothing is memoized
  const store = new Map<string, { status: number; headers: [string, string][]; text: string }>();
  const fetchMemo = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    const body = await req.clone().text();
    const volatile = live || req.method === 'PROPFIND' && body.includes('getetag') || body.includes('sync-collection');
    const key = `${req.method} ${req.url} ${body}`;
    let hit = volatile ? undefined : store.get(key);
    if (!hit) { const r = await dav2.handle(req); hit = { status: r.status, headers: [...r.headers.entries()], text: await r.text() }; if (!volatile) store.set(key, hit); }
    return new Response(hit.status === 204 || hit.status === 301 || hit.status === 302 ? null : hit.text, { status: hit.status, headers: hit.headers });
  }) as typeof fetch;
  const cpu = async (fn: () => Promise<unknown>): Promise<number> => { const c0 = process.cpuUsage(); await fn(); const c = process.cpuUsage(c0); return (c.user + c.system) / 1000; };
  const p90 = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * 0.9) - 1)]!;
  const fmt = (xs: number[]): string => `median ${median(xs).toFixed(2).padStart(6)}  p90 ${p90(xs).toFixed(2).padStart(6)}  max ${Math.max(...xs).toFixed(2).padStart(6)}`;
  const BOOK2 = 'https://contacts.icloud.com/card/main/';
  const base = { creds, baseUrl: 'https://contacts.icloud.com' };
  const jit = process.execArgv.includes('--jitless') ? ' [--jitless]' : '';
  console.log(`\nnumber search, 2000 cards, ${N} warm calls each (CPU ms of the process)${jit}`);

  // construction, each time on a fresh engine (the first run fills the memo of the fake: not counted)
  const builds: number[] = []; let buildReq = 0;
  for (let i = 0; i < 6; i++) {
    const e = new PhoneIndexEngine(memoryPersistence(), { fetch: fetchMemo });
    const t = await cpu(() => e.search({ ...base, bookUrl: BOOK2, queries: ['0607'], max: 110 }));
    if (i > 0) builds.push(t);
    buildReq = e.last.requests;
  }
  console.log(`index construction (1 sync + 1 query of FN/TEL for all cards)   ${fmt(builds)}  requests ${buildReq}`);

  // warm index, 0 change: one sync request per search
  const engine = new PhoneIndexEngine(memoryPersistence(), { fetch: fetchMemo });
  await engine.search({ ...base, bookUrl: BOOK2, queries: ['0607'], max: 110 });
  const answers = new Map<string, string[]>(); // what the real index says, prepared for the Worker-side runs
  const queries2: Array<[string, string]> = [['formatted number', '+33 6 07 22'], ['digits only', '33607223344'], ['fragment, no hit', '56 78'], ['fragment, hits', '56 22'], ['national, formatted', '06 07']];
  for (const [, q] of queries2) {
    const { queryForms } = await import('../../src/phone.js');
    answers.set(q, await engine.search({ ...base, bookUrl: BOOK2, queries: queryForms(q), max: 110 }));
  }
  const stub: PhoneIndexer = { search: async (r: PhoneSearchRequest) => (answers.get([...answers.keys()].find((k) => queryFormsOf(k).join() === r.queries.join()) ?? '') ?? []).slice(0, r.max), invalidate: async () => {} };
  function queryFormsOf(q: string): string[] { return [...q.replace(/\D/g, '') ? [q.replace(/\D/g, '')] : []]; }
  const worker = createContactsService(creds, { ...opts, fetch: fetchMemo, cache: new (class { m = new Map<string, string>(); async get(k: string) { return this.m.get(k) ?? null; } async put(k: string, v: string) { this.m.set(k, v); } async delete(k: string) { this.m.delete(k); } })(), phoneIndex: stub });
  for (const [label, q] of queries2) {
    let hits = 0;
    for (let i = 0; i < 6; i++) hits = (await worker.search(q, 20)).length;
    const w: number[] = [], d: number[] = [];
    for (let i = 0; i < N; i++) w.push(await cpu(() => worker.search(q, 20)));
    const { queryForms } = await import('../../src/phone.js');
    for (let i = 0; i < N; i++) d.push(await cpu(() => engine.search({ ...base, bookUrl: BOOK2, queries: queryForms(q), max: 110 })));
    console.log(`${label.padEnd(22)} ${q.padEnd(14)} (${hits} results)\n  Worker          ${fmt(w)}\n  Durable Object  ${fmt(d)}   (warm index, 1 sync request)`);
  }

  // incremental refresh with 20 changed cards (replaced in the book, then one search)
  live = true;
  const ref0: number[] = [], ref20: number[] = []; let req20 = 0;
  const objs = state.books[0]!.objects;
  for (let i = 0; i < 20; i++) {
    for (let k = 0; k < 20; k++) { const at = (i * 20 + k) % 2000; objs[at] = { name: objs[at]!.name, data: card(`C-${at}`, `Contact${at} Famille${at % 40}`, `TEL:+33 6 ${String((i + k) % 100).padStart(2, '0')} 51 ${String(i).padStart(2, '0')} 99\r\n`) }; }
    ref20.push(await cpu(() => engine.search({ ...base, bookUrl: BOOK2, queries: ['0607'], max: 110 })));
    req20 = engine.last.requests;
  }
  for (let i = 0; i < 20; i++) ref0.push(await cpu(() => engine.search({ ...base, bookUrl: BOOK2, queries: ['0607'], max: 110 })));
  console.log(`refresh, 0 change    (1 sync request)                    ${fmt(ref0)}`);
  console.log(`refresh, 20 changes  (1 sync + 1 multiget of 20 cards)   ${fmt(ref20)}  requests ${req20}`);
}
