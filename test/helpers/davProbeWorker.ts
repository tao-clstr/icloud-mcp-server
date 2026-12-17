/* Probe Worker: runs the CalDAV/CardDAV services inside workerd and reports how many outgoing
 * sub-requests each tool call costs. Reads ICLOUD_APPLE_ID / ICLOUD_APP_PASSWORD from env.
 * Optional DAV_BASE replaces both iCloud hosts (used by the local fake server in tests).
 *
 *   GET /probe?tool=calendar_list_calendars|calendar_list_events|contacts_search|reminders_list_lists|reminders_list
 *       [&start=ISO&end=ISO] [&query=text] [&cache=mem|do] [&reset=1] [&phone=do]
 * `cache=do` keeps the discovery metadata in the Durable Object of the real Worker (its own instance, see
 * src/worker/davCache.ts), `cache=mem` in the isolate's memory, no `cache` means no cache. `reset=1` empties it first.
 * `phone=do` gives contacts_search the phone index of the Durable Object (one instance per address book), as the real Worker does.
 */
import { createMemoryCache } from '../../src/dav/cache.js';
import type { DavMetaCache } from '../../src/dav/cache.js';
import { createDavCache, DAV_CACHE_OBJECT } from '../../src/worker/davCache.js';
import { createDoPhoneIndex } from '../../src/phoneIndex.js';
export { OAuthStore } from '../../src/worker/store.js';
import { createCalendarService } from '../../src/calendar.js';
import { createContactsService } from '../../src/contacts.js';
import { createRemindersService } from '../../src/reminders.js';

interface Env { ICLOUD_APPLE_ID?: string; ICLOUD_APP_PASSWORD?: string; DAV_BASE?: string; OAUTH_STORE: { get(id: unknown): unknown; idFromName(n: string): unknown } }

const memory = createMemoryCache(); // lives as long as the isolate

interface Stats { count: number; maxConcurrent: number; log: string[] }

/** Wraps the global fetch for the duration of one probe call (per-request, never at module scope). */
function instrument(stats: Stats): () => void {
  const original = globalThis.fetch;
  let inflight = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    stats.count++;
    inflight++;
    stats.maxConcurrent = Math.max(stats.maxConcurrent, inflight);
    const u = new URL(req.url);
    try {
      const res = await original(req);
      stats.log.push(`${req.method} ${u.pathname} -> ${res.status}`);
      return res;
    } catch (e) {
      stats.log.push(`${req.method} ${u.pathname} -> error`);
      throw e;
    } finally { inflight--; }
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/probe') return new Response('not found', { status: 404 });
    const tool = url.searchParams.get('tool') ?? '';
    const creds = { appleId: env.ICLOUD_APPLE_ID ?? '', appPassword: env.ICLOUD_APP_PASSWORD ?? '' };
    const mode = url.searchParams.get('cache');
    const cache: DavMetaCache | undefined = mode === 'mem' ? memory
      : mode === 'do' ? createDavCache(() => env.OAUTH_STORE.get(env.OAUTH_STORE.idFromName(DAV_CACHE_OBJECT)) as never) : undefined;
    if (cache && url.searchParams.get('reset') === '1') { await cache.delete('dav:v1:caldav'); await cache.delete('dav:v1:carddav'); }
    const phoneIndex = url.searchParams.get('phone') === 'do' ? createDoPhoneIndex(env.OAUTH_STORE as never) : undefined;
    const opts = { ...(phoneIndex ? { phoneIndex } : {}), ...(env.DAV_BASE ? { caldavUrl: env.DAV_BASE, carddavUrl: env.DAV_BASE } : {}), ...(cache ? { cache } : {}) };
    const stats: Stats = { count: 0, maxConcurrent: 0, log: [] };
    const restore = instrument(stats);
    const t0 = Date.now();
    try {
      let result: unknown;
      switch (tool) {
        case 'calendar_list_calendars': result = await createCalendarService(creds, opts).listCalendars(); break;
        case 'calendar_list_events': {
          const start = url.searchParams.get('start') ?? new Date().toISOString();
          const end = url.searchParams.get('end') ?? new Date(Date.now() + 7 * 86400_000).toISOString();
          result = await createCalendarService(creds, opts).listEvents(undefined, start, end);
          break;
        }
        case 'contacts_search': result = await createContactsService(creds, opts).search(url.searchParams.get('query') ?? '', 20); break;
        case 'reminders_list_lists': result = await createRemindersService(creds, opts).listLists(); break;
        case 'reminders_list': result = await createRemindersService(creds, opts).list(undefined, url.searchParams.get('completed') === '1'); break;
        default: return Response.json({ error: `unknown tool "${tool}"` }, { status: 400 });
      }
      return Response.json({ tool, ok: true, result, requests: { count: stats.count, maxConcurrent: stats.maxConcurrent, log: stats.log }, ms: Date.now() - t0 });
    } catch (e) {
      return Response.json({ tool, ok: false, error: e instanceof Error ? e.message : String(e), requests: { count: stats.count, maxConcurrent: stats.maxConcurrent, log: stats.log } }, { status: 500 });
    } finally { restore(); }
  },
};
