/* Phone number index of one address book.
 *
 * Why: the CardDAV text-match of the server compares raw text, so a query "5678" cannot find "+33 6 12 34 56 78", and
 * reading the whole book to look at the numbers costs the CPU of parsing all of it (too much for the 10 ms of a free
 * Cloudflare Worker invocation). The index keeps, for every card, the digit forms of its numbers (src/phone.ts), its
 * display name, its href and ETag. A search is a substring scan of those forms: no network, no parsing.
 * Default country: the index also keeps the raw digits of every number and deduces the default country of the book (the
 * most frequent calling code among its international numbers, see `defaultCountry`). With it a national number is also
 * indexed under its international form, so "+33 6 12" finds "06 12 34 56 78". When the default country changes (the book
 * evolves) the forms of every card are recomputed from the stored digits, with no refetch.
 *
 * Freshness, from the cheapest to the most expensive path:
 *   1. sync-collection (RFC 6578) with the stored sync-token: 1 request, only changed cards are read again;
 *   2. when the server refuses the token (403/409/410...) or has no sync-collection: one PROPFIND for the ETag of every
 *      card, then only the cards whose ETag changed are read again (multiget);
 *   3. full rebuild: one addressbook-query asking for FN and TEL of every card.
 * The index is rebuilt anyway after `INDEX_TTL_MS` and after a write made through this package (`invalidate`).
 * The credentials are used for the requests of one call and never stored; only digits, display names, hrefs and ETags are.
 * The same engine runs in memory (Node) and inside the Durable Object of the Worker (SQLite persistence), where the XML
 * parsing of thousands of cards happens outside the CPU budget of the Worker invocation. */
import type { Creds } from './types.js';
import { UserError } from './types.js';
import { davContext } from './dav/context.js';
import type { DavContext } from './dav/discovery.js';
import { createLimitedFetch, DavError, isWorkersRuntime, resolveHref } from './dav/http.js';
import { addressbookMultigetBody, addressbookQueryBody, propfindBody, syncCollectionBody } from './dav/queries.js';
import { parseMultistatus, parseMultistatusToken, textOf } from './dav/xml.js';
import { defaultCountry, formsFromTokens, phoneTokens } from './phone.js';
import { parseVCard } from './vcard.js';

export const INDEX_VERSION = 2;
/** Safety net: the index is rebuilt from scratch at least this often. */
export const INDEX_TTL_MS = 24 * 3600_000;
/** Cards read per multiget request. */
const MULTIGET_CHUNK = 150;

export interface PhoneSearchRequest {
  creds: Creds;
  /** Server root (the same one the contacts service talks to). */
  baseUrl: string;
  /** Absolute URL of the address book collection. */
  bookUrl: string;
  /** Digit strings looked for (any of them; at least 3 digits each). */
  queries: string[];
  /** Most hrefs returned. */
  max: number;
}

/** The answer of an index: the matching cards and the default country calling code of the book ('' when none), which the caller applies when it checks the numbers itself. */
export interface PhoneFound { hrefs: string[]; defaultCc: string }

/** What the contacts service needs: the hrefs of the cards with a matching number, and the way to forget a book. */
export interface PhoneIndexer {
  /** Absolute URLs of the matching cards, sorted by display name, at most `max` (a bare array: no default country known). Throws when the index cannot be built. */
  search(req: PhoneSearchRequest): Promise<string[] | PhoneFound>;
  /** The next search rebuilds the index of this book (a contact was written). */
  invalidate(bookUrl: string): Promise<void>;
}

/** `raw`: the digits of every number of the card (`phoneTokens`), from which `nums` (the searchable forms) is recomputed when the default country changes. */
export interface Entry { etag: string; raw: string; nums: string; fn: string }
/** `cc`: the default country the forms of the cards were computed with ('' = none). */
interface Meta { version: number; token: string | null; sync: boolean; builtAt: number; cc: string }
export interface IndexState extends Meta { cards: Map<string, Entry> }
export interface IndexChange { meta?: Meta; upsert?: Array<[string, Entry]>; remove?: string[] }
export interface IndexPersistence { load(): IndexState | undefined; save(change: IndexChange): void }
export type RefreshMode = 'cached' | 'built' | 'sync' | 'etag';

export interface EngineOptions { fetch?: typeof fetch; now?: () => number; ttlMs?: number }

/** SHA-256 of the book URL: the key of its index (the Apple ID never appears in it). */
export async function bookKey(bookUrl: string): Promise<string> {
  const h = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(bookUrl));
  return [...new Uint8Array(h)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const sameUrl = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
const collator = new Intl.Collator(undefined, { sensitivity: 'base' });
/** Statuses that mean "this sync-token is not usable" or "no sync-collection here". */
const TOKEN_REFUSED = new Set([400, 403, 405, 409, 410, 412, 501]);

export class PhoneIndexEngine {
  /** How the last `search` obtained a fresh index (for tests and benchmarks). */
  last: { mode: RefreshMode; requests: number } = { mode: 'cached', requests: 0 };
  private state: IndexState | undefined;
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();
  private requests = 0;

  constructor(private readonly persist: IndexPersistence, private readonly opts: EngineOptions = {}) {}

  private now(): number { return (this.opts.now ?? Date.now)(); }

  /** One search at a time: refreshes of the same index never interleave. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  async search(req: PhoneSearchRequest): Promise<string[]> { return (await this.find(req)).hrefs; }

  /** Like `search`, with the default country of the book. */
  async find(req: PhoneSearchRequest): Promise<PhoneFound> {
    return this.serial(async () => {
      this.requests = 0;
      this.cx = undefined;
      let mode: RefreshMode;
      try { mode = await this.ensureFresh(req); } finally { this.cx = undefined; }
      this.last = { mode, requests: this.requests };
      const qs = req.queries.filter((q) => q.length >= 3);
      const defaultCc = this.state!.cc;
      if (!qs.length) return { hrefs: [], defaultCc };
      const hits: Array<[string, string]> = [];
      for (const [href, e] of this.state!.cards) {
        if (e.nums && qs.some((q) => e.nums.includes(q))) hits.push([href, e.fn]);
      }
      hits.sort((a, b) => collator.compare(a[1], b[1]));
      return { hrefs: hits.slice(0, Math.max(0, req.max)).map((h) => h[0]), defaultCc };
    });
  }

  /** The next search rebuilds from scratch (the rows stay only as the base of the diff). */
  async invalidate(): Promise<void> {
    return this.serial(async () => {
      this.load();
      if (!this.state) return;
      this.state.builtAt = 0;
      this.state.token = null;
      this.persist.save({ meta: this.meta(this.state) });
    });
  }

  /* -------------------------------------------------------------- freshness */

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const s = this.persist.load();
    if (s && s.version === INDEX_VERSION) this.state = { ...s, cc: s.cc ?? '' };
  }

  private meta(s: IndexState): Meta { return { version: INDEX_VERSION, token: s.token, sync: s.sync, builtAt: s.builtAt, cc: s.cc }; }

  private async ensureFresh(req: PhoneSearchRequest): Promise<RefreshMode> {
    this.load();
    const ttl = this.opts.ttlMs ?? INDEX_TTL_MS;
    const st = this.state;
    if (st && st.builtAt > 0 && this.now() - st.builtAt <= ttl && st.builtAt <= this.now() + 60_000) {
      try { return await this.refresh(req, st); }
      catch (e) { if (e instanceof UserError) throw e; /* anything else: start again from scratch */ }
    }
    await this.build(req);
    return 'built';
  }

  /** One context per search: the request budget of the Workers fetch wrapper is per call, and every request is counted. */
  private cx: DavContext | undefined;
  private ctx(req: PhoneSearchRequest): DavContext {
    if (this.cx) return this.cx;
    const base = this.opts.fetch ?? (isWorkersRuntime() ? createLimitedFetch() : ((i: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(i, init)) as typeof fetch);
    const counted = ((i: RequestInfo | URL, init?: RequestInit) => { this.requests++; return base(i, init); }) as typeof fetch;
    return (this.cx = davContext(req.creds, 'carddav', req.baseUrl, { fetch: counted, now: this.opts.now ?? Date.now }));
  }

  /* -------------------------------------------------------------- reading the book */

  /** FN and TEL of the given cards (multiget) or of every card (query). Cards the server answers 404 for are in `gone`. */
  private async readCards(req: PhoneSearchRequest, hrefs?: string[]): Promise<{ rows: Map<string, Entry>; gone: Set<string> }> {
    const ctx = this.ctx(req);
    const rows = new Map<string, Entry>(), gone = new Set<string>();
    const ask = async (url: string, body: string): Promise<void> => {
      const r = await ctx.http.ok('REPORT', url, { depth: '1', body }, 'read the phone numbers');
      for (const resp of parseMultistatus(r.text)) {
        const href = resolveHref(resp.href, req.bookUrl);
        if (resp.status === 404) { gone.add(href); continue; }
        const data = resp.props.get('address-data')?.text;
        const etag = textOf(resp.props.get('getetag'));
        if (!data || !etag || sameUrl(href, req.bookUrl)) continue;
        let raw = '', fn = '';
        try { const c = parseVCard(data, { id: '' }); raw = phoneTokens(c.phones); fn = c.fullName; } catch { /* unreadable card: no number */ }
        rows.set(href, { etag, raw, nums: '', fn }); // `nums` is filled once the default country is known
      }
    };
    const withProps = async (body: (props?: readonly string[]) => string, url: string): Promise<void> => {
      try { await ask(url, body(['FN', 'TEL'])); }
      catch (e) {
        if (!(e instanceof DavError) || e.status === 401 || e.status === 404) throw e;
        rows.clear(); gone.clear();
        await ask(url, body()); // no partial retrieval: whole cards
      }
    };
    if (!hrefs) await withProps((p) => addressbookQueryBody(p), req.bookUrl);
    else {
      for (let i = 0; i < hrefs.length; i += MULTIGET_CHUNK) {
        const part = hrefs.slice(i, i + MULTIGET_CHUNK).map((h) => new URL(h).pathname);
        await withProps((p) => addressbookMultigetBody(p, part), req.bookUrl);
      }
    }
    return { rows, gone };
  }

  /** href -> ETag of every card, one PROPFIND. */
  private async etags(req: PhoneSearchRequest): Promise<Map<string, string>> {
    const r = await this.ctx(req).http.ok('PROPFIND', req.bookUrl, { depth: '1', body: propfindBody('d:getetag') }, 'list the contacts');
    const out = new Map<string, string>();
    for (const resp of parseMultistatus(r.text)) {
      const etag = textOf(resp.props.get('getetag'));
      const href = resolveHref(resp.href, req.bookUrl);
      if (etag && !sameUrl(href, req.bookUrl)) out.set(href, etag);
    }
    return out;
  }

  /** The current sync-token of the book and how many members the server listed; undefined when sync-collection is unavailable. */
  private async firstToken(req: PhoneSearchRequest): Promise<{ token: string; members: number } | undefined> {
    try {
      const r = await this.ctx(req).http.ok('REPORT', req.bookUrl, { depth: '0', body: syncCollectionBody('') }, 'start a sync');
      // a regex rather than a parse: only the token matters here and the answer lists every card
      const token = /<(?:\w+:)?sync-token[^>]*>([^<]+)</.exec(r.text)?.[1]?.trim();
      if (!token) return undefined;
      return { token, members: Math.max(0, (r.text.match(/<(?:\w+:)?response[\s>]/g)?.length ?? 0) - 1) };
    } catch (e) {
      if (e instanceof UserError || (e instanceof DavError && !TOKEN_REFUSED.has(e.status) && e.status !== 404)) throw e;
      return undefined;
    }
  }

  /* -------------------------------------------------------------- the three paths */

  private async build(req: PhoneSearchRequest): Promise<void> {
    // the token first: a change made while the cards are read shows up again in the next incremental sync
    const first = await this.firstToken(req);
    const { rows } = await this.readCards(req);
    if (rows.size === 0 && (first?.members ?? 0) > 0) throw new Error('phone index: the server lists cards but returned none');
    this.replaceAll(rows, { token: first?.token ?? null, sync: !!first });
  }

  private replaceAll(rows: Map<string, Entry>, m: { token: string | null; sync: boolean }): void {
    const old = this.state?.cards ?? new Map<string, Entry>();
    const upsert: Array<[string, Entry]> = [], remove: string[] = [];
    const cc = defaultCountry([...rows.values()].map((e) => e.raw));
    for (const e of rows.values()) e.nums = formsFromTokens(e.raw, cc);
    for (const [h, e] of rows) { const o = old.get(h); if (!o || o.etag !== e.etag || o.raw !== e.raw || o.nums !== e.nums || o.fn !== e.fn) upsert.push([h, e]); }
    for (const h of old.keys()) if (!rows.has(h)) remove.push(h);
    this.state = { version: INDEX_VERSION, token: m.token, sync: m.sync, builtAt: this.now(), cc, cards: rows };
    this.persist.save({ meta: this.meta(this.state), upsert, remove });
  }

  private async refresh(req: PhoneSearchRequest, st: IndexState): Promise<RefreshMode> {
    if (st.sync && st.token) {
      let report;
      try {
        const r = await this.ctx(req).http.ok('REPORT', req.bookUrl, { depth: '0', body: syncCollectionBody(st.token) }, 'sync the contacts');
        report = parseMultistatusToken(r.text);
      } catch (e) {
        if (!(e instanceof DavError) || !TOKEN_REFUSED.has(e.status)) throw e;
      }
      if (report) return this.applySync(req, st, report);
    }
    return this.applyEtags(req, st);
  }

  private async applySync(req: PhoneSearchRequest, st: IndexState, report: { responses: ReturnType<typeof parseMultistatus>; syncToken?: string }): Promise<RefreshMode> {
    const need = new Map<string, string>(), remove: string[] = [];
    for (const r of report.responses) {
      const href = resolveHref(r.href, req.bookUrl);
      if (sameUrl(href, req.bookUrl)) continue;
      if (r.status === 404) { remove.push(href); continue; }
      const etag = textOf(r.props.get('getetag'));
      if (etag && st.cards.get(href)?.etag !== etag) need.set(href, etag);
    }
    if (need.size > Math.max(200, st.cards.size * 0.4)) { await this.build(req); return 'built'; }
    await this.merge(req, st, need, remove);
    st.token = report.syncToken ?? st.token;
    this.persist.save({ meta: this.meta(st) });
    return 'sync';
  }

  private async applyEtags(req: PhoneSearchRequest, st: IndexState): Promise<RefreshMode> {
    const now = await this.etags(req);
    const need = new Map<string, string>(), remove: string[] = [];
    for (const [h, e] of now) if (st.cards.get(h)?.etag !== e) need.set(h, e);
    for (const h of st.cards.keys()) if (!now.has(h)) remove.push(h);
    if (need.size > Math.max(200, now.size * 0.4)) { await this.build(req); return 'built'; }
    await this.merge(req, st, need, remove);
    // try to get a token again, so that the next refresh is incremental
    const f = await this.firstToken(req);
    st.token = f?.token ?? null;
    st.sync = !!f;
    this.persist.save({ meta: this.meta(st) });
    return 'etag';
  }

  private async merge(req: PhoneSearchRequest, st: IndexState, need: Map<string, string>, remove: string[]): Promise<void> {
    const upsert: Array<[string, Entry]> = [];
    if (need.size) {
      const { rows, gone } = await this.readCards(req, [...need.keys()]);
      for (const [h, etag] of need) {
        if (gone.has(h)) { remove.push(h); continue; }
        // a card the answer does not carry stays known (no number) so that it is not read again at every refresh
        const row = rows.get(h) ?? { etag, raw: '', nums: '', fn: '' };
        row.nums = formsFromTokens(row.raw, st.cc);
        upsert.push([h, row]);
      }
    }
    for (const [h, e] of upsert) st.cards.set(h, e);
    for (const h of remove) st.cards.delete(h);
    // the default country may have changed with these cards: the forms of every card that depends on it are recomputed from the stored digits (no refetch)
    if (upsert.length || remove.length) {
      const cc = defaultCountry([...st.cards.values()].map((e) => e.raw));
      if (cc !== st.cc) {
        st.cc = cc;
        const done = new Set(upsert.map(([h]) => h));
        for (const [h, e] of st.cards) {
          const nums = formsFromTokens(e.raw, cc);
          if (nums !== e.nums) { e.nums = nums; if (!done.has(h)) upsert.push([h, e]); }
        }
      }
    }
    this.persist.save({ upsert, remove });
  }
}

/* -------------------------------------------------------------- Node: in memory */

export const memoryPersistence = (): IndexPersistence => ({ load: () => undefined, save: () => {} });

/** An indexer that keeps one engine per address book in this process (Node, stdio and serve). */
export function createMemoryPhoneIndex(opts: EngineOptions = {}): PhoneIndexer {
  const engines = new Map<string, PhoneIndexEngine>();
  const engineFor = async (bookUrl: string): Promise<PhoneIndexEngine> => {
    const k = await bookKey(bookUrl);
    let e = engines.get(k);
    if (!e) { e = new PhoneIndexEngine(memoryPersistence(), opts); engines.set(k, e); }
    return e;
  };
  return {
    search: async (req) => (await engineFor(req.bookUrl)).find(req),
    invalidate: async (bookUrl) => { await (await engineFor(bookUrl)).invalidate(); },
  };
}

/* -------------------------------------------------------------- Worker: Durable Object client */

/** The RPC surface of the Durable Object that holds one index. */
export interface PhoneRpc {
  phoneSearch(req: PhoneSearchRequest): Promise<string[] | PhoneFound>;
  phoneInvalidate(): Promise<void>;
}
export interface PhoneNamespace { idFromName(name: string): unknown; get(id: unknown): unknown }

/** One Durable Object instance per address book, named by the hash of its URL. */
export function createDoPhoneIndex(ns: PhoneNamespace): PhoneIndexer {
  const stub = async (bookUrl: string): Promise<PhoneRpc> => ns.get(ns.idFromName(`phone:${await bookKey(bookUrl)}`)) as PhoneRpc;
  return {
    search: async (req) => (await stub(req.bookUrl)).phoneSearch(req),
    invalidate: async (bookUrl) => { await (await stub(bookUrl)).phoneInvalidate(); },
  };
}
