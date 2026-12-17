/* Pure iCalendar (RFC 5545) helpers: parsing VEVENT/VTODO into the shared contract types,
 * recurrence expansion, ICS generation from EventInput and patching of an existing object.
 * No network access. The reader, the time zones and the recurrence engine are in ./ical/ (no dependency). */
import { DAY, formatInstant, hasProp, instantOf, msToWall, p2, parseDuration, parseIcal, parseTimeProp, parseTimeValue, prop, propsOf, serializeComp, subs, unescapeIcalText, wallMs, zoneOffsetMs, zoneResolver, zoneWallToInstant, instantToZoneWall } from './ical/core.js';
import type { IComp, IProp, Wall, Zone } from './ical/core.js';
import { expandWall, parseRRule } from './ical/rrule.js';
import { UserError } from './types.js';
import type { CalEvent, EventInput, Reminder } from './types.js';

/* ------------------------------------------------------------------ ids */

/** UTF-8 string to unpadded base64url (portable: no Buffer, works in Node and in Workers). */
export function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Inverse of {@link toBase64Url}. Throws on malformed input. */
export function fromBase64Url(b64: string): string {
  const std = b64.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function encodeId(url: string): string {
  return toBase64Url(url);
}

export function decodeId(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new UserError('Invalid identifier.');
  try { return fromBase64Url(id); } catch { throw new UserError('Invalid identifier.'); }
}

/** Decodes an id and checks it designates an https iCloud URL (the id is client-supplied input). */
export function decodeIcloudUrl(id: string): string {
  const url = decodeId(id);
  let u: URL;
  try { u = new URL(url); } catch { throw new UserError('Invalid identifier.'); }
  if (u.protocol !== 'https:' || !(u.hostname === 'icloud.com' || u.hostname.endsWith('.icloud.com'))) {
    throw new UserError('Invalid identifier.');
  }
  return url;
}

/* ------------------------------------------------------- text handling */

/** Normalises line breaks to \n and drops control characters, so no field can inject ICS lines. */
export function cleanText(s: string): string {
  return String(s).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F\u0085\u2028\u2029]/g, '');
}

/** RFC 5545 TEXT escaping (after cleaning). */
export function escapeText(s: string): string {
  return cleanText(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

function utf8Length(ch: string): number {
  const c = ch.codePointAt(0)!;
  return c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
}

/** Folds a content line at 75 octets (never splitting a UTF-8 sequence); continuation lines start with a space. */
export function foldLine(line: string): string {
  const out: string[] = [];
  let cur = '';
  let curBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const b = utf8Length(ch);
    if (curBytes + b > limit) {
      out.push(cur);
      cur = ' ';
      curBytes = 1;
      limit = 75;
    }
    cur += ch;
    curBytes += b;
  }
  out.push(cur);
  return out.join('\r\n');
}

function cleanAttendee(a: string): string {
  const addr = String(a).trim().replace(/^mailto:/i, '');
  if (!/^[^\s<>"',;:\\\u0000-\u001F]+@[^\s<>"',;:\\\u0000-\u001F]+$/.test(addr)) throw new UserError(`Invalid attendee address: ${cleanText(a).slice(0, 80)}`);
  return addr;
}

/* ----------------------------------------------------------- time maths */

function checkZone(tz: string): void {
  if (!/^[A-Za-z0-9_+\-\/]+$/.test(tz)) throw new UserError(`Unknown timezone: ${cleanText(tz).slice(0, 60)}`);
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new UserError(`Unknown timezone: ${tz}`); }
}

interface ParsedIso { y: number; mo: number; d: number; h: number; mi: number; s: number; hasTime: boolean; offsetMin: number | null }

function parseIso(s: string): ParsedIso {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(String(s).trim());
  if (!m) throw new UserError(`Invalid date: ${cleanText(s).slice(0, 60)} (expected ISO 8601)`);
  let offsetMin: number | null = null;
  if (m[7]) {
    if (m[7].toUpperCase() === 'Z') offsetMin = 0;
    else {
      const sign = m[7][0] === '-' ? -1 : 1;
      const digits = m[7].slice(1).replace(':', '');
      offsetMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
    }
  }
  const r = { y: +m[1], mo: +m[2], d: +m[3], h: m[4] ? +m[4] : 0, mi: m[5] ? +m[5] : 0, s: m[6] ? +m[6] : 0, hasTime: m[4] !== undefined, offsetMin };
  const chk = new Date(Date.UTC(r.y, r.mo - 1, r.d, r.h, r.mi, r.s));
  if (chk.getUTCFullYear() !== r.y || chk.getUTCMonth() !== r.mo - 1 || chk.getUTCDate() !== r.d || r.h > 23 || r.mi > 59 || r.s > 59) {
    throw new UserError(`Invalid date: ${s}`);
  }
  return r;
}

interface When { allDay: boolean; tzid?: string; start: Wall; end: Wall /* exclusive for all-day */ }

/** Resolves user input into wall times. For all-day events, `end` is the last day (inclusive) and defaults to the start day. */
function resolveWhen(startIso: string, opts: { endIso?: string; durationMs?: number }, allDay: boolean, tz: string | undefined): When {
  const st = parseIso(startIso);
  if (allDay) {
    const start: Wall = { y: st.y, mo: st.mo, d: st.d, h: 0, mi: 0, s: 0 };
    let lastDayMs = wallMs(start);
    if (opts.endIso !== undefined) { const e = parseIso(opts.endIso); lastDayMs = Date.UTC(e.y, e.mo - 1, e.d); }
    else if (opts.durationMs !== undefined) lastDayMs = wallMs(start) + Math.max(0, Math.round(opts.durationMs / 86400000) - 1) * 86400000;
    if (lastDayMs < wallMs(start)) throw new UserError('The end must not be before the start.');
    return { allDay: true, start, end: msToWall(lastDayMs + 86400000) };
  }
  if (tz) checkZone(tz);
  // wall in target zone (or UTC) + absolute instant
  const toWallAndInstant = (p: ParsedIso): { wall: Wall; instant: number } => {
    const raw = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
    if (p.offsetMin !== null) {
      const instant = raw - p.offsetMin * 60000;
      return { wall: tz ? instantToZoneWall(instant, tz) : msToWall(instant), instant };
    }
    return { wall: msToWall(raw), instant: tz ? zoneWallToInstant(raw, tz) : raw };
  };
  const s = toWallAndInstant(st);
  let endInstant: number;
  if (opts.endIso !== undefined) endInstant = toWallAndInstant(parseIso(opts.endIso)).instant;
  else endInstant = s.instant + (opts.durationMs ?? 3600000);
  if (endInstant < s.instant) throw new UserError('The end must not be before the start.');
  const endWall = tz ? instantToZoneWall(endInstant, tz) : msToWall(endInstant);
  return { allDay: false, tzid: tz, start: s.wall, end: endWall };
}

const icsDate = (w: Wall) => `${w.y}${p2(w.mo)}${p2(w.d)}`.padStart(8, '0');
const icsDateTime = (w: Wall) => `${String(w.y).padStart(4, '0')}${p2(w.mo)}${p2(w.d)}T${p2(w.h)}${p2(w.mi)}${p2(w.s)}`;
const icsUtcStamp = (d: Date) => icsDateTime(msToWall(d.getTime())) + 'Z';

/* ------------------------------------------------------------ VTIMEZONE */

function fmtOffset(ms: number): string {
  const sign = ms < 0 ? '-' : '+';
  const a = Math.abs(ms) / 60000;
  return `${sign}${p2(Math.floor(a / 60))}${p2(a % 60)}`;
}

function nthWeekdayOfMonth(year: number, month: number, weekday: number, n: number): number {
  if (n > 0) {
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
  }
  const dim = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const last = new Date(Date.UTC(year, month - 1, dim)).getUTCDay();
  return dim - ((last - weekday + 7) % 7);
}

/** Builds the lines of a VTIMEZONE for an IANA zone, deriving DST rules from Intl around `year`. */
export function buildVtimezoneLines(tzid: string, year: number): string[] {
  checkZone(tzid);
  const transitions: { at: number; from: number; to: number }[] = [];
  const step = 6 * 3600000;
  let t = Date.UTC(year, 0, 1);
  const stop = Date.UTC(year + 1, 0, 1);
  let prev = zoneOffsetMs(t, tzid);
  while (t < stop) {
    const nt = t + step;
    const off = zoneOffsetMs(nt, tzid);
    if (off !== prev) {
      let lo = t, hi = nt;
      while (hi - lo > 1000) {
        const mid = Math.floor((lo + hi) / 2000) * 1000;
        if (zoneOffsetMs(mid, tzid) === prev) lo = mid; else hi = mid;
      }
      transitions.push({ at: hi, from: prev, to: off });
      prev = off;
    }
    t = nt;
  }
  const L = ['BEGIN:VTIMEZONE', `TZID:${tzid}`];
  if (transitions.length === 0) {
    L.push('BEGIN:STANDARD', 'DTSTART:19700101T000000', `TZOFFSETFROM:${fmtOffset(prev)}`, `TZOFFSETTO:${fmtOffset(prev)}`, 'END:STANDARD');
  } else {
    for (const tr of transitions) {
      const local = msToWall(tr.at + tr.from);
      const weekday = new Date(Date.UTC(local.y, local.mo - 1, local.d)).getUTCDay();
      const dim = new Date(Date.UTC(local.y, local.mo, 0)).getUTCDate();
      const n = local.d + 7 > dim ? -1 : Math.ceil(local.d / 7);
      const day1970 = nthWeekdayOfMonth(1970, local.mo, weekday, n);
      const days = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
      L.push(
        tr.to > tr.from ? 'BEGIN:DAYLIGHT' : 'BEGIN:STANDARD',
        `DTSTART:${icsDateTime({ y: 1970, mo: local.mo, d: day1970, h: local.h, mi: local.mi, s: local.s })}`,
        `RRULE:FREQ=YEARLY;BYMONTH=${local.mo};BYDAY=${n}${days[weekday]}`,
        `TZOFFSETFROM:${fmtOffset(tr.from)}`,
        `TZOFFSETTO:${fmtOffset(tr.to)}`,
        tr.to > tr.from ? 'END:DAYLIGHT' : 'END:STANDARD',
      );
    }
  }
  L.push('END:VTIMEZONE');
  return L;
}

/* ------------------------------------------------------------ ics build */

function newUid(): string {
  return `${globalThis.crypto.randomUUID().toUpperCase()}`;
}

function whenLines(w: When): string[] {
  if (w.allDay) return [`DTSTART;VALUE=DATE:${icsDate(w.start)}`, `DTEND;VALUE=DATE:${icsDate(w.end)}`];
  if (w.tzid) return [`DTSTART;TZID=${w.tzid}:${icsDateTime(w.start)}`, `DTEND;TZID=${w.tzid}:${icsDateTime(w.end)}`];
  return [`DTSTART:${icsDateTime(w.start)}Z`, `DTEND:${icsDateTime(w.end)}Z`];
}

/** Generates a complete VCALENDAR with one VEVENT. */
export function buildEventIcs(input: EventInput, opts: { uid?: string; now?: Date } = {}): { uid: string; ics: string } {
  const title = cleanText(input.title ?? '').trim();
  if (!title) throw new UserError('An event needs a title.');
  const uid = opts.uid ?? newUid();
  const now = opts.now ?? new Date();
  const when = resolveWhen(input.start, { endIso: input.end }, !!input.allDay, input.timezone);
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//icloud-mcp//EN', 'CALSCALE:GREGORIAN'];
  if (when.tzid) lines.push(...buildVtimezoneLines(when.tzid, when.start.y));
  lines.push('BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${icsUtcStamp(now)}`, ...whenLines(when), `SUMMARY:${escapeText(title)}`);
  if (input.location) lines.push(`LOCATION:${escapeText(input.location)}`);
  if (input.description) lines.push(`DESCRIPTION:${escapeText(input.description)}`);
  for (const a of input.attendees ?? []) lines.push(`ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${cleanAttendee(a)}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return { uid, ics: lines.map(foldLine).join('\r\n') + '\r\n' };
}

/* --------------------------------------------------------------- parsing */

export interface ObjectContext { calendarId: string; objectUrl: string; etag?: string }
export interface Window { start: Date; end: Date }

/** Parsed DTSTART/DTEND/DUE: the instant, whether it is a date, and the zone it is written in (undefined for UTC or floating). */
interface Moment { ms: number; isDate: boolean; zone: Zone | undefined; wall: number }

type ResolveZone = (tzid: string | undefined) => Zone | undefined;

function momentOf(p: IProp, zoneOf: ResolveZone): Moment {
  const t = parseTimeProp(p);
  const zone = !t.isDate && !t.utc ? zoneOf(t.tzid) : undefined;
  return { ms: instantOf(t, zone), isDate: t.isDate, zone, wall: wallMs(t.wall) };
}

const isoOf = (m: Moment): string => formatInstant(m.ms, m.isDate, m.zone);

/** First value of a TEXT property, unescaped; undefined when absent or empty. */
function text(c: IComp, name: string): string | undefined {
  const p = prop(c, name);
  if (!p) return undefined;
  const v = unescapeIcalText(p.value);
  return v === '' ? undefined : v;
}
/** First value of a non-TEXT property (URI, enumeration, number): returned as written. */
function plain(c: IComp, name: string): string | undefined {
  const v = prop(c, name)?.value;
  return v === undefined || v === '' ? undefined : v;
}

function compact<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}

const upper = (s: string | undefined): string | undefined => s?.toUpperCase();

function attendeesOf(c: IComp): string[] | undefined {
  const a = propsOf(c, 'ATTENDEE').map((p) => p.value.replace(/^mailto:/i, '').trim()).filter(Boolean);
  return a.length ? a : undefined;
}

interface Span { start: Moment; /** Exclusive end. */ endMs: number; /** Wall-clock reading of the end, to keep the same local end time of day across a daylight saving change. */ endWall: number; endZone: Zone | undefined; hasEnd: boolean }

/** Start, end and duration of a VEVENT. undefined when it has no usable DTSTART. */
function spanOf(c: IComp, zoneOf: ResolveZone): Span | undefined {
  const ds = prop(c, 'DTSTART');
  if (!ds) return undefined;
  const start = momentOf(ds, zoneOf);
  const de = prop(c, 'DTEND'), du = prop(c, 'DURATION');
  if (de) { const e = momentOf(de, zoneOf); return { start, endMs: e.ms, endWall: e.wall, endZone: e.zone, hasEnd: true }; }
  if (du) {
    const d = parseDuration(du.value);
    if (!Number.isNaN(d)) return { start, endMs: start.ms + d, endWall: start.wall + d, endZone: start.zone, hasEnd: true };
  }
  return { start, endMs: start.isDate ? start.ms + DAY : start.ms, endWall: start.isDate ? start.wall + DAY : start.wall, endZone: start.zone, hasEnd: start.isDate };
}

/** Key that identifies an occurrence by its original start (RECURRENCE-ID, EXDATE, RDATE). */
const keyOf = (m: Moment): string => (m.isDate ? `d${m.ms}` : `t${m.ms}`);

/** Parses all VEVENTs of an ICS object, expanding recurrences inside the window. At most `cap` occurrences are returned. */
export function parseEvents(ics: string, ctx: ObjectContext, win: Window, cap = 500): CalEvent[] {
  const root = parseIcal(ics);
  const zoneOf = zoneResolver(root);
  const wS = win.start.getTime(), wE = win.end.getTime();
  const out: Array<{ ev: CalEvent; at: number }> = [];
  const overlaps = (a: number, b: number): boolean => a < wE && (b > wS || (b === a && a >= wS));

  const make = (item: IComp, startMs: number, endMs: number, startM: Moment, endZone: Zone | undefined, hasEnd: boolean, rrule: string | undefined): CalEvent => {
    const allDay = startM.isDate;
    let end: string | undefined;
    if (hasEnd) end = allDay ? formatInstant(endMs - DAY < startMs ? startMs : endMs - DAY, true, undefined) : formatInstant(endMs, false, endZone);
    return compact<CalEvent>({
      id: encodeId(ctx.objectUrl), calendarId: ctx.calendarId, uid: text(item, 'UID') ?? '',
      title: text(item, 'SUMMARY') ?? '', start: formatInstant(startMs, allDay, startM.zone), end, allDay,
      location: text(item, 'LOCATION'), description: text(item, 'DESCRIPTION'), recurrence: rrule,
      attendees: attendeesOf(item), url: plain(item, 'URL'), etag: ctx.etag,
    });
  };
  const cancelled = (c: IComp): boolean => upper(plain(c, 'STATUS')) === 'CANCELLED';

  const byUid = new Map<string, IComp[]>();
  for (const v of subs(root, 'VEVENT')) {
    const uid = plain(v, 'UID') ?? '';
    (byUid.get(uid) ?? byUid.set(uid, []).get(uid)!).push(v);
  }

  /** A single (non-expanded) event, or an exception that stands on its own. */
  const standalone = (v: IComp, rrule?: string): void => {
    if (cancelled(v) || out.length >= cap) return;
    const sp = spanOf(v, zoneOf);
    if (!sp || !overlaps(sp.start.ms, sp.endMs)) return;
    out.push({ ev: make(v, sp.start.ms, sp.endMs, sp.start, sp.endZone, sp.hasEnd, rrule), at: sp.start.ms });
  };

  for (const group of byUid.values()) {
    const masters = group.filter((v) => !hasProp(v, 'RECURRENCE-ID'));
    const overrides = group.filter((v) => hasProp(v, 'RECURRENCE-ID'));
    if (masters.length === 0) { overrides.forEach((o) => standalone(o)); continue; }
    for (const master of masters) {
      const rrProp = prop(master, 'RRULE');
      const recurring = rrProp !== undefined || hasProp(master, 'RDATE');
      if (!recurring) { standalone(master); continue; }
      if (cancelled(master)) continue;
      const sp = spanOf(master, zoneOf);
      if (!sp) continue;
      const rrule = rrProp ? rrProp.value : 'RDATE';

      // original start of each occurrence we generated or replaced
      const handled = new Set<string>();
      const exceptions = new Map<string, IComp>();
      for (const o of overrides) {
        const rid = prop(o, 'RECURRENCE-ID');
        if (!rid) continue;
        try { exceptions.set(keyOf(momentOf(rid, zoneOf)), o); } catch { /* unreadable RECURRENCE-ID: the override stands on its own */ }
      }
      const excluded = new Set<string>();
      for (const ex of propsOf(master, 'EXDATE')) {
        for (const v of ex.value.split(',')) { try { excluded.add(keyOf(momentOf({ ...ex, value: v }, zoneOf))); } catch { /* ignore */ } }
      }
      const dur = sp.endMs - sp.start.ms;

      // wall-clock starts of the occurrences that can touch the window
      const walls: number[] = [];
      let usedRule = false;
      if (rrProp) {
        const rule = parseRRule(rrProp.value, (v) => {
          try {
            const t = parseTimeValue(v, {});
            const w = wallMs(t.wall);
            if (t.isDate) return { wall: w, isDate: true };
            // a UTC UNTIL is compared as an instant with the occurrences of a DTSTART that has a zone
            return t.utc && sp.start.zone ? { wall: w + sp.start.zone.offsetAt(w), isDate: false, instant: w } : { wall: w, isDate: false };
          } catch { return undefined; }
        });
        if (rule) {
          usedRule = true;
          const slack = 2 * DAY;
          const wallShift = sp.start.wall - sp.start.ms; // wall - instant at DTSTART: used only to bound the search
          walls.push(...expandWall(rule, { start: sp.start.wall, from: wS - Math.max(dur, 0) - slack + wallShift, to: wE + slack + wallShift, limit: 5000, ...(!sp.start.isDate && sp.start.zone ? { toInstant: (x: number) => sp.start.zone!.toInstant(x) } : {}) }));
        }
      }
      for (const rd of propsOf(master, 'RDATE')) {
        if (rd.params['VALUE'] === 'PERIOD') continue;
        for (const v of rd.value.split(',')) { try { walls.push(momentOf({ ...rd, value: v }, zoneOf).wall); } catch { /* ignore */ } }
      }
      if (!usedRule && rrProp) { standalone(master, rrule); continue; } // unsupported rule: the base event only
      if (!rrProp) walls.unshift(sp.start.wall); // RDATE adds instances to DTSTART

      for (const w of walls) {
        if (out.length >= cap) break;
        const startMs = !sp.start.isDate && sp.start.zone ? sp.start.zone.toInstant(w) : w;
        const key = sp.start.isDate ? `d${startMs}` : `t${startMs}`;
        if (excluded.has(key)) continue;
        const ex = exceptions.get(key);
        if (ex) {
          handled.add(key);
          standalone(ex, rrule);
          continue;
        }
        // the end is the start plus the exact duration of the master, added to the local time of the start (what ical.js does):
        // 09:00 + 1 h is 10:00 local even on the day the clocks change
        const endMs = !sp.start.isDate && sp.start.zone ? sp.start.zone.toInstant(w + dur) : startMs + dur;
        if (!overlaps(startMs, endMs)) continue;
        out.push({ ev: make(master, startMs, endMs, sp.start, sp.endZone, sp.hasEnd, rrule), at: startMs });
      }
      // exceptions moved into the window from an original date that was not visited
      for (const [key, o] of exceptions) if (!handled.has(key)) standalone(o, rrule);
    }
  }
  out.sort((a, b) => a.at - b.at);
  return out.slice(0, cap).map((x) => x.ev);
}

/** Parses the VTODOs of an ICS object. */
export function parseTodos(ics: string, ctx: { listId: string; objectUrl: string }): Reminder[] {
  const root = parseIcal(ics);
  const zoneOf = zoneResolver(root);
  const out: Reminder[] = [];
  for (const t of subs(root, 'VTODO')) {
    const dueProp = prop(t, 'DUE');
    let due: string | undefined;
    if (dueProp) { try { due = isoOf(momentOf(dueProp, zoneOf)); } catch { /* unreadable DUE: omitted */ } }
    const prio = Number(plain(t, 'PRIORITY'));
    out.push(compact<Reminder>({
      id: encodeId(ctx.objectUrl), listId: ctx.listId, title: text(t, 'SUMMARY') ?? '', due,
      completed: upper(plain(t, 'STATUS')) === 'COMPLETED' || hasProp(t, 'COMPLETED'),
      notes: text(t, 'DESCRIPTION'), priority: Number.isFinite(prio) && prio > 0 ? prio : undefined,
    }));
  }
  return out;
}

/** True when the component list of a calendar collection mentions the given component. */
export function hasComponent(components: string[] | undefined, name: string): boolean {
  return (components ?? []).some((c) => c.toUpperCase() === name);
}

/* ----------------------------------------------------------------- patch */

const rawProp = (name: string, value: string, head = ''): IProp => ({ name, head, params: {}, value });

/** Sets the first property of that name, or appends one. `value` is written as given (escape TEXT before). */
function setRaw(c: IComp, name: string, value: string): void {
  const p = prop(c, name);
  if (p) p.value = value; else c.props.push(rawProp(name, value));
}

function replaceTimeProps(master: IComp, w: When): void {
  const lines = whenLines(w).map((l) => { const i = l.indexOf(':'); const head = l.slice(0, i); const semi = head.indexOf(';'); return rawProp(head.slice(0, semi === -1 ? undefined : semi), l.slice(i + 1), semi === -1 ? '' : head.slice(semi + 1)); });
  let at = master.props.findIndex((p) => p.name === 'DTSTART');
  master.props = master.props.filter((p) => p.name !== 'DTSTART' && p.name !== 'DTEND' && p.name !== 'DURATION');
  if (at === -1) at = master.props.length;
  master.props.splice(Math.min(at, master.props.length), 0, ...lines);
}

/** Applies a patch to the master VEVENT of an ICS object, leaving everything else (alarms, RRULE, attendees...) untouched. */
export function applyPatch(ics: string, patch: Partial<EventInput>, opts: { now?: Date } = {}): { ics: string; recurring: boolean } {
  const root = parseIcal(ics);
  const zoneOf = zoneResolver(root);
  const vevents = subs(root, 'VEVENT');
  const master = vevents.find((v) => !hasProp(v, 'RECURRENCE-ID')) ?? vevents[0];
  if (!master) throw new UserError('This object contains no event.');
  const recurring = hasProp(master, 'RRULE') || hasProp(master, 'RDATE');

  if (patch.title !== undefined) {
    const t = cleanText(patch.title).trim();
    if (!t) throw new UserError('An event needs a title.');
    setRaw(master, 'SUMMARY', escapeText(t));
  }
  for (const [key, name] of [['location', 'LOCATION'], ['description', 'DESCRIPTION']] as const) {
    const v = patch[key];
    if (v === undefined) continue;
    if (cleanText(v) === '') master.props = master.props.filter((p) => p.name !== name);
    else setRaw(master, name, escapeText(v));
  }

  if (patch.start !== undefined || patch.end !== undefined || patch.allDay !== undefined || patch.timezone !== undefined) {
    const sp = spanOf(master, zoneOf);
    if (!sp) throw new UserError('This event has no start time.');
    const wasAllDay = sp.start.isDate;
    const allDay = patch.allDay ?? wasAllDay;
    const oldZone = !wasAllDay && sp.start.zone ? sp.start.zone.tzid : undefined;
    const tz = patch.timezone ?? oldZone;
    const startIso = patch.start ?? isoOf(sp.start);
    let durationMs = sp.endMs - sp.start.ms;
    if (wasAllDay !== allDay) durationMs = allDay ? DAY : 3600000;
    const when = resolveWhen(startIso, patch.end !== undefined ? { endIso: patch.end } : { durationMs }, allDay, tz);
    if (when.tzid && !subs(root, 'VTIMEZONE').some((z) => prop(z, 'TZID')?.value === when.tzid)) {
      const vtz = subs(parseIcal(['BEGIN:VCALENDAR', ...buildVtimezoneLines(when.tzid, when.start.y), 'END:VCALENDAR'].join('\r\n')), 'VTIMEZONE')[0];
      if (vtz) {
        const at = root.comps.findIndex((c) => c.name !== 'VTIMEZONE');
        root.comps.splice(at === -1 ? root.comps.length : at, 0, vtz);
      }
    }
    replaceTimeProps(master, when);
  }

  if (patch.attendees !== undefined) {
    const wanted = new Map(patch.attendees.map((a) => { const x = cleanAttendee(a); return [x.toLowerCase(), x] as const; }));
    master.props = master.props.filter((p) => {
      if (p.name !== 'ATTENDEE') return true;
      const addr = p.value.replace(/^mailto:/i, '').trim().toLowerCase();
      if (wanted.has(addr)) { wanted.delete(addr); return true; }
      return false;
    });
    for (const addr of wanted.values()) master.props.push(rawProp('ATTENDEE', `mailto:${addr}`, 'PARTSTAT=NEEDS-ACTION'));
  }

  const stamp = icsUtcStamp(opts.now ?? new Date());
  setRaw(master, 'DTSTAMP', stamp);
  setRaw(master, 'LAST-MODIFIED', stamp);
  const seq = Number(prop(master, 'SEQUENCE')?.value ?? 0);
  setRaw(master, 'SEQUENCE', String((Number.isFinite(seq) ? seq : 0) + 1));

  return { ics: serializeComp(root).map(foldLine).join('\r\n') + '\r\n', recurring };
}
