/* Recurrence expansion for the RRULEs calendars actually contain, computed with plain date arithmetic.
 *
 * Supported: FREQ=DAILY|WEEKLY|MONTHLY|YEARLY with INTERVAL, COUNT, UNTIL, WKST, BYMONTH, BYMONTHDAY (negative
 * values count from the end of the month), BYDAY (weekday names; with a number, "the 2nd Tuesday" or "the last
 * Friday", in MONTHLY rules and in YEARLY rules that also have BYMONTH), and BYSETPOS (RFC 5545 3.3.10) with
 * WEEKLY, MONTHLY and YEARLY rules that also have BYDAY and/or BYMONTHDAY (YEARLY: with BYMONTH): "the last Friday of
 * the month" is FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1, "the first working day" is BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1. Positions are
 * positive or negative, a list is allowed (BYSETPOS=1,-1), a position outside the set selects nothing. The set is the
 * one of a whole period of the rule (week, month, year), after BYMONTH, BYMONTHDAY and BYDAY have been applied and before
 * COUNT, UNTIL and EXDATE.
 * Not supported (parseRRule returns undefined and the caller reports the base event instead of failing):
 * SECONDLY, MINUTELY, HOURLY, BYWEEKNO, BYYEARDAY, BYHOUR, BYMINUTE, BYSECOND, a YEARLY BYDAY without BYMONTH (day of
 * the year ordinals), and BYSETPOS with DAILY, with a YEARLY rule without BYMONTH, or without BYDAY/BYMONTHDAY.
 * Known differences with ical.js 2.2.1, which RFC 5545 does not support (the fuzz in test/bench/fuzz-rrule.ts lists them and
 * judges those rules against a brute-force reference instead): ical.js ignores BYSETPOS in WEEKLY rules and with BYMONTHDAY,
 * applies it month by month in a YEARLY rule with several BYMONTH, and has several bugs with BYMONTH in MONTHLY rules.
 * Wall-clock to instant conversion is not done here (see core.ts for the rule used around daylight saving changes).
 *
 * Everything works on "wall time": a Date.UTC-style millisecond count of the local reading. The caller converts each
 * occurrence to an instant with the zone of DTSTART, so a 09:00 Paris event stays at 09:00 across daylight saving.
 * Without COUNT the expansion jumps straight to the window instead of walking every occurrence since DTSTART. */

import { DAY } from './core.js';

export type Freq = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
export interface ByDay { /** 0 when the weekday has no ordinal. */ n: number; /** 0 = Sunday. */ wd: number }
export interface Rule {
  freq: Freq;
  interval: number;
  count?: number;
  /** Wall-clock ms; inclusive. */
  untilWall?: number;
  /** For an UNTIL given as a date: compare by day. */
  untilIsDate?: boolean;
  /** UNTIL as an absolute instant (a UTC UNTIL on a DTSTART with a time zone): occurrences are then compared as instants. */
  untilInstant?: number;
  wkst: number;
  byday: ByDay[];
  bymonthday: number[];
  bymonth: number[];
  /** BYSETPOS: 1-based positions in the period's sorted occurrence set; negative values count from the end. */
  bysetpos: number[];
}

const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const SUPPORTED = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'WKST', 'BYMONTH', 'BYMONTHDAY', 'BYDAY', 'BYSETPOS']);

const ints = (s: string): number[] | undefined => {
  const out = s.split(',').map((x) => Number(x.trim()));
  return out.every((n) => Number.isInteger(n)) ? out : undefined;
};

/** Parses the value of an RRULE. `untilToWall` converts the UNTIL value (ISO basic form) to wall-clock ms. */
export function parseRRule(value: string, untilToWall: (v: string) => { wall: number; isDate: boolean; instant?: number } | undefined): Rule | undefined {
  const parts: Record<string, string> = {};
  for (const seg of value.split(';')) {
    const eq = seg.indexOf('=');
    if (eq <= 0) return undefined;
    parts[seg.slice(0, eq).trim().toUpperCase()] = seg.slice(eq + 1).trim();
  }
  for (const k of Object.keys(parts)) if (!SUPPORTED.has(k)) return undefined;
  const freq = parts['FREQ']?.toUpperCase();
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') return undefined;
  const interval = parts['INTERVAL'] === undefined ? 1 : Number(parts['INTERVAL']);
  if (!Number.isInteger(interval) || interval < 1 || interval > 1000) return undefined;
  const rule: Rule = { freq, interval, wkst: 1, byday: [], bymonthday: [], bymonth: [], bysetpos: [] };
  if (parts['COUNT'] !== undefined) {
    const c = Number(parts['COUNT']);
    if (!Number.isInteger(c) || c < 1) return undefined;
    rule.count = c;
  }
  if (parts['UNTIL'] !== undefined) {
    const u = untilToWall(parts['UNTIL']);
    if (!u) return undefined;
    rule.untilWall = u.wall;
    rule.untilIsDate = u.isDate;
    if (u.instant !== undefined) rule.untilInstant = u.instant;
  }
  if (parts['WKST'] !== undefined) {
    const i = WD.indexOf(parts['WKST'].toUpperCase());
    if (i === -1) return undefined;
    rule.wkst = i;
  }
  if (parts['BYMONTH'] !== undefined) {
    const v = ints(parts['BYMONTH']);
    if (!v || v.some((n) => n < 1 || n > 12)) return undefined;
    rule.bymonth = v;
  }
  if (parts['BYMONTHDAY'] !== undefined) {
    const v = ints(parts['BYMONTHDAY']);
    if (!v || v.some((n) => n === 0 || n < -31 || n > 31)) return undefined;
    rule.bymonthday = v;
  }
  if (parts['BYDAY'] !== undefined) {
    for (const tok of parts['BYDAY'].split(',')) {
      const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(tok.trim());
      if (!m) return undefined;
      const n = m[1] ? Number(m[1]) : 0;
      if (n < -5 || n > 5) return undefined;
      rule.byday.push({ n, wd: WD.indexOf(m[2]!.toUpperCase()) });
    }
    if (freq === 'YEARLY' && rule.bymonth.length === 0 && rule.byday.length > 0) return undefined; // every such weekday of the year: not supported
    if (freq !== 'MONTHLY' && freq !== 'YEARLY' && rule.byday.some((b) => b.n !== 0)) return undefined;
  }
  if (parts['BYSETPOS'] !== undefined) {
    const v = ints(parts['BYSETPOS']);
    if (!v || v.some((n) => n === 0 || n < -366 || n > 366)) return undefined;
    // RFC 5545: only together with another BYxxx part. DAILY (one day per period) and a YEARLY rule without BYMONTH
    // (a set made of days of the year) are not supported.
    if (rule.byday.length === 0 && rule.bymonthday.length === 0) return undefined;
    if (freq === 'DAILY' || (freq === 'YEARLY' && rule.bymonth.length === 0)) return undefined;
    rule.bysetpos = v;
  }
  return rule;
}

/** BYSETPOS: keeps the positions asked for in an ascending, duplicate-free list of days. */
function selectPositions(days: number[], pos: number[]): number[] {
  const n = days.length, keep = new Set<number>();
  for (const p of pos) { const i = p > 0 ? p - 1 : n + p; if (i >= 0 && i < n) keep.add(days[i]!); }
  return days.filter((d) => keep.has(d));
}

const dimOf = (y: number, mo: number): number => new Date(Date.UTC(y, mo, 0)).getUTCDate();
const wdOf = (y: number, mo: number, d: number): number => new Date(Date.UTC(y, mo - 1, d)).getUTCDay();

/** Days of the month (1-based, ascending) selected by the rule's BYDAY / BYMONTHDAY, or the default day. */
function monthDays(r: Rule, y: number, mo: number, defaultDay: number): number[] {
  const dim = dimOf(y, mo);
  let days: number[] | undefined;
  if (r.byday.length > 0) {
    const set = new Set<number>();
    for (const b of r.byday) {
      if (b.n === 0) {
        const first = (b.wd - wdOf(y, mo, 1) + 7) % 7 + 1;
        for (let d = first; d <= dim; d += 7) set.add(d);
      } else if (b.n > 0) {
        const d = (b.wd - wdOf(y, mo, 1) + 7) % 7 + 1 + (b.n - 1) * 7;
        if (d <= dim) set.add(d);
      } else {
        const d = dim - ((wdOf(y, mo, dim) - b.wd + 7) % 7) + (b.n + 1) * 7;
        if (d >= 1) set.add(d);
      }
    }
    days = [...set];
  }
  if (r.bymonthday.length > 0) {
    const md = [...new Set(r.bymonthday.map((n) => (n > 0 ? n : dim + 1 + n)))].filter((d) => d >= 1 && d <= dim);
    days = days ? days.filter((d) => md.includes(d)) : md;
  }
  if (!days) days = defaultDay <= dim ? [defaultDay] : [];
  return days.sort((a, b) => a - b);
}

export interface ExpandOptions {
  /** Wall-clock ms of DTSTART. */
  start: number;
  /** Only occurrences in [from, to] (wall-clock ms) are returned. */
  from: number;
  to: number;
  /** Stop after this many returned occurrences. */
  limit: number;
  /** Instant of a wall-clock time in the zone of DTSTART; needed to compare with `untilInstant`. */
  toInstant?: (wall: number) => number;
}

/** Occurrences (wall-clock ms, ascending) of `rule` that fall in [from, to]. DTSTART is always the first occurrence. */
export function expandWall(rule: Rule, o: ExpandOptions): number[] {
  const s = new Date(o.start);
  const sy = s.getUTCFullYear(), smo = s.getUTCMonth() + 1, sd = s.getUTCDate();
  const tod = o.start - Date.UTC(sy, smo - 1, sd); // time of day, ms
  const startDay = Date.UTC(sy, smo - 1, sd);
  const out: number[] = [];
  let produced = 0; // occurrences generated since DTSTART, the thing COUNT counts

  const untilOk = (day: number): boolean => {
    if (rule.untilWall === undefined) return true;
    if (rule.untilInstant !== undefined && o.toInstant) return o.toInstant(day + tod) <= rule.untilInstant;
    return rule.untilIsDate ? day <= rule.untilWall : day + tod <= rule.untilWall;
  };
  /** Returns false when the expansion is over. */
  const emit = (day: number): boolean => {
    const t = day + tod;
    if (t < o.start) return true;
    if (!untilOk(day)) return false;
    produced++;
    if (rule.count !== undefined && produced > rule.count) return false;
    if (t > o.to) return false;
    if (t >= o.from) { out.push(t); if (out.length >= o.limit) return false; }
    return true;
  };

  // first period to visit
  const unbounded = rule.count === undefined;
  const target = Math.max(o.from - DAY, o.start);
  let p0 = 0;
  const weekStart = (day: number): number => day - ((new Date(day).getUTCDay() - rule.wkst + 7) % 7) * DAY;
  if (unbounded && target > o.start) {
    const t = new Date(target);
    if (rule.freq === 'DAILY') p0 = Math.floor((target - startDay) / DAY / rule.interval) - 1;
    else if (rule.freq === 'WEEKLY') p0 = Math.floor((weekStart(Math.floor(target / DAY) * DAY) - weekStart(startDay)) / (7 * DAY) / rule.interval) - 1;
    else if (rule.freq === 'MONTHLY') p0 = Math.floor(((t.getUTCFullYear() - sy) * 12 + (t.getUTCMonth() + 1 - smo)) / rule.interval) - 1;
    else p0 = Math.floor((t.getUTCFullYear() - sy) / rule.interval) - 1;
    if (p0 < 0) p0 = 0;
  }

  const startsNeeded = (candidates: number[], p: number): number[] => {
    // DTSTART is always an instance, even when the rule would not generate it
    if (p === 0 && !candidates.includes(startDay)) { candidates.push(startDay); candidates.sort((a, b) => a - b); }
    return candidates;
  };

  for (let p = p0, guard = 0; guard < 100_000; p += 1, guard++) {
    let cands: number[] = [];
    let periodStart: number;
    const i = p * rule.interval;
    if (rule.freq === 'DAILY') {
      const day = startDay + i * DAY;
      periodStart = day;
      const dt = new Date(day);
      const mo = dt.getUTCMonth() + 1, dom = dt.getUTCDate(), dim = dimOf(dt.getUTCFullYear(), mo);
      let ok = rule.bymonth.length === 0 || rule.bymonth.includes(mo);
      if (ok && rule.bymonthday.length > 0) ok = rule.bymonthday.some((n) => (n > 0 ? n : dim + 1 + n) === dom);
      if (ok && rule.byday.length > 0) ok = rule.byday.some((b) => b.wd === dt.getUTCDay());
      if (ok) cands.push(day);
    } else if (rule.freq === 'WEEKLY') {
      const ws = weekStart(startDay) + i * 7 * DAY;
      periodStart = ws;
      const wds = rule.byday.length > 0 ? rule.byday.map((b) => b.wd) : [new Date(startDay).getUTCDay()];
      for (let k = 0; k < 7; k++) {
        const day = ws + k * DAY;
        const dt = new Date(day);
        const mo = dt.getUTCMonth() + 1;
        if (!wds.includes(dt.getUTCDay())) continue;
        if (rule.bymonth.length > 0 && !rule.bymonth.includes(mo)) continue;
        if (rule.bymonthday.length > 0) {
          const dim = dimOf(dt.getUTCFullYear(), mo), dom = dt.getUTCDate();
          if (!rule.bymonthday.some((n) => (n > 0 ? n : dim + 1 + n) === dom)) continue;
        }
        cands.push(day);
      }
    } else if (rule.freq === 'MONTHLY') {
      const idx = sy * 12 + (smo - 1) + i;
      const y = Math.floor(idx / 12), mo = (idx % 12) + 1;
      periodStart = Date.UTC(y, mo - 1, 1);
      if (rule.bymonth.length === 0 || rule.bymonth.includes(mo)) cands = monthDays(rule, y, mo, sd).map((d) => Date.UTC(y, mo - 1, d));
    } else {
      const y = sy + i;
      periodStart = Date.UTC(y, 0, 1);
      const months = rule.bymonth.length > 0 ? [...rule.bymonth].sort((a, b) => a - b) : [smo];
      for (const mo of months) for (const d of monthDays(rule, y, mo, sd)) cands.push(Date.UTC(y, mo - 1, d));
    }
    if (rule.bysetpos.length > 0) cands = selectPositions([...new Set(cands)].sort((a, b) => a - b), rule.bysetpos);
    if (periodStart > o.to) break;
    if (p === 0) cands = startsNeeded(cands, p);
    for (const day of cands) if (!emit(day)) return out;
    if (rule.untilWall !== undefined && periodStart > rule.untilWall + 2 * DAY) break;
  }
  return out;
}
