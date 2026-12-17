import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// `cloudflare:workers` only exists inside workerd: stub it so the module loads under Node.
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import { createStoreKV, type StoreListResult, type StoreRpc } from '../src/worker/store.js';

/** In-memory stand-in for the Durable Object stub: same contract as OAuthStore (absolute expiry in seconds). */
function fakeStub() {
  const rows = new Map<string, { value: string; metadata: unknown; expiresAt: number | null }>();
  const calls = { put: 0 };
  const now = () => Math.floor(Date.now() / 1000);
  const live = (k: string) => {
    const r = rows.get(k);
    if (r && r.expiresAt !== null && r.expiresAt <= now()) { rows.delete(k); return undefined; }
    return r;
  };
  const stub: StoreRpc = {
    async get(key) { return live(key)?.value ?? null; },
    async put(key, value, metadata, expiresAt) { calls.put++; rows.set(key, { value, metadata, expiresAt }); },
    async delete(key) { rows.delete(key); },
    async list(prefix, limit, cursor): Promise<StoreListResult> {
      const all = [...rows.keys()].filter((k) => k.startsWith(prefix) && live(k) && (cursor === null || k > cursor)).sort();
      const page = all.slice(0, limit);
      const keys = page.map((name) => {
        const r = rows.get(name)!;
        return { name, ...(r.expiresAt !== null ? { expiration: r.expiresAt } : {}), ...(r.metadata != null ? { metadata: r.metadata } : {}) };
      });
      return all.length > limit ? { keys, complete: false, cursor: page.at(-1)! } : { keys, complete: true };
    },
  };
  return { stub, rows, calls };
}

describe('createStoreKV', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-17T10:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });

  it('reads text and JSON, null when missing', async () => {
    const kv = createStoreKV(fakeStub().stub);
    await kv.put('a', JSON.stringify({ n: 1 }));
    expect(await kv.get('a')).toBe('{"n":1}');
    expect(await kv.get('a', { type: 'json' })).toEqual({ n: 1 });
    expect(await kv.get('a', 'json')).toEqual({ n: 1 });
    expect(await kv.get('missing')).toBeNull();
    expect(await kv.get('missing', { type: 'json' })).toBeNull();
  });

  it('overwrites and deletes', async () => {
    const kv = createStoreKV(fakeStub().stub);
    await kv.put('a', '1');
    await kv.put('a', '2');
    expect(await kv.get('a')).toBe('2');
    await kv.delete('a');
    await kv.delete('a');
    expect(await kv.get('a')).toBeNull();
  });

  it('honours expirationTtl and absolute expiration', async () => {
    const f = fakeStub();
    const kv = createStoreKV(f.stub);
    await kv.put('ttl', 'x', { expirationTtl: 60 });
    await kv.put('abs', 'y', { expiration: Math.floor(Date.now() / 1000) + 120 });
    await kv.put('forever', 'z');
    expect(f.rows.get('ttl')!.expiresAt).toBe(Math.floor(Date.now() / 1000) + 60);
    expect(f.rows.get('forever')!.expiresAt).toBeNull();
    vi.advanceTimersByTime(59_000);
    expect(await kv.get('ttl')).toBe('x');
    vi.advanceTimersByTime(2_000);
    expect(await kv.get('ttl')).toBeNull();
    expect(await kv.get('abs')).toBe('y');
    vi.advanceTimersByTime(60_000);
    expect(await kv.get('abs')).toBeNull();
    expect(await kv.get('forever')).toBe('z');
    expect((await kv.list()).keys.map((k) => k.name)).toEqual(['forever']);
  });

  it('lists by prefix with metadata and expiration in the KV format', async () => {
    const kv = createStoreKV(fakeStub().stub);
    await kv.put('grant:u:1', '{}', { metadata: { clientId: 'c1' }, expirationTtl: 100 });
    await kv.put('grant:u:2', '{}');
    await kv.put('client:c1', '{}');
    const r = await kv.list({ prefix: 'grant:u:' });
    expect(r.list_complete).toBe(true);
    expect(r).not.toHaveProperty('cursor');
    expect(r.keys).toEqual([
      { name: 'grant:u:1', expiration: Math.floor(Date.now() / 1000) + 100, metadata: { clientId: 'c1' } },
      { name: 'grant:u:2' },
    ]);
    expect((await kv.list()).keys).toHaveLength(3);
    expect((await kv.list({ prefix: 'nothing:' })).keys).toEqual([]);
  });

  it('pages with limit and cursor', async () => {
    const kv = createStoreKV(fakeStub().stub);
    for (const k of ['p:1', 'p:2', 'p:3', 'p:4', 'p:5', 'q:1']) await kv.put(k, 'v');
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const r = await kv.list({ prefix: 'p:', limit: 2, ...(cursor ? { cursor } : {}) });
      pages++;
      seen.push(...r.keys.map((k) => k.name));
      if (r.list_complete) break;
      cursor = r.cursor;
      expect(cursor).toBeTruthy();
    }
    expect(seen).toEqual(['p:1', 'p:2', 'p:3', 'p:4', 'p:5']);
    expect(pages).toBe(3);
    // Exactly one full page: complete, no cursor.
    const exact = await kv.list({ prefix: 'q:', limit: 1 });
    expect(exact.list_complete).toBe(true);
  });

  it('refuses every other KV method with a clear error', () => {
    const kv = createStoreKV(fakeStub().stub) as unknown as Record<string, () => unknown>;
    expect(() => kv.getWithMetadata!()).toThrow(/getWithMetadata.*not supported/);
    expect(() => kv.whatever!()).toThrow(/not supported/);
  });
});
