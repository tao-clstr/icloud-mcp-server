// Calendar module tests: pure TypeScript tests, then end-to-end tests against the compiled Swift helper in its synthetic
// "fake" mode (APPLE_MCP_HELPER_FAKE=1). The helper tests are skipped when no helper binary supporting calendar is available.
// Nothing here talks to the real EventKit or asks for any permission.
import { test, before, after, afterEach } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./helpers/legacy.js";
import { isToolExposed } from "../../src/native/server.js";
import { resolveHelperPath } from "../../src/native/lib/helper.js";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../src/native/lib/errors.js";
import { module as calendar, selectBackend } from "../../src/native/modules/calendar/index.js";
import { createNativeBackend } from "../../src/native/modules/calendar/native.js";
import { checkIso, checkRange } from "../../src/native/modules/calendar/tools.js";
import { computeFreeSlots, formatInZone } from "../../src/native/modules/calendar/free-time.js";
import type { CalEvent } from "../../src/native/modules/calendar/backend.js";

const ctx = { config: loadConfig({ APPLE_MCP_CONFIG: "/nonexistent/config.json" } as NodeJS.ProcessEnv), appConfig: {}, log: () => {} };
const tool = (name: string) => {
  const t = calendar.tools.find((x) => x.name === name);
  assert.ok(t, `missing tool ${name}`);
  return t;
};

// ---------- pure tests ----------

test("tools: four explicit annotations, reads are readOnly, writes are flagged", () => {
  const names = calendar.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "calendar_create_event", "calendar_delete_event", "calendar_find_free_time", "calendar_get_event", "calendar_list_calendars",
    "calendar_list_events", "calendar_search_events", "calendar_status", "calendar_update_event",
  ]);
  for (const t of calendar.tools) {
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
    if (!t.write) assert.deepEqual([t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.idempotentHint], [true, false, true], t.name);
    else assert.equal(t.annotations.readOnlyHint, false, t.name);
  }
  for (const n of ["calendar_create_event", "calendar_update_event", "calendar_delete_event"]) assert.equal(tool(n).write, true);
  assert.equal(tool("calendar_delete_event").annotations.destructiveHint, true);
});

test("readOnly mode hides every write tool", () => {
  const cfg = loadConfig({ APPLE_MCP_CONFIG: "/nonexistent/config.json", APPLE_MCP_READONLY: "1" } as NodeJS.ProcessEnv);
  const exposed = calendar.tools.filter((t) => isToolExposed(t, cfg)).map((t) => t.name);
  assert.ok(exposed.includes("calendar_list_events"));
  for (const n of ["calendar_create_event", "calendar_update_event", "calendar_delete_event"]) assert.ok(!exposed.includes(n), n);
});

test("delete requires an explicit span; update defaults to this_event; list limit is bounded", () => {
  const del = tool("calendar_delete_event").inputSchema as Record<string, import("zod").ZodType>;
  assert.equal(del.span!.safeParse(undefined).success, false);
  assert.equal(del.span!.safeParse("future_events").success, true);
  assert.equal(del.span!.safeParse("all").success, false);
  const upd = tool("calendar_update_event").inputSchema as Record<string, import("zod").ZodType>;
  assert.equal(upd.span!.parse(undefined), "this_event");
  const list = tool("calendar_list_events").inputSchema as Record<string, import("zod").ZodType>;
  assert.equal(list.limit!.parse(undefined), 50);
  assert.equal(list.limit!.safeParse(201).success, false);
});

test("date validation: ISO only, range bounded to 366 days", () => {
  assert.doesNotThrow(() => checkIso("2026-03-05T14:30:00+01:00", "start"));
  assert.doesNotThrow(() => checkIso("2026-03-05", "start"));
  assert.throws(() => checkIso("tomorrow", "start"), InvalidInputError);
  assert.throws(() => checkIso("2026-13-45", "start"), InvalidInputError);
  assert.doesNotThrow(() => checkRange("2026-01-01T00:00:00Z", "2026-12-31T00:00:00Z"));
  assert.throws(() => checkRange("2026-01-01T00:00:00Z", "2028-01-01T00:00:00Z"), /366/);
  assert.throws(() => checkRange("2026-03-02T00:00:00Z", "2026-03-01T00:00:00Z"), /after start/);
});

test("formatInZone follows DST: same wall clock, different offsets", () => {
  assert.equal(formatInZone(Date.parse("2026-03-02T14:00:00Z"), "America/New_York"), "2026-03-02T09:00:00-05:00");
  assert.equal(formatInZone(Date.parse("2026-03-09T13:00:00Z"), "America/New_York"), "2026-03-09T09:00:00-04:00");
  assert.equal(formatInZone(Date.parse("2026-03-28T06:00:00Z"), "Europe/Paris"), "2026-03-28T07:00:00+01:00");
  assert.equal(formatInZone(Date.parse("2026-03-29T05:00:00Z"), "Europe/Paris"), "2026-03-29T07:00:00+02:00");
  assert.equal(formatInZone(Date.parse("2026-03-29T05:00:00Z"), "UTC"), "2026-03-29T05:00:00Z");
});

const ev = (start: string, end: string, extra: Partial<CalEvent> = {}): CalEvent => ({ id: start, calendarId: "c", uid: start, title: "t", start, end, allDay: false, ...extra });

test("computeFreeSlots: gaps, clipping, merging, free/all-day/canceled handling", () => {
  const events = [
    ev("2026-03-02T09:00:00Z", "2026-03-02T10:00:00Z"),
    ev("2026-03-02T09:30:00Z", "2026-03-02T11:00:00Z"), // overlaps: merged
    ev("2026-03-02T12:00:00Z", "2026-03-02T12:20:00Z", { availability: "free" }), // ignored
    ev("2026-03-02T00:00:00Z", "2026-03-03T00:00:00Z", { allDay: true }), // ignored by default
    ev("2026-03-02T13:00:00Z", "2026-03-02T14:00:00Z", { status: "canceled" }), // ignored
    ev("2026-03-02T15:00:00Z", "2026-03-02T16:00:00Z"),
  ];
  const slots = computeFreeSlots(events, { startMs: Date.parse("2026-03-02T08:00:00Z"), endMs: Date.parse("2026-03-02T17:00:00Z"), durationMinutes: 60, timeZone: "UTC" });
  assert.deepEqual(slots.map((s) => [s.start, s.end, s.minutes]), [
    ["2026-03-02T08:00:00Z", "2026-03-02T09:00:00Z", 60],
    ["2026-03-02T11:00:00Z", "2026-03-02T15:00:00Z", 240],
    ["2026-03-02T16:00:00Z", "2026-03-02T17:00:00Z", 60],
  ]);
  const withAllDay = computeFreeSlots(events, { startMs: Date.parse("2026-03-02T08:00:00Z"), endMs: Date.parse("2026-03-02T17:00:00Z"), durationMinutes: 5, includeAllDay: true, timeZone: "UTC" });
  assert.equal(withAllDay.length, 0);
});

test("selectBackend: default native, unknown backend rejected", () => {
  assert.equal(selectBackend({}).name, "native");
  assert.equal(selectBackend({ backend: "native" }).name, "native");
  assert.throws(() => selectBackend({ backend: "caldav" }), InvalidInputError);
});

test("dry-run: write tools never reach the helper and forward span / ids as JSON payload", async () => {
  process.env.APPLE_MCP_DRY_RUN = "1";
  try {
    const r = await tool("calendar_delete_event").handler({ id: "abc", span: "future_events", occurrenceDate: "2026-03-09T09:00:00-04:00" }, ctx);
    const s = r.structuredContent as { dryRun: boolean; command: string; payload: Record<string, unknown> };
    assert.equal(s.dryRun, true);
    assert.equal(s.command, "calendar.deleteEvent");
    assert.equal(s.payload.span, "future_events");
    assert.equal(s.payload.id, "abc");
    const c = (await tool("calendar_create_event").handler({ title: "x", start: "2026-03-05T10:00:00+01:00" }, ctx)).structuredContent as { command: string };
    assert.equal(c.command, "calendar.createEvent");
    const st = await calendar.status(ctx.config);
    assert.equal(st.app, "calendar");
  } finally { delete process.env.APPLE_MCP_DRY_RUN; }
});

test("tool input is validated before reaching the helper", async () => {
  process.env.APPLE_MCP_DRY_RUN = "1";
  try {
    await assert.rejects(tool("calendar_list_events").handler({ start: "2026-01-01", end: "2028-01-01", limit: 50, offset: 0 }, ctx), InvalidInputError);
    await assert.rejects(tool("calendar_get_event").handler({ id: "x", occurrenceDate: "soon" }, ctx), InvalidInputError);
  } finally { delete process.env.APPLE_MCP_DRY_RUN; }
});

// ---------- helper tests (synthetic fake backend) ----------

const helperPath = resolveHelperPath();
let supported = false;
if (helperPath) {
  try {
    const out = execFileSync(helperPath, ["calendar.authStatus"], { input: "{}", env: { ...process.env, APPLE_MCP_HELPER_FAKE: "1" }, encoding: "utf8", timeout: 20000 });
    supported = JSON.parse(out).ok === true;
  } catch { supported = false; }
}
const skip = supported ? false : "no Swift helper binary with calendar support (run npm run build:helper or set APPLE_MCP_HELPER)";

let dir = "";
before(() => { dir = mkdtempSync(join(tmpdir(), "apple-mcp-cal-")); });
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
let n = 0;
function freshState(): void {
  process.env.APPLE_MCP_HELPER_FAKE = "1";
  process.env.APPLE_MCP_HELPER_FAKE_STATE = join(dir, `state-${++n}.json`);
  delete process.env.APPLE_MCP_HELPER_FAKE_AUTH;
}
afterEach(() => { delete process.env.APPLE_MCP_HELPER_FAKE; delete process.env.APPLE_MCP_HELPER_FAKE_STATE; delete process.env.APPLE_MCP_HELPER_FAKE_AUTH; });

const api = () => createNativeBackend();
const MARCH = { start: "2026-03-01", end: "2026-03-31", timezone: "UTC", limit: 200 };

test("helper: calendars have name, color, readOnly, components", { skip }, async () => {
  freshState();
  const cals = await api().listCalendars();
  assert.deepEqual(cals.map((c) => c.name).sort(), ["Holidays", "Personal", "Work"]);
  const holidays = cals.find((c) => c.name === "Holidays")!;
  assert.equal(holidays.readOnly, true);
  assert.deepEqual(holidays.components, ["VEVENT"]);
  assert.match(cals.find((c) => c.name === "Work")!.color ?? "", /^#[0-9A-F]{6}$/);
});

test("helper: timed AND all-day events both come back with start/end (regression: timed events vanishing)", { skip }, async () => {
  freshState();
  const r = await api().listEvents(MARCH);
  const dentist = r.events.find((e) => e.title === "Dentist")!;
  assert.equal(dentist.allDay, false);
  assert.equal(dentist.start, "2026-03-05T14:30:00+01:00");
  assert.equal(dentist.end, "2026-03-05T15:15:00+01:00");
  assert.equal(dentist.timezone, "Europe/Paris");
  assert.equal(dentist.location, "12 Example Street, Paris");
  assert.equal(dentist.description, "Bring the insurance card");
  assert.deepEqual(dentist.alarms, [{ minutesBefore: 60 }]);
  const dayOff = r.events.find((e) => e.title === "Company day off")!;
  assert.equal(dayOff.allDay, true);
  assert.equal(dayOff.start, "2026-03-10T00:00:00Z");
  assert.equal(dayOff.end, "2026-03-11T00:00:00Z");
  const trip = r.events.find((e) => e.title === "Weekend trip")!;
  assert.equal(trip.end, "2026-03-16T00:00:00Z");
  const review = r.events.find((e) => e.title === "Project review")!;
  assert.equal(review.attendees?.length, 2);
  assert.equal(review.attendees?.[0]?.email, "alice@example.com");
  const sorted = [...r.events].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  assert.deepEqual(r.events.map((e) => e.id), sorted.map((e) => e.id));
});

test("helper: DST - wall clock stays, offset changes (US 8 March, EU 29 March 2026)", { skip }, async () => {
  freshState();
  const r = await api().listEvents(MARCH);
  const standups = r.events.filter((e) => e.title === "Team standup").map((e) => e.start);
  assert.deepEqual(standups.slice(0, 3), ["2026-03-02T09:00:00-05:00", "2026-03-09T09:00:00-04:00", "2026-03-16T09:00:00-04:00"]);
  const runs = r.events.filter((e) => e.title === "Morning run").map((e) => e.start);
  assert.deepEqual(runs, ["2026-03-27T07:00:00+01:00", "2026-03-28T07:00:00+01:00", "2026-03-29T07:00:00+02:00", "2026-03-30T07:00:00+02:00", "2026-03-31T07:00:00+02:00"]);
  assert.ok(r.events.filter((e) => e.title === "Morning run").every((e) => e.timezone === "Europe/Paris"));
});

test("helper: range rules, text filter, calendar filter, paging", { skip }, async () => {
  freshState();
  await assert.rejects(api().listEvents({ start: "2026-01-01", end: "2028-01-01", timezone: "UTC" }), /366/);
  const byText = await api().listEvents({ ...MARCH, text: "DENTIST" });
  assert.deepEqual(byText.events.map((e) => e.title), ["Dentist"]);
  const notes = await api().listEvents({ ...MARCH, text: "insurance" });
  assert.equal(notes.total, 1);
  const work = await api().listEvents({ ...MARCH, calendarIds: ["Work"] });
  assert.ok(work.events.length > 0 && work.events.every((e) => e.calendarName === "Work"));
  const p1 = await api().listEvents({ ...MARCH, limit: 3, offset: 0 });
  const p2 = await api().listEvents({ ...MARCH, limit: 3, offset: 3 });
  assert.equal(p1.events.length, 3);
  assert.equal(p1.truncated, true);
  assert.notEqual(p1.events[0]!.start + p1.events[0]!.id, p2.events[0]!.start + p2.events[0]!.id);
  const day = await api().listEvents({ start: "2026-03-10", end: "2026-03-10", timezone: "UTC" }); // date-only end includes the day
  assert.ok(day.events.some((e) => e.title === "Company day off"));
});

test("helper: get by id, by external uid + occurrenceDate, and not found", { skip }, async () => {
  freshState();
  const first = await api().getEvent({ id: "fake-evt-dentist" });
  assert.equal(first.title, "Dentist");
  const viaUid = await api().getEvent({ id: "fake-uid-dentist@example.invalid" });
  assert.equal(viaUid.id, first.id);
  const occ = await api().getEvent({ id: "fake-uid-standup@example.invalid", occurrenceDate: "2026-03-09T09:00:00-04:00" });
  assert.equal(occ.start, "2026-03-09T09:00:00-04:00");
  assert.equal(occ.occurrenceDate, "2026-03-09T09:00:00-04:00");
  assert.equal(occ.isRecurring, true);
  assert.equal(occ.recurrence?.frequency, "weekly");
  await assert.rejects(api().getEvent({ id: "fake-evt-standup", occurrenceDate: "2026-03-10T09:00:00-04:00" }), NotFoundError);
  await assert.rejects(api().getEvent({ id: "does-not-exist" }), NotFoundError);
});

test("helper: create timed, all-day and recurring events; they persist and are readable", { skip }, async () => {
  freshState();
  const timed = await api().createEvent({ title: "Synthetic lunch", start: "2026-03-20T12:00:00+01:00", end: "2026-03-20T13:00:00+01:00", timezone: "Europe/Paris", location: "Cafe", alarms: [15], calendarId: "Work", url: "https://example.com/x" });
  assert.equal(timed.status, "created");
  assert.equal(timed.verified, true);
  assert.equal(timed.event.calendarName, "Work");
  const allDay = await api().createEvent({ title: "Synthetic day", start: "2026-03-21", timezone: "UTC" });
  assert.equal(allDay.event.allDay, true);
  assert.equal(allDay.event.start, "2026-03-21T00:00:00Z");
  assert.equal(allDay.event.end, "2026-03-22T00:00:00Z");
  const rec = await api().createEvent({ title: "Synthetic weekly", start: "2026-03-02T08:00:00+01:00", timezone: "Europe/Paris", recurrence: { frequency: "weekly", daysOfWeek: ["mon", "thu"], count: 4 } });
  const listed = await api().listEvents({ ...MARCH, text: "Synthetic" });
  const weekly = listed.events.filter((e) => e.title === "Synthetic weekly").map((e) => e.start.slice(0, 10));
  assert.deepEqual(weekly, ["2026-03-02", "2026-03-05", "2026-03-09", "2026-03-12"]);
  assert.equal(listed.events.filter((e) => e.title === "Synthetic lunch")[0]!.url, "https://example.com/x");
  assert.equal((await api().getEvent({ id: rec.event.id })).title, "Synthetic weekly");
});

test("helper: validation errors are clear", { skip }, async () => {
  freshState();
  await assert.rejects(api().createEvent({ title: "x", start: "2026-03-05T10:00:00Z", end: "2026-03-05T09:00:00Z" }), /end must be after start/);
  await assert.rejects(api().createEvent({ title: "x", start: "2026-03-05T10:00:00Z", timezone: "Mars/Base" }), /Unknown time zone/);
  await assert.rejects(api().createEvent({ title: "x", start: "2026-03-05T10:00:00Z", recurrence: { frequency: "daily", count: 2, until: "2026-04-01" } }), /either count or until/);
});

test("helper: read-only (subscribed) calendars refuse writes with a clear error", { skip }, async () => {
  freshState();
  await assert.rejects(api().createEvent({ title: "x", start: "2026-03-05T10:00:00Z", calendarId: "Holidays" }), /read_only_calendar/);
  await assert.rejects(api().deleteEvent({ id: "fake-evt-mayday" }, "this_event"), /read_only_calendar/);
  await assert.rejects(api().updateEvent({ id: "fake-evt-mayday" }, { title: "y" }, "this_event"), /read_only_calendar/);
  assert.equal((await api().getEvent({ id: "fake-evt-mayday" })).title, "Public holiday");
});

test("helper: update this_event changes ONE occurrence and verifies it", { skip }, async () => {
  freshState();
  const occ = "2026-03-09T09:00:00-04:00";
  await assert.rejects(api().updateEvent({ id: "fake-evt-standup" }, { title: "Moved" }, "this_event"), /occurrenceDate is required/);
  const r = await api().updateEvent({ id: "fake-evt-standup", occurrenceDate: occ }, { title: "Standup (special)", start: "2026-03-09T10:00:00-04:00", location: null }, "this_event");
  assert.equal(r.status, "updated");
  assert.deepEqual(r.mismatches, []);
  assert.equal(r.event?.title, "Standup (special)");
  assert.equal(r.event?.start, "2026-03-09T10:00:00-04:00");
  assert.equal(r.event?.end, "2026-03-09T10:30:00-04:00"); // duration kept
  assert.equal(r.event?.location, undefined);
  const list = await api().listEvents({ ...MARCH, text: "standup" });
  const titles = list.events.map((e) => `${e.start.slice(0, 13)} ${e.title}`);
  assert.ok(titles.includes("2026-03-09T10 Standup (special)"));
  assert.ok(titles.includes("2026-03-02T09 Team standup"));
  assert.ok(titles.includes("2026-03-16T09 Team standup"));
  assert.ok(!titles.includes("2026-03-09T09 Team standup"));
});

test("helper: update future_events changes this and later occurrences only, series split verified", { skip }, async () => {
  freshState();
  const r = await api().updateEvent({ id: "fake-evt-standup", occurrenceDate: "2026-03-16T09:00:00-04:00" }, { title: "Standup v2" }, "future_events");
  assert.equal(r.status, "updated");
  assert.ok(r.seriesOccurrencesChecked > 10);
  assert.equal(r.seriesOccurrencesChecked, r.seriesOccurrencesMatching);
  const list = await api().listEvents({ ...MARCH, text: "standup" });
  const t = list.events.map((e) => `${e.start.slice(0, 10)} ${e.title}`);
  assert.deepEqual(t.slice(0, 4), ["2026-03-02 Team standup", "2026-03-09 Team standup", "2026-03-16 Standup v2", "2026-03-23 Standup v2"]);
});

test("helper: delete this_event removes only that occurrence and reports it honestly", { skip }, async () => {
  freshState();
  const r = await api().deleteEvent({ id: "fake-evt-standup", occurrenceDate: "2026-03-09T09:00:00-04:00" }, "this_event");
  assert.equal(r.status, "deleted");
  assert.equal(r.verified, true);
  assert.equal(r.remainingOccurrences, 0);
  const starts = (await api().listEvents({ ...MARCH, text: "standup" })).events.map((e) => e.start.slice(0, 10));
  assert.deepEqual(starts.slice(0, 3), ["2026-03-02", "2026-03-16", "2026-03-23"]);
  await assert.rejects(api().deleteEvent({ id: "fake-evt-standup" }, "this_event"), /occurrenceDate is required/);
});

test("helper: delete future_events truncates the series; from the first occurrence it deletes the whole series", { skip }, async () => {
  freshState();
  const r = await api().deleteEvent({ id: "fake-evt-standup", occurrenceDate: "2026-03-16T09:00:00-04:00" }, "future_events");
  assert.equal(r.status, "deleted");
  assert.equal(r.remainingOccurrences, 0);
  const starts = (await api().listEvents({ start: "2026-03-01", end: "2027-02-01", timezone: "UTC", text: "standup", limit: 200 })).events.map((e) => e.start.slice(0, 10));
  assert.deepEqual(starts, ["2026-03-02", "2026-03-09"]);
  const all = await api().deleteEvent({ id: "fake-uid-run@example.invalid", occurrenceDate: "2026-03-27T07:00:00+01:00" }, "future_events");
  assert.equal(all.status, "deleted");
  assert.equal((await api().listEvents({ ...MARCH, text: "Morning run" })).total, 0);
  await assert.rejects(api().getEvent({ id: "fake-evt-run" }), NotFoundError);
});

test("helper: delete a one-off event; deleting twice is not_found, never a false 'deleted'", { skip }, async () => {
  freshState();
  const r = await api().deleteEvent({ id: "fake-evt-dentist" }, "this_event");
  assert.equal(r.status, "deleted");
  await assert.rejects(api().deleteEvent({ id: "fake-evt-dentist" }, "this_event"), NotFoundError);
});

test("helper: authorization is checked passively and enforced", { skip }, async () => {
  freshState();
  assert.equal((await api().authStatus()).status, "granted");
  process.env.APPLE_MCP_HELPER_FAKE_AUTH = "denied";
  assert.equal((await api().authStatus()).status, "denied");
  await assert.rejects(api().listCalendars(), (e: unknown) => e instanceof PermissionNeededError && /Privacy & Security > Calendars/.test(e.instruction));
  const st = await calendar.status(ctx.config);
  assert.equal(st.permission, "denied");
  assert.match(st.fix ?? "", /Calendars/);
  process.env.APPLE_MCP_HELPER_FAKE_AUTH = "not_determined";
  assert.equal((await calendar.status(ctx.config)).permission, "unknown");
  delete process.env.APPLE_MCP_HELPER_FAKE_AUTH;
  const ok = await calendar.status(ctx.config);
  assert.equal(ok.available, true);
  assert.equal(ok.permission, "granted");
});

test("helper: stdout is exactly one JSON envelope, payload comes from stdin only", { skip }, () => {
  freshState();
  const out = execFileSync(helperPath!, ["calendar.listCalendars"], { input: "{}", env: process.env, encoding: "utf8" });
  assert.equal(out.trim().split("\n").length, 1);
  assert.equal(JSON.parse(out).ok, true);
  const bad = execFileSync(helperPath!, ["calendar.nope"], { input: "{}", env: process.env, encoding: "utf8" });
  assert.equal(JSON.parse(bad).error.code, "invalid");
  const garbage = execFileSync(helperPath!, ["calendar.listEvents"], { input: "not json", env: process.env, encoding: "utf8" });
  assert.equal(JSON.parse(garbage).ok, false);
});

test("helper: a call that exceeds the TypeScript timeout is killed and rejected", { skip }, async () => {
  freshState();
  await assert.rejects(createNativeBackend({ timeoutMs: 1 }).listCalendars(), /timed out/);
});

test("helper: free time over the synthetic week", { skip }, async () => {
  freshState();
  const evs = (await api().listEvents({ start: "2026-03-04T08:00:00+01:00", end: "2026-03-04T20:00:00+01:00", limit: 200 })).events;
  const slots = computeFreeSlots(evs, { startMs: Date.parse("2026-03-04T08:00:00+01:00"), endMs: Date.parse("2026-03-04T20:00:00+01:00"), durationMinutes: 60, timeZone: "Europe/Paris" });
  assert.deepEqual(slots.map((s) => [s.start, s.end]), [["2026-03-04T08:00:00+01:00", "2026-03-04T16:00:00+01:00"], ["2026-03-04T17:00:00+01:00", "2026-03-04T20:00:00+01:00"]]);
});
