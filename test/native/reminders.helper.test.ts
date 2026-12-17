// End-to-end tests of the Reminders module against the compiled Swift helper running its synthetic in-memory store
// (APPLE_MCP_HELPER_FAKE=1). EventKit is never touched and no permission is requested. Skipped when no usable helper
// binary exists (set APPLE_MCP_HELPER, or run `npm run build:helper`), so CI without Swift stays green.
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PermissionNeededError, NotFoundError, InvalidInputError } from "../../src/native/lib/errors.js";
import { createNativeBackend } from "../../src/native/modules/reminders/native.js";
import type { ListPage, Reminder } from "../../src/native/modules/reminders/backend.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FAKE_ENV = { APPLE_MCP_HELPER_FAKE: "1" };

function findHelper(): string | null {
  const candidates = [process.env.APPLE_MCP_HELPER, join(root, "helper", ".build", "release", "apple-mcp-helper"), join(root, "bin", "apple-mcp-helper")];
  for (const c of candidates) {
    if (!c || !existsSync(c)) continue;
    const r = spawnSync(c, ["reminders.selfTest"], { input: "{}", env: { ...process.env, ...FAKE_ENV }, encoding: "utf8", timeout: 10000 });
    if (r.status === 0 && r.stdout.includes('"allPass":true')) return c;
  }
  return null;
}
const HELPER = findHelper();
const skip = HELPER ? false : "no helper binary with the Reminders handlers found (set APPLE_MCP_HELPER or run npm run build:helper)";
if (HELPER) { process.env.APPLE_MCP_HELPER = HELPER; Object.assign(process.env, FAKE_ENV); }

const tmp = mkdtempSync(join(tmpdir(), "apple-mcp-rem-"));
let n = 0;
/** Fresh synthetic store persisted in a temp file, shared by consecutive helper invocations of one test. */
function freshState(extra: Record<string, string | undefined> = {}): void {
  for (const k of ["APPLE_MCP_HELPER_FAKE_AUTH", "APPLE_MCP_HELPER_FAKE_EMPTY_FIRST", "APPLE_MCP_HELPER_FAKE_DELAY_MS", "APPLE_MCP_HELPER_TIMEOUT_MS"]) delete process.env[k];
  process.env.APPLE_MCP_HELPER_FAKE_STATE = join(tmp, `state-${++n}.json`);
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) process.env[k] = v;
}
test.after(() => { rmSync(tmp, { recursive: true, force: true }); });

const backend = createNativeBackend();
const titles = (p: ListPage) => p.reminders.map((r) => r.title);
const page = async (q: Parameters<typeof backend.list>[0]) => (await backend.list(q)) as ListPage;

test("helper: Swift self test (serialisation, dates, filters)", { skip }, () => {
  const r = spawnSync(HELPER!, ["reminders.selfTest"], { input: "{}", env: { ...process.env, ...FAKE_ENV }, encoding: "utf8" });
  const env = JSON.parse(r.stdout) as { ok: boolean; data: { allPass: boolean; results: { name: string; pass: boolean }[] } };
  assert.equal(env.ok, true);
  assert.deepEqual(env.data.results.filter((x) => !x.pass), []);
});

test("helper: stdout holds exactly one JSON envelope, logs go to stderr", { skip }, () => {
  freshState({ APPLE_MCP_HELPER_FAKE_EMPTY_FIRST: "1" });
  const r = spawnSync(HELPER!, ["reminders.list"], { input: "{}", env: { ...process.env, ...FAKE_ENV }, encoding: "utf8" });
  assert.equal(r.stdout.trim().split("\n").length, 1);
  assert.equal((JSON.parse(r.stdout) as { ok: boolean }).ok, true);
  assert.match(r.stderr, /first read was empty/);
});

test("lists and default listing (open only, by due date, undated last)", { skip }, async () => {
  freshState();
  const lists = (await backend.listLists()) as { lists: { name: string; isDefault: boolean }[] };
  assert.deepEqual(lists.lists.map((l) => l.name), ["Groceries", "Work"]);
  assert.equal(lists.lists.find((l) => l.isDefault)?.name, "Groceries");
  const p = await page({});
  assert.deepEqual(titles(p), ["Send invoice", "Buy milk", "Buy bread", "Prepare report", "-dash title", "Eggs"]);
  assert.equal(p.total, 6);
});

test("filters: list, status, text, priority, due range, sort, paging", { skip }, async () => {
  freshState();
  assert.deepEqual(titles(await page({ list: "work" })), ["Send invoice", "Prepare report", "-dash title"]);
  assert.deepEqual(titles(await page({ status: "completed" })).sort(), ["Old receipt", "Review PR"]);
  assert.equal((await page({ status: "all" })).total, 8);
  assert.deepEqual(titles(await page({ text: "SEMI" })), ["Buy milk"], "text also searches notes");
  assert.deepEqual(titles(await page({ priority: "high" })), ["Buy milk"]);
  assert.deepEqual(titles(await page({ dueFrom: "2030-01-15T00:00:00Z", dueTo: "2030-01-16" })).sort(), ["Buy bread", "Buy milk"]);
  assert.deepEqual(titles(await page({ sort: "title", order: "desc", list: "Groceries" })), ["Eggs", "Buy milk", "Buy bread"]);
  assert.deepEqual(titles(await page({ sort: "priority" })).slice(0, 3), ["Buy milk", "Prepare report", "Eggs"]);
  const p1 = await page({ limit: 2 });
  assert.equal(p1.count, 2); assert.equal(p1.hasMore, true);
  const p2 = await page({ limit: 2, offset: 4 });
  assert.equal(p2.count, 2); assert.equal(p2.hasMore, false);
  await assert.rejects(page({ list: "Nope" }), NotFoundError);
});

test("get by id and by external id exposes both identifiers", { skip }, async () => {
  freshState();
  const a = ((await backend.get("FAKE-REM-001")) as { reminder: Reminder }).reminder;
  assert.equal(a.title, "Buy milk");
  assert.equal(a.externalId, "FAKE-EXT-001");
  assert.deepEqual(a.alarms, [{ minutesBefore: 15 }]);
  const b = ((await backend.get("FAKE-EXT-005")) as { reminder: Reminder }).reminder;
  assert.deepEqual(b.recurrence, { frequency: "weekly", interval: 1 });
  assert.equal(b.priority, "medium");
  await assert.rejects(backend.get("missing"), NotFoundError);
});

test("create (title starting with a dash), update with null clears, complete is idempotent, delete", { skip }, async () => {
  freshState();
  const c = ((await backend.create({
    title: "--force dash title", notes: "n", list: "Work", due: "2030-03-01T08:30:00+01:00", alarmMinutesBefore: 10,
    priority: "high", url: "https://example.com/x", recurrence: { frequency: "daily", interval: 2, count: 3 },
  })) as { reminder: Reminder }).reminder;
  assert.equal(c.title, "--force dash title");
  assert.equal(c.listName, "Work");
  assert.equal(Date.parse(c.due!), Date.parse("2030-03-01T07:30:00Z"));
  assert.equal(c.dueHasTime, true);
  assert.deepEqual(c.recurrence, { frequency: "daily", interval: 2, count: 3 });
  assert.equal(c.priority, "high");

  const u = ((await backend.update(c.id, { notes: null, due: "2030-03-05", recurrence: null, alarmMinutesBefore: null, priority: "low", title: "renamed" })) as { reminder: Reminder }).reminder;
  assert.equal(u.notes, undefined);
  assert.equal(u.due, "2030-03-05");
  assert.equal(u.dueHasTime, false);
  assert.equal(u.recurrence, undefined);
  assert.deepEqual(u.alarms, []);
  assert.equal(u.title, "renamed");
  assert.equal(u.priority, "low");

  const first = (await backend.complete(c.id, true)) as { changed: boolean; reminder: Reminder };
  const second = (await backend.complete(c.id, true)) as { changed: boolean };
  assert.deepEqual([first.changed, second.changed, first.reminder.completed], [true, false, true]);
  const reopened = (await backend.complete(c.id, false)) as { changed: boolean; reminder: Reminder };
  assert.deepEqual([reopened.changed, reopened.reminder.completed], [true, false]);

  const d = (await backend.delete(c.id)) as { deleted: boolean; title: string };
  assert.deepEqual([d.deleted, d.title], [true, "renamed"]);
  await assert.rejects(backend.get(c.id), NotFoundError);
});

test("create goes to the default list; bad input is reported as invalid / not found", { skip }, async () => {
  freshState();
  const c = ((await backend.create({ title: "Plain" })) as { reminder: Reminder }).reminder;
  assert.equal(c.listName, "Groceries");
  await assert.rejects(backend.create({ title: "x", list: "Nowhere" }), NotFoundError);
  await assert.rejects(backend.create({ title: "x", recurrence: { frequency: "daily" } }), InvalidInputError);
  await assert.rejects(backend.create({ title: "x", alarmMinutesBefore: 5 }), InvalidInputError);
  await assert.rejects(backend.create({ title: "x", due: "2030-02-31" }), InvalidInputError);
});

test("create list", { skip }, async () => {
  freshState();
  const l = ((await backend.createList("Errands", "#FF0000")) as { list: { name: string; id: string } }).list;
  assert.equal(l.name, "Errands");
  const all = (await backend.listLists()) as { lists: { name: string }[] };
  assert.ok(all.lists.some((x) => x.name === "Errands"));
});

test("empty first read is retried once", { skip }, async () => {
  freshState({ APPLE_MCP_HELPER_FAKE_EMPTY_FIRST: "1" });
  assert.equal((await page({})).total, 6);
});

test("missing authorization maps to permission_denied with the exact instruction, never a prompt", { skip }, async () => {
  freshState({ APPLE_MCP_HELPER_FAKE_AUTH: "denied" });
  await assert.rejects(backend.list({}), (e: unknown) => {
    assert.ok(e instanceof PermissionNeededError);
    assert.match(e.instruction, /icloud-mcp-server grant reminders/);
    assert.match(e.message, /Reminders access is "denied"/);
    return true;
  });
  const s = (await backend.authStatus()) as { status: string; granted: boolean };
  assert.deepEqual([s.status, s.granted], ["denied", false]);
});

test("timeouts: the Swift watchdog and the TypeScript timeout both fail fast", { skip }, async () => {
  freshState({ APPLE_MCP_HELPER_FAKE_DELAY_MS: "4000", APPLE_MCP_HELPER_TIMEOUT_MS: "300" });
  let t = Date.now();
  await assert.rejects(backend.list({}), /timed out after 300 ms/);
  assert.ok(Date.now() - t < 3000, "Swift watchdog answered well before the delayed operation");
  freshState({ APPLE_MCP_HELPER_FAKE_DELAY_MS: "4000" });
  t = Date.now();
  await assert.rejects(createNativeBackend({ timeoutMs: 300 }).list({}), /timed out after 300 ms/);
  assert.ok(Date.now() - t < 3000);
});

async function connect(env: Record<string, string>): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "test/native/helpers/stdio-server.ts"],
    cwd: root,
    env: { ...(process.env as Record<string, string>), APPLE_MCP_CONFIG: "/nonexistent/config.json", APPLE_MCP_APPS: "reminders", APPLE_MCP_HELPER: HELPER ?? "", ...FAKE_ENV, ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "reminders-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

test("MCP over stdio: tools, create/list/get/complete/delete, status", { skip }, async () => {
  freshState();
  const client = await connect({ APPLE_MCP_HELPER_FAKE_STATE: process.env.APPLE_MCP_HELPER_FAKE_STATE! });
  try {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["reminders_complete", "reminders_create", "reminders_create_list", "reminders_database_info", "reminders_delete", "reminders_get", "reminders_get_smart_list_items", "reminders_list", "reminders_list_by_tag", "reminders_list_flagged", "reminders_list_lists", "reminders_list_sections", "reminders_list_shared", "reminders_list_smart_lists", "reminders_list_subtasks", "reminders_list_tags", "reminders_list_with_attachments", "reminders_status", "reminders_update"]);
    const st = await client.callTool({ name: "reminders_status", arguments: {} });
    assert.deepEqual([(st.structuredContent as { available: boolean }).available, (st.structuredContent as { permission: string }).permission], [true, "granted"]);
    const created = await client.callTool({ name: "reminders_create", arguments: { title: "-dash via MCP", list: "Work", due: "2030-04-01" } });
    assert.equal(created.isError ?? false, false);
    const id = (created.structuredContent as { reminder: Reminder }).reminder.id;
    const found = await client.callTool({ name: "reminders_list", arguments: { text: "dash via", limit: 5 } });
    assert.equal((found.structuredContent as ListPage).total, 1);
    const got = await client.callTool({ name: "reminders_get", arguments: { id } });
    assert.equal((got.structuredContent as { reminder: Reminder }).reminder.title, "-dash via MCP");
    const done = await client.callTool({ name: "reminders_complete", arguments: { id } });
    assert.equal((done.structuredContent as { changed: boolean }).changed, true);
    const bad = await client.callTool({ name: "reminders_get", arguments: { id: "nope" } });
    assert.equal(bad.isError, true);
    assert.equal((bad.structuredContent as { error: string }).error, "not_found");
    const del = await client.callTool({ name: "reminders_delete", arguments: { id } });
    assert.equal((del.structuredContent as { deleted: boolean }).deleted, true);
  } finally { await client.close(); }
});

test("MCP over stdio: read-only mode hides write tools; denied access returns permission_denied", { skip }, async () => {
  const ro = await connect({ APPLE_MCP_READONLY: "1" });
  try {
    const names = (await ro.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["reminders_database_info", "reminders_get", "reminders_get_smart_list_items", "reminders_list", "reminders_list_by_tag", "reminders_list_flagged", "reminders_list_lists", "reminders_list_sections", "reminders_list_shared", "reminders_list_smart_lists", "reminders_list_subtasks", "reminders_list_tags", "reminders_list_with_attachments", "reminders_status"]);
  } finally { await ro.close(); }
  const denied = await connect({ APPLE_MCP_HELPER_FAKE_AUTH: "denied" });
  try {
    const res = await denied.callTool({ name: "reminders_list", arguments: {} });
    assert.equal(res.isError, true);
    const sc = res.structuredContent as { error: string; instruction: string };
    assert.equal(sc.error, "permission_denied");
    assert.match(sc.instruction, /icloud-mcp-server grant reminders/);
    const st = (await denied.callTool({ name: "reminders_status", arguments: {} })).structuredContent as { permission: string; fix?: string };
    assert.equal(st.permission, "denied");
    assert.match(st.fix ?? "", /grant reminders/);
  } finally { await denied.close(); }
});
