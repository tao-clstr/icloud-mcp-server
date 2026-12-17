/* Reproducible CPU profile of one authenticated /mcp request through the real Worker entry point (src/worker/index.ts):
 * OAuth provider, token check, MCP server, transport, tool handler. Runs in Node, so the numbers are the pure-JavaScript
 * and WebCrypto CPU of the path, not workerd's (timers are frozen under `wrangler dev --local`: there the count of
 * Durable Object requests is what can be compared, and this bench prints it).
 *
 *   node --import ./test/bench/cf-workers-stub.mjs --import tsx test/bench/mcp-path.ts
 *   BENCH_ITERATIONS=500 ... ; add --jitless for the pessimistic bound; add --cpu-prof --cpu-prof-dir=/tmp/prof for a V8 profile.
 *
 * The Durable Object is an in-memory fake with the same contract as OAuthStore (get/put/delete/list); every call to it is
 * counted, because each one is an RPC that costs CPU in a Worker. iCloud is the in-process fake DAV server of the tests.
 * Scenarios:  auth only  = GET /mcp with a valid token (405 from the handler right after the token check)
 *             401        = no token, bad token
 *             initialize / tools/list / tools/call = the three requests of a client session, each with its token. */
import { createFakeDav, fakeFetch, realisticState } from '../helpers/fakeDav.js';
import { BASE, connectClient, createFakeNamespace, OWNER_CODE, rpc as rpcRequest } from '../helpers/workerHarness.js';

const N = Number(process.env.BENCH_ITERATIONS ?? 200);

const ns = createFakeNamespace();
const { counts } = ns;
const reset = ns.reset;

const dav = createFakeDav(realisticState({ contacts: 20 }));
const davFetch = fakeFetch(dav);
globalThis.fetch = ((i: RequestInfo | URL, init?: RequestInit) => davFetch(i as never, init)) as typeof fetch;

const { default: worker } = await import('../../src/worker/index.js');
await new Promise((r) => setTimeout(r, 200)); // the isolate has started and its warm-up has finished when the first request arrives
const env = { OAUTH_STORE: ns.namespace, ICLOUD_APPLE_ID: 'bench@example.com', ICLOUD_APP_PASSWORD: 'aaaa-bbbb-cccc-dddd', OWNER_CODE };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const call = (r: Request) => (worker.fetch as (r: Request, e: unknown, c: unknown) => Promise<Response>)(r, env, ctx);

const { access } = await connectClient(call);
const rpc = (method: string, params: unknown, id = 1, auth: string | null = access) => rpcRequest(method, params, id, auth);

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const p90 = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * 0.9) - 1)]!;
const rows: string[] = [];
const initParams = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } };

async function scenario(name: string, make: () => Request, expect: number): Promise<void> {
  const cpu: number[] = [];
  let first = 0, per = '';
  for (let i = 0; i <= N; i++) {
    reset();
    const req = make();
    const c0 = process.cpuUsage();
    const res = await call(req);
    const text = await res.text();
    const c = process.cpuUsage(c0);
    if (res.status !== expect) throw new Error(`${name}: HTTP ${res.status} (expected ${expect}) ${text.slice(0, 200)}`);
    const ms = (c.user + c.system) / 1000;
    if (i === 0) { first = ms; continue; }
    cpu.push(ms);
    per = `DO calls get ${counts.get} put ${counts.put} delete ${counts.delete} list ${counts.list}, stubs ${counts.stubs}`;
  }
  rows.push(`${name.padEnd(44)} first ${first.toFixed(2).padStart(6)}  median ${median(cpu).toFixed(2).padStart(6)}  p90 ${p90(cpu).toFixed(2).padStart(6)}  max ${Math.max(...cpu).toFixed(2).padStart(6)}  ${per}`);
}

await scenario('no token (401)', () => rpc('tools/list', {}, 1, null), 401);
await scenario('bad token (401)', () => rpc('tools/list', {}, 1, 'owner:grant:nope'), 401);
await scenario('auth only (GET /mcp, valid token -> 405)', () => new Request(`${BASE}/mcp`, { headers: { authorization: `Bearer ${access}` } }), 405);
await scenario('initialize', () => rpc('initialize', initParams), 200);
await scenario('tools/list', () => rpc('tools/list', {}), 200);
await scenario('tools/call calendar_list_calendars', () => rpc('tools/call', { name: 'calendar_list_calendars', arguments: {} }), 200);
await scenario('tools/call contacts_search (no result)', () => rpc('tools/call', { name: 'contacts_search', arguments: { query: 'zzzzqqqq' } }), 200);
await scenario('tools/call reminders_list_lists', () => rpc('tools/call', { name: 'reminders_list_lists', arguments: {} }), 200);

console.log(`CPU of one request through the Worker entry, ms (process.cpuUsage, user+system), ${N} warm iterations${process.execArgv.includes('--jitless') ? ' [--jitless]' : ''}`);
for (const r of rows) console.log(r);
