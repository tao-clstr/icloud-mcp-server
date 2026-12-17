/* Short-lived cache for the metadata that every DAV call needs before it can do anything useful: where the
 * calendar home and the address book home are, and the list of collections in them (url, name, components, ctag).
 * Discovering that costs 3 to 6 sub-requests and the parsing of their answers on every call; a cache hit costs one
 * lookup. Event and contact data are never cached.
 *
 * The cache is an injectable interface: the Cloudflare Worker backs it with a Durable Object (src/worker/davCache.ts),
 * tests use the in-memory one below, and the Node server passes none (it stays stateless). */

export interface DavMetaCache {
  get(key: string): Promise<string | null>;
  /** Stores `value` for at most `ttlSeconds`. */
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
}

/** How long a collection list stays valid. A calendar created elsewhere shows up after at most this long. */
export const META_TTL_SECONDS = 600;

/** In-memory cache with expiry; `clock` (milliseconds) is injectable for tests. */
export function createMemoryCache(clock: () => number = Date.now): DavMetaCache & { size(): number } {
  const m = new Map<string, { value: string; expires: number }>();
  return {
    async get(key) {
      const e = m.get(key);
      if (!e) return null;
      if (e.expires <= clock()) { m.delete(key); return null; }
      return e.value;
    },
    async put(key, value, ttlSeconds) { m.set(key, { value, expires: clock() + ttlSeconds * 1000 }); },
    async delete(key) { m.delete(key); },
    size: () => m.size,
  };
}

export type DavKind = 'caldav' | 'carddav';

export const cacheKey = (kind: DavKind): string => `dav:v1:${kind}`;

/** What is stored under a cache key. `user` ties the entry to the account, `at` is the time it was written (ms). */
export interface StoredCollections<T> { v: 1; user: string; at: number; home: string; items: T[] }

/** The home URL is kept this long (physical lifetime) so that a stale list can be refreshed with one request. */
export const HOME_TTL_SECONDS = 86_400;

/** An entry and whether it is still inside its freshness window (`ttlSeconds` after it was written). */
export async function readStored<T>(cache: DavMetaCache | undefined, kind: DavKind, user: string, now: number, ttlSeconds = META_TTL_SECONDS): Promise<{ entry: StoredCollections<T>; fresh: boolean } | undefined> {
  if (!cache) return undefined;
  try {
    const raw = await cache.get(cacheKey(kind));
    if (!raw) return undefined;
    const s = JSON.parse(raw) as StoredCollections<T>;
    if (s.v !== 1 || s.user !== user || typeof s.home !== 'string' || !Array.isArray(s.items)) return undefined;
    if (s.at > now + 60_000) return undefined; // written "in the future": clock jump, do not trust it
    return { entry: s, fresh: now - s.at <= ttlSeconds * 1000 };
  } catch { return undefined; } // a broken or unreachable cache is a miss, never a failure
}

export async function writeStored<T>(cache: DavMetaCache | undefined, kind: DavKind, user: string, now: number, home: string, items: T[]): Promise<void> {
  if (!cache) return;
  try { await cache.put(cacheKey(kind), JSON.stringify({ v: 1, user, at: now, home, items } satisfies StoredCollections<T>), HOME_TTL_SECONDS); } catch { /* best effort */ }
}

export async function invalidate(cache: DavMetaCache | undefined, kind: DavKind): Promise<void> {
  if (!cache) return;
  try { await cache.delete(cacheKey(kind)); } catch { /* best effort */ }
}
