/* Differential fuzz of the RRULE engine (src/ical/*) against ical.js used as an ORACLE.
 *
 * ical.js is not a dependency of this package. Install it outside the repository and point ICAL_REF at the package:
 *   mkdir -p /tmp/icalref && cd /tmp/icalref && npm init -y && npm i ical.js@2.2.1
 *   ICAL_REF=/tmp/icalref/node_modules/ical.js npx tsx test/bench/fuzz-rrule.ts [--seeds=1,2,3,4,5,6] [--n=500] [--verbose]
 *
 * Every generated event is parsed by both engines and compared occurrence by occurrence (start and end as UTC instants)
 * in a wide window and in a random narrow window (the narrow one exercises the "jump straight to the window" logic).
 * Zones: UTC, Europe/Paris, America/New_York, Asia/Kolkata (half hours), Australia/Lord_Howe (30 minute DST) when Intl
 * knows them. DTSTART forms: TZID, UTC, floating, VALUE=DATE. Start times are biased towards the daylight saving
 * changes (nonexistent 02:30 on the day clocks go forward, ambiguous 02:30 on the day they go back). */

import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { parseEvents } from '../../src/ics.js';
import { DAY, isKnownZone, msToWall, p2, zoneOffsetMs, zoneResolver, zoneWallToInstant } from '../../src/ical/core.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface FuzzOptions { icalRef: string; seeds: number[]; perSeed: number; verbose?: boolean; maxReported?: number }
export interface FuzzReport { events: number; occurrences: number; windows: number; mismatches: number; oracleErrors: number; ourErrors: number; realigned: number; empty: number; referenceEvents: number; setposEvents: number; setposOracle: number; failures: string[] }

type Rng = () => number;
function mulberry32(a: number): Rng {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = <T>(r: Rng, a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
const int = (r: Rng, a: number, b: number): number => a + Math.floor(r() * (b - a + 1));
const chance = (r: Rng, p: number): boolean => r() < p;
const subset = <T>(r: Rng, a: readonly T[], min: number, max: number): T[] => {
  const pool = [...a], out: T[] = [];
  const k = Math.min(int(r, min, max), pool.length);
  while (out.length < k) out.push(pool.splice(Math.floor(r() * pool.length), 1)[0]!);
  return out;
};

const ZONES = ['Europe/Paris', 'America/New_York', 'Asia/Kolkata', 'Australia/Lord_Howe', 'UTC'].filter(isKnownZone);
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const basic = (ms: number): string => { const w = msToWall(ms); return `${String(w.y).padStart(4, '0')}${p2(w.mo)}${p2(w.d)}T${p2(w.h)}${p2(w.mi)}${p2(w.s)}`; };
const basicDate = (ms: number): string => basic(ms).slice(0, 8);

interface Transition { at: number; from: number; to: number }
const transitionCache = new Map<string, Transition[]>();
/** Offset changes of a zone between 2008 and 2034, scanned with Intl (6 hour steps, then bisection). */
function transitionsOf(tz: string): Transition[] {
  let list = transitionCache.get(tz);
  if (list) return list;
  list = [];
  const step = 6 * 3600_000, stop = Date.UTC(2034, 0, 1);
  let t = Date.UTC(2008, 0, 1), prev = zoneOffsetMs(t, tz);
  while (t < stop) {
    const nt = t + step, off = zoneOffsetMs(nt, tz);
    if (off !== prev) {
      let lo = t, hi = nt;
      while (hi - lo > 1000) { const mid = Math.floor((lo + hi) / 2000) * 1000; if (zoneOffsetMs(mid, tz) === prev) lo = mid; else hi = mid; }
      list.push({ at: hi, from: prev, to: off });
      prev = off;
    }
    t = nt;
  }
  transitionCache.set(tz, list);
  return list;
}

const fmtOff = (ms: number): string => { const a = Math.abs(ms) / 60000; return `${ms < 0 ? '-' : '+'}${p2(Math.floor(a / 60))}${p2(a % 60)}`; };
/** A VTIMEZONE with one observance per transition (no RRULE): exact, and independent of how ical.js reads recurring observances. */
function vtimezoneFor(tz: string): string {
  const tr = transitionsOf(tz);
  const first = zoneOffsetMs(Date.UTC(2008, 0, 1), tz);
  const L = ['BEGIN:VCALENDAR', 'BEGIN:VTIMEZONE', `TZID:${tz}`, 'BEGIN:STANDARD', 'DTSTART:19000101T000000', `TZOFFSETFROM:${fmtOff(first)}`, `TZOFFSETTO:${fmtOff(tr[0]?.from ?? first)}`, 'END:STANDARD'];
  for (const x of tr) L.push(x.to > x.from ? 'BEGIN:DAYLIGHT' : 'BEGIN:STANDARD', `DTSTART:${basic(x.at + x.from)}`, `TZOFFSETFROM:${fmtOff(x.from)}`, `TZOFFSETTO:${fmtOff(x.to)}`, x.to > x.from ? 'END:DAYLIGHT' : 'END:STANDARD');
  L.push('END:VTIMEZONE', 'END:VCALENDAR', '');
  return L.join('\r\n');
}

type Kind = 'tz' | 'utc' | 'float' | 'date';
interface R {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'; interval: number; bymonth: number[]; bymonthday: number[];
  byday: { n: number; wd: number }[]; bysetpos: number[]; wkst: number; count?: number;
}
interface Spec {
  kind: Kind; tz: string; startMs: number; /** wall ms of DTSTART */
  durMin: number; endKind: 'same' | 'utc' | 'kolkata'; r: R;
  /** UNTIL: the string, and its value (instant for TZID/UTC, wall for floating and DATE). */
  until?: string; untilMs?: number; exdates: string[]; exMs: number[];
  /** True when ical.js is known to be wrong for this rule (see needsReference): the brute-force reference decides. */
  naive: boolean;
}

const ruleString = (r: R, until?: string): string => {
  const p = [`FREQ=${r.freq}`];
  if (r.interval !== 1) p.push(`INTERVAL=${r.interval}`);
  if (r.count !== undefined) p.push(`COUNT=${r.count}`);
  if (r.wkst !== 1) p.push(`WKST=${WD[r.wkst]}`);
  if (r.bymonth.length) p.push(`BYMONTH=${r.bymonth.join(',')}`);
  if (r.bymonthday.length) p.push(`BYMONTHDAY=${r.bymonthday.join(',')}`);
  if (r.byday.length) p.push(`BYDAY=${r.byday.map((b) => (b.n ? String(b.n) : '') + WD[b.wd]).join(',')}`);
  if (r.bysetpos.length) p.push(`BYSETPOS=${r.bysetpos.join(',')}`);
  if (until) p.push(`UNTIL=${until}`);
  return p.join(';');
};

/* Where ical.js 2.2.1 disagrees with RFC 5545 (each one was reproduced with the oracle on its own, see test/ical-rrule.test.ts
 * for the RFC-derived expectations). For these rules the brute-force reference below is the judge instead of ical.js:
 *  1. BYSETPOS is ignored with FREQ=WEEKLY, and with BYMONTHDAY (FREQ=MONTHLY;BYMONTHDAY=11,15;BYSETPOS=-1 returns both days).
 *  2. BYSETPOS outside the set (3rd of 2 days) returns occurrences although RFC 3.3.10 says such a position selects nothing.
 *  3. YEARLY with several BYMONTH and BYSETPOS applies the positions month by month; RFC 3.3.10: the set is the whole year
 *     ("in a YEARLY rule, the interval is one year").
 *  4. FREQ=MONTHLY with BYMONTH: INTERVAL=n>1 visits months that are not a multiple of n from DTSTART (BYMONTH only limits),
 *     and with BYDAY or BYMONTHDAY some days are returned twice (MONTHLY;COUNT=15;BYMONTH=2,4,7;BYDAY=SA,TU,TH).
 *  5. FREQ=DAILY with a negative BYMONTHDAY throws (RangeError, invalid array length) or loops.
 *  6. FREQ=YEARLY with a negative BYMONTHDAY: with several BYMONTH it keeps the length of the first month (-5 gives the 26th of
 *     May, which has 31 days; the 27th is right); with INTERVAL>1 the first year is skipped.
 *  7. YEARLY with a BYMONTHDAY the month does not have (31 in September, 30 in February) overflows into the next month (2027-10-01).
 *  8. FREQ=MONTHLY with BYMONTHDAY and BYDAY together (RFC: both must match) drops or invents days when the list has a day
 *     the month lacks or a negative value (MONTHLY;BYMONTHDAY=31,1;BYDAY=MO misses 2025-09-01, DTSTART).
 *  9. An EXDATE that matches no occurrence can make ical.js ignore the EXDATEs that follow it (MONTHLY rules, e.g.
 *     FREQ=MONTHLY;COUNT=5 with EXDATE:20270205,20270303 keeps 2027-03-03).
 * DTSTART that does not match its rule is RFC-undefined (3.8.5.3); ical.js drops it in some cases and keeps it in others, so
 * the fuzz moves DTSTART onto the first date the rule produces (counted in the report). */
function needsReference(r: R, stray: boolean): boolean {
  if (stray) return true;
  if (r.freq === 'YEARLY' && r.bymonthday.some((n) => n > 28)) return true;
  if (r.bysetpos.length > 0) {
    if (r.freq === 'WEEKLY' || r.bymonthday.length > 0 || r.byday.some((b) => b.n !== 0)) return true;
    if (r.freq === 'YEARLY' && r.bymonth.length > 1) return true;
    const min = 4 * new Set(r.byday.map((b) => b.wd)).size * (r.freq === 'YEARLY' ? r.bymonth.length : 1);
    if (r.bysetpos.some((p) => Math.abs(p) > min)) return true;
  }
  if (r.freq === 'MONTHLY' && r.bymonth.length > 0) return true;
  if (r.freq === 'MONTHLY' && r.bymonthday.length > 0 && r.byday.length > 0) return true;
  if (r.freq === 'DAILY' && r.bymonthday.some((n) => n < 0)) return true;
  if (r.freq === 'YEARLY' && (r.bymonth.length > 1 || r.interval > 1) && r.bymonthday.some((n) => n < 0)) return true;
  return false;
}

function genR(r: Rng, startMs: number): R {
  const sw = msToWall(startMs);
  const freq = pick(r, ['DAILY', 'WEEKLY', 'WEEKLY', 'MONTHLY', 'MONTHLY', 'MONTHLY', 'YEARLY', 'YEARLY'] as const);
  const R: R = { freq, interval: chance(r, 0.35) ? pick(r, [2, 2, 3, 4, 5]) : 1, bymonth: [], bymonthday: [], byday: [], bysetpos: [], wkst: 1 };
  if (chance(r, 0.35)) R.count = int(r, 1, 30);
  const days = (n: number, ord: boolean): { n: number; wd: number }[] => subset(r, [0, 1, 2, 3, 4, 5, 6], 1, n).map((wd) => ({ n: ord && chance(r, 0.7) ? pick(r, [1, 2, 3, 4, -1, -2]) : 0, wd }));
  const work = (): { n: number; wd: number }[] => [1, 2, 3, 4, 5].map((wd) => ({ n: 0, wd }));
  const setpos = (): number[] => (chance(r, 0.25) ? subset(r, [1, 2, 3, -1, -2], 2, 3) : [pick(r, [1, 1, 2, 3, -1, -1, -2])]);
  const months = (max: number): number[] => subset(r, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 1, max).sort((a, b) => a - b);
  const mdays = (): number[] => subset(r, [1, 5, 10, 15, 28, 29, 30, 31, -1, -2, -5, sw.d], 1, 3);
  if (freq === 'DAILY') {
    if (chance(r, 0.3)) R.bymonth = months(3);
    if (chance(r, 0.15)) R.bymonthday = mdays();
    if (chance(r, 0.3)) R.byday = days(4, false);
  } else if (freq === 'WEEKLY') {
    if (chance(r, 0.75)) R.byday = chance(r, 0.2) ? work() : days(4, false);
    if (chance(r, 0.25)) R.wkst = pick(r, [1, 0, 6, 3]);
    if (chance(r, 0.1)) R.bymonth = months(3);
    if (chance(r, 0.15) && R.byday.length > 0 && R.bymonth.length === 0) R.bysetpos = setpos();
  } else if (freq === 'MONTHLY') {
    const m = r();
    if (m < 0.1) { /* the day of DTSTART */ }
    else if (m < 0.25) R.bymonthday = mdays();
    else if (m < 0.42) R.byday = days(3, true);
    else if (m < 0.52) R.byday = days(3, false);
    else if (m < 0.78) { R.byday = chance(r, 0.5) ? work() : days(4, false); R.bysetpos = setpos(); }
    else if (m < 0.88) { R.bymonthday = mdays(); R.bysetpos = setpos(); }
    else { R.byday = days(2, false); R.bymonthday = mdays(); }
    if (chance(r, 0.2)) R.bymonth = months(3);
  } else {
    const m = r();
    if (m < 0.2) { /* the date of DTSTART */ }
    else if (m < 0.35) { R.bymonth = [sw.mo]; R.bymonthday = mdays(); }
    else if (m < 0.5) { R.bymonth = [pick(r, [1, 3, 10, 11])]; R.byday = days(2, true); }
    else if (m < 0.75) { R.bymonth = chance(r, 0.6) ? [pick(r, [3, 10, 11, sw.mo])] : months(3); R.byday = chance(r, 0.5) ? work() : days(3, false); R.bysetpos = setpos(); }
    else { R.bymonth = months(3); R.bymonthday = mdays(); }
  }
  return R;
}

/* Brute-force RFC 5545 reference: walks every day from the year before DTSTART, no jumping, no cleverness. Returns wall-clock
 * starts (ms) ascending, before COUNT/UNTIL/EXDATE. */
function referenceWalls(R: R, startMs: number, horizon: number, keepStart: boolean): number[] {
  const startDay = Math.floor(startMs / DAY) * DAY, tod = startMs - startDay;
  const sd = new Date(startDay), sy = sd.getUTCFullYear(), sm = sd.getUTCMonth() + 1, sdom = sd.getUTCDate(), swd = sd.getUTCDay();
  const weekStart = (day: number): number => day - ((new Date(day).getUTCDay() - R.wkst + 7) % 7) * DAY;
  const period = (day: number): number => {
    const d = new Date(day);
    if (R.freq === 'DAILY') return Math.round((day - startDay) / DAY);
    if (R.freq === 'WEEKLY') return Math.round((weekStart(day) - weekStart(startDay)) / (7 * DAY));
    if (R.freq === 'MONTHLY') return (d.getUTCFullYear() - sy) * 12 + d.getUTCMonth() + 1 - sm;
    return d.getUTCFullYear() - sy;
  };
  const matches = (day: number): boolean => {
    const d = new Date(day), y = d.getUTCFullYear(), mo = d.getUTCMonth() + 1, dom = d.getUTCDate(), wd = d.getUTCDay();
    const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    if (R.bymonth.length > 0 && !R.bymonth.includes(mo)) return false;
    if (R.bymonthday.length > 0 && !R.bymonthday.some((n) => (n > 0 ? n : dim + 1 + n) === dom)) return false;
    if (R.byday.length > 0 && !R.byday.some((b) => b.wd === wd && (b.n === 0 || (b.n > 0 ? Math.ceil(dom / 7) === b.n : Math.ceil((dim - dom + 1) / 7) === -b.n)))) return false;
    if (R.byday.length === 0 && R.bymonthday.length === 0) {
      if (R.freq === 'WEEKLY') return wd === swd;
      if (R.freq === 'MONTHLY') return dom === sdom;
      if (R.freq === 'YEARLY') return dom === sdom && (R.bymonth.length > 0 || mo === sm);
    }
    return true;
  };
  const sets = new Map<number, number[]>();
  for (let day = startDay - 400 * DAY; day <= horizon; day += DAY) {
    const p = period(day);
    if (p < 0 || p % R.interval !== 0 || !matches(day)) continue;
    (sets.get(p) ?? sets.set(p, []).get(p)!).push(day);
  }
  const out = new Set<number>();
  for (const [p, list] of sets) {
    let sel = list;
    if (R.bysetpos.length > 0) sel = list.filter((_, i) => R.bysetpos.some((q) => (q > 0 ? q - 1 : list.length + q) === i));
    for (const day of sel) out.add(day + tod);
    void p;
  }
  if (keepStart) out.add(startMs);
  return [...out].filter((w) => w >= startMs).sort((a, b) => a - b);
}

function genSpec(r: Rng): Spec {
  const kind = pick(r, ['tz', 'tz', 'tz', 'tz', 'utc', 'float', 'date', 'date'] as Kind[]);
  const tz = pick(r, ZONES);
  let day: number;
  const trs = transitionsOf(tz).filter((t) => t.at > Date.UTC(2024, 6, 1) && t.at < Date.UTC(2028, 6, 1));
  let hh = int(r, 0, 23), mm = pick(r, [0, 0, 30, 15, 45]);
  if (kind === 'tz' && trs.length > 0 && chance(r, 0.6)) {
    const t = pick(r, trs);
    const local = msToWall(t.at + t.from); // wall reading of the change, before it
    day = Date.UTC(local.y, local.mo - 1, local.d) + pick(r, [0, 0, 0, -1, 1, -7, -21, -60, 7]) * DAY;
    hh = pick(r, [0, 1, 2, 2, 2, 2, 3, 3, 23, local.h, local.h - 1].map((h) => Math.max(0, Math.min(23, h))));
    mm = pick(r, [0, 30, 30, 15, 45, local.mi]);
  } else {
    day = Date.UTC(2025, 0, 1) + int(r, chance(r, 0.1) ? -2500 : 0, 1090) * DAY;
    if (chance(r, 0.04)) day = Date.UTC(2028, 1, 29);
  }
  const startMs = day + (kind === 'date' ? 0 : (hh * 60 + mm) * 60_000);
  const durMin = kind === 'date' ? pick(r, [1, 2, 3]) * 1440 : pick(r, [30, 60, 60, 90, 120, 180, 600, 1440, 1500, 2880]);
  const endKind = kind === 'tz' ? pick(r, ['same', 'same', 'same', 'same', 'same', 'same', 'utc', 'kolkata'] as const) : 'same';
  const R = genR(r, startMs);
  return { kind, tz, startMs, durMin, endKind, r: R, exdates: [], exMs: [], naive: needsReference(R, false) };
}

const fmtVal = (s: Spec, ms: number): string => (s.kind === 'date' ? basicDate(ms) : basic(ms) + (s.kind === 'utc' ? 'Z' : ''));

function icsOf(s: Spec): string {
  const L: string[] = [];
  let endLine: string;
  if (s.kind === 'date') {
    L.push(`DTSTART;VALUE=DATE:${basicDate(s.startMs)}`);
    endLine = `DTEND;VALUE=DATE:${basicDate(s.startMs + s.durMin * 60_000)}`;
  } else if (s.kind === 'tz') {
    L.push(`DTSTART;TZID=${s.tz}:${basic(s.startMs)}`);
    if (s.endKind === 'same') endLine = `DTEND;TZID=${s.tz}:${basic(s.startMs + s.durMin * 60_000)}`;
    else {
      const endInstant = zoneWallToInstant(s.startMs, s.tz) + s.durMin * 60_000;
      endLine = s.endKind === 'utc' ? `DTEND:${basic(endInstant)}Z` : `DTEND;TZID=Asia/Kolkata:${basic(endInstant + zoneOffsetMs(endInstant, 'Asia/Kolkata'))}`;
    }
  } else {
    L.push(`DTSTART:${fmtVal(s, s.startMs)}`);
    endLine = `DTEND:${fmtVal(s, s.startMs + s.durMin * 60_000)}`;
  }
  L.push(endLine, `RRULE:${ruleString(s.r, s.until)}`);
  if (s.exdates.length > 0) L.push(s.kind === 'date' ? `EXDATE;VALUE=DATE:${s.exdates.join(',')}` : s.kind === 'tz' ? `EXDATE;TZID=${s.tz}:${s.exdates.join(',')}` : `EXDATE:${s.exdates.join(',')}`);
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//fuzz//EN', 'BEGIN:VEVENT', 'UID:fuzz', 'DTSTAMP:20260101T000000Z', ...L, 'SUMMARY:f', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
}

interface Occ { start: number; end: number; wall: string; utc: string }

/** Occurrences by the oracle that overlap [wS, wE) (same predicate as parseEvents), at most `max` iterations. */
function oracleOccurrences(ICAL: any, text: string, wS: number, wE: number, max = 20000): Occ[] {
  const comp = new ICAL.Component(ICAL.parse(text));
  const ev = new ICAL.Event(comp.getFirstSubcomponent('vevent'));
  const isDate = ev.startDate.isDate;
  const it = ev.iterator();
  const out: Occ[] = [];
  for (let i = 0, t = it.next(); t && i < max; t = it.next(), i++) {
    const s = t.toUnixTime() * 1000;
    if (s >= wE) break;
    const d = ev.getOccurrenceDetails(t);
    let e = d.endDate.toUnixTime() * 1000;
    if (isDate) e = Math.max(e - DAY, s);
    const overlaps = isDate ? (s < wE && (e + DAY > wS || (e === s && s >= wS))) : s < wE && (e > wS || (e === s && s >= wS));
    if (overlaps) out.push({ start: s, end: e, wall: t.toICALString(), utc: basic(s) + 'Z' });
  }
  return out;
}

const ctx = { calendarId: 'c', objectUrl: 'https://example.invalid/c/e.ics' };
function ourOccurrences(text: string, wS: number, wE: number): Occ[] {
  return parseEvents(text, ctx, { start: new Date(wS), end: new Date(wE) }, 1_000_000).map((e) => ({
    start: e.allDay ? Date.parse(e.start + 'T00:00:00Z') : Date.parse(e.start),
    end: e.end === undefined ? NaN : e.allDay ? Date.parse(e.end + 'T00:00:00Z') : Date.parse(e.end),
    wall: e.start, utc: '',
  }));
}

const iso = (ms: number): string => (Number.isNaN(ms) ? 'NaN' : new Date(ms).toISOString().slice(0, 19) + 'Z');

const NO_COMPONENTS = { name: 'VCALENDAR', props: [], comps: [] };

export async function runFuzz(o: FuzzOptions): Promise<FuzzReport> {
  const ICAL: any = (await import(pathToFileURL(join(o.icalRef, 'dist', 'ical.js')).href)).default;
  for (const tz of ZONES) {
    if (tz === 'UTC') continue;
    ICAL.TimezoneService.register(new ICAL.Component(ICAL.parse(vtimezoneFor(tz))).getFirstSubcomponent('vtimezone'));
  }
  const zoneOf = zoneResolver(NO_COMPONENTS);
  const rep: FuzzReport = { events: 0, occurrences: 0, windows: 0, mismatches: 0, oracleErrors: 0, ourErrors: 0, realigned: 0, empty: 0, referenceEvents: 0, setposEvents: 0, setposOracle: 0, failures: [] };
  const W0 = Date.UTC(2025, 0, 1), W1 = Date.UTC(2029, 0, 1);
  const instantOfWall = (s: Spec, w: number): number => (s.kind === 'tz' ? (zoneOf(s.tz)?.toInstant(w) ?? w) : w);
  const fail = (msg: string): void => { rep.mismatches++; if (rep.failures.length < (o.maxReported ?? 12)) rep.failures.push(msg); };

  for (const seed of o.seeds) {
    const r = mulberry32(seed);
    for (let n = 0; n < o.perSeed; n++) {
      const s = genSpec(r);
      // RFC 5545 3.8.5.3: the set generated by a DTSTART that does not match its rule is undefined (ical.js drops DTSTART in
      // some cases and keeps it in others). The fuzz moves DTSTART onto the first date the rule really produces.
      const firstWall = referenceWalls(s.r, s.startMs, W1, false)[0];
      if (firstWall === undefined) { rep.empty++; continue; }
      if (firstWall !== s.startMs) { s.startMs = firstWall; rep.realigned++; }
      // second phase: UNTIL and EXDATEs are chosen among occurrences of the rule (boundaries included)
      const cand = referenceWalls(s.r, s.startMs, W1, true).slice(0, 40);
      if (cand.length > 1) {
        if (s.r.count === undefined && chance(r, 0.4)) {
          const k = pick(r, cand);
          const shift = s.kind === 'date' ? pick(r, [0, 0, 86400]) : pick(r, [0, 0, 0, 0, -1800, 1800, -3600, 3600, 86400]);
          const at = instantOfWall(s, k) + shift * 1000;
          s.untilMs = at;
          s.until = s.kind === 'date' ? basicDate(at) : basic(at) + (s.kind === 'float' ? '' : 'Z');
        }
        if (chance(r, 0.5)) {
          const picks = subset(r, cand, 1, 3);
          s.exdates = picks.map((k) => (s.kind === 'date' ? basicDate(k) : basic(k) + (s.kind === 'utc' ? 'Z' : '')));
          s.exMs = [...picks];
          if (chance(r, 0.2)) { s.exdates.push(fmtVal(s, s.startMs + 3 * DAY)); s.exMs.push(s.startMs + 3 * DAY); s.naive = true; } // matches no occurrence: ical.js bug 9
        }
      }
      const text = icsOf(s);
      rep.events++;
      if (s.naive) rep.referenceEvents++;
      if (s.r.bysetpos.length > 0) { rep.setposEvents++; if (!s.naive) rep.setposOracle++; }
      const sub0 = W0 + int(r, 0, 900) * DAY, sub1 = sub0 + int(r, 1, 150) * DAY;
      const reference = s.naive ? referenceStarts(s, instantOfWall) : undefined;
      for (const [wS, wE] of [[W0, W1], [sub0, sub1]] as const) {
        let want: Occ[];
        if (reference) want = reference.filter((t) => t >= wS && t < wE).map((t) => ({ start: t, end: NaN, wall: '', utc: '' }));
        else {
          try { want = oracleOccurrences(ICAL, text, wS, wE); } catch (e) { rep.oracleErrors++; if (o.verbose) console.log('oracle error', (e as Error).message, '\n' + text); continue; }
        }
        let got: Occ[];
        try { got = ourOccurrences(text, wS, wE); } catch (e) { rep.ourErrors++; fail(`seed ${seed} #${n}: we threw ${(e as Error).message}\n${text}`); continue; }
        if (reference) got = got.filter((x) => x.start >= wS).map((x) => ({ ...x, end: NaN }));
        rep.windows++;
        rep.occurrences += want.length;
        const key = (x: Occ): string => `${x.start}|${x.end}`;
        const a = want.map(key), b = got.map(key);
        if (a.length !== b.length || a.some((v, i) => v !== b[i])) {
          const tally = (xs: Occ[]): Map<string, number> => { const m = new Map<string, number>(); for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1); return m; };
          const ta = tally(want), tb = tally(got);
          const diff = (xs: Occ[], other: Map<string, number>): string[] => {
            const seen = new Map<string, number>(), res: string[] = [];
            for (const x of xs) { const c = (seen.get(key(x)) ?? 0) + 1; seen.set(key(x), c); if (c > (other.get(key(x)) ?? 0)) res.push(`${iso(x.start)}..${iso(x.end)}${c > 1 ? ' (duplicate)' : ''}`); }
            return res.slice(0, 4);
          };
          fail(`seed ${seed} #${n} [${s.naive ? 'reference' : 'ical.js'}] window ${iso(wS)}..${iso(wE)}: expected ${want.length} / ours ${got.length}\n  only expected: ${diff(want, tb).join(' ; ')}\n  only ours:     ${diff(got, ta).join(' ; ')}\n${text.split('\r\n').filter((l) => /^(DTSTART|DTEND|RRULE|EXDATE)/.test(l)).join('\n')}`);
        }
      }
    }
  }
  return rep;
}

/** Starts (instants) of an event according to the brute-force reference: COUNT, UNTIL and EXDATE applied. */
function referenceStarts(s: Spec, instantOfWall: (s: Spec, w: number) => number): number[] {
  let walls = referenceWalls(s.r, s.startMs, Date.UTC(2029, 6, 1), true);
  if (s.untilMs !== undefined) walls = walls.filter((w) => (s.kind === 'date' ? w <= s.untilMs! : instantOfWall(s, w) <= s.untilMs!));
  if (s.r.count !== undefined) walls = walls.slice(0, s.r.count);
  const ex = new Set(s.exMs.map((w) => instantOfWall(s, w)));
  return walls.map((w) => instantOfWall(s, w)).filter((t) => !ex.has(t));
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const ref = process.env['ICAL_REF'];
  if (!ref) { console.error('Set ICAL_REF to the directory of an installed ical.js package (the oracle).'); process.exit(2); }
  const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const seeds = (arg('seeds') ?? '1,2,3,4,5,6').split(',').map(Number);
  const perSeed = Number(arg('n') ?? 500);
  const t0 = Date.now();
  const rep = await runFuzz({ icalRef: ref, seeds, perSeed, verbose: process.argv.includes('--verbose'), maxReported: Number(arg('show') ?? 12) });
  for (const f of rep.failures) console.log(f + '\n');
  console.log(`BYSETPOS: ${rep.setposEvents} events, ${rep.setposOracle} of them judged by ical.js`);
  console.log(`zones: ${ZONES.join(', ')}`);
  console.log(`seeds ${seeds.join(',')}: ${rep.events} events, ${rep.windows} windows (${rep.referenceEvents} events judged by the RFC reference because ical.js is wrong for them), ${rep.occurrences} occurrences compared, ${rep.mismatches} mismatching windows, ${rep.oracleErrors} oracle errors, ${rep.realigned} DTSTART moved onto the rule, ${rep.empty} rules without occurrence skipped, ${rep.ourErrors} errors on our side (${Date.now() - t0} ms)`);
  process.exit(rep.mismatches === 0 ? 0 : 1);
}
