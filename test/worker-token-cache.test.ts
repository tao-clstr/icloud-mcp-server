/* The access-token record cache of the Worker (src/worker/recordCache.ts, used by store.ts and davCache.ts) and what it must never do:
 * keep a token usable once it expired or was revoked (beyond the few seconds documented in the code), or cache what does not exist.
 * The Worker entry point runs here in Node on an in-memory Durable Object that counts its calls. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRecordCache } from '../src/worker/recordCache.js';
import { createStoreKV, type StoreRpc } from '../src/worker/store.js';
import { createDavCache } from '../src/worker/davCache.js';
import { BASE, connectClient, createFakeNamespace, revoke, rpc, OWNER_CODE } from './helpers/workerHarness.js';

describe('createRecordCache', () => {
  let t = 0;
  const now = () => t;
  beforeEach(() => { t = 1_000; });

  it('serves a record for ttlMs and not after', () => {
    const c = createRecordCache(5000, 8, now);
    c.set('token:a', 'v', c.version());
    t += 4999; expect(c.get('token:a')).toBe('v');
    t += 1; expect(c.get('token:a')).toBeUndefined();
  });
  it('is never refreshed by reads: the lifetime counts from the read of the store', () => {
    const c = createRecordCache(5000, 8, now);
    c.set('token:a', 'v', c.version());
    t += 3000; c.get('token:a'); t += 3000;
    expect(c.get('token:a')).toBeUndefined();
  });
  it('keeps only keys with the prefix (grants, clients and the sign-in counters are never cached)', () => {
    const c = createRecordCache(5000, 8, now);
    for (const k of ['grant:u:g', 'client:x', 'fail:1.2.3.4', 'tokenx']) { c.set(k, 'v', c.version()); expect(c.get(k), k).toBeUndefined(); }
    c.set('token:u:g:h', 'v', c.version());
    expect(c.get('token:u:g:h')).toBe('v');
  });
  it('drop removes at once; a read that started before a drop cannot store its (older) answer', () => {
    const c = createRecordCache(5000, 8, now);
    const readAt = c.version();
    c.drop('token:a'); // a revocation lands while the read is in flight
    c.set('token:a', 'old', readAt);
    expect(c.get('token:a')).toBeUndefined();
    c.set('token:a', 'new', c.version());
    c.drop('token:a');
    expect(c.get('token:a')).toBeUndefined();
  });
  it('is bounded: expired entries go first, then the oldest', () => {
    const c = createRecordCache(5000, 3, now);
    for (const k of ['token:1', 'token:2', 'token:3']) { c.set(k, k, c.version()); t += 10; }
    c.set('token:4', '4', c.version());
    expect(c.get('token:1')).toBeUndefined();
    expect(['token:2', 'token:3', 'token:4'].map((k) => c.get(k))).toEqual(['token:2', 'token:3', '4']);
  });
  it('treats a clock that went backwards as a miss', () => {
    const c = createRecordCache(5000, 8, now);
    c.set('token:a', 'v', c.version());
    t -= 1;
    expect(c.get('token:a')).toBeUndefined();
  });
});

describe('createStoreKV with a record cache', () => {
  function rpcStub(rows: Map<string, string>) {
    const calls: string[] = [];
    const stub: StoreRpc = {
      async get(k) { calls.push(`get ${k}`); return rows.get(k) ?? null; },
      async put(k, v) { calls.push(`put ${k}`); rows.set(k, v); },
      async delete(k) { calls.push(`delete ${k}`); rows.delete(k); },
      async list() { calls.push('list'); return { keys: [], complete: true }; },
    };
    return { stub, calls };
  }

  it('asks the store once for a token record, then answers from memory; the stub is created on the first call only', async () => {
    const rows = new Map([['token:u:g:h', JSON.stringify({ expiresAt: 9e9 })]]);
    const { stub, calls } = rpcStub(rows);
    let created = 0;
    const cache = createRecordCache();
    const kv = createStoreKV(() => (created++, stub), cache);
    expect(await kv.get('token:u:g:h', { type: 'json' })).toEqual({ expiresAt: 9e9 });
    expect(await kv.get('token:u:g:h', { type: 'json' })).toEqual({ expiresAt: 9e9 });
    expect(calls).toEqual(['get token:u:g:h']);
    expect(created).toBe(1);
    // a request served only from memory never creates a stub
    let createdLater = 0;
    const kv2 = createStoreKV(() => (createdLater++, stub), cache);
    await kv2.get('token:u:g:h', { type: 'json' });
    expect(createdLater).toBe(0);
  });
  it('hands out a fresh object each time', async () => {
    const { stub } = rpcStub(new Map([['token:a', '{"n":1}']]));
    const kv = createStoreKV(stub, createRecordCache());
    const a = (await kv.get('token:a', 'json')) as { n: number };
    a.n = 99;
    expect(await kv.get('token:a', 'json')).toEqual({ n: 1 });
  });
  it('never caches a missing key', async () => {
    const rows = new Map<string, string>();
    const { stub, calls } = rpcStub(rows);
    const kv = createStoreKV(stub, createRecordCache());
    expect(await kv.get('token:a')).toBeNull();
    rows.set('token:a', 'now');
    expect(await kv.get('token:a')).toBe('now');
    expect(calls).toEqual(['get token:a', 'get token:a']);
  });
  it('put and delete through the adapter drop the record at once', async () => {
    const rows = new Map([['token:a', 'v1']]);
    const { stub, calls } = rpcStub(rows);
    const kv = createStoreKV(stub, createRecordCache());
    await kv.get('token:a');
    await kv.put('token:a', 'v2');
    expect(await kv.get('token:a')).toBe('v2');
    await kv.delete('token:a');
    expect(await kv.get('token:a')).toBeNull();
    expect(calls.filter((c) => c.startsWith('get'))).toHaveLength(3);
  });
  it('works without a cache, with a stub given directly (as before)', async () => {
    const { stub, calls } = rpcStub(new Map([['x', 'y']]));
    const kv = createStoreKV(stub);
    await kv.get('x'); await kv.get('x');
    expect(calls).toEqual(['get x', 'get x']);
  });
});

describe('createDavCache with a memory layer', () => {
  it('serves what it read or wrote for a while and drops it on delete; without a memo it asks every time', async () => {
    const rows = new Map<string, string>();
    const calls: string[] = [];
    const stub = { async get(k: string) { calls.push('get'); return rows.get(k) ?? null; }, async put(k: string, v: string) { calls.push('put'); rows.set(k, v); }, async delete(k: string) { calls.push('delete'); rows.delete(k); } };
    const memo = createRecordCache(30_000, 4, () => 1, 'dav:');
    const cache = createDavCache(() => stub as never, () => 1, memo);
    await cache.put('dav:v1:caldav', 'A', 600);
    expect(await cache.get('dav:v1:caldav')).toBe('A'); // read from the store: the write dropped the memo
    expect(await cache.get('dav:v1:caldav')).toBe('A'); // from memory
    expect(calls).toEqual(['put', 'get']);
    await cache.delete('dav:v1:caldav');
    expect(await cache.get('dav:v1:caldav')).toBeNull();
    const plain = createDavCache(() => stub as never);
    calls.length = 0;
    await plain.get('dav:v1:caldav'); await plain.get('dav:v1:caldav');
    expect(calls).toEqual(['get', 'get']);
  });
});

describe('Worker entry: the token check', () => {
  let ns: ReturnType<typeof createFakeNamespace>;
  let call: (r: Request) => Promise<Response>;
  const env = (extra: Record<string, string> = {}) => ({ ICLOUD_APPLE_ID: 'nobody@example.invalid', ICLOUD_APP_PASSWORD: 'abcd-efgh-ijkl-mnop', OWNER_CODE, ...extra });
  const T0 = new Date('2026-12-17T10:00:00Z');

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    ns = createFakeNamespace();
    const { default: worker } = await import('../src/worker/index.js');
    call = (r) => (worker.fetch as (r: Request, e: unknown, c: unknown) => Promise<Response>)(r, { ...env(), OAUTH_STORE: ns.namespace }, { waitUntil() {}, passThroughOnException() {} });
  });
  afterEach(() => { vi.useRealTimers(); });

  const list = (token: string | null, id = 1) => call(rpc('tools/list', {}, id, token));
  const jump = (seconds: number) => vi.setSystemTime(new Date(Date.now() + seconds * 1000));

  it('a valid token reads its record once, then no Durable Object call is made for a few seconds', async () => {
    const { access } = await connectClient(call);
    jump(100); // a record cached while the token was issued, if any, is gone
    ns.reset();
    expect((await list(access)).status).toBe(200);
    expect(ns.counts.get).toBe(1);
    ns.reset();
    expect((await list(access, 2)).status).toBe(200);
    expect(ns.counts).toEqual({ get: 0, put: 0, delete: 0, list: 0, stubs: 0 });
    jump(6);
    ns.reset();
    expect((await list(access, 3)).status).toBe(200);
    expect(ns.counts.get).toBe(1); // asked again after the cache expired
  });

  it('refuses an expired token even while its record is still in the cache', async () => {
    const { access } = await connectClient(call);
    jump(3598); // 2 s before the end of the hour
    expect((await list(access)).status).toBe(200); // record read and cached
    jump(3); // 1 s past the expiry, the record is 3 s old in the cache
    ns.reset();
    const r = await list(access, 2);
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('invalid_token');
    expect(ns.counts.get).toBe(0); // it was the provider's own expiry check on the cached record that refused it
  });

  it('refuses a revoked token at once in the same isolate', async () => {
    const { access, clientId } = await connectClient(call);
    expect((await list(access)).status).toBe(200);
    expect((await list(access, 2)).status).toBe(200); // cached
    const rv = await call(revoke(access, clientId));
    expect(rv.status).toBe(200);
    expect((await list(access, 3)).status).toBe(401);
  });

  it('sees a revocation made in another isolate after 5 seconds at most', async () => {
    const { access } = await connectClient(call);
    expect((await list(access)).status).toBe(200);
    const key = ns.oauthKeys().find((k) => k.startsWith('token:'))!;
    ns.deleteRow(key); // what another isolate's revocation does to the store
    jump(4);
    expect((await list(access, 2)).status).toBe(200); // inside the documented window
    jump(2);
    expect((await list(access, 3)).status).toBe(401);
  });

  it('never accepts, and never keeps, a token that is not in the store', async () => {
    for (let i = 0; i < 3; i++) {
      ns.reset();
      expect((await list('owner:grant:nope', i)).status).toBe(401);
      expect(ns.counts.get).toBe(1);
    }
    expect((await list(null)).status).toBe(401);
  });

  it('one client\'s record is not served for another token, even with the same user and grant', async () => {
    const a = await connectClient(call);
    const b = await connectClient(call);
    expect((await list(a.access)).status).toBe(200);
    const [userA, grantA] = a.access.split(':');
    const forged = `${userA}:${grantA}:${b.access.split(':')[2]}`;
    expect((await list(forged, 2)).status).toBe(401);
    expect((await list(b.access, 3)).status).toBe(200);
  });

  it('two requests with different settings, in flight together, each get their own tool list', async () => {
    const { default: worker } = await import('../src/worker/index.js');
    const at = (extra: Record<string, string>) => (r: Request) => (worker.fetch as (r: Request, e: unknown, c: unknown) => Promise<Response>)(r, { ...env(extra), OAUTH_STORE: ns.namespace }, { waitUntil() {}, passThroughOnException() {} });
    const { access } = await connectClient(call);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => at(i % 2 ? { READ_ONLY: '1' } : {})(rpc('tools/list', {}, i, access)).then((r) => r.json() as Promise<{ id: number; result: { tools: unknown[] } }>)));
    results.forEach((r, i) => {
      expect(r.id).toBe(i);
      expect(r.result.tools).toHaveLength(i % 2 ? 9 : 18);
    });
  });

  it('the OAuth routes still answer (registration, discovery) with the cache in place', async () => {
    const r = await call(new Request(`${BASE}/.well-known/oauth-authorization-server`));
    expect(r.status).toBe(200);
    expect(((await r.json()) as { issuer: string }).issuer).toBe(BASE);
  });
});
