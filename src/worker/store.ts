/* Strongly consistent storage for the OAuth provider: a SQLite-backed Durable Object plus a small adapter that
 * exposes it through the part of the KV API the provider uses.
 *
 * Why not KV: Workers KV is eventually consistent across locations, so a refresh token exchanged right after it
 * was issued could read a stale grant and fail with invalid_grant. A single Durable Object serialises every read
 * and write, so a write is visible to the next read. SQLite-backed Durable Objects are available on the free plan. */
import type { DurableObjectState, SqlStorage, SqlStorageValue } from '@cloudflare/workers-types';
import { DurableObject } from 'cloudflare:workers';
import { createRecordCache, type RecordCache } from './recordCache.js';
import { INDEX_VERSION, PhoneIndexEngine } from '../phoneIndex.js';
import type { Entry, IndexChange, IndexPersistence, IndexState, PhoneFound, PhoneSearchRequest } from '../phoneIndex.js';

export { createRecordCache, type RecordCache };

export interface StoreListEntry { name: string; expiration?: number; metadata?: unknown }
export interface StoreListResult { keys: StoreListEntry[]; complete: boolean; cursor?: string }

/** The RPC surface of the Durable Object (what the adapter needs from a stub). */
export interface StoreRpc {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, metadata: unknown, expiresAt: number | null): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string, limit: number, cursor: string | null): Promise<StoreListResult>;
}

/** SQLite persistence of one phone index (see src/phoneIndex.ts): digits, display names, hrefs and ETags only, never credentials. */
function sqlPersistence(sql: SqlStorage): IndexPersistence {
  sql.exec('CREATE TABLE IF NOT EXISTS phone_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  sql.exec('DROP TABLE IF EXISTS phone_card'); // index version 1 (no raw digits): rebuilt in the new table
  sql.exec('CREATE TABLE IF NOT EXISTS phone_card2 (href TEXT PRIMARY KEY, etag TEXT NOT NULL, raw TEXT NOT NULL, nums TEXT NOT NULL, fn TEXT NOT NULL)');
  return {
    load(): IndexState | undefined {
      const m = sql.exec<{ v: string }>("SELECT v FROM phone_meta WHERE k = 'meta'").toArray()[0];
      if (!m) return undefined;
      const meta = JSON.parse(m.v) as { version: number; token: string | null; sync: boolean; builtAt: number; cc: string };
      if (meta.version !== INDEX_VERSION) return undefined;
      const cards = new Map<string, Entry>();
      for (const r of sql.exec<{ href: string; etag: string; raw: string; nums: string; fn: string }>('SELECT href, etag, raw, nums, fn FROM phone_card2')) cards.set(r.href, { etag: r.etag, raw: r.raw, nums: r.nums, fn: r.fn });
      return { ...meta, cards };
    },
    save(c: IndexChange): void {
      if (c.meta) sql.exec("INSERT INTO phone_meta (k, v) VALUES ('meta', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(c.meta));
      for (const [href, e] of c.upsert ?? []) {
        sql.exec('INSERT INTO phone_card2 (href, etag, raw, nums, fn) VALUES (?, ?, ?, ?, ?) ON CONFLICT(href) DO UPDATE SET etag = excluded.etag, raw = excluded.raw, nums = excluded.nums, fn = excluded.fn', href, e.etag, e.raw, e.nums, e.fn);
      }
      for (const href of c.remove ?? []) sql.exec('DELETE FROM phone_card2 WHERE href = ?', href);
    },
  };
}

const MAX_LIST_LIMIT = 1000;
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

interface Row extends Record<string, SqlStorageValue> { value: string; metadata: string | null; expires_at: number | null }

export class OAuthStore extends DurableObject<unknown> {
  private readonly sql: SqlStorage;
  private phone: PhoneIndexEngine | undefined;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, metadata TEXT, expires_at INTEGER)');
  }

  /** Phone index of one address book (the instance is named after the hash of the book URL, see `createDoPhoneIndex`).
   *  Built and refreshed here, not in the Worker: parsing the XML of thousands of cards is what the 10 ms CPU limit of a Worker
   *  invocation cannot afford. The credentials come with the call and are not kept. Returns the hrefs of the matching cards. */
  async phoneSearch(req: PhoneSearchRequest): Promise<PhoneFound> {
    this.phone ??= new PhoneIndexEngine(sqlPersistence(this.sql));
    return this.phone.find(req);
  }

  /** A contact was written: the next number search rebuilds this index. */
  async phoneInvalidate(): Promise<void> {
    this.phone ??= new PhoneIndexEngine(sqlPersistence(this.sql));
    await this.phone.invalidate();
  }

  /** Removes expired rows. The existence check first avoids a write when there is nothing to purge. */
  private purge(): void {
    const now = nowSeconds();
    const any = this.sql.exec('SELECT 1 AS x FROM kv WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT 1', now).toArray();
    if (any.length > 0) this.sql.exec('DELETE FROM kv WHERE expires_at IS NOT NULL AND expires_at <= ?', now);
  }

  get(key: string): string | null {
    const row = this.sql.exec<Row>('SELECT value, metadata, expires_at FROM kv WHERE key = ?', key).toArray()[0];
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at <= nowSeconds()) {
      this.sql.exec('DELETE FROM kv WHERE key = ?', key);
      return null;
    }
    return row.value;
  }

  /** `expiresAt` is an absolute time in Unix seconds, or null for no expiry. */
  put(key: string, value: string, metadata: unknown, expiresAt: number | null): void {
    const meta = metadata === undefined || metadata === null ? null : JSON.stringify(metadata);
    const cur = this.sql.exec<Row>('SELECT value, metadata, expires_at FROM kv WHERE key = ?', key).toArray()[0];
    // Same content: skip the write (SQLite writes are billed per row).
    if (cur && cur.value === value && cur.metadata === meta && cur.expires_at === expiresAt) return;
    this.sql.exec(
      'INSERT INTO kv (key, value, metadata, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, metadata = excluded.metadata, expires_at = excluded.expires_at',
      key, value, meta, expiresAt,
    );
  }

  delete(key: string): void {
    this.sql.exec('DELETE FROM kv WHERE key = ?', key);
  }

  /** Keys in lexicographic order, `limit` at a time. The cursor is the last key of the previous page. */
  list(prefix: string, limit: number, cursor: string | null): StoreListResult {
    this.purge();
    const n = Math.min(Math.max(1, Math.floor(limit)), MAX_LIST_LIMIT);
    const len = [...prefix].length;
    const rows = this.sql.exec<{ key: string; metadata: string | null; expires_at: number | null }>(
      'SELECT key, metadata, expires_at FROM kv WHERE substr(key, 1, ?) = ? AND key > ? ORDER BY key LIMIT ?',
      len, prefix, cursor ?? '', n + 1,
    ).toArray();
    const page = rows.slice(0, n);
    const keys = page.map((r): StoreListEntry => ({
      name: r.key,
      ...(r.expires_at !== null ? { expiration: r.expires_at } : {}),
      ...(r.metadata !== null ? { metadata: JSON.parse(r.metadata) as unknown } : {}),
    }));
    const complete = rows.length <= n;
    return complete ? { keys, complete } : { keys, complete, cursor: page[page.length - 1]!.key };
  }
}

/* ---------------- KV adapter ---------------- */

interface KvPutOptions { expirationTtl?: number; expiration?: number; metadata?: unknown }
interface KvListOptions { prefix?: string; limit?: number; cursor?: string | null }
type KvGetOptions = string | { type?: 'text' | 'json' };

/** Looks like Cloudflare's `KVNamespace` for exactly what @cloudflare/workers-oauth-provider calls:
 *  get (text or json), put (expirationTtl / expiration / metadata), delete, list. Anything else throws. */
export interface StoreKV {
  get(key: string, options?: KvGetOptions): Promise<unknown>;
  put(key: string, value: string, options?: KvPutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: KvListOptions): Promise<{ keys: StoreListEntry[]; list_complete: boolean; cursor?: string }>;
}

function unsupported(method: string): () => never {
  return () => { throw new Error(`OAuth store: KV method "${method}" is not supported (only get, put, delete and list are).`); };
}

/** `stub` may be a function: the Durable Object stub is then only created when a call needs it (a request answered from `cache`
 *  never creates one). `cache` is shared by the requests of an isolate; leave it out for none. */
export function createStoreKV(stub: StoreRpc | (() => StoreRpc), cache?: RecordCache): StoreKV {
  let resolved: StoreRpc | undefined;
  const rpc = (): StoreRpc => (resolved ??= typeof stub === 'function' ? stub() : stub);
  const kv: StoreKV = {
    async get(key, options) {
      const type = typeof options === 'string' ? options : options?.type ?? 'text';
      if (type !== 'text' && type !== 'json') throw new Error(`OAuth store: get type "${String(type)}" is not supported.`);
      let value = cache?.get(key);
      if (value === undefined) {
        const readAt = cache?.version() ?? 0;
        const read = await rpc().get(key);
        if (read === null) return null;
        value = read;
        cache?.set(key, value, readAt);
      }
      return type === 'json' ? JSON.parse(value) : value; // a fresh object each time: callers may change what they get
    },
    async put(key, value, options = {}) {
      let expiresAt: number | null = null;
      if (options.expiration !== undefined) expiresAt = Math.ceil(options.expiration);
      else if (options.expirationTtl !== undefined) expiresAt = Math.ceil(Date.now() / 1000 + options.expirationTtl);
      cache?.drop(key);
      await rpc().put(key, String(value), options.metadata ?? null, expiresAt);
      cache?.drop(key); // a read that overlapped the write cannot leave the old record behind
    },
    async delete(key) {
      cache?.drop(key);
      await rpc().delete(key);
      cache?.drop(key);
    },
    async list(options = {}) {
      const r = await rpc().list(options.prefix ?? '', options.limit ?? MAX_LIST_LIMIT, options.cursor ?? null);
      return r.complete ? { keys: r.keys, list_complete: true } : { keys: r.keys, list_complete: false, cursor: r.cursor! };
    },
  };
  return new Proxy(kv, {
    get(target, prop, receiver) {
      if (prop in target || typeof prop === 'symbol' || prop === 'then') return Reflect.get(target, prop, receiver);
      return unsupported(prop);
    },
  });
}
