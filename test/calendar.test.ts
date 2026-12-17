import { describe, expect, it } from 'vitest';
import { createCalendarService } from '../src/calendar.js';
import { createMemoryCache } from '../src/dav/cache.js';
import { createRemindersService } from '../src/reminders.js';
import { decodeId, encodeId } from '../src/ics.js';
import { UserError } from '../src/types.js';
import { createFakeDav, EVENT_ONCE, EVENT_WEEKLY, fakeFetch, smallState } from './helpers/fakeDav.js';
import type { FakeDavOptions, FakeDavState } from './helpers/fakeDav.js';

const creds = { appleId: 'someone@example.com', appPassword: 'abcd-efgh-ijkl-mnop' };
const HOME = 'https://caldav.icloud.com/cal/home/';
const WORK = 'https://caldav.icloud.com/cal/work/';
const TODOS = 'https://caldav.icloud.com/cal/todos/';

const EVENT = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:abc', 'DTSTAMP:20261201T100000Z',
  'DTSTART:20261217T140000Z', 'DTEND:20261217T150000Z', 'RRULE:FREQ=WEEKLY', 'SUMMARY:Standup',
  'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:r', 'TRIGGER:-PT10M', 'END:VALARM',
  'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
const EVENT_URL = HOME + 'abc.ics';

function state(): FakeDavState {
  const s = smallState();
  s.calendars[0]!.objects.push({ name: 'abc.ics', data: EVENT });
  s.calendars.splice(1, 0, { href: '/cal/work/', name: 'Work', comps: ['VEVENT', 'VTODO'], objects: [] });
  return s;
}

function setup(fakeOpts: FakeDavOptions = {}, st: FakeDavState = state()) {
  const dav = createFakeDav(st, fakeOpts);
  const cache = createMemoryCache();
  const calls = () => dav.summary();
  const svc = (withCache = false) => createCalendarService(creds, { fetch: fakeFetch(dav), ...(withCache ? { cache } : {}) });
  return { dav, cache, calls, svc };
}

describe('connection', () => {
  it('talks to caldav.icloud.com with basic auth', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const dav = createFakeDav(state());
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      seen.push({ url: req.url, auth: req.headers.get('authorization') });
      return dav.handle(req);
    }) as typeof fetch;
    await createCalendarService(creds, { fetch: f }).listCalendars();
    expect(seen[0]!.url).toBe('https://caldav.icloud.com/');
    const expected = 'Basic ' + Buffer.from(`${creds.appleId}:${creds.appPassword}`).toString('base64');
    expect(seen.every((s) => s.auth === expected)).toBe(true);
  });

  it('maps a 401 to a user-safe error without leaking credentials', async () => {
    const f = (async () => new Response('', { status: 401 })) as typeof fetch;
    const err = await createCalendarService(creds, { fetch: f }).listCalendars().catch((e) => e);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe('Apple rejected these credentials.');
    expect(err.message).not.toContain(creds.appPassword);
  });

  it('follows the home set to another iCloud host and keeps the credentials there', async () => {
    const t = setup({ homeHost: 'p12-caldav.icloud.com' });
    const list = await t.svc().listCalendars();
    expect(list.map((c) => c.name)).toEqual(['Home', 'Work']);
    const hits = t.dav.hits.filter((h) => h.path === '/cal/');
    expect(hits[0]!.host).toBe('p12-caldav.icloud.com');
    expect(t.dav.hits.every((h) => h.auth)).toBe(true);
    expect(decodeId(list[0]!.id)).toBe('https://p12-caldav.icloud.com/cal/home/');
  });
});

describe('calendar service', () => {
  it('lists only VEVENT calendars with base64url ids', async () => {
    const list = await setup().svc().listCalendars();
    expect(list.map((c) => c.name)).toEqual(['Home', 'Work']);
    expect(list[0]).toMatchObject({ id: encodeId(HOME), color: '#FF0000FF', readOnly: false, components: ['VEVENT'] });
    expect(decodeId(list[0]!.id)).toBe(HOME);
    expect(list[1]!.components).toEqual(['VEVENT', 'VTODO']);
  });

  it('marks subscribed calendars read-only', async () => {
    const st = state();
    st.calendars[0]!.subscribed = true;
    const list = await setup({}, st).svc().listCalendars();
    expect(list[0]!.readOnly).toBe(true);
  });

  it('lists events with a server-side time range and expands recurrences', async () => {
    const t = setup();
    const evs = await t.svc().listEvents(encodeId(HOME), '2026-12-14T00:00:00Z', '2027-01-04T00:00:00Z');
    const report = t.dav.hits.find((h) => h.method === 'REPORT')!;
    expect(report.path).toBe('/cal/home/');
    expect(report.depth).toBe('1');
    // the window padded by one day on each side, in CalDAV's basic format
    expect(report.body).toContain('<c:time-range start="20261213T000000Z" end="20270105T000000Z"/>');
    expect(report.body).toContain('comp-filter name="VEVENT"');
    const mine = evs.filter((e) => e.uid === 'abc');
    expect(mine.map((e) => e.start)).toEqual(['2026-12-17T14:00:00Z', '2026-12-24T14:00:00Z', '2026-12-31T14:00:00Z']);
    expect(mine[0]).toMatchObject({ id: encodeId(EVENT_URL), uid: 'abc', calendarId: encodeId(HOME), title: 'Standup' });
    expect(mine[0]!.etag).toMatch(/^"e\d+"$/);
    expect(evs.map((e) => e.start)).toEqual([...evs.map((e) => e.start)].sort());
  });

  it('asks the server for the window only: events outside it are never downloaded', async () => {
    const st = state();
    st.calendars[0]!.objects[1]!.from = Date.UTC(2027, 5, 1); // once-1 moves far away
    st.calendars[0]!.objects[1]!.to = Date.UTC(2027, 5, 1, 1);
    const evs = await setup({}, st).svc().listEvents(undefined, '2026-12-14T00:00:00Z', '2027-01-04T00:00:00Z');
    expect(evs.some((e) => e.uid === 'once-1')).toBe(false);
  });

  it('queries every event calendar in one REPORT each when no calendar is given', async () => {
    const t = setup();
    await t.svc().listEvents(undefined, '2026-12-14T00:00:00Z', '2027-01-04T00:00:00Z');
    expect(t.calls().filter((c) => c.startsWith('REPORT'))).toEqual(['REPORT /cal/home/', 'REPORT /cal/work/']);
  });

  it('rejects calendar ids that are not iCloud URLs, before any request', async () => {
    const t = setup();
    await expect(t.svc().listEvents(encodeId('https://evil.example.com/'), '2026-12-14T00:00:00Z', '2027-01-04T00:00:00Z')).rejects.toBeInstanceOf(UserError);
    expect(t.dav.hits).toHaveLength(0);
  });

  it('reports an unknown calendar, a bad range and an inverted range', async () => {
    const t = setup();
    await expect(t.svc().listEvents(encodeId('https://caldav.icloud.com/cal/nope/'), '2026-12-14T00:00:00Z', '2027-01-04T00:00:00Z')).rejects.toThrow('Calendar not found.');
    await expect(t.svc().listEvents(undefined, 'x', 'y')).rejects.toThrow(/Invalid date range/);
    await expect(t.svc().listEvents(undefined, '2027-01-04T00:00:00Z', '2026-12-14T00:00:00Z')).rejects.toThrow(/before its start/);
  });

  it('skips an unreadable object instead of failing the listing', async () => {
    const st = state();
    st.calendars[0]!.objects.push({ name: 'bad.ics', data: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:garbage\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n' });
    const evs = await setup({}, st).svc().listEvents(encodeId(HOME), '2026-12-14T00:00:00Z', '2027-01-04T00:00:00Z');
    expect(evs.length).toBeGreaterThan(0);
  });

  it('creates an event: one PUT, and no read-back when the server returns an ETag', async () => {
    const t = setup();
    const ev = await t.svc().createEvent(encodeId(HOME), { title: 'Lunch, with Zoé', start: '2026-12-18T12:00:00Z', end: '2026-12-18T13:00:00Z' });
    const put = t.dav.hits.find((h) => h.method === 'PUT')!;
    expect(put.path).toMatch(/^\/cal\/home\/[0-9A-F-]{36}\.ics$/);
    expect(put.body).toContain('SUMMARY:Lunch\\, with Zoé');
    expect(t.calls().filter((c) => c.startsWith('GET'))).toHaveLength(0);
    expect(ev).toMatchObject({ title: 'Lunch, with Zoé', start: '2026-12-18T12:00:00Z', id: encodeId('https://caldav.icloud.com' + put.path) });
    expect(ev.etag).toMatch(/^"e\d+"$/);
  });

  it('creates an event: reads it back when the server returns no ETag', async () => {
    const t = setup({ noPutEtag: true });
    const ev = await t.svc().createEvent(encodeId(HOME), { title: 'Dîner', start: '2026-12-18T19:00:00Z' });
    expect(t.calls().filter((c) => c.startsWith('GET'))).toHaveLength(1);
    expect(ev.title).toBe('Dîner');
    expect(ev.etag).toMatch(/^"e\d+"$/);
  });

  it('refuses to create in an unknown calendar', async () => {
    await expect(setup().svc().createEvent(encodeId('https://caldav.icloud.com/cal/nope/'), { title: 'x', start: '2026-12-18T12:00:00Z' })).rejects.toThrow('Calendar not found.');
  });

  it('surfaces a refused creation', async () => {
    const t = setup();
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      return req.method === 'PUT' ? new Response('', { status: 403 }) : t.dav.handle(req);
    }) as typeof fetch;
    await expect(createCalendarService(creds, { fetch: f }).createEvent(encodeId(HOME), { title: 'x', start: '2026-12-18T12:00:00Z' })).rejects.toThrow(/HTTP 403/);
  });

  it('updates only the patched fields, keeps the alarm, sends the ETag and flags the series', async () => {
    const t = setup();
    const ev = await t.svc().updateEvent(encodeId(EVENT_URL), { title: 'Renamed' });
    const put = t.dav.hits.find((h) => h.method === 'PUT')!;
    expect(put.path).toBe('/cal/home/abc.ics');
    expect(put.body).toContain('SUMMARY:Renamed');
    expect(put.body).toContain('BEGIN:VALARM');
    expect(put.body).toContain('RRULE:FREQ=WEEKLY');
    expect(t.calls()).toEqual(['GET /cal/home/abc.ics', 'PUT /cal/home/abc.ics']);
    expect(t.dav.state.calendars[0]!.objects.find((o) => o.name === 'abc.ics')!.data).toContain('SUMMARY:Renamed'); // the fake stored the PUT
    expect(ev.title).toBe('Renamed');
    expect((ev as unknown as { note: string }).note).toMatch(/whole series/);
  });

  it('sends If-Match with the ETag it read, so a concurrent change gives a precondition failure', async () => {
    const t = setup();
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      if (req.method === 'PUT') {
        expect(req.headers.get('if-match')).toMatch(/^"e\d+"$/);
        return new Response('', { status: 412 });
      }
      return t.dav.handle(req);
    }) as typeof fetch;
    await expect(createCalendarService(creds, { fetch: wrapped }).updateEvent(encodeId(EVENT_URL), { title: 'x' })).rejects.toThrow(/changed on the server/);
  });

  it('deletes with a single DELETE', async () => {
    const t = setup();
    await t.svc().deleteEvent(encodeId(EVENT_URL));
    expect(t.calls()).toEqual(['DELETE /cal/home/abc.ics']);
    expect(t.dav.state.calendars[0]!.objects.some((o) => o.name === 'abc.ics')).toBe(false);
  });

  it('reports a missing event', async () => {
    const t = setup();
    await expect(t.svc().deleteEvent(encodeId(HOME + 'nope.ics'))).rejects.toThrow(/not found/i);
    await expect(t.svc().updateEvent(encodeId(HOME + 'nope.ics'), { title: 'x' })).rejects.toThrow(/not found/i);
  });
});

describe('metadata cache', () => {
  const week = ['2026-12-14T00:00:00Z', '2027-01-04T00:00:00Z'] as const;

  it('cold call discovers (3 requests), warm call goes straight to the REPORT', async () => {
    const t = setup();
    const svc = t.svc(true);
    await svc.listEvents(encodeId(HOME), ...week);
    expect(t.calls()).toEqual(['PROPFIND /', 'PROPFIND /principal/', 'PROPFIND /cal/', 'REPORT /cal/home/']);
    t.dav.reset();
    await svc.listEvents(encodeId(HOME), ...week);
    expect(t.calls()).toEqual(['REPORT /cal/home/']);
  });

  it('is not used at all without a cache', async () => {
    const t = setup();
    const svc = t.svc(false);
    await svc.listEvents(encodeId(HOME), ...week);
    t.dav.reset();
    await svc.listEvents(encodeId(HOME), ...week);
    expect(t.calls()).toHaveLength(4);
  });

  it('stores url, name, components, color and ctag, and nothing else about the account', async () => {
    const t = setup();
    await t.svc(true).listCalendars();
    const raw = JSON.parse((await t.cache.get('dav:v1:caldav'))!);
    expect(raw).toMatchObject({ v: 1, user: creds.appleId, home: 'https://caldav.icloud.com/cal/' });
    expect(raw.items[0]).toEqual({ url: HOME, name: 'Home', components: ['VEVENT'], color: '#FF0000FF', ctag: 'ctag-home-1', readOnly: false });
    expect(JSON.stringify(raw)).not.toContain(creds.appPassword);
  });

  it('an explicit calendar listing refreshes the list with one request, reusing the cached home', async () => {
    const t = setup();
    const svc = t.svc(true);
    await svc.listEvents(undefined, ...week);
    t.dav.reset();
    t.dav.state.calendars.push({ href: '/cal/new/', name: 'New', comps: ['VEVENT'], objects: [] });
    const list = await svc.listCalendars();
    expect(t.calls()).toEqual(['PROPFIND /cal/']);
    expect(list.map((c) => c.name)).toContain('New');
    t.dav.reset();
    await svc.listEvents(undefined, ...week); // the refreshed list is now the cached one
    expect(t.calls().filter((c) => c.startsWith('REPORT'))).toHaveLength(3);
    expect(t.calls().filter((c) => c.startsWith('PROPFIND'))).toHaveLength(0);
  });

  it('expires after the TTL', async () => {
    const dav = createFakeDav(state());
    const cache = createMemoryCache();
    let now = 1_000_000;
    const svc = createCalendarService(creds, { fetch: fakeFetch(dav), cache, now: () => now });
    await svc.listEvents(encodeId(HOME), ...week);
    dav.reset();
    now += 9 * 60_000;
    await svc.listEvents(encodeId(HOME), ...week);
    expect(dav.summary()).toEqual(['REPORT /cal/home/']); // 9 minutes: still valid
    dav.reset();
    now += 2 * 60_000;
    await svc.listEvents(encodeId(HOME), ...week);
    expect(dav.summary()).toEqual(['PROPFIND /cal/', 'REPORT /cal/home/']); // 11 minutes: re-listed, home URL reused
  });

  it('a write invalidates it', async () => {
    const t = setup();
    const svc = t.svc(true);
    await svc.listEvents(encodeId(HOME), ...week);
    await svc.createEvent(encodeId(HOME), { title: 'x', start: '2026-12-18T12:00:00Z' });
    expect(await t.cache.get('dav:v1:caldav')).toBeNull();
    t.dav.reset();
    await svc.listEvents(encodeId(HOME), ...week);
    expect(t.calls().slice(0, 3)).toEqual(['PROPFIND /', 'PROPFIND /principal/', 'PROPFIND /cal/']);
  });

  it('a calendar that disappeared makes the cache drop and the call retry once with fresh metadata', async () => {
    const t = setup();
    const svc = t.svc(true);
    await svc.listEvents(undefined, ...week); // fills the cache with Home and Work
    t.dav.state.calendars = t.dav.state.calendars.filter((c) => c.href !== '/cal/work/');
    t.dav.reset();
    const evs = await svc.listEvents(undefined, ...week);
    expect(evs.length).toBeGreaterThan(0);
    expect(t.calls()).toEqual([
      'REPORT /cal/home/', 'REPORT /cal/work/', // from the cache: Work is gone (404)
      'PROPFIND /', 'PROPFIND /principal/', 'PROPFIND /cal/', 'REPORT /cal/home/', // fresh discovery, then it works
    ]);
  });

  it('an unknown calendar id with a cached list is checked against a fresh list before giving up', async () => {
    const t = setup();
    const svc = t.svc(true);
    await svc.listEvents(undefined, ...week);
    t.dav.state.calendars.push({ href: '/cal/later/', name: 'Later', comps: ['VEVENT'], objects: [{ name: 'l.ics', data: EVENT_ONCE }] });
    t.dav.reset();
    const evs = await svc.listEvents(encodeId('https://caldav.icloud.com/cal/later/'), ...week);
    expect(evs.map((e) => e.uid)).toEqual(['once-1']);
    await expect(svc.listEvents(encodeId('https://caldav.icloud.com/cal/never/'), ...week)).rejects.toThrow('Calendar not found.');
  });

  it('ignores an entry of another account, a corrupt entry and a failing cache', async () => {
    const t = setup();
    await t.cache.put('dav:v1:caldav', JSON.stringify({ v: 1, user: 'other@example.com', at: Date.now(), home: 'https://caldav.icloud.com/cal/', items: [] }), 600);
    expect((await t.svc(true).listCalendars()).length).toBe(2);
    await t.cache.put('dav:v1:caldav', '{not json', 600);
    t.dav.reset();
    await t.svc(true).listEvents(encodeId(HOME), ...week);
    expect(t.calls()[0]).toBe('PROPFIND /');
    const broken = { get: async () => { throw new Error('boom'); }, put: async () => { throw new Error('boom'); }, delete: async () => { throw new Error('boom'); } };
    expect((await createCalendarService(creds, { fetch: fakeFetch(t.dav), cache: broken }).listCalendars()).length).toBe(2);
  });
});

describe('reminders service', () => {
  it('lists VTODO collections', async () => {
    const t = setup();
    const r = await createRemindersService(creds, { fetch: fakeFetch(t.dav) }).listLists();
    expect(r.lists.map((l) => l.name)).toEqual(['Work', 'Reminders']);
    expect(r.unavailableReason).toBeUndefined();
  });

  it('explains when the account exposes no VTODO list', async () => {
    const st = state();
    st.calendars = st.calendars.filter((c) => !c.comps.includes('VTODO'));
    const svc = createRemindersService(creds, { fetch: fakeFetch(createFakeDav(st)) });
    expect(await svc.listLists()).toEqual({
      lists: [],
      unavailableReason: 'This iCloud account exposes no CalDAV reminder lists. Reminders upgraded in iOS 13 or later (the current default) are not available over CalDAV.',
    });
    await expect(svc.list(undefined)).rejects.toThrow(/no CalDAV reminder lists/);
  });

  it('lists open reminders, and completed ones on request, with a VTODO filter and no date filter', async () => {
    const st = state();
    st.calendars.find((c) => c.href === '/cal/todos/')!.objects.push({
      name: 't.ics',
      data: ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', 'UID:t2', 'SUMMARY:Fait', 'STATUS:COMPLETED', 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n'),
    });
    const dav = createFakeDav(st);
    const svc = createRemindersService(creds, { fetch: fakeFetch(dav) });
    const open = await svc.list(encodeId(TODOS));
    expect(open.map((r) => r.title)).toEqual(['Buy milk']);
    expect(open[0]).toMatchObject({ due: '2026-12-18T09:00:00Z', listId: encodeId(TODOS), completed: false });
    const report = dav.hits.find((h) => h.method === 'REPORT')!;
    expect(report.body).toContain('comp-filter name="VTODO"');
    expect(report.body).not.toContain('time-range');
    expect((await svc.list(encodeId(TODOS), true)).map((r) => r.title)).toEqual(['Buy milk', 'Fait']);
  });

  it('shares the calendar metadata cache: warm calls need one request', async () => {
    const dav = createFakeDav(state());
    const cache = createMemoryCache();
    const svc = createRemindersService(creds, { fetch: fakeFetch(dav), cache });
    await svc.list(undefined);
    dav.reset();
    await svc.list(undefined);
    expect(dav.summary().filter((c) => c.startsWith('PROPFIND'))).toHaveLength(0);
    expect(dav.summary().filter((c) => c.startsWith('REPORT'))).toHaveLength(2); // Work and Reminders
  });
});

describe('weekly fixture sanity', () => {
  it('EVENT_WEEKLY expands to three occurrences in the three-week window', async () => {
    const evs = await setup().svc().listEvents(encodeId(HOME), '2026-12-14T00:00:00Z', '2027-01-04T00:00:00Z');
    expect(evs.filter((e) => e.uid === 'weekly-1')).toHaveLength(3);
    expect(EVENT_WEEKLY).toContain('FREQ=WEEKLY;COUNT=10');
  });
});
