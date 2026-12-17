/* The DAV metadata cache of the Worker: the same strongly consistent Durable Object class as the OAuth store, on its
 * own instance (its own SQLite database), so that cache traffic never touches OAuth state. Entries expire by
 * themselves (the object drops an expired row when it is read). */
import type { DavMetaCache } from '../dav/cache.js';
import { createRecordCache, type RecordCache } from './recordCache.js';
import type { StoreRpc } from './store.js';

/** Name of the Durable Object instance that holds the cache (the OAuth state lives in the instance named "oauth"). */
export const DAV_CACHE_OBJECT = 'dav-meta';

type CacheRpc = Pick<StoreRpc, 'get' | 'put' | 'delete'>;

/** The entries (collection lists of the account) that this isolate read or wrote in the last 30 seconds. They are already allowed to be
 *  10 minutes old (`META_TTL_SECONDS`) and carry their own write time, so 30 more seconds change nothing a caller can see, and a
 *  cached entry that turns out stale is handled like any other (404, drop, discover again). Share one across the requests of an isolate. */
export const davMemo = (): RecordCache => createRecordCache(30_000, 4, () => Date.now(), 'dav:');

/** `getStub` runs on first use only: a request that never needs the cache never pays for the lookup of the stub. With `memo`, an entry
 *  held in the memory of this isolate is returned without asking the Durable Object; a write or delete drops it first. */
export function createDavCache(getStub: () => CacheRpc, nowSeconds: () => number = () => Date.now() / 1000, memo?: RecordCache): DavMetaCache {
  let stub: CacheRpc | undefined;
  const s = (): CacheRpc => (stub ??= getStub());
  return {
    async get(key) {
      const hit = memo?.get(key);
      if (hit !== undefined) return hit;
      const readAt = memo?.version() ?? 0;
      const v = await s().get(key);
      if (v !== null) memo?.set(key, v, readAt);
      return v;
    },
    async put(key, value, ttlSeconds) {
      memo?.drop(key);
      await s().put(key, value, null, Math.ceil(nowSeconds() + ttlSeconds));
      memo?.drop(key);
    },
    async delete(key) {
      memo?.drop(key);
      await s().delete(key);
      memo?.drop(key);
    },
  };
}
