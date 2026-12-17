/* CalDAV / CardDAV discovery: principal, home set and the list of collections, with the metadata cache in front.
 * Uncached this is 3 requests (root PROPFIND, principal PROPFIND, home PROPFIND depth 1); cached it is none. */
import { UserError } from '../types.js';
import type { Creds } from '../types.js';
import { META_TTL_SECONDS, invalidate, readStored, writeStored } from './cache.js';
import type { DavKind, DavMetaCache } from './cache.js';
import { DavError, ensureSlash, resolveHref } from './http.js';
import type { DavHttp } from './http.js';
import { propfindBody } from './queries.js';
import { child, childNames, childrenNamed, parseMultistatus, textOf } from './xml.js';

export interface CalendarMeta { url: string; name: string; components: string[]; color?: string; ctag?: string; readOnly: boolean }
export interface BookMeta { url: string; name: string }

export interface DavContext {
  http: DavHttp;
  /** Server root: https://caldav.icloud.com or https://contacts.icloud.com (or a test server). */
  baseUrl: string;
  creds: Creds;
  kind: DavKind;
  cache?: DavMetaCache;
  now(): number;
  ttlSeconds?: number;
}

const HOME_PROP: Record<DavKind, string> = { caldav: 'c:calendar-home-set', carddav: 'card:addressbook-home-set' };
const HOME_NAME: Record<DavKind, string> = { caldav: 'calendar-home-set', carddav: 'addressbook-home-set' };
const WELL_KNOWN: Record<DavKind, string> = { caldav: '/.well-known/caldav', carddav: '/.well-known/carddav' };

/** Principal then home set. Returns the absolute URL of the home collection. */
export async function discoverHome(ctx: DavContext): Promise<string> {
  const { http, baseUrl, kind } = ctx;
  const principalOf = async (url: string): Promise<string | undefined> => {
    const r = await http.request('PROPFIND', url, { depth: '0', body: propfindBody('d:current-user-principal') });
    if (r.status === 401) throw new UserError('Apple rejected these credentials.');
    if (r.status !== 207) return undefined;
    const resp = parseMultistatus(r.text)[0];
    const href = textOf(child(resp?.props.get('current-user-principal'), 'href'));
    return href ? resolveHref(href, r.url) : undefined;
  };
  const principal = (await principalOf(ensureSlash(baseUrl))) ?? (await principalOf(new URL(WELL_KNOWN[kind], baseUrl).href));
  if (!principal) throw new DavError(404, 'iCloud did not return the account principal');

  const r = await http.ok('PROPFIND', principal, { depth: '0', body: propfindBody(HOME_PROP[kind]) }, 'find the account home');
  const resp = parseMultistatus(r.text)[0];
  const href = textOf(child(resp?.props.get(HOME_NAME[kind]), 'href'));
  if (!href) throw new DavError(404, kind === 'caldav' ? 'This account exposes no calendar home' : 'This account exposes no address book home');
  return ensureSlash(resolveHref(href, r.url));
}

const CALENDAR_PROPS = 'd:displayname d:resourcetype c:supported-calendar-component-set ca:calendar-color cs:getctag';

async function listCalendarsAt(ctx: DavContext, home: string): Promise<CalendarMeta[]> {
  const r = await ctx.http.ok('PROPFIND', home, { depth: '1', body: propfindBody(CALENDAR_PROPS) }, 'list the calendars');
  const out: CalendarMeta[] = [];
  for (const resp of parseMultistatus(r.text)) {
    const types = childNames(resp.props.get('resourcetype'));
    if (!types.includes('calendar')) continue;
    const set = resp.props.get('supported-calendar-component-set');
    const components = childrenNamed(set, 'comp').map((c) => (c.attrs?.['name'] ?? '').toUpperCase()).filter(Boolean);
    const color = textOf(resp.props.get('calendar-color'));
    const ctag = textOf(resp.props.get('getctag'));
    out.push({
      url: resolveHref(resp.href, home),
      name: textOf(resp.props.get('displayname')) ?? 'Untitled',
      components,
      ...(color ? { color } : {}),
      ...(ctag ? { ctag } : {}),
      readOnly: types.includes('subscribed'),
    });
  }
  return out;
}

async function listBooksAt(ctx: DavContext, home: string): Promise<BookMeta[]> {
  const r = await ctx.http.ok('PROPFIND', home, { depth: '1', body: propfindBody('d:displayname d:resourcetype') }, 'list the address books');
  const out: BookMeta[] = [];
  for (const resp of parseMultistatus(r.text)) {
    if (!childNames(resp.props.get('resourcetype')).includes('addressbook')) continue;
    out.push({ url: resolveHref(resp.href, home), name: textOf(resp.props.get('displayname')) ?? '' });
  }
  return out;
}

export interface Collections<T> { items: T[]; home: string; /** true when the list came from the cache */ cached: boolean }

/**
 * The collections of the account. `mode`:
 *  - 'cache'   use the cache when it holds a fresh entry (default); a stale one is listed again, reusing its home URL;
 *  - 'refresh' list again, reusing the cached home URL to skip the discovery (an explicit "list my calendars");
 *  - 'fresh'   forget everything and discover again (after an error that points at stale metadata).
 */
export async function getCollections<T extends CalendarMeta | BookMeta>(ctx: DavContext, mode: 'cache' | 'refresh' | 'fresh' = 'cache'): Promise<Collections<T>> {
  const ttl = ctx.ttlSeconds ?? META_TTL_SECONDS;
  const read = mode === 'fresh' ? undefined : await readStored<T>(ctx.cache, ctx.kind, ctx.creds.appleId, ctx.now(), ttl);
  if (read?.fresh && mode === 'cache') return { items: read.entry.items, home: read.entry.home, cached: true };
  const stored = read?.entry;

  const list = (home: string): Promise<T[]> => (ctx.kind === 'caldav' ? listCalendarsAt(ctx, home) : listBooksAt(ctx, home)) as Promise<T[]>;
  let home = stored?.home;
  let items: T[] | undefined;
  if (home) {
    try { items = await list(home); }
    catch (e) { if (!(e instanceof DavError)) throw e; home = undefined; } // the home moved: discover again
  }
  if (!home || !items) { home = await discoverHome(ctx); items = await list(home); }
  await writeStored(ctx.cache, ctx.kind, ctx.creds.appleId, ctx.now(), home, items);
  return { items, home, cached: false };
}

export const dropCollections = (ctx: DavContext): Promise<void> => invalidate(ctx.cache, ctx.kind);

/** HTTP statuses that mean "what the cache told us no longer exists". */
export const isStale = (e: unknown): boolean => e instanceof DavError && (e.status === 404 || e.status === 410);

/**
 * Runs `fn` with the collections. When it fails with a status that points at stale metadata and the metadata came
 * from the cache, the cache entry is dropped and `fn` runs once more with freshly discovered collections.
 */
export async function withCollections<T extends CalendarMeta | BookMeta, R>(ctx: DavContext, fn: (items: T[], home: string, fromCache: boolean) => Promise<R>): Promise<R> {
  const first = await getCollections<T>(ctx);
  try { return await fn(first.items, first.home, first.cached); }
  catch (e) {
    if (!first.cached || !isStale(e)) throw e;
    await dropCollections(ctx);
    const again = await getCollections<T>(ctx, 'fresh');
    return fn(again.items, again.home, false);
  }
}
