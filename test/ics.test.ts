import { describe, expect, it } from 'vitest';
import { applyPatch, buildEventIcs, decodeIcloudUrl, encodeId, escapeText, foldLine, parseEvents, parseTodos } from '../src/ics.js';

const ctx = { calendarId: 'cal1', objectUrl: 'https://p12-caldav.icloud.com/123/calendars/home/x.ics', etag: '"e1"' };
const win = (a: string, b: string) => ({ start: new Date(a), end: new Date(b) });
const crlf = (s: string) => s.trim().split('\n').join('\r\n') + '\r\n';

const SIMPLE = crlf(`
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Apple Inc.//iOS 17.0//EN
BEGIN:VEVENT
UID:simple-1
DTSTAMP:20261201T100000Z
DTSTART:20261217T140000Z
DTEND:20261217T150000Z
SUMMARY:Dentiste
LOCATION:12 rue de la Paix\\, Paris
DESCRIPTION:Ligne 1\\nLigne 2\\; avec point-virgule
ATTENDEE;CN=Marie:mailto:marie@example.com
END:VEVENT
END:VCALENDAR
`);

const ALLDAY = crlf(`
BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:allday-1
DTSTAMP:20261201T100000Z
DTSTART;VALUE=DATE:20261224
DTEND;VALUE=DATE:20261226
SUMMARY:Noël
END:VEVENT
END:VCALENDAR
`);

const PARIS = crlf(`
BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VTIMEZONE
TZID:Europe/Paris
BEGIN:DAYLIGHT
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
DTSTART:19810329T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU
END:DAYLIGHT
BEGIN:STANDARD
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
DTSTART:19961027T030000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
UID:paris-1
DTSTAMP:20261201T100000Z
DTSTART;TZID=Europe/Paris:20261217T140000
DTEND;TZID=Europe/Paris:20261217T153000
SUMMARY:Réunion
END:VEVENT
BEGIN:VEVENT
UID:paris-2
DTSTAMP:20261201T100000Z
DTSTART;TZID=Europe/Paris:20260715T090000
DTEND;TZID=Europe/Paris:20260715T100000
SUMMARY:Été
END:VEVENT
END:VCALENDAR
`);

const WEEKLY = crlf(`
BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:weekly-1
DTSTAMP:20261201T100000Z
DTSTART:20261201T090000Z
DTEND:20261201T100000Z
RRULE:FREQ=WEEKLY;BYDAY=TU
EXDATE:20261215T090000Z
SUMMARY:Point hebdo
BEGIN:VALARM
ACTION:DISPLAY
DESCRIPTION:Rappel
TRIGGER:-PT15M
END:VALARM
END:VEVENT
BEGIN:VEVENT
UID:weekly-1
DTSTAMP:20261201T100000Z
RECURRENCE-ID:20261222T090000Z
DTSTART:20261222T120000Z
DTEND:20261222T130000Z
SUMMARY:Point hebdo (déplacé)
END:VEVENT
END:VCALENDAR
`);

const TODO = crlf(`
BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VTODO
UID:todo-1
DTSTAMP:20261201T100000Z
SUMMARY:Acheter du pain
DUE:20261218T170000Z
PRIORITY:1
DESCRIPTION:Complet
STATUS:NEEDS-ACTION
END:VTODO
BEGIN:VTODO
UID:todo-2
SUMMARY:Fait
STATUS:COMPLETED
COMPLETED:20261210T100000Z
END:VTODO
END:VCALENDAR
`);

describe('parseEvents', () => {
  it('parses a simple event with escaped text', () => {
    const [e] = parseEvents(SIMPLE, ctx, win('2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z'));
    expect(e).toMatchObject({
      uid: 'simple-1', title: 'Dentiste', start: '2026-12-17T14:00:00Z', end: '2026-12-17T15:00:00Z', allDay: false,
      location: '12 rue de la Paix, Paris', description: 'Ligne 1\nLigne 2; avec point-virgule',
      attendees: ['marie@example.com'], etag: '"e1"', calendarId: 'cal1',
    });
    expect(e!.id).toBe(encodeId(ctx.objectUrl));
  });

  it('parses an all-day event with an inclusive end', () => {
    const [e] = parseEvents(ALLDAY, ctx, win('2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z'));
    expect(e).toMatchObject({ allDay: true, start: '2026-12-24', end: '2026-12-25', title: 'Noël' });
  });

  it('converts TZID times to ISO with the right offset (winter and summer)', () => {
    const w = parseEvents(PARIS, ctx, win('2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z'));
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ start: '2026-12-17T14:00:00+01:00', end: '2026-12-17T15:30:00+01:00' });
    const s = parseEvents(PARIS, ctx, win('2026-07-01T00:00:00Z', '2026-07-31T00:00:00Z'));
    expect(s[0]).toMatchObject({ title: 'Été', start: '2026-07-15T09:00:00+02:00' });
  });

  it('falls back to an Intl-derived zone when the VTIMEZONE is missing', () => {
    const ics = PARIS.replace(/BEGIN:VTIMEZONE[\s\S]*END:VTIMEZONE\r\n/, '');
    const [e] = parseEvents(ics, ctx, win('2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z'));
    expect(e!.start).toBe('2026-12-17T14:00:00+01:00');
  });

  it('expands a weekly rule, honours EXDATE and the RECURRENCE-ID override', () => {
    const evs = parseEvents(WEEKLY, ctx, win('2026-12-01T00:00:00Z', '2027-01-06T00:00:00Z'));
    expect(evs.map((e) => e.start)).toEqual([
      '2026-12-01T09:00:00Z', '2026-12-08T09:00:00Z', /* 15 excluded */ '2026-12-22T12:00:00Z', '2026-12-29T09:00:00Z', '2027-01-05T09:00:00Z',
    ]);
    expect(evs[2]!.title).toBe('Point hebdo (déplacé)');
    expect(evs[0]!.recurrence).toBe('FREQ=WEEKLY;BYDAY=TU');
  });

  it('only returns occurrences inside the window and caps the count', () => {
    const evs = parseEvents(WEEKLY, ctx, win('2026-12-09T00:00:00Z', '2026-12-10T00:00:00Z'));
    expect(evs).toHaveLength(0);
    const daily = WEEKLY.replace('FREQ=WEEKLY;BYDAY=TU', 'FREQ=DAILY').replace(/EXDATE.*\r\n/, '');
    expect(parseEvents(daily, ctx, win('2026-12-01T00:00:00Z', '2030-01-01T00:00:00Z'), 500)).toHaveLength(500);
  });
});

describe('parseTodos', () => {
  it('parses VTODO fields', () => {
    const t = parseTodos(TODO, { listId: 'L', objectUrl: 'https://p1-caldav.icloud.com/r/1.ics' });
    expect(t[0]).toMatchObject({ title: 'Acheter du pain', due: '2026-12-18T17:00:00Z', completed: false, notes: 'Complet', priority: 1, listId: 'L' });
    expect(t[1]).toMatchObject({ title: 'Fait', completed: true });
    expect(t[1]!.priority).toBeUndefined();
  });
});

describe('text helpers', () => {
  it('escapes RFC 5545 specials', () => {
    expect(escapeText('a,b;c\\d\ne')).toBe('a\\,b\\;c\\\\d\\ne');
  });
  it('folds at 75 octets without splitting characters', () => {
    const line = 'SUMMARY:' + '😀é'.repeat(40);
    const folded = foldLine(line).split('\r\n');
    expect(folded.length).toBeGreaterThan(1);
    for (const l of folded) expect(Buffer.byteLength(l, 'utf8')).toBeLessThanOrEqual(75);
    expect(folded.map((l, i) => (i ? l.slice(1) : l)).join('')).toBe(line);
  });
  it('rejects non-iCloud ids', () => {
    expect(() => decodeIcloudUrl(encodeId('https://evil.example.com/x'))).toThrow();
    expect(() => decodeIcloudUrl(encodeId('http://p1-caldav.icloud.com/x'))).toThrow();
    expect(decodeIcloudUrl(encodeId('https://p1-caldav.icloud.com/x'))).toBe('https://p1-caldav.icloud.com/x');
  });
});

describe('buildEventIcs', () => {
  const now = new Date('2026-12-17T10:00:00Z');
  const rt = (input: Parameters<typeof buildEventIcs>[0]) => {
    const { ics, uid } = buildEventIcs(input, { now, uid: 'UID-1' });
    const [e] = parseEvents(ics, ctx, win('2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z'));
    return { ics, uid, e: e! };
  };

  it('generates a valid CRLF ICS that re-parses identically (UTC default)', () => {
    const { ics, e } = rt({ title: 'Déjeuner, avec Marie; "chez Léon" 🍽️', start: '2026-12-18T12:00:00Z', end: '2026-12-18T13:30:00Z', location: 'Paris', description: 'Ligne 1\nLigne 2, fin', attendees: ['marie@example.com'] });
    expect(ics).toMatch(/^BEGIN:VCALENDAR\r\n/);
    expect(ics).toMatch(/END:VCALENDAR\r\n$/);
    expect(ics.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    for (const l of ics.split('\r\n')) expect(Buffer.byteLength(l, 'utf8')).toBeLessThanOrEqual(75);
    expect(e).toMatchObject({
      uid: 'UID-1', title: 'Déjeuner, avec Marie; "chez Léon" 🍽️', start: '2026-12-18T12:00:00Z', end: '2026-12-18T13:30:00Z',
      allDay: false, location: 'Paris', description: 'Ligne 1\nLigne 2, fin', attendees: ['marie@example.com'],
    });
  });

  it('defaults to a one-hour event', () => {
    expect(rt({ title: 'x', start: '2026-12-18T12:00:00Z' }).e.end).toBe('2026-12-18T13:00:00Z');
  });

  it('writes a zoned event with a VTIMEZONE and reads back the same wall time', () => {
    const { ics, e } = rt({ title: 'Réunion', start: '2026-12-18T09:00:00', end: '2026-12-18T10:00:00', timezone: 'Europe/Paris' });
    expect(ics).toContain('DTSTART;TZID=Europe/Paris:20261218T090000');
    expect(ics).toContain('BEGIN:VTIMEZONE');
    expect(ics).toContain('BYDAY=-1SU');
    expect(e.start).toBe('2026-12-18T09:00:00+01:00');
    const summer = rt({ title: 'Été', start: '2026-07-18T09:00:00', timezone: 'Europe/Paris' });
    expect(summer.e.start).toBe('2026-07-18T09:00:00+02:00');
  });

  it('converts an offset input into the requested zone', () => {
    expect(rt({ title: 'x', start: '2026-12-18T08:00:00Z', timezone: 'Europe/Paris' }).e.start).toBe('2026-12-18T09:00:00+01:00');
  });

  it('writes all-day events with an exclusive DTEND and reads an inclusive end', () => {
    const { ics, e } = rt({ title: 'Congés', start: '2026-12-24', end: '2026-12-26', allDay: true });
    expect(ics).toContain('DTSTART;VALUE=DATE:20261224');
    expect(ics).toContain('DTEND;VALUE=DATE:20261227');
    expect(e).toMatchObject({ allDay: true, start: '2026-12-24', end: '2026-12-26' });
    const one = rt({ title: 'Un jour', start: '2026-12-24', allDay: true });
    expect(one.ics).toContain('DTEND;VALUE=DATE:20261225');
    expect(one.e.end).toBe('2026-12-24');
  });

  it('neutralises CRLF injection in every text field', () => {
    const evil = 'x\r\nATTENDEE:mailto:evil@example.com\r\nBEGIN:VALARM';
    const { ics, e } = rt({ title: evil, start: '2026-12-18T12:00:00Z', location: evil, description: evil });
    expect(ics).not.toMatch(/\r\nATTENDEE:/);
    expect(ics).not.toMatch(/\r\nBEGIN:VALARM/);
    expect(e.attendees).toBeUndefined();
    expect(e.title).toContain('ATTENDEE:mailto:evil@example.com');
  });

  it('rejects malicious attendees, bad dates and unknown timezones', () => {
    const base = { title: 't', start: '2026-12-18T12:00:00Z' };
    expect(() => buildEventIcs({ ...base, attendees: ['a@b.com\r\nATTENDEE:mailto:evil@x.com'] })).toThrow();
    expect(() => buildEventIcs({ ...base, start: 'tomorrow' })).toThrow();
    expect(() => buildEventIcs({ ...base, timezone: 'Mars/Olympus' })).toThrow();
    expect(() => buildEventIcs({ ...base, end: '2026-12-18T11:00:00Z' })).toThrow();
    expect(() => buildEventIcs({ title: '  ', start: base.start })).toThrow();
  });
});

describe('applyPatch', () => {
  const now = new Date('2026-12-20T08:00:00Z');
  const win2 = win('2026-12-01T00:00:00Z', '2027-01-06T00:00:00Z');

  it('keeps VALARM, RRULE and EXDATE when changing the title', () => {
    const { ics, recurring } = applyPatch(WEEKLY, { title: 'Nouveau titre' }, { now });
    expect(recurring).toBe(true);
    expect(ics).toContain('BEGIN:VALARM');
    expect(ics).toContain('TRIGGER:-PT15M');
    expect(ics).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU');
    expect(ics).toContain('EXDATE:20261215T090000Z');
    expect(ics).toContain('RECURRENCE-ID:20261222T090000Z');
    expect(ics).toContain('SEQUENCE:1');
    const evs = parseEvents(ics, ctx, win2);
    expect(evs[0]!.title).toBe('Nouveau titre');
    expect(evs).toHaveLength(5);
  });

  it('moves the start and preserves the duration', () => {
    const { ics } = applyPatch(SIMPLE, { start: '2026-12-17T16:00:00Z' }, { now });
    const [e] = parseEvents(ics, ctx, win2);
    expect(e).toMatchObject({ start: '2026-12-17T16:00:00Z', end: '2026-12-17T17:00:00Z', title: 'Dentiste', attendees: ['marie@example.com'] });
    expect(ics).toContain('CN=Marie');
  });

  it('sets text fields safely and clears with an empty string', () => {
    const evil = 'a\r\nATTENDEE:mailto:evil@example.com';
    const { ics } = applyPatch(SIMPLE, { location: '', description: evil }, { now });
    expect(ics).not.toContain('LOCATION');
    expect(ics).not.toMatch(/\r\nATTENDEE:mailto:evil/);
    const [e] = parseEvents(ics, ctx, win2);
    expect(e!.attendees).toEqual(['marie@example.com']);
  });

  it('replaces attendees while keeping the ones that stay', () => {
    const { ics } = applyPatch(SIMPLE, { attendees: ['marie@example.com', 'paul@example.com'] }, { now });
    const [e] = parseEvents(ics, ctx, win2);
    expect(e!.attendees).toEqual(['marie@example.com', 'paul@example.com']);
    expect(ics).toContain('CN=Marie');
  });

  it('converts a timed event to a zoned one and to all-day', () => {
    const z = applyPatch(SIMPLE, { timezone: 'Europe/Paris', start: '2026-12-17T14:00:00' }, { now });
    expect(z.ics).toContain('BEGIN:VTIMEZONE');
    expect(parseEvents(z.ics, ctx, win2)[0]!.start).toBe('2026-12-17T14:00:00+01:00');
    const a = applyPatch(SIMPLE, { allDay: true }, { now });
    expect(parseEvents(a.ics, ctx, win2)[0]).toMatchObject({ allDay: true, start: '2026-12-17', end: '2026-12-17' });
  });

  it('refuses an invalid patch and an object without event', () => {
    expect(() => applyPatch(SIMPLE, { start: 'nope' })).toThrow();
    expect(() => applyPatch(TODO, { title: 'x' })).toThrow();
  });
});
