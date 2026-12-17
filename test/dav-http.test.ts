import { describe, expect, it } from 'vitest';
import { createDavCache } from '../src/worker/davCache.js';
import { createLimitedFetch, createDavHttp, DavError } from '../src/dav/http.js';
import { createMemoryCache, readStored, writeStored, invalidate, META_TTL_SECONDS } from '../src/dav/cache.js';
import { UserError } from '../src/types.js';

const creds = { appleId: 'me@example.com', appPassword: 'abcd-efgh-ijkl-mnop' };
const BASIC = 'Basic ' + Buffer.from(`${creds.appleId}:${creds.appPassword}`).toString('base64');

type Call = { url: string; method: string; auth: string | null; depth: string | null; body: string | null };
function recorder(handler: (c: Call) => Response): { f: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    const c: Call = { url: req.url, method: req.method, auth: req.headers.get('authorization'), depth: req.headers.get('depth'), body: init?.body ? String(init.body) : null };
    calls.push(c);
    return handler(c);
  }) as typeof fetch;
  return { f, calls };
}

describe('createDavHttp', () => {
  it('sends Basic auth (UTF-8 safe) to the base origin and to https icloud.com hosts only', async () => {
    const { f, calls } = recorder(() => new Response('', { status: 207 }));
    const http = createDavHttp({ appleId: 'z\u00e9@example.com', appPassword: 'p\u00e4ss' }, 'https://caldav.icloud.com', f);
    await http.request('PROPFIND', 'https://caldav.icloud.com/', { depth: '0', body: '<x/>' });
    await http.request('PROPFIND', 'https://p12-caldav.icloud.com:443/1/', { depth: '1', body: '<x/>' });
    await http.request('GET', 'https://evil.example.com/');
    await http.request('GET', 'http://p12-caldav.icloud.com/');
    expect(calls[0]!.auth).toBe('Basic ' + Buffer.from('z\u00e9@example.com:p\u00e4ss').toString('base64'));
    expect(calls[0]!.depth).toBe('0');
    expect(calls[1]!.auth).toBe(calls[0]!.auth);
    expect(calls[2]!.auth).toBeNull();
    expect(calls[3]!.auth).toBeNull();
  });

  it('follows redirects by hand, keeping method and body, and drops the credentials when the target is not iCloud', async () => {
    const { f, calls } = recorder((c) => {
      if (c.url === 'https://caldav.icloud.com/') return new Response('', { status: 301, headers: { location: 'https://p05-caldav.icloud.com/principal/' } });
      if (c.url === 'https://p05-caldav.icloud.com/principal/') return new Response('', { status: 307, headers: { location: 'https://other.example.net/x' } });
      return new Response('<ok/>', { status: 207 });
    });
    const r = await createDavHttp(creds, 'https://caldav.icloud.com', f).request('PROPFIND', 'https://caldav.icloud.com/', { depth: '0', body: '<body/>' });
    expect(r.status).toBe(207);
    expect(calls.map((c) => c.method)).toEqual(['PROPFIND', 'PROPFIND', 'PROPFIND']);
    expect(calls.map((c) => c.auth)).toEqual([BASIC, BASIC, null]);
    expect(calls[2]!.body).toBe('<body/>');
    expect(r.url).toBe('https://other.example.net/x');
  });

  it('refuses a redirect to plain http and gives up after too many hops', async () => {
    const down = recorder(() => new Response('', { status: 302, headers: { location: 'http://caldav.icloud.com/' } }));
    await expect(createDavHttp(creds, 'https://caldav.icloud.com', down.f).request('GET', 'https://caldav.icloud.com/')).rejects.toBeInstanceOf(UserError);
    const loop = recorder(() => new Response('', { status: 302, headers: { location: 'https://caldav.icloud.com/' } }));
    await expect(createDavHttp(creds, 'https://caldav.icloud.com', loop.f).request('GET', 'https://caldav.icloud.com/')).rejects.toBeInstanceOf(DavError);
    expect(loop.calls.length).toBeLessThanOrEqual(10);
  });

  it('ok() maps 401 to a safe message and other failures to a DavError with the status', async () => {
    const r401 = recorder(() => new Response('', { status: 401 }));
    const err = await createDavHttp(creds, 'https://caldav.icloud.com', r401.f).ok('GET', 'https://caldav.icloud.com/').catch((e) => e);
    expect(err.message).toBe('Apple rejected these credentials.');
    expect(err.message).not.toContain(creds.appPassword);
    const r500 = recorder(() => new Response('', { status: 503 }));
    const e2 = await createDavHttp(creds, 'https://caldav.icloud.com', r500.f).ok('GET', 'https://caldav.icloud.com/', undefined, 'read the thing').catch((e) => e);
    expect(e2).toBeInstanceOf(DavError);
    expect(e2.status).toBe(503);
    expect(e2.message).toBe('iCloud refused to read the thing (HTTP 503)');
  });
});

describe('createLimitedFetch', () => {
  it('caps the number of concurrent requests and the total, with a clear error', async () => {
    let inflight = 0, max = 0;
    const base = globalThis.fetch;
    globalThis.fetch = (async () => { inflight++; max = Math.max(max, inflight); await new Promise((r) => setTimeout(r, 5)); inflight--; return new Response('ok'); }) as typeof fetch;
    try {
      const lf = createLimitedFetch(10, 3);
      await Promise.all(Array.from({ length: 9 }, () => lf('https://x.example/')));
      expect(max).toBe(3);
      await lf('https://x.example/');
      await expect(lf('https://x.example/')).rejects.toThrow(/too many iCloud round-trips/);
    } finally { globalThis.fetch = base; }
  });
});

describe('metadata cache helpers', () => {
  it('memory cache: hit, miss, expiry on the injected clock, delete', async () => {
    let now = 1_000;
    const c = createMemoryCache(() => now);
    expect(await c.get('k')).toBeNull();
    await c.put('k', 'v', 10);
    expect(await c.get('k')).toBe('v');
    now += 9_999;
    expect(await c.get('k')).toBe('v');
    now += 2;
    expect(await c.get('k')).toBeNull();
    await c.put('k', 'v', 10);
    await c.delete('k');
    expect(await c.get('k')).toBeNull();
    expect(c.size()).toBe(0);
  });

  it('readStored: fresh, stale, other account, corrupt, future, throwing cache', async () => {
    const c = createMemoryCache();
    const t0 = 5_000_000;
    await writeStored(c, 'caldav', 'me', t0, 'https://h/', [{ url: 'u' }]);
    const fresh = await readStored<{ url: string }>(c, 'caldav', 'me', t0 + 1000);
    expect(fresh).toMatchObject({ fresh: true, entry: { home: 'https://h/', items: [{ url: 'u' }] } });
    expect(await readStored(c, 'caldav', 'me', t0 + META_TTL_SECONDS * 1000 + 1)).toMatchObject({ fresh: false });
    expect(await readStored(c, 'caldav', 'someone-else', t0)).toBeUndefined();
    expect(await readStored(c, 'caldav', 'me', t0 - 10 * 60_000)).toBeUndefined();
    expect(await readStored(c, 'carddav', 'me', t0)).toBeUndefined();
    await c.put('dav:v1:caldav', 'not json', 100);
    expect(await readStored(c, 'caldav', 'me', t0)).toBeUndefined();
    const bad = { get: async () => { throw new Error('x'); }, put: async () => { throw new Error('x'); }, delete: async () => { throw new Error('x'); } };
    expect(await readStored(bad, 'caldav', 'me', t0)).toBeUndefined();
    await expect(writeStored(bad, 'caldav', 'me', t0, 'h', [])).resolves.toBeUndefined();
    await expect(invalidate(bad, 'caldav')).resolves.toBeUndefined();
    expect(await readStored(undefined, 'caldav', 'me', t0)).toBeUndefined();
  });

  it('invalidate removes only the kind asked for', async () => {
    const c = createMemoryCache();
    await writeStored(c, 'caldav', 'me', 1, 'h', []);
    await writeStored(c, 'carddav', 'me', 1, 'h', []);
    await invalidate(c, 'caldav');
    expect(await readStored(c, 'caldav', 'me', 1)).toBeUndefined();
    expect(await readStored(c, 'carddav', 'me', 1)).toBeDefined();
  });
});

describe('createDavCache (Durable Object adapter)', () => {
  it('looks the stub up once, lazily, and maps the TTL to an absolute expiry in seconds', async () => {
    let lookups = 0;
    const seen: unknown[][] = [];
    const stub = { get: async (k: string) => (seen.push(['get', k]), 'v'), put: async (...a: unknown[]) => { seen.push(['put', ...a]); }, delete: async (k: string) => { seen.push(['delete', k]); } };
    const cache = createDavCache(() => (lookups++, stub as never), () => 1000);
    expect(lookups).toBe(0);
    await cache.put('dav:v1:caldav', 'x', 600);
    expect(await cache.get('dav:v1:caldav')).toBe('v');
    await cache.delete('dav:v1:caldav');
    expect(lookups).toBe(1);
    expect(seen[0]).toEqual(['put', 'dav:v1:caldav', 'x', null, 1600]);
  });
});
