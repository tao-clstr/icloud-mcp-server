/* iCloud contacts over CardDAV. Stateless apart from the optional metadata cache.
 *
 * Request counts (sub-requests), cache warm / cold:  search 1 / 4   get 1   create 1 / 4   update 2
 * `search` asks the server for the vCard properties it needs and not the photos (partial address-data, RFC 6352
 * 10.4.2); a server that refuses that is asked again for the whole cards. */
import type { Contact, ContactInput, ContactsService, Creds } from './types.js';
import { UserError } from './types.js';
import { davContext } from './dav/context.js';
import type { DavEndpoints } from './dav/context.js';
import { dropCollections, withCollections } from './dav/discovery.js';
import type { BookMeta, DavContext } from './dav/discovery.js';
import { DavError, ensureSlash } from './dav/http.js';
import { addressbookMultigetBody, addressbookQueryBody } from './dav/queries.js';
import type { AddressbookFilter } from './dav/queries.js';
import { objectsOf } from './dav/objects.js';
import { fromBase64Url, toBase64Url } from './ics.js';
import { applyPatch, foldLatin, generateVCard, isGroupCard, latinFoldTable, matchRank, normalizeForSearch, parseVCard } from './vcard.js';
import { defaultCountry, digitsOf, isNumberQuery, isPhoneWord, looksLikePhone, phonesMatch, phoneTokens, queryForms } from './phone.js';

export const CARDDAV_URL = 'https://contacts.icloud.com';
const BAD_CREDS = 'Apple rejected these credentials.';

/** What `parseVCard` and the group test read; everything else (photos, labels, URLs...) stays on the server. */
export const SEARCH_PROPS = ['FN', 'N', 'ORG', 'EMAIL', 'TEL', 'ADR', 'BDAY', 'NOTE', 'UID', 'X-ADDRESSBOOKSERVER-KIND', 'KIND'] as const;

/** Properties `matchRank` reads (name, org, emails, phones, note); NICKNAME is cheap insurance for servers that fold it into FN. */
const FILTER_FIELDS = ['FN', 'N', 'NICKNAME', 'ORG', 'EMAIL', 'TEL', 'NOTE'] as const;
/** Most parsed cards per requested result when the server filtered the list (see `search`). */
const PARSE_FACTOR = 3, PARSE_EXTRA = 50;
/** Largest number of spellings sent per field for one search fragment. */
const MAX_VARIANTS = 24;

/* The server collation (i;unicode-casemap) ignores case but not accents, while `matchRank` ignores both and also folds
 * ł, đ, ø, æ, œ, ß... (see `foldLatin`). A card holding "Élodie" must still come back for the query "elodie". Two mechanisms,
 * so that one request stays small AND complete:
 *  1. Latin-1 Supplement letters: every letter of the fragment sent to the server is expanded to the spellings that fold onto
 *     it (é, è, ê, ë, ø...); letters folding to two (ß -> ss, æ -> ae, þ -> th) replace the pair, and also a single letter at an
 *     end of the fragment (the query "s" is found in "ß"). The number of spellings of a fragment is capped (MAX_VARIANTS).
 *  2. Latin Extended-A letters (š, ž, ř, ć, ł, đ, œ, ő, ű...): expanding them too multiplies the spellings of every vowel so
 *     much that almost no fragment fits the cap (measured: 13 of 59 common surnames, and 2-letter windows for the others). So
 *     the same filter also asks for every card that holds one of these letters in a searched field (EXOTIC); those few cards
 *     come back with the answer, and `matchRank` decides. Together: every card `matchRank` keeps is in the answer.
 * Other letters that fold locally (Latin Extended-B and Additional such as ǎ, ạ, ễ; Greek and Cyrillic accents) are in neither
 * mechanism: a card that only differs by them is found without a server filter, not with one. */
const SINGLE = new Map<string, string[]>();   // base letter -> single Latin-1 letters folding onto it
const PAIR = new Map<string, string>();       // Latin-1 letter folding to two letters (ß) -> those letters ("ss")
const EXOTIC: string[] = [];                  // Latin Extended-A letters that fold onto letters, lower case
for (let cp = 0xc0; cp <= 0x17f; cp++) {
  const up = String.fromCodePoint(cp), ch = up.toLowerCase();
  if (cp === 0xd7 || cp === 0xf7 || ch !== up.toLowerCase()) continue;
  const base = foldLatin(ch);
  if (base === ch || !/^[a-z]+$/.test(base)) continue;
  if (cp >= 0x100) { if (!EXOTIC.includes(ch)) EXOTIC.push(ch); continue; }
  if (base.length === 1) { const l = SINGLE.get(base) ?? []; if (!l.includes(ch)) l.push(ch); SINGLE.set(base, l); }
  else if (base.length === 2) PAIR.set(ch, base);
}
void latinFoldTable;
const EXOTIC_FIELDS = ['FN', 'N', 'NICKNAME', 'ORG', 'EMAIL', 'NOTE'] as const;

/** Every spelling of `fragment` (lowercase [a-z0-9]) that folds onto a string containing it. */
function spellings(fragment: string): string[] {
  const f = fragment, last = f.length - 1;
  const memo = new Map<number, string[]>();
  const from = (i: number): string[] => {
    if (i >= f.length) return [''];
    const hit = memo.get(i);
    if (hit) return hit;
    const c = f[i]!;
    const out: string[] = [];
    for (const form of [c, ...(SINGLE.get(c) ?? [])]) for (const rest of from(i + 1)) out.push(form + rest);
    for (const [d, [x, y]] of PAIR) {
      if (c === x && f[i + 1] === y) for (const rest of from(i + 2)) out.push(d + rest);
      if (c === x && i === last) out.push(d);
      if (c === y && i === 0) for (const rest of from(i + 1)) out.push(d + rest);
    }
    memo.set(i, out);
    return out;
  };
  return [...new Set(from(0))];
}

/** Number of spellings of a fragment, without building them. */
function countSpellings(f: string): number {
  const last = f.length - 1;
  const memo: number[] = [];
  const from = (i: number): number => {
    if (i >= f.length) return 1;
    if (memo[i] !== undefined) return memo[i]!;
    const c = f[i]!;
    let n = (1 + (SINGLE.get(c)?.length ?? 0)) * from(i + 1);
    for (const [, [x, y]] of PAIR) {
      if (c === x && f[i + 1] === y) n += from(i + 2);
      if (c === x && i === last) n += 1;
      if (c === y && i === 0) n += from(i + 1);
    }
    return (memo[i] = n);
  };
  return from(0);
}

/** Longest window (>= 3 characters when the run allows) of a run whose spellings stay within `MAX_VARIANTS`; among equals, the one with the fewest spellings, then the most digits (rarer than letters), then the latest. */
function bestWindow(run: string): string | undefined {
  for (let len = run.length; len >= Math.min(3, run.length); len--) {
    let best: string | undefined, bestKey = [Infinity, 0, 0];
    for (let i = 0; i + len <= run.length; i++) {
      const w = run.slice(i, i + len);
      const n = countSpellings(w);
      if (n > MAX_VARIANTS) continue;
      const key = [n, -(w.match(/\d/g)?.length ?? 0), -i];
      if (!best || key[0]! < bestKey[0]! || (key[0] === bestKey[0] && (key[1]! < bestKey[1]! || (key[1] === bestKey[1] && key[2]! < bestKey[2]!)))) { best = w; bestKey = key; }
    }
    if (best) return best;
  }
  return undefined;
}

export interface SearchPlan { filter: AddressbookFilter[]; /** the filter is built on a phone-like word, which also matches a formatted number: the server cannot see that, the phone index does */ phone: boolean; /** that word (normalized), when `phone` */ word?: string }

/**
 * The server-side filter for a query, or undefined when none is safe. It must keep EVERY card `matchRank` keeps (a strict
 * superset; `matchRank` then refines): all query words must match, so one word is enough, the one giving the longest
 * fragment. Only [a-z0-9] runs are sent (punctuation and escaping differ between the raw vCard and the parsed contact).
 * A phone-like word also matches digits across formatting locally, so TEL is asked with the raw digits too.
 */
export function planSearch(query: string): SearchPlan | undefined {
  const q = normalizeForSearch(query);
  if (!q) return undefined;
  let best: { score: number; plan: SearchPlan } | undefined;
  for (const t of q.split(' ')) {
    const frag = (t.match(/[a-z0-9]+/g) ?? []).map(bestWindow).filter((w): w is string => !!w).sort((a, b) => b.length - a.length)[0];
    const digits = isPhoneWord(t) ? digitsOf(t) : '';
    const phone = digits.length >= 3;
    if (!frag && !phone) continue;
    const texts = frag ? spellings(frag) : [];
    const plan: SearchPlan = phone
      ? { phone: true, word: t, filter: [
          { fields: FILTER_FIELDS.filter((f) => f !== 'TEL'), text: texts },
          { fields: ['TEL'], text: [digits, ...texts.filter((x) => x !== digits)] }] }
      : { phone: false, filter: [{ fields: FILTER_FIELDS, text: texts }, ...(/[a-z]/.test(frag!) ? [{ fields: EXOTIC_FIELDS, text: EXOTIC }] : [])] };
    const score = phone ? digits.length : frag!.length;
    if (!best || score > best.score) best = { score, plan };
  }
  return best?.plan;
}

/** What every card kept by `matchRank` must show in its raw text, word by word (the query is normalized first). `forms`: digit strings of a phone-like word; `whole`: those of the whole query when it is a number. */
export type RawCheck = { runs: string[]; forms: string[] };
export interface RawQuery { checks: RawCheck[]; whole: string[]; /** the query is one number in several words: only `whole` counts */ numberOnly: boolean }
export function rawChecks(query: string): RawQuery {
  const q = normalizeForSearch(query);
  if (!q) return { checks: [], whole: [], numberOnly: false };
  return {
    numberOnly: isNumberQuery(q),
    checks: q.split(' ').map((t) => ({ runs: t.match(/[a-z0-9]+/g) ?? [], forms: isPhoneWord(t) ? queryForms(t) : [] })),
    whole: looksLikePhone(q) ? queryForms(q) : [],
  };
}

/**
 * Cheap text test on a raw card (no vCard parsing, about 4x cheaper) that never rejects a card `matchRank` keeps: each word's
 * [a-z0-9] runs must occur in the card (case, accents and line folding ignored), or, for a phone-like word, its digits must
 * match one of the TEL values; a query that is a number as a whole may also match through the TEL values.
 */
function mayMatch(data: string, rq: RawQuery, cc = ''): boolean {
  const unfolded = /\n[ \t]/.test(data) ? data.replace(/\r?\n[ \t]/g, '') : data;
  const lower = unfolded.toLowerCase();
  let folded: string | undefined, tels: string[] | undefined;
  const fold = (runs: readonly string[]): boolean => {
    if (!/[^\x00-\x7f]/.test(lower)) return false; // plain ASCII: nothing more to fold
    folded ??= foldLatin(lower);
    return runs.every((n) => folded!.includes(n));
  };
  const phone = (forms: readonly string[]): boolean => {
    if (!forms.length) return false;
    tels ??= telsOf(unfolded);
    return phonesMatch(tels, forms, cc);
  };
  if (rq.numberOnly) return phone(rq.whole);
  return rq.checks.every((c) => c.runs.every((n) => lower.includes(n)) || phone(c.forms) || fold(c.runs)) || phone(rq.whole);
}

interface Card { url: string; etag?: string; data: string }

/** The TEL values of a raw card (line folding already removed). */
const telsOf = (unfolded: string): string[] => [...unfolded.matchAll(/^(?:[\w-]+\.)?TEL[^:\r\n]*:(.*)$/gim)].map((m) => m[1]!);
/** Default country of a book read whole (see `defaultCountry`), from the raw cards. */
const countryOf = (cards: readonly Card[]): string => defaultCountry(cards.map((c) => phoneTokens(telsOf(c.data.replace(/\r?\n[ \t]/g, '')))));

export const encodeContactId = (url: string): string => toBase64Url(url);

/** The id is client-supplied and the URL receives our credentials: only https iCloud hosts are accepted. */
export function decodeContactId(id: string): string {
  let url: string;
  try { url = fromBase64Url(id); } catch { throw new UserError('Invalid contact id.'); }
  let u: URL;
  try { u = new URL(url); } catch { throw new UserError('Invalid contact id.'); }
  if (u.protocol !== 'https:' || !/(^|\.)icloud\.com$/i.test(u.hostname) || u.username || u.password) throw new UserError('Invalid contact id.');
  return u.href;
}

function mapError(e: unknown): Error {
  if (e instanceof UserError) return e;
  const status = e instanceof DavError ? e.status : undefined;
  const msg = e instanceof Error ? e.message : String(e);
  if (status === 401 || /\b401\b|unauthori[sz]ed|invalid credentials/i.test(msg)) return new UserError(BAD_CREDS);
  if (status === 412) return new UserError('The contact changed on iCloud in the meantime; read it again and retry.');
  if (status === 404) return new UserError('Contact not found.');
  return e instanceof Error ? e : new Error(msg);
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { throw mapError(e); }
}

const isCard = (data: string): boolean => data.includes('BEGIN:VCARD');

/** The digit strings to look for in the phone index: the whole query when it is a number, and the phone-like word the server filter was built on. */
export function phoneQueries(query: string, plan: SearchPlan): string[] {
  const q = normalizeForSearch(query);
  const out = new Set<string>();
  if (looksLikePhone(q)) for (const f of queryForms(q)) out.add(f);
  if (plan.phone && plan.word) for (const f of queryForms(plan.word)) out.add(f);
  return [...out];
}

export function createContactsService(creds: Creds, opts?: DavEndpoints): ContactsService {
  const ctxFor = (): DavContext => davContext(creds, 'carddav', opts?.carddavUrl ?? CARDDAV_URL, opts);
  const defaultBook = (books: BookMeta[]): BookMeta => books.find((b) => /\/card\/?$/.test(b.url)) ?? books[0]!;
  const needBooks = (books: BookMeta[]): void => { if (!books.length) throw new UserError('No address book found on this iCloud account.'); };

  async function readOne(ctx: DavContext, url: string): Promise<Card> {
    let r;
    try { r = await ctx.http.ok('GET', url, { headers: { Accept: 'text/vcard' } }, 'read the contact'); }
    catch (e) { if (e instanceof DavError && e.status === 404) throw new UserError('Contact not found.'); throw e; }
    if (!isCard(r.text)) throw new UserError('Contact not found.');
    const etag = r.headers.get('etag');
    return { url, ...(etag ? { etag } : {}), data: r.text };
  }

  const toContact = (card: Card): Contact => parseVCard(card.data, { id: encodeContactId(card.url), ...(card.etag ? { etag: card.etag } : {}) });

  /** What the server stored after a PUT: an ETag means it kept the card as sent (RFC 6352 6.3.2.3), otherwise read it back. */
  async function stored(ctx: DavContext, url: string, sent: string, etag: string | null): Promise<Contact> {
    if (etag) return toContact({ url, etag, data: sent });
    try { return toContact(await readOne(ctx, url)); } catch { return toContact({ url, data: sent }); }
  }

  /** `filter` restricts the answer on the server; a server that errors on it (other than 401/404) is asked without. */
  async function queryBook(ctx: DavContext, book: BookMeta, filter?: AddressbookFilter[]): Promise<{ cards: Card[]; filtered: boolean }> {
    const ask = async (props?: readonly string[], f?: AddressbookFilter[]): Promise<Card[]> => {
      const r = await ctx.http.ok('REPORT', book.url, { depth: '1', body: addressbookQueryBody(props, f) }, 'list the contacts');
      return objectsOf(r.text, book.url, 'address-data').filter((o) => isCard(o.data));
    };
    const unfiltered = async (): Promise<Card[]> => {
      try { return await ask(SEARCH_PROPS); }
      catch (e) {
        if (!(e instanceof DavError) || e.status === 401 || e.status === 404) throw e;
        return ask(); // the server does not do partial retrieval: take the whole cards
      }
    };
    if (filter) {
      const tolerated = (e: unknown): void => { if (!(e instanceof DavError) || e.status === 401 || e.status === 404) throw e; };
      try { return { cards: await ask(SEARCH_PROPS, filter), filtered: true }; } catch (e) { tolerated(e); }
      // no partial retrieval: keep the filter and take whole cards; a server that errors on the filter itself ends up unfiltered
      try { return { cards: await ask(undefined, filter), filtered: true }; } catch (e) { tolerated(e); }
    }
    return { cards: await unfiltered(), filtered: false };
  }

  /** A card was written: the phone index of its address book is rebuilt at the next number search. */
  const forgetIndex = async (cardUrl: string): Promise<void> => {
    try { await opts?.phoneIndex?.invalidate(cardUrl.slice(0, cardUrl.lastIndexOf('/') + 1)); } catch { /* best effort: the next sync catches the change anyway */ }
  };

  /** The given cards by href (addressbook-multiget), with the properties search needs; whole cards when the server refuses partial retrieval. */
  async function readMany(ctx: DavContext, book: BookMeta, hrefs: string[]): Promise<Card[]> {
    const paths = hrefs.map((h) => new URL(h).pathname);
    const ask = async (props?: readonly string[]): Promise<Card[]> => {
      const r = await ctx.http.ok('REPORT', book.url, { depth: '1', body: addressbookMultigetBody(props, paths) }, 'read the contacts');
      return objectsOf(r.text, book.url, 'address-data').filter((o) => isCard(o.data));
    };
    try { return await ask(SEARCH_PROPS); }
    catch (e) { if (!(e instanceof DavError) || e.status === 401 || e.status === 404) throw e; return ask(); }
  }

  return {
    async search(query, limit = 20) {
      const max = Math.min(Math.max(Math.trunc(limit) || 20, 1), 100);
      return wrap(async () => {
        const ctx = ctxFor();
        const { found: contacts, ccOf } = await withCollections<BookMeta, { found: Contact[]; ccOf: Map<string, string> }>(ctx, async (books) => {
          needBooks(books);
          const numberOnly = isNumberQuery(normalizeForSearch(query));
          const plan = numberOnly ? undefined : planSearch(query);
          const limitParse = PARSE_FACTOR * max + PARSE_EXTRA;
          // A number is found by its digits whatever its formatting; the server only compares raw text. With a phone index
          // (Durable Object, or memory on Node) the cards it names are read by href and added to the filtered answer; without
          // one, or when it fails, the whole book is read (slow, never wrong).
          const wanted = numberOnly ? queryForms(normalizeForSearch(query)) : plan ? phoneQueries(query, plan) : [];
          const indexer = opts?.phoneIndex;
          const lists: Array<{ cards: Card[]; filtered: boolean; cc: string }> = [];
          const extras: Array<{ card: Card; cc: string }> = [];
          await Promise.all(books.map(async (b) => {
            if (!wanted.length || (!plan && !numberOnly)) { lists.push({ ...(await queryBook(ctx, b, plan?.filter)), cc: '' }); return; }
            // the whole book read: its default country (calling code of most of its international numbers) is known here
            const whole = async (): Promise<void> => { const l = await queryBook(ctx, b); lists.push({ ...l, cc: countryOf(l.cards) }); };
            if (!indexer) { await whole(); return; }
            const [list, found] = await Promise.all([
              numberOnly ? { cards: [] as Card[], filtered: true } : queryBook(ctx, b, plan!.filter),
              indexer.search({ creds, baseUrl: opts?.carddavUrl ?? CARDDAV_URL, bookUrl: b.url, queries: wanted, max: limitParse }).catch(() => undefined),
            ]);
            if (!found) { await whole(); return; } // the index failed: the whole book, no result lost
            const hrefs = Array.isArray(found) ? found : found.hrefs;
            const cc = Array.isArray(found) ? '' : found.defaultCc;
            lists.push({ ...list, cc });
            const have = new Set(list.cards.map((c) => c.url));
            const missing = hrefs.filter((h) => !have.has(h));
            if (missing.length) for (const x of await readMany(ctx, b, missing)) extras.push({ card: x, cc });
          }));
          // Lists longer than the budget are first reduced with `mayMatch` (never drops a card `matchRank` keeps), whether or not the
          // server filtered them. Compromise: when the server filtered, at most 3 x limit + 50 cards are then parsed, taken in the
          // server's order; beyond that the final ranking is `matchRank`'s over this subset, not over every hit (a larger
          // `limit` widens it). The cards the phone index named are capped the same way (it sorts them by name). Unfiltered
          // lists (fallbacks) are never cut: they keep the previous exact behaviour.
          const rq = rawChecks(query);
          const hasChecks = rq.checks.length > 0 || rq.numberOnly;
          let budget = plan || numberOnly ? limitParse : Infinity;
          const found: Contact[] = [];
          const seen = new Set<string>();
          const ccOf = new Map<string, string>(); // card URL -> default country of its book, for the final check
          const take = (card: Card, cc: string): void => {
            if (seen.has(card.url) || isGroupCard(card.data)) return;
            seen.add(card.url);
            if (cc) ccOf.set(card.url, cc);
            // the id (an encoding of the URL) is added to the few contacts that are returned, not to every card
            try { found.push(parseVCard(card.data, { id: card.url, ...(card.etag ? { etag: card.etag } : {}) })); } catch { /* skip unreadable card */ }
          };
          for (const { cards, filtered, cc } of lists) {
            const pool = hasChecks && cards.length > limitParse ? cards.filter((c) => mayMatch(c.data, rq, cc)) : cards;
            for (const card of filtered ? pool.slice(0, Math.max(budget, 0)) : pool) {
              if (filtered) budget--;
              take(card, cc);
            }
          }
          for (const x of extras) take(x.card, x.cc);
          return { found, ccOf };
        });
        const ranked: Array<{ c: Contact; r: number }> = [];
        for (const c of contacts) { const r = matchRank(c, query, ccOf.get(c.id)); if (r >= 0) ranked.push({ c, r }); }
        // equal rank and name: by URL, so that the order does not depend on how the cards were found
        ranked.sort((a, b) => a.r - b.r || a.c.fullName.localeCompare(b.c.fullName, undefined, { sensitivity: 'base' }) || (a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0));
        return ranked.slice(0, max).map((x) => ({ ...x.c, id: encodeContactId(x.c.id) }));
      });
    },

    async get(contactId) {
      const url = decodeContactId(contactId);
      return wrap(async () => toContact(await readOne(ctxFor(), url)));
    },

    async create(input: ContactInput) {
      const uid = globalThis.crypto.randomUUID().toUpperCase();
      const vcard = generateVCard(input, uid); // validates before any network use
      return wrap(async () => {
        const ctx = ctxFor();
        const put = await withCollections<BookMeta, { url: string; etag: string | null }>(ctx, async (books) => {
          needBooks(books);
          const book = defaultBook(books);
          const url = new URL(`${uid}.vcf`, ensureSlash(book.url)).href;
          const res = await ctx.http.ok('PUT', url, { body: vcard, contentType: 'text/vcard; charset=utf-8', headers: { 'If-None-Match': '*' } }, 'create the contact');
          return { url, etag: res.headers.get('etag') };
        });
        await dropCollections(ctx);
        await forgetIndex(put.url);
        return stored(ctx, put.url, vcard, put.etag);
      });
    },

    async update(contactId, patch) {
      const url = decodeContactId(contactId);
      return wrap(async () => {
        const ctx = ctxFor();
        const card = await readOne(ctx, url);
        const data = applyPatch(card.data, patch);
        const res = await ctx.http.ok('PUT', url, { body: data, contentType: 'text/vcard; charset=utf-8', headers: card.etag ? { 'If-Match': card.etag } : {} }, 'update the contact');
        await dropCollections(ctx);
        await forgetIndex(url);
        return stored(ctx, url, data, res.headers.get('etag'));
      });
    },
  };
}
