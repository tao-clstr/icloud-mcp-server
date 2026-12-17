/* Small iCalendar reader/writer (RFC 5545) and time-zone arithmetic. It replaces ical.js: the Worker has a 10 ms CPU
 * budget per request, and a general purpose iCalendar library costs several milliseconds per call (VTIMEZONE
 * registration, object graphs, a recurrence iterator that walks every occurrence since DTSTART).
 *
 * What it does: unfolds and splits content lines into a component tree that keeps every property verbatim (so a
 * patched object is written back without losing anything it does not understand), parses DATE / DATE-TIME values,
 * resolves a TZID through Intl (IANA names) or, failing that, through the VTIMEZONE of the object.
 * What it does not do: validate. Input it cannot make sense of is skipped or reported to the caller, never repaired. */

import { UserError } from '../types.js';

/* ------------------------------------------------------------------ component tree */

export interface IProp {
  /** Upper-case name. Empty for a line without a colon, which is kept verbatim in `value`. */
  name: string;
  /** Parameters as written, without the leading `;` (e.g. `TZID=Europe/Paris;VALUE=DATE-TIME`). */
  head: string;
  /** Parameters by upper-case name, quotes removed. */
  params: Record<string, string>;
  /** Raw value: escapes are not interpreted. */
  value: string;
}
export interface IComp { name: string; props: IProp[]; comps: IComp[] }

const NO_PARAMS: Record<string, string> = Object.freeze({}) as Record<string, string>;

function parseParams(head: string): Record<string, string> {
  if (head === '') return NO_PARAMS;
  const out: Record<string, string> = {};
  let i = 0;
  while (i < head.length) {
    let end = i, inQ = false;
    for (; end < head.length; end++) {
      const c = head.charCodeAt(end);
      if (c === 34) inQ = !inQ; else if (c === 59 && !inQ) break;
    }
    const part = head.slice(i, end);
    const eq = part.indexOf('=');
    if (eq > 0) {
      let v = part.slice(eq + 1);
      if (v.length >= 2 && v.charCodeAt(0) === 34 && v.charCodeAt(v.length - 1) === 34) v = v.slice(1, -1);
      out[part.slice(0, eq).toUpperCase()] = v;
    }
    i = end + 1;
  }
  return out;
}

/** Index of the colon that separates the name and parameters from the value (a colon inside quotes does not count). */
function valueColon(line: string): number {
  const colon = line.indexOf(':');
  if (colon === -1) return -1;
  const q = line.indexOf('"');
  if (q === -1 || q > colon) return colon;
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === 34) inQ = !inQ; else if (c === 58 && !inQ) return i;
  }
  return -1;
}

/** Parses an iCalendar stream and returns its first VCALENDAR. Throws a UserError when there is none. */
export function parseIcal(text: string): IComp {
  const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const stack: IComp[] = [];
  let root: IComp | undefined;
  for (const line of lines) {
    if (line === '') continue;
    const colon = valueColon(line);
    const top = stack[stack.length - 1];
    if (colon <= 0) { top?.props.push({ name: '', head: '', params: NO_PARAMS, value: line }); continue; }
    const semi = line.indexOf(';');
    const nameEnd = semi !== -1 && semi < colon ? semi : colon;
    const name = line.slice(0, nameEnd).toUpperCase();
    const value = line.slice(colon + 1);
    if (name === 'BEGIN') {
      const c: IComp = { name: value.trim().toUpperCase(), props: [], comps: [] };
      if (top) top.comps.push(c); else if (!root && c.name === 'VCALENDAR') root = c;
      stack.push(c);
      continue;
    }
    if (name === 'END') {
      const want = value.trim().toUpperCase();
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i]!.name === want) { stack.length = i; break; }
      continue;
    }
    if (!top) continue;
    const head = nameEnd < colon ? line.slice(nameEnd + 1, colon) : '';
    top.props.push({ name, head, params: parseParams(head), value });
  }
  if (!root) throw new UserError('The server returned an unreadable calendar object.');
  return root;
}

/** Content lines of a component, unfolded and without line ends. */
export function serializeComp(c: IComp, out: string[] = []): string[] {
  out.push(`BEGIN:${c.name}`);
  for (const p of c.props) out.push(p.name === '' ? p.value : `${p.name}${p.head ? ';' + p.head : ''}:${p.value}`);
  for (const s of c.comps) serializeComp(s, out);
  out.push(`END:${c.name}`);
  return out;
}

export const prop = (c: IComp, name: string): IProp | undefined => c.props.find((p) => p.name === name);
export const propsOf = (c: IComp, name: string): IProp[] => c.props.filter((p) => p.name === name);
export const hasProp = (c: IComp, name: string): boolean => c.props.some((p) => p.name === name);
export const subs = (c: IComp, name: string): IComp[] => c.comps.filter((s) => s.name === name);

/** TEXT value: `\n` `\N` `\,` `\;` `\\` are decoded. */
export function unescapeIcalText(s: string): string {
  if (s.indexOf('\\') === -1) return s;
  return s.replace(/\\([nN,;\\])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

/* ------------------------------------------------------------------ plain time arithmetic */

export interface Wall { y: number; mo: number; d: number; h: number; mi: number; s: number }
export const DAY = 86_400_000;
export const p2 = (n: number): string => String(n).padStart(2, '0');
export const wallMs = (w: Wall): number => Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
export function msToWall(ms: number): Wall {
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
}

/* ------------------------------------------------------------------ zones */

export interface Zone {
  tzid: string;
  /** Offset to UTC in ms at an instant. */
  offsetAt(utcMs: number): number;
  /** Instant of a wall-clock reading (ms of the reading taken as UTC) in this zone. */
  toInstant(wall: number): number;
}

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(tz: string): Intl.DateTimeFormat | null {
  let f = formatters.get(tz);
  if (f !== undefined) return f;
  try { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); }
  catch { f = null; }
  if (formatters.size > 64) formatters.clear();
  formatters.set(tz, f);
  return f;
}

/** Wall-clock components of an instant in an IANA zone (Intl). */
export function instantToZoneWall(ms: number, tz: string): Wall {
  const f = formatterFor(tz);
  if (!f) throw new UserError(`Unknown timezone: ${tz.slice(0, 60)}`);
  const parts = f.formatToParts(new Date(ms));
  const g = (t: string): number => Number(parts.find((p) => p.type === t)?.value);
  return { y: g('year'), mo: g('month'), d: g('day'), h: g('hour') % 24, mi: g('minute'), s: g('second') };
}

/** Exact offset (ms) of an IANA zone at an instant. */
export function zoneOffsetMs(ms: number, tz: string): number {
  const ms1000 = Math.floor(ms / 1000) * 1000;
  return wallMs(instantToZoneWall(ms1000, tz)) - ms1000;
}

export function zoneWallToInstant(w: number, tz: string): number {
  let t = w - zoneOffsetMs(w, tz);
  t = w - zoneOffsetMs(t, tz);
  return t;
}

export const isKnownZone = (tz: string): boolean => /^[A-Za-z0-9_+\-/]+$/.test(tz) && formatterFor(tz) !== null;

const offsetCache = new Map<string, number>();
const BUCKET = 900_000; // 15 min: no real-world transition falls inside a bucket

/** Memoised offsets for the read path (a calendar has a handful of zones and a few hundred distinct instants). */
function cachedOffset(ms: number, tz: string): number {
  const key = `${tz}|${Math.floor(ms / BUCKET)}`;
  let v = offsetCache.get(key);
  if (v === undefined) {
    if (offsetCache.size > 4000) offsetCache.clear();
    v = zoneOffsetMs(ms, tz);
    offsetCache.set(key, v);
  }
  return v;
}

function intlZone(tzid: string): Zone | undefined {
  if (!isKnownZone(tzid)) return undefined;
  return {
    tzid,
    offsetAt: (ms) => cachedOffset(ms, tzid),
    toInstant(w) {
      // Wall time to instant, read like ical.js reads it (the behaviour calendars showed before this engine existed): around a
      // change of offset the offset in force AFTER the change wins. A time that exists twice (clocks go back, 02:30 on the
      // last Sunday of October in Paris) is the second one, the standard time; a time that does not exist (clocks go forward,
      // 02:30 on the last Sunday of March) is read with the new offset, so 02:30 CEST = 00:30Z, which is 01:30 CET.
      // RFC 5545 3.3.5 says otherwise (first occurrence; the offset before the gap, which would give 03:30 CEST = 01:30Z).
      // A time on either side of the change keeps its own offset.
      const before = cachedOffset(w - DAY, tzid), after = cachedOffset(w + DAY, tzid);
      if (before === after) return w - before;
      const t2 = w - after;
      if (cachedOffset(t2, tzid) === after) return t2;
      const t1 = w - before;
      return cachedOffset(t1, tzid) === before ? t1 : t2;
    },
  };
}

const DAYNAMES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function parseOffset(s: string): number {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(s.trim());
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * ((+m[2]! * 60 + +m[3]!) * 60 + +(m[4] ?? 0)) * 1000;
}

/** Fallback for a TZID Intl does not know: the offsets of the object's own VTIMEZONE (yearly rules and single onsets). */
function vtimezoneZone(vtz: IComp, tzid: string): Zone | undefined {
  interface Obs { from: number; to: number; start: Wall; month?: number; wd?: number; nth?: number }
  const obs: Obs[] = [];
  for (const c of vtz.comps) {
    if (c.name !== 'STANDARD' && c.name !== 'DAYLIGHT') continue;
    const dt = prop(c, 'DTSTART'), to = prop(c, 'TZOFFSETTO'), from = prop(c, 'TZOFFSETFROM');
    if (!dt || !to) continue;
    const t = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(dt.value);
    if (!t) continue;
    const o: Obs = { from: from ? parseOffset(from.value) : parseOffset(to.value), to: parseOffset(to.value), start: { y: +t[1]!, mo: +t[2]!, d: +t[3]!, h: +t[4]!, mi: +t[5]!, s: +t[6]! } };
    const rr = prop(c, 'RRULE')?.value;
    const m = rr && /FREQ=YEARLY/.test(rr) ? { bm: /BYMONTH=(\d+)/.exec(rr), bd: /BYDAY=(-?\d)([A-Z]{2})/.exec(rr) } : undefined;
    if (m?.bm && m.bd) { o.month = +m.bm[1]!; o.nth = +m.bd[1]!; o.wd = DAYNAMES.indexOf(m.bd[2]!); }
    obs.push(o);
  }
  if (obs.length === 0) return undefined;
  const onset = (o: Obs, year: number): number => { // wall-clock ms of the transition in `year`, or NaN
    if (o.month === undefined) return year === o.start.y ? wallMs(o.start) : Number.NaN;
    if (year < o.start.y) return Number.NaN;
    const dim = new Date(Date.UTC(year, o.month, 0)).getUTCDate();
    let day: number;
    if (o.nth! > 0) { const first = new Date(Date.UTC(year, o.month - 1, 1)).getUTCDay(); day = 1 + ((o.wd! - first + 7) % 7) + (o.nth! - 1) * 7; }
    else { const last = new Date(Date.UTC(year, o.month - 1, dim)).getUTCDay(); day = dim - ((last - o.wd! + 7) % 7) + (o.nth! + 1) * 7; }
    return day > dim || day < 1 ? Number.NaN : Date.UTC(year, o.month - 1, day, o.start.h, o.start.mi, o.start.s);
  };
  const offsetForWall = (w: number): number => {
    const year = new Date(w).getUTCFullYear();
    let best: { at: number; to: number } | undefined;
    for (const o of obs) {
      for (const y of [year, year - 1]) {
        const at = onset(o, y);
        // the wall time at which the new offset applies (same reading as the Intl zones: the offset after the change wins)
        const from = at + Math.min(0, o.to - o.from);
        if (!Number.isNaN(at) && from <= w && (!best || from > best.at)) best = { at: from, to: o.to };
      }
    }
    return best ? best.to : obs[0]!.from;
  };
  return {
    tzid,
    offsetAt: (ms) => offsetForWall(ms + obs[0]!.to), // good enough away from the two transition hours
    toInstant: (w) => w - offsetForWall(w),
  };
}

/** Resolver of TZIDs for one calendar object: Intl first, then the object's VTIMEZONE, else undefined (floating). */
export function zoneResolver(root: IComp): (tzid: string | undefined) => Zone | undefined {
  const memo = new Map<string, Zone | undefined>();
  return (tzid) => {
    if (!tzid || tzid.toUpperCase() === 'UTC' || tzid.toUpperCase() === 'Z') return undefined;
    if (memo.has(tzid)) return memo.get(tzid);
    let z = intlZone(tzid);
    if (!z) {
      const vtz = root.comps.find((c) => c.name === 'VTIMEZONE' && prop(c, 'TZID')?.value === tzid);
      if (vtz) z = vtimezoneZone(vtz, tzid);
    }
    memo.set(tzid, z);
    return z;
  };
}

/* ------------------------------------------------------------------ date and date-time values */

export interface ITime {
  wall: Wall;
  isDate: boolean;
  /** True for a UTC value (`...Z`). */
  utc: boolean;
  tzid?: string;
}

const DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;
const DATETIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;

export function parseTimeValue(value: string, params: Record<string, string>): ITime {
  const v = value.trim();
  const d = DATE_RE.exec(v);
  if (d) return { wall: { y: +d[1]!, mo: +d[2]!, d: +d[3]!, h: 0, mi: 0, s: 0 }, isDate: true, utc: false };
  const m = DATETIME_RE.exec(v);
  if (!m) throw new Error(`Invalid date value: ${v.slice(0, 40)}`);
  const tzid = params['TZID'];
  return { wall: { y: +m[1]!, mo: +m[2]!, d: +m[3]!, h: +m[4]!, mi: +m[5]!, s: +m[6]! }, isDate: false, utc: m[7] === 'Z', ...(tzid && m[7] !== 'Z' ? { tzid } : {}) };
}

export const parseTimeProp = (p: IProp): ITime => parseTimeValue(p.value, p.params);

/** Absolute instant of a parsed value (a floating value is read as UTC, a DATE as midnight UTC). */
export function instantOf(t: ITime, zone: Zone | undefined): number {
  const w = wallMs(t.wall);
  return !t.isDate && !t.utc && zone ? zone.toInstant(w) : w;
}

/** Formats an instant the way the tools report times: `YYYY-MM-DD` for a date, `...Z` for UTC or floating, else wall time + offset. */
export function formatInstant(ms: number, isDate: boolean, zone: Zone | undefined): string {
  if (isDate) {
    const w = msToWall(ms);
    return `${String(w.y).padStart(4, '0')}-${p2(w.mo)}-${p2(w.d)}`;
  }
  const off = zone ? zone.offsetAt(ms) : 0;
  const w = msToWall(ms + off);
  const base = `${String(w.y).padStart(4, '0')}-${p2(w.mo)}-${p2(w.d)}T${p2(w.h)}:${p2(w.mi)}:${p2(w.s)}`;
  if (!zone) return base + 'Z';
  if (off === 0) return base + '+00:00';
  const a = Math.abs(off) / 60000;
  return `${base}${off < 0 ? '-' : '+'}${p2(Math.floor(a / 60))}:${p2(a % 60)}`;
}

/** `P1DT2H30M`, `-PT15M`, `P2W` to milliseconds. NaN when malformed. */
export function parseDuration(v: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return Number.NaN;
  const n = (s: string | undefined): number => (s ? Number(s) : 0);
  const ms = ((n(m[2]) * 7 + n(m[3])) * 86400 + n(m[4]) * 3600 + n(m[5]) * 60 + n(m[6])) * 1000;
  return m[1] === '-' ? -ms : ms;
}
