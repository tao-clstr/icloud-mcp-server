/* Short-lived, per-isolate read cache for the Durable Object adapters (kept apart from store.ts, which needs `cloudflare:workers`). */

/* ---------------- Per-isolate cache of access-token records ----------------
 * Every authenticated request makes the provider read its token record (`token:<user>:<grant>:<sha256 of the token>`) from the
 * Durable Object: one RPC, which costs Worker CPU. A client sends its requests in bursts (initialize, tools/list, tools/call), so
 * the same record is read again a moment later. This keeps a record for a few seconds in the memory of the isolate, and nowhere else.
 *
 * Why it does not weaken anything:
 *  - what is kept is the record exactly as stored: the props are encrypted and the key that opens them is wrapped by the token
 *    itself, so the record is useless without the token the client is already holding; no plaintext secret is ever cached;
 *  - the provider still runs every check on the record it gets (audience, expiry, decryption): a token that expired is refused
 *    even when its record is cached;
 *  - only records that exist are kept, never "not found": a token that was just issued is never hidden by the cache;
 *  - a write or delete that goes through this adapter (revocation, rotation, ...) drops the entry at once, in this isolate;
 *  - another isolate that revokes a token is seen after `ttlMs` at most (5 seconds). That is the whole price of the cache. */
export interface RecordCache {
  get(key: string): string | undefined;
  /** Counts the drops so far: a read that started before a drop must not be stored after it (see `set`). */
  version(): number;
  /** Stores `value` unless something was dropped since `readAt` (the `version()` taken before the read started). */
  set(key: string, value: string, readAt: number): void;
  drop(key: string): void;
}

const TOKEN_KEY_PREFIX = 'token:';

/** `ttlMs` is how long a record may be served without asking the Durable Object again; `now` is injectable for tests. Only keys that
 *  start with `keyPrefix` (access-token records by default) are ever kept. */
export function createRecordCache(ttlMs = 5000, maxEntries = 32, now: () => number = () => Date.now(), keyPrefix = TOKEN_KEY_PREFIX): RecordCache {
  const m = new Map<string, { value: string; at: number }>();
  let drops = 0;
  return {
    version: () => drops,
    get(key) {
      const e = m.get(key);
      if (!e) return undefined;
      const age = now() - e.at;
      if (age >= ttlMs || age < 0) { m.delete(key); return undefined; } // expired, or the clock went backwards: ask again
      return e.value;
    },
    set(key, value, readAt) {
      if (!key.startsWith(keyPrefix) || readAt !== drops) return;
      if (!m.has(key) && m.size >= maxEntries) {
        const t = now();
        for (const [k, e] of m) if (t - e.at >= ttlMs) m.delete(k);
        if (m.size >= maxEntries) m.delete(m.keys().next().value!); // oldest first (insertion order)
      }
      m.set(key, { value, at: now() });
    },
    drop(key) { drops++; m.delete(key); },
  };
}
