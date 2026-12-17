// Input validation helpers: ISO 8601 due dates with explicit UTC offset, recurrence, priority.
import { z } from "zod";

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;

/** Normalise an ISO date or date-time to what the helper parses; null when invalid. Date-times need a UTC offset. */
export function normalizeDue(input: string): string | null {
  const s = input.trim();
  const d = DATE_ONLY.exec(s);
  if (d) {
    const dt = new Date(`${s}T00:00:00Z`);
    return Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== s ? null : s;
  }
  const m = DATE_TIME.exec(s);
  if (!m) return null;
  let tz = m[8]!.toUpperCase();
  if (tz !== "Z" && !tz.includes(":")) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
  const out = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? "00"}${m[7] ?? ""}${tz}`;
  const dt = new Date(out);
  if (Number.isNaN(dt.getTime())) return null;
  // Reject rollover such as 2030-02-31T10:00:00Z.
  if (new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`).toISOString().slice(0, 10) !== `${m[1]}-${m[2]}-${m[3]}`) return null;
  return out;
}

export const hasTime = (s: string): boolean => s.includes("T");

const DUE_HELP = `ISO 8601: "YYYY-MM-DD" for an all-day date, or "YYYY-MM-DDTHH:MM:SS+01:00" / "...Z" for a date-time. A UTC offset is required on date-times.`;

export const dueString = (what: string) =>
  z.string().max(40).describe(`${what}. ${DUE_HELP}`).transform((v, ctx) => {
    const n = normalizeDue(v);
    if (n === null) {
      ctx.addIssue({ code: "custom", message: `Invalid date "${v}". ${DUE_HELP}` });
      return z.NEVER;
    }
    return n;
  });

export const dateTimeString = (what: string) =>
  dueString(what).refine((v) => hasTime(v), { message: `${what} must be a date-time with a UTC offset, not a bare date` });

export const prioritySchema = z.enum(["none", "low", "medium", "high"]);

export const recurrenceSchema = z
  .object({
    frequency: z.enum(["daily", "weekly", "monthly", "yearly"]).describe("Repeat unit."),
    interval: z.number().int().min(1).max(999).optional().describe("Every N units (default 1)."),
    count: z.number().int().min(1).max(9999).optional().describe("Stop after N occurrences. Not with `until`."),
    until: z.string().max(40).optional().describe("Last day, YYYY-MM-DD. Not with `count`."),
  })
  .refine((r) => !(r.count !== undefined && r.until !== undefined), { message: "Give either count or until, not both" })
  .refine((r) => r.until === undefined || /^\d{4}-\d{2}-\d{2}$/.test(r.until) && normalizeDue(r.until) !== null, { message: "until must be a valid YYYY-MM-DD date" });

export const urlSchema = z
  .string()
  .max(2048)
  .refine((v) => { try { return new URL(v).protocol !== ""; } catch { return false; } }, { message: "Not a valid URL" });

export const idSchema = z.string().min(1).max(256).describe("Reminder id as returned by reminders_list / reminders_get (`id`, or the cross-device `externalId`).");
