// Pure TypeScript tests for the Reminders module: validation, mapping, annotations, gates, dry-run. No helper needed.
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { z } from "zod";
import { loadConfig } from "./helpers/legacy.js";
import { InvalidInputError } from "../../src/native/lib/errors.js";
import { isToolExposed } from "../../src/native/server.js";
import { module as reminders, backendFor } from "../../src/native/modules/reminders/index.js";
import { buildTools, describeReminder } from "../../src/native/modules/reminders/tools.js";
import { normalizeDue } from "../../src/native/modules/reminders/schemas.js";
import { grantInstruction } from "../../src/native/modules/reminders/grant.js";
import type { CreateInput, RemindersBackend } from "../../src/native/modules/reminders/backend.js";
import type { ToolContext, ToolDef } from "../../src/native/modules/types.js";

const cfg = () => loadConfig({ APPLE_MCP_CONFIG: "/nonexistent/config.json" } as NodeJS.ProcessEnv);
const tool = (name: string): ToolDef => {
  const t = reminders.tools.find((x) => x.name === name);
  assert.ok(t, `missing tool ${name}`);
  return t;
};
const parse = (name: string, args: unknown) => z.object(tool(name).inputSchema).safeParse(args);
const ctx = (): ToolContext => ({ config: cfg(), appConfig: {}, log: () => {} });

test("normalizeDue: all-day, offsets, rollover and missing offset", () => {
  assert.equal(normalizeDue("2030-01-15"), "2030-01-15");
  assert.equal(normalizeDue("2030-01-15T09:00:00Z"), "2030-01-15T09:00:00Z");
  assert.equal(normalizeDue("2030-01-15T09:00+0100"), "2030-01-15T09:00:00+01:00");
  assert.equal(normalizeDue("2030-01-15T09:00:00.250-05:30"), "2030-01-15T09:00:00.250-05:30");
  assert.equal(normalizeDue("2030-02-31"), null);
  assert.equal(normalizeDue("2030-02-31T10:00:00Z"), null);
  assert.equal(normalizeDue("2030-01-15T09:00:00"), null, "a date-time without UTC offset is rejected");
  assert.equal(normalizeDue("tomorrow"), null);
});

test("create: validation of title, dates, priority, recurrence, url", () => {
  assert.ok(parse("reminders_create", { title: "-rf looks like a flag" }).success);
  assert.ok(!parse("reminders_create", { title: "   " }).success);
  assert.ok(!parse("reminders_create", { title: "x", due: "2030-01-15T09:00:00" }).success);
  assert.ok(!parse("reminders_create", { title: "x", alarm: "2030-01-15" }).success, "alarm must carry a time");
  assert.ok(!parse("reminders_create", { title: "x", priority: "urgent" }).success);
  assert.ok(!parse("reminders_create", { title: "x", url: "not a url" }).success);
  assert.ok(!parse("reminders_create", { title: "x", due: "2030-01-15", recurrence: { frequency: "daily", count: 2, until: "2030-02-01" } }).success);
  const good = parse("reminders_create", { title: "x", due: "2030-01-15T09:00+0100", recurrence: { frequency: "weekly", interval: 2 } });
  assert.ok(good.success);
  assert.equal((good.data as unknown as CreateInput).due, "2030-01-15T09:00:00+01:00");
});

test("list: defaults and bounds (limit default 50, max 200)", () => {
  const ok = parse("reminders_list", {});
  assert.ok(ok.success);
  assert.deepEqual({ limit: ok.data!.limit, status: ok.data!.status, sort: ok.data!.sort }, { limit: 50, status: "open", sort: "due" });
  assert.ok(!parse("reminders_list", { limit: 201 }).success);
  assert.ok(!parse("reminders_list", { limit: 0 }).success);
});

test("annotations: four hints everywhere, reads read-only, writes flagged, delete destructive", () => {
  const expected: Record<string, { write: boolean; destructive: boolean; idempotent: boolean }> = {
    reminders_status: { write: false, destructive: false, idempotent: true },
    reminders_list_lists: { write: false, destructive: false, idempotent: true },
    reminders_list: { write: false, destructive: false, idempotent: true },
    reminders_get: { write: false, destructive: false, idempotent: true },
    reminders_create: { write: true, destructive: false, idempotent: false },
    reminders_update: { write: true, destructive: false, idempotent: true },
    reminders_complete: { write: true, destructive: false, idempotent: true },
    reminders_delete: { write: true, destructive: true, idempotent: false },
    reminders_create_list: { write: true, destructive: false, idempotent: false },
    reminders_database_info: { write: false, destructive: false, idempotent: true },
    reminders_get_smart_list_items: { write: false, destructive: false, idempotent: true },
    reminders_list_by_tag: { write: false, destructive: false, idempotent: true },
    reminders_list_flagged: { write: false, destructive: false, idempotent: true },
    reminders_list_sections: { write: false, destructive: false, idempotent: true },
    reminders_list_shared: { write: false, destructive: false, idempotent: true },
    reminders_list_smart_lists: { write: false, destructive: false, idempotent: true },
    reminders_list_subtasks: { write: false, destructive: false, idempotent: true },
    reminders_list_tags: { write: false, destructive: false, idempotent: true },
    reminders_list_with_attachments: { write: false, destructive: false, idempotent: true },
  };
  assert.deepEqual(reminders.tools.map((t) => t.name).sort(), Object.keys(expected).sort());
  for (const t of reminders.tools) {
    const e = expected[t.name]!;
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
    assert.equal(t.write, e.write, `${t.name} write`);
    assert.equal(t.annotations.readOnlyHint, !e.write, `${t.name} readOnlyHint`);
    assert.equal(t.annotations.destructiveHint, e.destructive, `${t.name} destructiveHint`);
    assert.equal(t.annotations.idempotentHint, e.idempotent, `${t.name} idempotentHint`);
    assert.equal(t.annotations.openWorldHint, false);
  }
});

test("readOnly gate hides every write tool", () => {
  const c = cfg();
  c.readOnly = true;
  const exposed = reminders.tools.filter((t) => isToolExposed(t, c)).map((t) => t.name).sort();
  assert.deepEqual(exposed, ["reminders_database_info", "reminders_get", "reminders_get_smart_list_items", "reminders_list", "reminders_list_by_tag", "reminders_list_flagged", "reminders_list_lists", "reminders_list_sections", "reminders_list_shared", "reminders_list_smart_lists", "reminders_list_subtasks", "reminders_list_tags", "reminders_list_with_attachments", "reminders_status"]);
});

test("dry-run: write tools never reach the helper and show the exact payload", async () => {
  process.env.APPLE_MCP_DRY_RUN = "1";
  try {
    const res = await tool("reminders_create").handler({ title: "-leading dash", due: "2030-01-15" } as never, ctx());
    const sc = res.structuredContent as { dryRun: boolean; command: string; payload: { title: string } };
    assert.equal(sc.dryRun, true);
    assert.equal(sc.command, "reminders.create");
    assert.equal(sc.payload.title, "-leading dash");
    const del = await tool("reminders_delete").handler({ id: "abc" } as never, ctx());
    assert.equal((del.structuredContent as { command: string }).command, "reminders.delete");
  } finally { delete process.env.APPLE_MCP_DRY_RUN; }
});

test("handlers use only the RemindersBackend interface (stub backend)", async () => {
  const calls: string[] = [];
  const stub = {
    id: "stub",
    list: async (q: unknown) => { calls.push(`list:${JSON.stringify(q)}`); return { reminders: [{ id: "1", listId: "L", title: "A", completed: false }], total: 1, count: 1, limit: 50, offset: 0, hasMore: false }; },
    update: async (id: string, p: unknown) => { calls.push(`update:${id}:${JSON.stringify(p)}`); return { reminder: { id, listId: "L", title: "A", completed: false } }; },
  } as unknown as RemindersBackend;
  const tools = buildTools(() => stub);
  const find = (n: string) => tools.find((t) => t.name === n)!;
  const r = await find("reminders_list").handler(z.object(find("reminders_list").inputSchema).parse({ text: "a" }) as never, ctx());
  assert.match(String((r.content[0] as { text: string }).text), /1 of 1 reminders/);
  await find("reminders_update").handler({ id: "9", notes: null, title: undefined } as never, ctx());
  assert.ok(calls[1]!.startsWith('update:9:{"notes":null}'), calls[1]);
  await assert.rejects(find("reminders_update").handler({ id: "9" } as never, ctx()), InvalidInputError);
  await assert.rejects(find("reminders_create").handler({ title: "x", recurrence: { frequency: "daily" } } as never, ctx()), InvalidInputError);
  assert.equal(describeReminder({ id: "1", listId: "L", listName: "Work", title: "T", completed: true, due: "2030-01-01", priority: "high" }), "[x] T (Work) due 2030-01-01 priority high id=1");
});

test("backend selection: native by default, unknown backend rejected", () => {
  assert.equal(backendFor({}).id, "native");
  assert.equal(backendFor(undefined).id, "native");
  assert.throws(() => backendFor({ backend: "caldav" }), InvalidInputError);
});

test("grant instruction names the command, the Settings pane and the host-app attribution", () => {
  const g = grantInstruction();
  assert.match(g, /icloud-mcp-server grant reminders/);
  assert.match(g, /Privacy & Security > Reminders/);
  assert.match(g, /Terminal, Claude Desktop, node/);
  assert.match(g, /Info\.plist/);
});
