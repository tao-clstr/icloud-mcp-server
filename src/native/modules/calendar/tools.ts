// MCP tools of the Calendar module. They only use the CalendarBackend interface.
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InvalidInputError } from "../../lib/errors.js";
import { ok } from "../../lib/result.js";
import { defineTool, type ToolContext, type ToolDef } from "../types.js";
import type { CalEvent, CalendarBackend, Recurrence } from "./backend.js";
import { computeFreeSlots, localZone } from "./free-time.js";

export const MAX_RANGE_DAYS = 366;
const DAY_MS = 86400000;

const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Validate an ISO 8601 date or date-time and return its approximate instant (offset-less values are read as UTC here; the helper does the exact work). */
export function checkIso(value: string, field: string): number {
  if (!ISO_RE.test(value)) throw new InvalidInputError(`${field} must be ISO 8601, e.g. 2026-03-05T14:30:00+01:00 or 2026-03-05 (got "${value}")`);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new InvalidInputError(`${field} is not a valid date: "${value}"`);
  return ms;
}

export function checkRange(start: string, end: string): void {
  const s = checkIso(start, "start");
  const e = checkIso(end, "end");
  if (e <= s && !/^\d{4}-\d{2}-\d{2}$/.test(end)) throw new InvalidInputError("end must be after start");
  if (e - s > (MAX_RANGE_DAYS + 1) * DAY_MS) throw new InvalidInputError(`The range must not exceed ${MAX_RANGE_DAYS} days; split it into several calls.`);
}

const dateField = (what: string) =>
  z.string().min(10).max(40).describe(`${what} ISO 8601 with UTC offset, e.g. 2026-03-05T14:30:00+01:00 (or YYYY-MM-DD). Without an offset it is read in the Mac's local time zone, or in \`timezone\` if given.`);

const limitField = z.number().int().min(1).max(200).default(50).describe("Maximum number of items to return (default 50, max 200).");

const recurrenceSchema = z
  .object({
    frequency: z.enum(["daily", "weekly", "monthly", "yearly"]).describe("Repeat unit."),
    interval: z.number().int().min(1).max(999).optional().describe("Every N units (default 1)."),
    daysOfWeek: z.array(z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"])).max(7).optional().describe("Weekly only: the days of the week."),
    count: z.number().int().min(1).max(5000).optional().describe("Total number of occurrences. Do not combine with until."),
    until: z.string().min(10).max(40).optional().describe("Last possible occurrence, ISO 8601. Do not combine with count."),
  })
  .describe("Simple recurrence rule. Omit for a one-off event.");

const spanDoc =
  "span `this_event` affects only the occurrence given by occurrenceDate; `future_events` affects that occurrence and every later one (the whole series if occurrenceDate is the first occurrence).";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function isDryRun(x: unknown): x is { dryRun: true } {
  return typeof x === "object" && x !== null && (x as { dryRun?: unknown }).dryRun === true;
}

export function fmtEvent(e: CalEvent): string {
  const when = e.allDay ? `${e.start.slice(0, 10)} (all day${e.end ? ` until ${e.end.slice(0, 10)} exclusive` : ""})` : `${e.start} -> ${e.end ?? "?"}`;
  const rec = e.isRecurring ? ` [recurring${e.occurrenceDate ? `, occurrenceDate=${e.occurrenceDate}` : ""}]` : "";
  return `- ${e.title} | ${when} | ${e.calendarName ?? e.calendarId}${e.location ? ` | ${e.location}` : ""} | id=${e.id}${rec}`;
}

function notApplied(message: string, details: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }], structuredContent: { error: "not_applied", message, ...details } };
}

export function buildCalendarTools(getBackend: (ctx: ToolContext) => CalendarBackend): ToolDef[] {
  const tools: ToolDef[] = [];

  tools.push(
    defineTool({
      name: "calendar_list_calendars",
      title: "List calendars",
      description:
        "List the calendars of the Calendar app: id, name, color (#RRGGBB), account, and readOnly (true for subscribed or shared read-only calendars, where events cannot be created or changed). Use the id as calendarId in other calendar tools.",
      inputSchema: {},
      annotations: { title: "List calendars", ...READ },
      write: false,
      async handler(_a, ctx) {
        const r = await getBackend(ctx).listCalendars();
        if (isDryRun(r)) return ok(r as unknown as Record<string, unknown>);
        return ok({ calendars: r }, r.map((c) => `- ${c.name} | id=${c.id}${c.color ? ` | ${c.color}` : ""}${c.account ? ` | ${c.account}` : ""}${c.readOnly ? " | read-only" : ""}`).join("\n") || "No calendars.");
      },
    }),
    defineTool({
      name: "calendar_list_events",
      title: "List events in a date range",
      description:
        "List event occurrences between start and end (required, at most 366 days apart), sorted by start. Recurring events are expanded into occurrences; each carries occurrenceDate, which calendar_get_event / calendar_update_event / calendar_delete_event need to target one occurrence. Times are ISO 8601 with the UTC offset of the event time zone plus `timezone`. All-day events start at local midnight and `end` is exclusive. A date-only `end` (YYYY-MM-DD) includes that whole day. Optional filters: calendarIds and a case-insensitive text match on title, location and notes. Returns total and truncated for paging with offset.",
      inputSchema: {
        start: dateField("Start of the range."),
        end: dateField("End of the range (exclusive; a date-only value includes that day)."),
        calendarIds: z.array(z.string().min(1).max(200)).max(20).optional().describe("Only these calendars (ids or exact names from calendar_list_calendars)."),
        text: z.string().max(200).optional().describe("Keep events whose title, location or notes contain this text."),
        timezone: z.string().max(64).optional().describe("IANA time zone used to read offset-less dates, e.g. Europe/Paris. Default: the Mac's time zone."),
        limit: limitField,
        offset: z.number().int().min(0).max(100000).default(0).describe("Number of events to skip (paging)."),
      },
      annotations: { title: "List events in a date range", ...READ },
      write: false,
      async handler(a, ctx) {
        checkRange(a.start, a.end);
        const r = await getBackend(ctx).listEvents(a);
        if (isDryRun(r)) return ok(r as unknown as Record<string, unknown>);
        const head = `${r.events.length} of ${r.total} event(s)${r.truncated ? " (truncated: raise offset or narrow the range)" : ""}`;
        return ok({ ...r }, `${head}\n${r.events.map(fmtEvent).join("\n")}`);
      },
    }),
    defineTool({
      name: "calendar_get_event",
      title: "Get an event",
      description:
        "Read one event by id. Accepts the eventIdentifier or the external identifier (uid). For a recurring event pass occurrenceDate (from calendar_list_events) to get that occurrence; without it the series' first occurrence is returned. Returns title, times with offset and timezone, location, notes (description), url, alarms, attendees, recurrence.",
      inputSchema: {
        id: z.string().min(1).max(500).describe("eventIdentifier (id) or external identifier (uid) of the event."),
        occurrenceDate: dateField("Start of the wanted occurrence (recurring events).").optional(),
      },
      annotations: { title: "Get an event", ...READ },
      write: false,
      async handler(a, ctx) {
        if (a.occurrenceDate) checkIso(a.occurrenceDate, "occurrenceDate");
        const e = await getBackend(ctx).getEvent({ id: a.id, occurrenceDate: a.occurrenceDate });
        if (isDryRun(e)) return ok(e as unknown as Record<string, unknown>);
        return ok({ event: e }, `${fmtEvent(e)}${e.description ? `\nNotes: ${e.description}` : ""}${e.url ? `\nURL: ${e.url}` : ""}`);
      },
    }),
    defineTool({
      name: "calendar_search_events",
      title: "Search events by text",
      description:
        "Find events whose title, location or notes contain the text (case-insensitive). The search window is start..end (at most 366 days); by default 183 days before to 183 days after now. Same output as calendar_list_events.",
      inputSchema: {
        text: z.string().min(1).max(200).describe("Text to look for."),
        start: dateField("Start of the search window (default: 183 days ago).").optional(),
        end: dateField("End of the search window (default: in 183 days).").optional(),
        calendarIds: z.array(z.string().min(1).max(200)).max(20).optional().describe("Only these calendars."),
        limit: limitField,
        offset: z.number().int().min(0).max(100000).default(0).describe("Number of events to skip (paging)."),
      },
      annotations: { title: "Search events by text", ...READ },
      write: false,
      async handler(a, ctx) {
        const now = Date.now();
        const start = a.start ?? new Date(now - 183 * DAY_MS).toISOString();
        const end = a.end ?? new Date(now + 183 * DAY_MS).toISOString();
        checkRange(start, end);
        const r = await getBackend(ctx).listEvents({ start, end, text: a.text, calendarIds: a.calendarIds, limit: a.limit, offset: a.offset });
        if (isDryRun(r)) return ok(r as unknown as Record<string, unknown>);
        return ok({ ...r }, `${r.events.length} of ${r.total} match(es) for "${a.text}"\n${r.events.map(fmtEvent).join("\n")}`);
      },
    }),
    defineTool({
      name: "calendar_find_free_time",
      title: "Find free time slots",
      description:
        "Compute free slots of at least durationMinutes between start and end (at most 366 days) from the busy events of the chosen calendars. Events marked free and canceled events are ignored; all-day events are ignored unless includeAllDay is true. Slots are ISO 8601 with offset in `timezone`.",
      inputSchema: {
        start: dateField("Start of the window."),
        end: dateField("End of the window."),
        durationMinutes: z.number().int().min(5).max(1440).describe("Minimum slot length in minutes."),
        calendarIds: z.array(z.string().min(1).max(200)).max(20).optional().describe("Only these calendars count as busy (default: all)."),
        includeAllDay: z.boolean().default(false).describe("Treat all-day events as busy."),
        timezone: z.string().max(64).optional().describe("IANA time zone for the output and for offset-less dates. Default: the Mac's time zone."),
        limit: z.number().int().min(1).max(200).default(20).describe("Maximum number of slots (default 20, max 200)."),
      },
      annotations: { title: "Find free time slots", ...READ },
      write: false,
      async handler(a, ctx) {
        checkRange(a.start, a.end);
        const backend = getBackend(ctx);
        const events: CalEvent[] = [];
        let offset = 0;
        let range = { start: a.start, end: a.end };
        for (let page = 0; page < 50; page++) {
          const r = await backend.listEvents({ start: a.start, end: a.end, calendarIds: a.calendarIds, limit: 200, offset, timezone: a.timezone });
          if (isDryRun(r)) return ok(r as unknown as Record<string, unknown>);
          range = r.range;
          events.push(...r.events);
          if (!r.truncated) break;
          offset += r.events.length;
        }
        const zone = a.timezone ?? localZone();
        const startMs = Date.parse(range.start);
        const endMs = Date.parse(range.end);
        const slots = computeFreeSlots(events, { startMs, endMs, durationMinutes: a.durationMinutes, includeAllDay: a.includeAllDay, timeZone: zone, limit: a.limit });
        return ok({ slots, timezone: zone, eventsConsidered: events.length }, slots.length ? slots.map((s) => `- ${s.start} -> ${s.end} (${s.minutes} min)`).join("\n") : "No free slot of that length.");
      },
    }),
  );

  tools.push(
    defineTool({
      name: "calendar_create_event",
      title: "Create an event",
      description:
        "Create an event. start is an ISO 8601 date-time with offset (or a date for an all-day event); end defaults to start + 1 hour (all-day: one day; for all-day events end is exclusive). Optional: location, description (notes), url, alarms (minutes before start), calendarId (default: the default calendar; read-only calendars are refused), simple recurrence. The event is read back from a fresh store and the result reports status `created` and verified. Events cannot have attendees added through EventKit.",
      inputSchema: {
        title: z.string().min(1).max(500).describe("Event title."),
        start: dateField("Start."),
        end: dateField("End (exclusive for all-day events).").optional(),
        allDay: z.boolean().optional().describe("All-day event. Defaults to true when start is a date without time."),
        timezone: z.string().max(64).optional().describe("IANA time zone of the event, e.g. Europe/Paris. Default: the Mac's time zone."),
        location: z.string().max(500).optional().describe("Location."),
        description: z.string().max(10000).optional().describe("Notes."),
        url: z.string().url().max(2000).optional().describe("URL attached to the event."),
        alarms: z.array(z.number().int().min(0).max(40320)).max(5).optional().describe("Alerts, as minutes before the start (e.g. [10, 1440])."),
        calendarId: z.string().max(200).optional().describe("Calendar id or exact name (see calendar_list_calendars)."),
        recurrence: recurrenceSchema.optional(),
      },
      annotations: { title: "Create an event", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      write: true,
      async handler(a, ctx) {
        checkIso(a.start, "start");
        if (a.end) checkIso(a.end, "end");
        const r = await getBackend(ctx).createEvent({ ...a, recurrence: a.recurrence as Recurrence | undefined });
        if (isDryRun(r)) return ok(r as unknown as Record<string, unknown>);
        if (!r.verified) return notApplied("The event was saved but could not be read back; check the calendar before retrying.", { ...r });
        return ok({ ...r }, `Created and verified:\n${fmtEvent(r.event)}`);
      },
    }),
    defineTool({
      name: "calendar_update_event",
      title: "Update an event",
      description:
        `Change fields of an event (only the fields you pass). null clears location, description or url. ${spanDoc} Default span: this_event; for a recurring event you must pass occurrenceDate with this_event. After saving, the event (and, for future_events, the later occurrences) is re-read from a fresh store: status is \`updated\` only if the change is really there, otherwise an error with status not_applied and the mismatching fields is returned. Read-only calendars are refused.`,
      inputSchema: {
        id: z.string().min(1).max(500).describe("eventIdentifier (id) or external identifier (uid)."),
        occurrenceDate: dateField("Start of the occurrence to change (required for recurring events with this_event).").optional(),
        span: z.enum(["this_event", "future_events"]).default("this_event").describe("this_event (default) or future_events."),
        title: z.string().min(1).max(500).optional().describe("New title."),
        start: dateField("New start.").optional(),
        end: dateField("New end (exclusive for all-day events).").optional(),
        allDay: z.boolean().optional().describe("Switch between all-day and timed."),
        timezone: z.string().max(64).optional().describe("IANA time zone of the event."),
        location: z.string().max(500).nullable().optional().describe("New location, or null to clear."),
        description: z.string().max(10000).nullable().optional().describe("New notes, or null to clear."),
        url: z.string().url().max(2000).nullable().optional().describe("New URL, or null to clear."),
        alarms: z.array(z.number().int().min(0).max(40320)).max(5).optional().describe("Replace alerts (minutes before start)."),
        calendarId: z.string().max(200).optional().describe("Move the event to this calendar."),
        recurrence: recurrenceSchema.nullable().optional(),
      },
      annotations: { title: "Update an event", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      write: true,
      async handler(a, ctx) {
        const { id, occurrenceDate, span, ...patch } = a;
        if (occurrenceDate) checkIso(occurrenceDate, "occurrenceDate");
        if (patch.start) checkIso(patch.start, "start");
        if (patch.end) checkIso(patch.end, "end");
        const r = await getBackend(ctx).updateEvent({ id, occurrenceDate }, patch as never, span);
        if (isDryRun(r)) return ok(r as unknown as Record<string, unknown>);
        if (r.status !== "updated") return notApplied(`Update NOT applied (${r.mismatches.join(", ") || "unknown reason"}). Re-read the event before trying again.`, { ...r });
        return ok({ ...r }, `Updated and verified (span ${r.span}):\n${r.event ? fmtEvent(r.event) : ""}`);
      },
    }),
    defineTool({
      name: "calendar_delete_event",
      title: "Delete an event",
      description:
        `Delete an event or part of a recurring series. span is REQUIRED: ${spanDoc} For a recurring event pass occurrenceDate. After deleting, the calendar is re-read from a fresh store: status is \`deleted\` only if no matching occurrence remains (remainingOccurrences = 0); otherwise an error with status not_deleted is returned. This cannot be undone. Read-only calendars are refused.`,
      inputSchema: {
        id: z.string().min(1).max(500).describe("eventIdentifier (id) or external identifier (uid)."),
        span: z.enum(["this_event", "future_events"]).describe("this_event: only the given occurrence. future_events: this and all later occurrences."),
        occurrenceDate: dateField("Start of the occurrence (required for recurring events with this_event).").optional(),
      },
      annotations: { title: "Delete an event", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      write: true,
      async handler(a, ctx) {
        if (a.occurrenceDate) checkIso(a.occurrenceDate, "occurrenceDate");
        const r = await getBackend(ctx).deleteEvent({ id: a.id, occurrenceDate: a.occurrenceDate }, a.span);
        if (isDryRun(r)) return ok(r as unknown as Record<string, unknown>);
        if (r.status !== "deleted") return notApplied(`Delete NOT applied: ${r.remainingOccurrences} occurrence(s) still present after the call (span ${r.span}).`, { ...r });
        return ok({ ...r }, `Deleted and verified (span ${r.span}, ${r.remainingOccurrences} remaining in the checked window).`);
      },
    }),
  );
  return tools;
}
