/* CalDAV calendar service for iCloud. One request budget per call; the only state is the optional metadata cache.
 *
 * Request counts (sub-requests), cache warm / cold:
 *   list calendars 1 / 3        list events 1 per calendar / 3 + 1 per calendar
 *   create event   1 / 4        update event 2        delete event 1
 * Events are filtered by the server (calendar-query with a time-range) and recurrences are expanded locally. */
import { dropCollections, getCollections, withCollections } from './dav/discovery.js';
import type { CalendarMeta } from './dav/discovery.js';
import { davContext } from './dav/context.js';
import type { DavEndpoints } from './dav/context.js';
import { DavError, ensureSlash } from './dav/http.js';
import type { DavContext } from './dav/discovery.js';
import { calendarQueryBody } from './dav/queries.js';
import { objectsOf } from './dav/objects.js';
import type { DavObject } from './dav/objects.js';
import { UserError } from './types.js';
import type { CalEvent, CalendarInfo, CalendarService, Creds, EventInput } from './types.js';
import { applyPatch, buildEventIcs, decodeIcloudUrl, decodeId, encodeId, hasComponent, parseEvents } from './ics.js';

export type { DavEndpoints } from './dav/context.js';
export { WORKER_MAX_CONCURRENT, WORKER_MAX_SUBREQUESTS, createLimitedFetch, isWorkersRuntime } from './dav/http.js';

export { objectsOf };
export const CALDAV_URL = 'https://caldav.icloud.com';
export const MAX_OCCURRENCES = 500;
const DAY = 86_400_000;

/** Maps transport/authentication failures to messages that are safe to show. Never includes credentials. */
export function toUserError(e: unknown): Error {
  if (e instanceof UserError) return e;
  const status = e instanceof DavError ? e.status : undefined;
  const msg = e instanceof Error ? e.message : String(e);
  if (status === 401 || /\b401\b|unauthori[sz]ed|invalid credentials/i.test(msg)) return new UserError('Apple rejected these credentials.');
  if (status === 412 || /\b412\b|precondition/i.test(msg)) return new UserError('The item changed on the server since it was read. Please retry.');
  if (status === 404 || /\b404\b|not found/i.test(msg)) return new UserError('Item not found on iCloud.');
  if (e instanceof DavError && status === 403) return new UserError(`${e.what} (HTTP 403); the calendar may be read-only.`);
  if (/\b403\b|forbidden/i.test(msg)) return new UserError('iCloud refused this operation (read-only calendar?).');
  return new UserError(`iCloud CalDAV request failed: ${msg.replace(/\s+/g, ' ').slice(0, 200)}`);
}

export function calendarName(c: { displayName?: unknown; name?: string }): string {
  const n = c.name ?? c.displayName;
  if (typeof n === 'string' && n.trim()) return n;
  return 'Untitled';
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { throw toUserError(e); }
}

const parentUrl = (objectUrl: string): string => objectUrl.slice(0, objectUrl.lastIndexOf('/') + 1);

/** A calendar the cache believed in but the server no longer has: makes `withCollections` discover again. */
const staleCalendar = (): DavError => new DavError(404, 'Calendar not found');

export function createCalendarService(creds: Creds, opts?: DavEndpoints): CalendarService {
  const ctxFor = (): DavContext => davContext(creds, 'caldav', opts?.caldavUrl ?? CALDAV_URL, opts);
  const eventCalendars = (all: CalendarMeta[]): CalendarMeta[] => all.filter((c) => hasComponent(c.components, 'VEVENT'));

  /** One object by URL: GET, with its ETag. */
  const readObject = async (ctx: DavContext, objectUrl: string): Promise<DavObject> => {
    let r;
    try { r = await ctx.http.ok('GET', objectUrl, { headers: { Accept: 'text/calendar' } }, 'read the event'); }
    catch (e) { if (e instanceof DavError && e.status === 404) throw new UserError('Event not found.'); throw e; }
    if (!r.text.includes('BEGIN:VCALENDAR')) throw new UserError('Event not found.');
    const etag = r.headers.get('etag');
    return { url: objectUrl, ...(etag ? { etag } : {}), data: r.text };
  };

  const wide = (): { start: Date; end: Date } => ({ start: new Date('1970-01-01T00:00:00Z'), end: new Date('2100-01-01T00:00:00Z') });

  const firstEvent = (data: string, objectUrl: string, etag: string | undefined): CalEvent => {
    const events = parseEvents(data, { calendarId: encodeId(parentUrl(objectUrl)), objectUrl, etag }, wide(), 1);
    if (!events[0]) throw new UserError('The event could not be read back.');
    return events[0];
  };

  /** What the server stored after a PUT: with an ETag the server kept the data as sent (RFC 4791 5.3.4), otherwise read it back. */
  const stored = async (ctx: DavContext, objectUrl: string, sent: string, etag: string | null): Promise<CalEvent> => {
    if (etag) return firstEvent(sent, objectUrl, etag);
    try { const o = await readObject(ctx, objectUrl); return firstEvent(o.data, objectUrl, o.etag); }
    catch { return firstEvent(sent, objectUrl, undefined); }
  };

  return {
    async listCalendars(): Promise<CalendarInfo[]> {
      return run(async () => {
        const { items } = await getCollections<CalendarMeta>(ctxFor(), 'refresh');
        return eventCalendars(items).map((c) => {
          const info: CalendarInfo = { id: encodeId(c.url), name: calendarName(c), components: c.components, readOnly: c.readOnly };
          if (c.color) info.color = c.color;
          return info;
        });
      });
    },

    async listEvents(calendarId, start, end): Promise<CalEvent[]> {
      const s = new Date(start), e = new Date(end);
      if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) throw new UserError('Invalid date range (expected ISO 8601).');
      if (e < s) throw new UserError('The end of the range is before its start.');
      const url = calendarId ? decodeIcloudUrl(calendarId) : undefined;
      // The server filters on the time range; one day of margin on each side keeps date-only and floating events whose
      // reading depends on the server's zone. The exact overlap test is done locally, per occurrence.
      const range = { start: new Date(s.getTime() - DAY), end: new Date(e.getTime() + DAY) };
      return run(async () => {
        const ctx = ctxFor();
        return withCollections<CalendarMeta, CalEvent[]>(ctx, async (all, _home, fromCache) => {
          let cals = eventCalendars(all);
          if (url) {
            cals = cals.filter((c) => c.url === url);
            if (cals.length === 0) { if (fromCache) throw staleCalendar(); throw new UserError('Calendar not found.'); }
          }
          const answers = await Promise.all(cals.map(async (cal) => {
            const r = await ctx.http.ok('REPORT', cal.url, { depth: '1', body: calendarQueryBody('VEVENT', range) }, 'list the events');
            return { cal, objects: objectsOf(r.text, cal.url, 'calendar-data') };
          }));
          const out: CalEvent[] = [];
          for (const { cal, objects } of answers) {
            for (const o of objects) {
              if (out.length >= MAX_OCCURRENCES) break;
              try {
                out.push(...parseEvents(o.data, { calendarId: encodeId(cal.url), objectUrl: o.url, etag: o.etag }, { start: s, end: e }, MAX_OCCURRENCES - out.length));
              } catch { /* skip an unreadable object rather than failing the whole listing */ }
            }
          }
          out.sort((a, b) => Date.parse(a.start.length === 10 ? a.start + 'T00:00:00Z' : a.start) - Date.parse(b.start.length === 10 ? b.start + 'T00:00:00Z' : b.start));
          return out.slice(0, MAX_OCCURRENCES);
        });
      });
    },

    async createEvent(calendarId, input: EventInput): Promise<CalEvent> {
      const calUrl = decodeIcloudUrl(calendarId);
      const { uid, ics } = buildEventIcs(input);
      return run(async () => {
        const ctx = ctxFor();
        const put = await withCollections<CalendarMeta, { objectUrl: string; etag: string | null }>(ctx, async (all, _home, fromCache) => {
          const cal = eventCalendars(all).find((c) => c.url === calUrl);
          if (!cal) { if (fromCache) throw staleCalendar(); throw new UserError('Calendar not found.'); }
          const objectUrl = new URL(`${uid}.ics`, ensureSlash(cal.url)).href;
          const res = await ctx.http.ok('PUT', objectUrl, { body: ics, contentType: 'text/calendar; charset=utf-8', headers: { 'If-None-Match': '*' } }, 'create the event');
          return { objectUrl, etag: res.headers.get('etag') };
        });
        await dropCollections(ctx);
        return stored(ctx, put.objectUrl, ics, put.etag);
      });
    },

    async updateEvent(eventId, patch): Promise<CalEvent> {
      const objectUrl = decodeIcloudUrl(eventId);
      return run(async () => {
        const ctx = ctxFor();
        const obj = await readObject(ctx, objectUrl);
        const { ics, recurring } = applyPatch(obj.data, patch);
        const res = await ctx.http.ok('PUT', objectUrl, { body: ics, contentType: 'text/calendar; charset=utf-8', headers: obj.etag ? { 'If-Match': obj.etag } : {} }, 'update the event');
        await dropCollections(ctx);
        const ev = await stored(ctx, objectUrl, ics, res.headers.get('etag'));
        if (recurring) (ev as CalEvent & { note?: string }).note = 'This event is recurring: the change was applied to the whole series (master event).';
        return ev;
      });
    },

    async deleteEvent(eventId): Promise<void> {
      const objectUrl = decodeIcloudUrl(eventId);
      return run(async () => {
        const ctx = ctxFor();
        try { await ctx.http.ok('DELETE', objectUrl, undefined, 'delete the event'); }
        catch (e) { if (e instanceof DavError && e.status === 404) throw new UserError('Event not found.'); throw e; }
        await dropCollections(ctx);
      });
    },
  };
}

export { decodeId };
