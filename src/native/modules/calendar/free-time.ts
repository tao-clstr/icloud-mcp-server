// Pure free-slot computation (no I/O) on top of any CalendarBackend.
import type { CalEvent } from "./backend.js";

export interface Slot { start: string; end: string; minutes: number }

export interface FreeTimeOptions {
  /** Milliseconds since epoch. */
  startMs: number;
  endMs: number;
  durationMinutes: number;
  includeAllDay?: boolean;
  timeZone?: string;
  limit?: number;
}

export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** ISO 8601 with the UTC offset the time zone has at that instant (DST aware). */
export function formatInZone(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "longOffset",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const off = get("timeZoneName"); // "GMT", "GMT+01:00", "GMT-05:00"
  const raw = off.replace("GMT", "");
  const offset = raw === "" || raw === "+00:00" || raw === "-00:00" ? "Z" : raw;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}${offset}`;
}

export function busyIntervals(events: CalEvent[], includeAllDay: boolean): [number, number][] {
  const out: [number, number][] = [];
  for (const e of events) {
    if (e.allDay && !includeAllDay) continue;
    if (e.availability === "free" || e.status === "canceled") continue;
    const s = Date.parse(e.start);
    const en = Date.parse(e.end ?? e.start);
    if (Number.isNaN(s) || Number.isNaN(en) || en <= s) continue;
    out.push([s, en]);
  }
  return out;
}

export function computeFreeSlots(events: CalEvent[], o: FreeTimeOptions): Slot[] {
  const zone = o.timeZone ?? localZone();
  const busy = busyIntervals(events, o.includeAllDay ?? false)
    .map(([s, e]) => [Math.max(s, o.startMs), Math.min(e, o.endMs)] as [number, number])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  const need = o.durationMinutes * 60000;
  const slots: Slot[] = [];
  let cursor = o.startMs;
  const push = (s: number, e: number) => {
    if (e - s >= need) slots.push({ start: formatInZone(s, zone), end: formatInZone(e, zone), minutes: Math.floor((e - s) / 60000) });
  };
  for (const [s, e] of busy) {
    if (s > cursor) push(cursor, s);
    cursor = Math.max(cursor, e);
  }
  if (cursor < o.endMs) push(cursor, o.endMs);
  return slots.slice(0, o.limit ?? 20);
}
