import { describe, expect, it } from 'vitest';
import { parseEvents, parseTodos } from '../src/ics.js';

const ctx = { calendarId: 'cal', objectUrl: 'https://caldav.icloud.com/c/e.ics' };
const win = (a: string, b: string) => ({ start: new Date(a), end: new Date(b) });
const ics = (...ev: string[][]): string => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...ev.flatMap((e) => ['BEGIN:VEVENT', 'UID:u1', 'DTSTAMP:20260101T000000Z', ...e, 'END:VEVENT']), 'END:VCALENDAR', ''].join('\r\n');
const starts = (text: string, a: string, b: string, cap?: number) => parseEvents(text, ctx, win(a, b), cap).map((e) => e.start);

const PARIS = ['BEGIN:VTIMEZONE', 'TZID:Europe/Paris', 'BEGIN:DAYLIGHT', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'DTSTART:19810329T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT', 'BEGIN:STANDARD', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'DTSTART:19961027T030000', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD', 'END:VTIMEZONE'];

describe('ICS parsing', () => {
  it('unfolds lines, unescapes text and keeps accents and emoji', () => {
    const text = ics(['DTSTART:20261217T140000Z', 'DTEND:20261217T150000Z', 'SUMMARY:R\u00e9union \u00e0 ' + '\u{1F600}', 'LOCATION:12 rue de la Paix\\, 75002 Paris', 'DESCRIPTION:Line one\\nline two\\; with a very long text that has to be folded by the produc', ' er of the file because it is longer than seventy-five octets']);
    const [e] = parseEvents(text, ctx, win('2026-12-17T00:00:00Z', '2026-12-18T00:00:00Z'));
    expect(e).toMatchObject({ title: 'R\u00e9union \u00e0 \u{1F600}', location: '12 rue de la Paix, 75002 Paris', start: '2026-12-17T14:00:00Z', end: '2026-12-17T15:00:00Z', allDay: false });
    expect(e!.description).toBe('Line one\nline two; with a very long text that has to be folded by the producer of the file because it is longer than seventy-five octets');
  });

  it('reads TZID times with the zone from Intl, with or without a VTIMEZONE, and prints the offset', () => {
    const body = ['DTSTART;TZID=Europe/Paris:20260715T093000', 'DTEND;TZID=Europe/Paris:20260715T103000', 'SUMMARY:Summer'];
    for (const text of [ics(body), ['BEGIN:VCALENDAR', ...PARIS, 'BEGIN:VEVENT', 'UID:u1', ...body, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')]) {
      expect(parseEvents(text, ctx, win('2026-07-15T00:00:00Z', '2026-07-16T00:00:00Z'))[0]).toMatchObject({ start: '2026-07-15T09:30:00+02:00', end: '2026-07-15T10:30:00+02:00' });
    }
    const winter = ics(['DTSTART;TZID=Europe/Paris:20261215T093000', 'DTEND;TZID=Europe/Paris:20261215T103000', 'SUMMARY:W']);
    expect(starts(winter, '2026-12-15T00:00:00Z', '2026-12-16T00:00:00Z')).toEqual(['2026-12-15T09:30:00+01:00']);
  });

  it('falls back to the VTIMEZONE rules for a zone name Intl does not know', () => {
    const text = ['BEGIN:VCALENDAR', 'BEGIN:VTIMEZONE', 'TZID:Custom/Zone', 'BEGIN:STANDARD', 'TZOFFSETFROM:+0300', 'TZOFFSETTO:+0300', 'DTSTART:19700101T000000', 'END:STANDARD', 'END:VTIMEZONE',
      'BEGIN:VEVENT', 'UID:u1', 'DTSTART;TZID=Custom/Zone:20260601T100000', 'DTEND;TZID=Custom/Zone:20260601T110000', 'SUMMARY:X', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
    expect(starts(text, '2026-06-01T00:00:00Z', '2026-06-02T00:00:00Z')).toEqual(['2026-06-01T10:00:00+03:00']);
  });

  it('VALUE=DATE gives all-day events with an inclusive last day and no zone', () => {
    const text = ics(['DTSTART;VALUE=DATE:20261224', 'DTEND;VALUE=DATE:20261227', 'SUMMARY:Holiday']);
    const [e] = parseEvents(text, ctx, win('2026-12-20T00:00:00Z', '2027-01-05T00:00:00Z'));
    expect(e).toMatchObject({ allDay: true, start: '2026-12-24', end: '2026-12-26' });
    expect(parseEvents(text, ctx, win('2026-12-27T00:00:00Z', '2027-01-05T00:00:00Z'))).toHaveLength(0); // ends before
    expect(parseEvents(text, ctx, win('2026-12-26T12:00:00Z', '2027-01-05T00:00:00Z'))).toHaveLength(1);
  });

  it('uses DURATION when there is no DTEND, and a zero-length event at its start otherwise', () => {
    const d = ics(['DTSTART:20261217T140000Z', 'DURATION:PT1H30M', 'SUMMARY:x']);
    expect(parseEvents(d, ctx, win('2026-12-17T00:00:00Z', '2026-12-18T00:00:00Z'))[0]!.end).toBe('2026-12-17T15:30:00Z');
    const none = ics(['DTSTART:20261217T140000Z', 'SUMMARY:x']);
    expect(parseEvents(none, ctx, win('2026-12-17T14:00:00Z', '2026-12-17T14:00:01Z'))).toHaveLength(1);
  });

  it('only returns the events that overlap the window and honours the cap', () => {
    const text = ics(['DTSTART:20261217T140000Z', 'DTEND:20261217T150000Z', 'RRULE:FREQ=DAILY', 'SUMMARY:d']);
    expect(starts(text, '2026-12-20T00:00:00Z', '2026-12-23T00:00:00Z')).toHaveLength(3);
    expect(starts(text, '2026-12-20T00:00:00Z', '2027-12-23T00:00:00Z', 10)).toHaveLength(10);
  });

  it('skips an event without a usable start, and refuses an object that is not an ICS file', () => {
    expect(parseEvents(ics(['SUMMARY:no start']), ctx, win('2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'))).toEqual([]);
    expect(() => parseEvents('not an ics at all', ctx, win('2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'))).toThrow(/unreadable calendar object/);
    // an unparseable date throws; the calendar service catches it per object and skips that object
    expect(() => parseEvents(ics(['DTSTART:garbage', 'SUMMARY:x']), ctx, win('2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'))).toThrow(/Invalid date value/);
  });

  it('parses VTODO with and without due date, status and priority', () => {
    const text = ['BEGIN:VCALENDAR', 'BEGIN:VTODO', 'UID:t', 'SUMMARY:Buy milk', 'DUE:20261218T090000Z', 'PRIORITY:1', 'DESCRIPTION:2% please', 'END:VTODO', 'BEGIN:VTODO', 'UID:t2', 'SUMMARY:Done', 'STATUS:COMPLETED', 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n');
    const r = parseTodos(text, { listId: 'l', objectUrl: 'https://caldav.icloud.com/l/t.ics' });
    expect(r[0]).toMatchObject({ title: 'Buy milk', due: '2026-12-18T09:00:00Z', completed: false, priority: 1, notes: '2% please', listId: 'l' });
  });
});

describe('RRULE expansion', () => {
  const base = ['DTSTART:20261201T100000Z', 'DTEND:20261201T110000Z', 'SUMMARY:r'];
  const x = (rule: string, a: string, b: string, extra: string[] = [], head = base) => starts(ics([...head, `RRULE:${rule}`, ...extra]), a, b);

  it('DAILY with INTERVAL, COUNT and UNTIL', () => {
    expect(x('FREQ=DAILY;INTERVAL=3;COUNT=4', '2026-12-01T00:00:00Z', '2027-01-31T00:00:00Z')).toEqual(['2026-12-01T10:00:00Z', '2026-12-04T10:00:00Z', '2026-12-07T10:00:00Z', '2026-12-10T10:00:00Z']);
    expect(x('FREQ=DAILY;UNTIL=20261203T100000Z', '2026-12-01T00:00:00Z', '2027-01-31T00:00:00Z')).toHaveLength(3);
    expect(x('FREQ=DAILY;UNTIL=20261203', '2026-12-01T00:00:00Z', '2027-01-31T00:00:00Z')).toHaveLength(3);
  });

  it('COUNT counts from DTSTART even when the window starts later', () => {
    expect(x('FREQ=DAILY;COUNT=10', '2026-12-08T00:00:00Z', '2027-01-31T00:00:00Z')).toEqual(['2026-12-08T10:00:00Z', '2026-12-09T10:00:00Z', '2026-12-10T10:00:00Z']);
  });

  it('WEEKLY with BYDAY and INTERVAL (weeks start on Monday by default)', () => {
    // 2026-12-01 is a Tuesday
    expect(x('FREQ=WEEKLY;BYDAY=TU,TH', '2026-12-01T00:00:00Z', '2026-12-15T00:00:00Z')).toEqual(['2026-12-01T10:00:00Z', '2026-12-03T10:00:00Z', '2026-12-08T10:00:00Z', '2026-12-10T10:00:00Z']);
    expect(x('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,FR', '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z')).toEqual(['2026-12-01T10:00:00Z', '2026-12-04T10:00:00Z', '2026-12-15T10:00:00Z', '2026-12-18T10:00:00Z', '2026-12-29T10:00:00Z']);
  });

  it('MONTHLY by day of month, negative day, ordinal weekday and last weekday', () => {
    expect(x('FREQ=MONTHLY;BYMONTHDAY=15', '2026-12-01T00:00:00Z', '2027-03-01T00:00:00Z', [], ['DTSTART:20261215T100000Z', 'DTEND:20261215T110000Z'])).toEqual(['2026-12-15T10:00:00Z', '2027-01-15T10:00:00Z', '2027-02-15T10:00:00Z']);
    expect(x('FREQ=MONTHLY;BYMONTHDAY=-1', '2026-12-01T00:00:00Z', '2027-03-01T00:00:00Z', [], ['DTSTART:20261231T100000Z', 'DTEND:20261231T110000Z'])).toEqual(['2026-12-31T10:00:00Z', '2027-01-31T10:00:00Z', '2027-02-28T10:00:00Z']);
    // first Monday of the month, then the last Friday
    expect(x('FREQ=MONTHLY;BYDAY=1MO', '2026-12-01T00:00:00Z', '2027-03-01T00:00:00Z', [], ['DTSTART:20261207T100000Z', 'DTEND:20261207T110000Z'])).toEqual(['2026-12-07T10:00:00Z', '2027-01-04T10:00:00Z', '2027-02-01T10:00:00Z']);
    expect(x('FREQ=MONTHLY;BYDAY=-1FR', '2026-12-01T00:00:00Z', '2027-03-01T00:00:00Z', [], ['DTSTART:20261225T100000Z', 'DTEND:20261225T110000Z'])).toEqual(['2026-12-25T10:00:00Z', '2027-01-29T10:00:00Z', '2027-02-26T10:00:00Z']);
  });

  it('MONTHLY skips months that do not have the day (the 31st), as RFC 5545 says', () => {
    expect(x('FREQ=MONTHLY;BYMONTHDAY=31', '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z', [], ['DTSTART:20261231T100000Z', 'DTEND:20261231T110000Z'])).toEqual(['2026-12-31T10:00:00Z', '2027-01-31T10:00:00Z', '2027-03-31T10:00:00Z', '2027-05-31T10:00:00Z']);
  });

  it('YEARLY with BYMONTH and BYMONTHDAY, with INTERVAL', () => {
    const head = ['DTSTART;VALUE=DATE:20261105', 'DTEND;VALUE=DATE:20261106'];
    expect(x('FREQ=YEARLY;BYMONTH=11;BYMONTHDAY=5', '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z', [], head)).toEqual(['2026-11-05', '2027-11-05', '2028-11-05', '2029-11-05']);
    expect(x('FREQ=YEARLY;INTERVAL=2', '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z', [], head)).toEqual(['2026-11-05', '2028-11-05']);
  });

  it('YEARLY with an ordinal weekday in a month (fourth Thursday of November)', () => {
    expect(x('FREQ=YEARLY;BYMONTH=11;BYDAY=4TH', '2026-01-01T00:00:00Z', '2028-01-01T00:00:00Z', [], ['DTSTART:20261126T100000Z', 'DTEND:20261126T110000Z'])).toEqual(['2026-11-26T10:00:00Z', '2027-11-25T10:00:00Z']);
  });

  it('EXDATE removes occurrences, in UTC, with a zone, or as a date; RDATE adds some', () => {
    const rule = 'FREQ=DAILY;COUNT=4';
    expect(x(rule, '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', ['EXDATE:20261202T100000Z,20261203T100000Z'])).toEqual(['2026-12-01T10:00:00Z', '2026-12-04T10:00:00Z']);
    const paris = ['DTSTART;TZID=Europe/Paris:20261201T100000', 'DTEND;TZID=Europe/Paris:20261201T110000'];
    expect(x(rule, '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', ['EXDATE;TZID=Europe/Paris:20261202T100000'], paris)).toHaveLength(3);
    expect(x(rule, '2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z', ['RDATE:20261220T100000Z'])).toHaveLength(5);
  });

  it('keeps the local time of day across a daylight saving change', () => {
    const paris = ['DTSTART;TZID=Europe/Paris:20261024T100000', 'DTEND;TZID=Europe/Paris:20261024T110000'];
    expect(x('FREQ=DAILY;COUNT=3', '2026-10-24T00:00:00Z', '2026-11-30T00:00:00Z', [], paris)).toEqual(['2026-10-24T10:00:00+02:00', '2026-10-25T10:00:00+01:00', '2026-10-26T10:00:00+01:00']);
    // the transition itself: 02:30 does not exist on 2027-03-28 in Paris, it is read with the offset in force before the gap
    const gap = x('FREQ=DAILY;COUNT=3', '2027-03-27T00:00:00Z', '2027-04-30T00:00:00Z', [], ['DTSTART;TZID=Europe/Paris:20270327T023000', 'DTEND;TZID=Europe/Paris:20270327T033000']);
    expect(gap).toHaveLength(3);
    expect(gap[0]).toBe('2027-03-27T02:30:00+01:00');
    expect(gap[2]).toBe('2027-03-29T02:30:00+02:00');
  });

  it('skips ahead quickly for an old event: ten years of dailies is not walked one by one', () => {
    const text = ics(['DTSTART:20160101T100000Z', 'DTEND:20160101T110000Z', 'RRULE:FREQ=DAILY', 'SUMMARY:old']);
    const t0 = performance.now();
    expect(starts(text, '2026-12-17T00:00:00Z', '2026-12-19T00:00:00Z')).toEqual(['2026-12-17T10:00:00Z', '2026-12-18T10:00:00Z']);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it('RECURRENCE-ID overrides move, edit and cancel single occurrences', () => {
    const text = ics(
      [...base, 'RRULE:FREQ=DAILY;COUNT=4'],
      ['RECURRENCE-ID:20261202T100000Z', 'DTSTART:20261202T150000Z', 'DTEND:20261202T160000Z', 'SUMMARY:moved'],
      ['RECURRENCE-ID:20261203T100000Z', 'DTSTART:20261203T100000Z', 'DTEND:20261203T110000Z', 'SUMMARY:cancelled', 'STATUS:CANCELLED'],
    );
    const r = parseEvents(text, ctx, win('2026-12-01T00:00:00Z', '2026-12-31T00:00:00Z'));
    expect(r.map((e) => `${e.start}|${e.title}`)).toEqual(['2026-12-01T10:00:00Z|r', '2026-12-02T15:00:00Z|moved', '2026-12-04T10:00:00Z|r']);
  });

  it('an unsupported rule returns the base event with its rule instead of failing', () => {
    for (const rule of ['FREQ=HOURLY;COUNT=5', 'FREQ=DAILY;BYDAY=MO,TU;BYSETPOS=1', 'FREQ=MONTHLY;BYSETPOS=1', 'FREQ=YEARLY;BYDAY=MO;BYSETPOS=1', 'FREQ=MONTHLY;BYDAY=MO;BYSETPOS=0', 'FREQ=YEARLY;BYWEEKNO=20', 'FREQ=DAILY;BYHOUR=9,17', 'FREQ=DAILY;X-WHATEVER=1', 'NONSENSE']) {
      const r = parseEvents(ics([...base, `RRULE:${rule}`]), ctx, win('2026-12-01T00:00:00Z', '2027-12-01T00:00:00Z'));
      expect(r, rule).toHaveLength(1);
      expect(r[0]).toMatchObject({ start: '2026-12-01T10:00:00Z', recurrence: rule });
    }
  });

  it('a supported rule reports its text in `recurrence` on every occurrence', () => {
    const r = parseEvents(ics([...base, 'RRULE:FREQ=WEEKLY']), ctx, win('2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z'));
    expect(r.length).toBe(3);
    expect(r.every((e) => e.recurrence === 'FREQ=WEEKLY')).toBe(true);
  });
});

describe('BYSETPOS (RFC 5545 3.3.10)', () => {
  const day = (iso: string, extra: string[] = []) => ['DTSTART:' + iso.replace(/-/g, '') + 'T100000Z', 'DTEND:' + iso.replace(/-/g, '') + 'T110000Z', ...extra];
  const dates = (rule: string, from: string, a: string, b: string, extra: string[] = []) =>
    starts(ics([...day(from, extra), `RRULE:${rule}`]), a, b).map((t) => t.slice(0, 10));

  it('the last Friday of the month, over 14 months', () => {
    expect(dates('FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1', '2026-12-25', '2026-12-01T00:00:00Z', '2028-02-01T00:00:00Z')).toEqual(
      ['2026-12-25', '2027-01-29', '2027-02-26', '2027-03-26', '2027-04-30', '2027-05-28', '2027-06-25', '2027-07-30', '2027-08-27', '2027-09-24', '2027-10-29', '2027-11-26', '2027-12-31', '2028-01-28']);
  });

  it('the first and the last working day, alone or as a list (BYSETPOS=1,-1)', () => {
    const work = 'BYDAY=MO,TU,WE,TH,FR';
    expect(dates(`FREQ=MONTHLY;${work};BYSETPOS=1`, '2026-12-01', '2026-12-01T00:00:00Z', '2027-08-01T00:00:00Z')).toEqual(['2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01', '2027-04-01', '2027-05-03', '2027-06-01', '2027-07-01']);
    expect(dates(`FREQ=MONTHLY;${work};BYSETPOS=-1`, '2026-12-31', '2026-12-01T00:00:00Z', '2027-08-01T00:00:00Z')).toEqual(['2026-12-31', '2027-01-29', '2027-02-26', '2027-03-31', '2027-04-30', '2027-05-31', '2027-06-30', '2027-07-30']);
    expect(dates(`FREQ=MONTHLY;${work};BYSETPOS=1,-1`, '2026-12-01', '2026-12-01T00:00:00Z', '2027-03-01T00:00:00Z')).toEqual(['2026-12-01', '2026-12-31', '2027-01-01', '2027-01-29', '2027-02-01', '2027-02-26']);
  });

  it('BYMONTHDAY lists: the last of 5 and 20, the second of the first and the last day', () => {
    expect(dates('FREQ=MONTHLY;BYMONTHDAY=5,20;BYSETPOS=-1', '2026-12-20', '2026-12-01T00:00:00Z', '2027-03-01T00:00:00Z')).toEqual(['2026-12-20', '2027-01-20', '2027-02-20']);
    expect(dates('FREQ=MONTHLY;BYMONTHDAY=1,-1;BYSETPOS=2', '2026-12-31', '2026-12-01T00:00:00Z', '2027-04-01T00:00:00Z')).toEqual(['2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31']);
  });

  it('works with COUNT, UNTIL and EXDATE (EXDATE and the window do not change which occurrence is the last one)', () => {
    const rule = 'FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1';
    expect(dates(`${rule};COUNT=3`, '2026-12-25', '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z')).toEqual(['2026-12-25', '2027-01-29', '2027-02-26']);
    expect(dates(`${rule};UNTIL=20270326T100000Z`, '2026-12-25', '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z')).toEqual(['2026-12-25', '2027-01-29', '2027-02-26', '2027-03-26']);
    expect(dates(`${rule};COUNT=4`, '2026-12-25', '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z', ['EXDATE:20270129T100000Z'])).toEqual(['2026-12-25', '2027-02-26', '2027-03-26']);
    expect(dates(rule, '2026-12-25', '2027-02-01T00:00:00Z', '2027-04-01T00:00:00Z')).toEqual(['2027-02-26', '2027-03-26']);
  });

  it('a window far after DTSTART gives the same dates as walking from the start', () => {
    expect(dates('FREQ=MONTHLY;INTERVAL=2;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1', '2020-01-01', '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z')).toEqual(['2027-01-01', '2027-03-01', '2027-05-03']);
  });

  it('a position beyond the set selects nothing (5th Monday only in months that have five)', () => {
    expect(dates('FREQ=MONTHLY;BYDAY=MO;BYSETPOS=5', '2026-11-30', '2026-11-01T00:00:00Z', '2027-06-01T00:00:00Z')).toEqual(['2026-11-30', '2027-03-29', '2027-05-31']);
    // ical.js 2.2.1 ignores the position when it is outside the set and returns every day of BYMONTHDAY
    expect(dates('FREQ=MONTHLY;BYMONTHDAY=11,15;BYSETPOS=3', '2026-12-11', '2026-12-01T00:00:00Z', '2027-04-01T00:00:00Z')).toEqual(['2026-12-11']);
  });

  it('YEARLY with BYMONTH: the positions apply to the whole year (RFC), not month by month (ical.js)', () => {
    // set = Mondays of October and November; first and last of the YEAR
    expect(dates('FREQ=YEARLY;BYMONTH=10,11;BYDAY=MO;BYSETPOS=1,-1', '2026-10-05', '2026-01-01T00:00:00Z', '2028-12-31T00:00:00Z')).toEqual(['2026-10-05', '2026-11-30', '2027-10-04', '2027-11-29', '2028-10-02', '2028-11-27']);
    // the last Sunday of March every year
    expect(dates('FREQ=YEARLY;BYMONTH=3;BYDAY=SU;BYSETPOS=-1', '2027-03-28', '2027-01-01T00:00:00Z', '2029-01-01T00:00:00Z')).toEqual(['2027-03-28', '2028-03-26']);
  });

  it('WEEKLY: a position within the week, weeks starting on WKST', () => {
    expect(dates('FREQ=WEEKLY;BYDAY=MO,WE,FR;BYSETPOS=-1', '2026-12-04', '2026-12-01T00:00:00Z', '2026-12-25T00:00:00Z')).toEqual(['2026-12-04', '2026-12-11', '2026-12-18']);
    expect(dates('FREQ=WEEKLY;BYDAY=TU,TH;BYSETPOS=1;INTERVAL=2', '2026-12-01', '2026-12-01T00:00:00Z', '2027-01-15T00:00:00Z')).toEqual(['2026-12-01', '2026-12-15', '2026-12-29', '2027-01-12']);
    // with weeks starting on Sunday the set of the week of Sunday 2026-12-06 is SU 06, FR 11 and the first one is Sunday
    expect(dates('FREQ=WEEKLY;WKST=SU;BYDAY=SU,FR;BYSETPOS=1', '2026-12-06', '2026-12-01T00:00:00Z', '2026-12-25T00:00:00Z')).toEqual(['2026-12-06', '2026-12-13', '2026-12-20']);
  });
});

describe('daylight saving time (Europe/Paris)', () => {
  const iso = (ms: string[]) => ms.map((t) => new Date(t).toISOString().replace('.000Z', 'Z'));
  const paris = (start: string, end: string, rule: string, extra: string[] = []) => ics([`DTSTART;TZID=Europe/Paris:${start}`, `DTEND;TZID=Europe/Paris:${end}`, `RRULE:${rule}`, ...extra]);
  const all = (text: string, a: string, b: string) => parseEvents(text, ctx, win(a, b));

  it('a weekly 09:00 meeting keeps its local time: 08:00Z in winter, 07:00Z in summer, across the last Sundays of March and October', () => {
    const r = all(paris('20270322T090000', '20270322T100000', 'FREQ=WEEKLY'), '2027-03-20T00:00:00Z', '2027-11-10T00:00:00Z');
    expect(r.length).toBe(34);
    for (const e of r) {
      const hour = e.start < '2027-03-29' || e.start >= '2027-11-01' ? 8 : 7; // Mondays: 03-22 is winter time, 03-29 to 10-25 summer time, 11-01 winter again
      expect(new Date(e.start).toISOString().slice(11, 16), e.start).toBe(`0${hour}:00`);
      expect(new Date(e.end!).getTime() - new Date(e.start).getTime(), e.start).toBe(3600_000);
    }
    expect(iso(r.map((e) => e.start)).slice(0, 3)).toEqual(['2027-03-22T08:00:00Z', '2027-03-29T07:00:00Z', '2027-04-05T07:00:00Z']);
    expect(iso(r.map((e) => e.start)).slice(-3)).toEqual(['2027-10-25T07:00:00Z', '2027-11-01T08:00:00Z', '2027-11-08T08:00:00Z']);
  });

  it('a local time that does not exist (02:30 on 2027-03-28) is read with the offset after the change, like ical.js', () => {
    // RFC 5545 3.3.5 would read it with the offset before the gap (03:30 CEST = 01:30Z); ical.js, and so this engine, gives 00:30Z
    const r = all(paris('20270327T023000', '20270327T033000', 'FREQ=DAILY;COUNT=3'), '2027-03-26T00:00:00Z', '2027-04-02T00:00:00Z');
    expect(iso(r.map((e) => e.start))).toEqual(['2027-03-27T01:30:00Z', '2027-03-28T00:30:00Z', '2027-03-29T00:30:00Z']);
  });

  it('a local time that exists twice (02:30 on 2027-10-31) is read with the offset after the change (second occurrence), like ical.js', () => {
    // RFC 5545 3.3.5 says the first one (00:30Z)
    const r = all(paris('20271030T023000', '20271030T033000', 'FREQ=DAILY;COUNT=3'), '2027-10-29T00:00:00Z', '2027-11-03T00:00:00Z');
    expect(iso(r.map((e) => e.start))).toEqual(['2027-10-30T00:30:00Z', '2027-10-31T01:30:00Z', '2027-11-01T01:30:00Z']);
  });

  it('an UNTIL in UTC is compared with the real instant of each occurrence', () => {
    const rule = (until: string) => paris('20270327T023000', '20270327T033000', `FREQ=DAILY;UNTIL=${until}`);
    const w = ['2027-03-26T00:00:00Z', '2027-04-05T00:00:00Z'] as const;
    expect(iso(all(rule('20270328T003000Z'), ...w).map((e) => e.start))).toEqual(['2027-03-27T01:30:00Z', '2027-03-28T00:30:00Z']);
    expect(iso(all(rule('20270328T002959Z'), ...w).map((e) => e.start))).toEqual(['2027-03-27T01:30:00Z']);
  });

  it('the end is the start plus the duration of the master, in local time', () => {
    // 01:30 to 03:30 on 2027-03-27 lasts 2 h; on the day of the change the 2 h are added to the local 01:30 start
    const r = all(paris('20270327T013000', '20270327T033000', 'FREQ=DAILY;COUNT=2'), '2027-03-26T00:00:00Z', '2027-04-05T00:00:00Z');
    expect(iso(r.map((e) => e.start))).toEqual(['2027-03-27T00:30:00Z', '2027-03-28T00:30:00Z']);
    expect(iso(r.map((e) => e.end!))).toEqual(['2027-03-27T02:30:00Z', '2027-03-28T01:30:00Z']);
  });
});
