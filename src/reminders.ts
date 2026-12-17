/* Read-only reminders over CalDAV VTODO. Only works for accounts that still expose VTODO collections. */
import { UserError } from './types.js';
import type { Creds, Reminder, RemindersService } from './types.js';
import { davContext } from './dav/context.js';
import type { DavEndpoints } from './dav/context.js';
import { getCollections, withCollections } from './dav/discovery.js';
import type { CalendarMeta } from './dav/discovery.js';
import { calendarQueryBody } from './dav/queries.js';
import { calendarName, toUserError } from './calendar.js';
import { objectsOf } from './dav/objects.js';
import { decodeIcloudUrl, encodeId, hasComponent, parseTodos } from './ics.js';
import { DavError } from './dav/http.js';

export const NO_REMINDERS_REASON =
  'This iCloud account exposes no CalDAV reminder lists. Reminders upgraded in iOS 13 or later (the current default) are not available over CalDAV.';

export function createRemindersService(creds: Creds, opts?: DavEndpoints): RemindersService {
  const todoCalendars = (all: CalendarMeta[]): CalendarMeta[] => all.filter((c) => hasComponent(c.components, 'VTODO'));

  return {
    async listLists() {
      try {
        const { items } = await getCollections<CalendarMeta>(davContext(creds, 'caldav', opts?.caldavUrl ?? 'https://caldav.icloud.com', opts), 'refresh');
        const cals = todoCalendars(items);
        if (cals.length === 0) return { lists: [], unavailableReason: NO_REMINDERS_REASON };
        return { lists: cals.map((c) => ({ id: encodeId(c.url), name: calendarName(c) })) };
      } catch (e) { throw toUserError(e); }
    },

    async list(listId, includeCompleted = false): Promise<Reminder[]> {
      try {
        const ctx = davContext(creds, 'caldav', opts?.caldavUrl ?? 'https://caldav.icloud.com', opts);
        const url = listId ? decodeIcloudUrl(listId) : undefined;
        const out = await withCollections<CalendarMeta, Reminder[]>(ctx, async (all, _home, fromCache) => {
          let cals = todoCalendars(all);
          if (cals.length === 0) throw new UserError(NO_REMINDERS_REASON);
          if (url) {
            cals = cals.filter((c) => c.url === url);
            if (cals.length === 0) { if (fromCache) throw new DavError(404, 'Reminder list not found'); throw new UserError('Reminder list not found.'); }
          }
          const answers = await Promise.all(cals.map(async (cal) => {
            const r = await ctx.http.ok('REPORT', cal.url, { depth: '1', body: calendarQueryBody('VTODO') }, 'list the reminders');
            return { cal, objects: objectsOf(r.text, cal.url, 'calendar-data') };
          }));
          const items: Reminder[] = [];
          for (const { cal, objects } of answers) {
            for (const o of objects) {
              try { items.push(...parseTodos(o.data, { listId: encodeId(cal.url), objectUrl: o.url })); } catch { /* skip unreadable */ }
            }
          }
          return items;
        });
        return includeCompleted ? out : out.filter((r) => !r.completed);
      } catch (e) { throw toUserError(e); }
    },
  };
}
