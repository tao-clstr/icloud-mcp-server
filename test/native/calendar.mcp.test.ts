// End-to-end over MCP stdio: the real server (APPLE_MCP_APPS=calendar) driving the real Swift helper in synthetic fake mode.
// Skipped when no helper binary with calendar support is available. No permission is ever requested.
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveHelperPath } from "../../src/native/lib/helper.js";

const helper = resolveHelperPath();
let supported = false;
if (helper) {
  try {
    supported = JSON.parse(execFileSync(helper, ["calendar.authStatus"], { input: "{}", env: { ...process.env, APPLE_MCP_HELPER_FAKE: "1" }, encoding: "utf8", timeout: 20000 })).ok === true;
  } catch { supported = false; }
}
const skip = supported ? false : "no Swift helper binary with calendar support";

async function withClient(extra: Record<string, string>, fn: (c: Client) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-cal-mcp-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "test/native/helpers/stdio-server.ts"],
    env: {
      ...(process.env as Record<string, string>), APPLE_MCP_CONFIG: "/nonexistent/config.json", APPLE_MCP_APPS: "calendar",
      APPLE_MCP_HELPER_FAKE: "1", APPLE_MCP_HELPER_FAKE_STATE: join(dir, "state.json"), ...extra,
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "calendar-test", version: "0.0.0" });
  await client.connect(transport);
  try { await fn(client); } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
}

type Res = { isError?: boolean; structuredContent?: Record<string, any> };
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await c.callTool({ name, arguments: args })) as Res;

test("mcp: only calendar tools, annotations complete, status granted", { skip }, async () => {
  await withClient({}, async (c) => {
    const { tools } = await c.listTools();
    assert.ok(tools.every((t) => t.name.startsWith("calendar_")));
    assert.equal(tools.length, 9);
    for (const t of tools) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations?.[k], "boolean", `${t.name}.${k}`);
    const st = await call(c, "calendar_status");
    assert.equal(st.structuredContent?.permission, "granted");
    assert.equal(st.structuredContent?.available, true);
  });
});

test("mcp: list, create, update and delete with span round trip", { skip }, async () => {
  await withClient({}, async (c) => {
    const list = await call(c, "calendar_list_events", { start: "2026-03-01", end: "2026-03-31", timezone: "UTC", text: "standup", limit: 200 });
    assert.equal(list.isError ?? false, false);
    const occ = list.structuredContent!.events[1];
    assert.equal(occ.start, "2026-03-09T09:00:00-04:00");

    const created = await call(c, "calendar_create_event", { title: "MCP synthetic", start: "2026-03-18T15:00:00+01:00", timezone: "Europe/Paris", calendarId: "Personal" });
    assert.equal(created.structuredContent?.status, "created");
    const newId = created.structuredContent!.event.id as string;

    const upd = await call(c, "calendar_update_event", { id: newId, title: "MCP synthetic renamed", location: "Room 1" });
    assert.equal(upd.structuredContent?.status, "updated");
    assert.equal(upd.structuredContent?.event.location, "Room 1");

    const noSpan = await call(c, "calendar_delete_event", { id: occ.id, occurrenceDate: occ.occurrenceDate });
    assert.equal(noSpan.isError, true, "delete without span must be refused");

    const del = await call(c, "calendar_delete_event", { id: occ.id, occurrenceDate: occ.occurrenceDate, span: "this_event" });
    assert.equal(del.isError ?? false, false);
    assert.equal(del.structuredContent?.status, "deleted");
    assert.equal(del.structuredContent?.remainingOccurrences, 0);

    const after = await call(c, "calendar_list_events", { start: "2026-03-01", end: "2026-03-31", timezone: "UTC", text: "standup", limit: 200 });
    assert.ok(!after.structuredContent!.events.some((e: { start: string }) => e.start === occ.start));

    const gone = await call(c, "calendar_get_event", { id: "nope" });
    assert.equal(gone.isError, true);
    assert.equal(gone.structuredContent?.error, "not_found");

    const free = await call(c, "calendar_find_free_time", { start: "2026-03-04T08:00:00+01:00", end: "2026-03-04T20:00:00+01:00", durationMinutes: 60, timezone: "Europe/Paris" });
    assert.equal(free.structuredContent?.slots.length, 2);

    const found = await call(c, "calendar_search_events", { text: "renamed", start: "2026-03-01", end: "2026-04-01" });
    assert.equal(found.structuredContent?.total, 1);
  });
});

test("mcp: denied authorization returns permission_denied with the exact instruction", { skip }, async () => {
  await withClient({ APPLE_MCP_HELPER_FAKE_AUTH: "denied" }, async (c) => {
    const r = await call(c, "calendar_list_calendars");
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent?.error, "permission_denied");
    assert.match(String(r.structuredContent?.instruction), /System Settings > Privacy & Security > Calendars/);
    const st = await call(c, "calendar_status");
    assert.equal(st.structuredContent?.permission, "denied");
  });
});

test("mcp: read-only mode removes the write tools", { skip }, async () => {
  await withClient({ APPLE_MCP_READONLY: "1" }, async (c) => {
    const names = (await c.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes("calendar_list_events"));
    for (const n of ["calendar_create_event", "calendar_update_event", "calendar_delete_event"]) assert.ok(!names.includes(n), n);
  });
});

test("mcp: dry-run write tools do not execute", { skip }, async () => {
  await withClient({ APPLE_MCP_DRY_RUN: "1" }, async (c) => {
    const r = await call(c, "calendar_delete_event", { id: "x", span: "future_events" });
    assert.equal(r.structuredContent?.dryRun, true);
    assert.equal(r.structuredContent?.command, "calendar.deleteEvent");
  });
});
