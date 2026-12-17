// Pure conversions between the native backends' shapes and the consumer contract's shapes.
import type { CalEvent as NativeEvent, Recurrence } from "../modules/calendar/backend.js";
import type { Priority, Reminder as NativeReminder } from "../modules/reminders/backend.js";
import type { CalEvent } from "./icloud-contract.js";
import type { ReminderFull } from "./types.js";

const BYDAY: Record<string, string> = { mon: "MO", tue: "TU", wed: "WE", thu: "TH", fri: "FR", sat: "SA", sun: "SU" };
const OCC = "#occ=";

/** RFC 5545 date or date-time (UTC) from an ISO 8601 value. */
function icsDate(iso: string): string {
  return iso.replace(/[-:]/g, "").replace(/\.\d+/, "");
}

/** "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5" (no RRULE: prefix). */
export function recurrenceToRule(r: Recurrence): string {
  const parts = [`FREQ=${r.frequency.toUpperCase()}`];
  if (r.interval && r.interval > 1) parts.push(`INTERVAL=${r.interval}`);
  if (r.daysOfWeek?.length) parts.push(`BYDAY=${r.daysOfWeek.map((d) => BYDAY[d] ?? d).join(",")}`);
  if (r.count) parts.push(`COUNT=${r.count}`);
  else if (r.until) parts.push(`UNTIL=${icsDate(r.until)}`);
  return parts.join(";");
}

/**
 * The consumer addresses an event by one opaque id. For an occurrence of a recurring event the id carries the occurrence
 * start, so that update/delete touch that occurrence only: `<eventIdentifier>#occ=<ISO start>`.
 */
export function encodeEventId(id: string, occurrenceDate?: string): string {
  return occurrenceDate ? `${id}${OCC}${occurrenceDate}` : id;
}

export function decodeEventId(id: string): { id: string; occurrenceDate?: string } {
  const i = id.lastIndexOf(OCC);
  return i > 0 ? { id: id.slice(0, i), occurrenceDate: id.slice(i + OCC.length) } : { id };
}

export function toContractEvent(e: NativeEvent): CalEvent {
  const attendees = (e.attendees ?? []).map((a) => a.email ?? a.name).filter((x): x is string => !!x);
  return {
    id: encodeEventId(e.id, e.occurrenceDate),
    calendarId: e.calendarId,
    uid: e.uid,
    title: e.title,
    start: e.start,
    ...(e.end !== undefined ? { end: e.end } : {}),
    allDay: e.allDay,
    ...(e.location !== undefined ? { location: e.location } : {}),
    ...(e.description !== undefined ? { description: e.description } : {}),
    ...(e.recurrence ? { recurrence: recurrenceToRule(e.recurrence) } : {}),
    ...(attendees.length ? { attendees } : {}),
    ...(e.url !== undefined ? { url: e.url } : {}),
    ...(e.etag !== undefined ? { etag: e.etag } : {}),
  };
}

/** EventKit/RFC 5545 priority (0 none, 1-4 high, 5 medium, 6-9 low) to the native label. */
export function priorityLabel(n: number): Priority {
  if (!Number.isInteger(n) || n < 0 || n > 9) throw new RangeError("priority must be an integer from 0 to 9");
  return n === 0 ? "none" : n <= 4 ? "high" : n === 5 ? "medium" : "low";
}

const LABEL_VALUE: Record<Priority, number> = { none: 0, high: 1, medium: 5, low: 9 };

export function toFullReminder(r: NativeReminder): ReminderFull {
  const priority = r.priorityValue ?? (r.priority ? LABEL_VALUE[r.priority] : undefined);
  return {
    id: r.id,
    listId: r.listId,
    title: r.title,
    completed: r.completed,
    ...(r.due !== undefined ? { due: r.due } : {}),
    ...(r.notes !== undefined ? { notes: r.notes } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(r.externalId !== undefined ? { externalId: r.externalId } : {}),
    ...(r.listName !== undefined ? { listName: r.listName } : {}),
    ...(r.url !== undefined ? { url: r.url } : {}),
    ...(r.completionDate !== undefined ? { completionDate: r.completionDate } : {}),
    ...(r.dueHasTime !== undefined ? { dueHasTime: r.dueHasTime } : {}),
  };
}

/** Bare names of the mailbox kinds a consumer may type, mapped to the native special-use. */
export const SPECIAL_USE_ALIASES: Record<string, string> = {
  inbox: "inbox", sent: "sent", "sent messages": "sent", "sent items": "sent", "sent mail": "sent",
  drafts: "drafts", draft: "drafts", trash: "trash", "deleted messages": "trash", "deleted items": "trash", bin: "trash",
  junk: "junk", spam: "junk", "junk e-mail": "junk", archive: "archive", "all mail": "all",
};
