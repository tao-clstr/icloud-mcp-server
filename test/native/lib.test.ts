// Unit tests for lib helpers: sqlite, dates, osascript dry-run, helper dry-run, config.
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { createTempDb } from "./helpers/fixtures.js";
import { openReadOnly, query } from "../../src/native/lib/sqlite.js";
import { appleSecondsToIso, isoToAppleSeconds, appleAutoToIso } from "../../src/native/lib/dates.js";
import { runAppleScript, runJXA } from "../../src/native/lib/osascript.js";
import { runHelper } from "../../src/native/lib/helper.js";
import { loadConfig } from "./helpers/legacy.js";
import { ok } from "../../src/native/lib/result.js";

test("sqlite: read-only open and parameterised query", () => {
  const t = createTempDb("CREATE TABLE m(id INTEGER, body TEXT); INSERT INTO m VALUES (1,'hello'),(2,'world');");
  try {
    const db = openReadOnly(t.path);
    assert.deepEqual(query<{ body: string }>(db, "SELECT body FROM m WHERE id = ?", [2]), [{ body: "world" }]);
    assert.throws(() => db.exec("INSERT INTO m VALUES (3,'x')"));
    db.close();
  } finally { t.cleanup(); }
});

test("dates: Apple epoch conversions", () => {
  assert.equal(appleSecondsToIso(0), "2001-01-01T00:00:00.000Z");
  assert.equal(isoToAppleSeconds("2001-01-02T00:00:00Z"), 86400);
  assert.equal(appleAutoToIso(86400 * 1e9), "2001-01-02T00:00:00.000Z");
});

test("osascript dry-run never executes and keeps args out of the script", async () => {
  process.env.APPLE_MCP_DRY_RUN = "1";
  try {
    const evil = `"; do shell script "echo pwned" --`;
    const r = (await runAppleScript("on run argv\nreturn item 1 of argv\nend run", [evil])) as { dryRun: boolean; script: string; args: string[] };
    assert.equal(r.dryRun, true);
    assert.ok(!r.script.includes("pwned"));
    assert.deepEqual(r.args, [evil]);
    assert.equal(((await runJXA("function run(a){return a[0]}", ["x"])) as { dryRun: boolean }).dryRun, true);
  } finally { delete process.env.APPLE_MCP_DRY_RUN; }
});

test("helper dry-run", async () => {
  process.env.APPLE_MCP_DRY_RUN = "1";
  try {
    assert.deepEqual(await runHelper("ping", { a: 1 }), { dryRun: true, command: "ping", payload: { a: 1 } });
  } finally { delete process.env.APPLE_MCP_DRY_RUN; }
});

test("config: defaults and env overrides", () => {
  const base = { APPLE_MCP_CONFIG: "/nonexistent/config.json" };
  const d = loadConfig(base);
  assert.equal(d.readOnly, false);
  assert.equal(d.apps.messages.allowSend, false);
  assert.equal(d.apps.messages.smsFallback, false);
  assert.equal(d.apps.notes.backend, "native");
  const e = loadConfig({ ...base, APPLE_MCP_READONLY: "1", APPLE_MCP_APPS: "notes" });
  assert.equal(e.readOnly, true);
  assert.equal(e.apps.notes.enabled, true);
  assert.equal(e.apps.music.enabled, false);
});

test("result: ok() carries structuredContent and text", () => {
  const r = ok({ a: 1 }, "one");
  assert.equal(r.content[0]?.type, "text");
  assert.deepEqual(r.structuredContent, { a: 1 });
});

import { writeFileSync, mkdtempSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { GRANTABLE, grantApp, type Requesters } from "../../src/native/cli/grant.js";
import { forMcp } from "../../src/native/server.js";
import { createServer } from "./helpers/legacy.js";
import { toToolError } from "../../src/native/lib/errors.js";
import { ALL_MODULES } from "../../src/native/modules/index.js";

test("config: the file keeps backend, notes.dbPath, messages.smsFallback and mail keys", () => {
  const f = join(mkdtempSync(join(tmpdir(), "apple-mcp-cfg-")), "config.json");
  writeFileSync(f, JSON.stringify({ apps: { notes: { dbPath: "/x/n.sqlite" }, messages: { smsFallback: true, dbPath: "/x/m.db" }, mail: { dbPath: "/x/e", allowSend: true } } }));
  const c = loadConfig({ APPLE_MCP_CONFIG: f });
  assert.equal(c.apps.notes.dbPath, "/x/n.sqlite");
  assert.equal(c.apps.messages.smsFallback, true);
  assert.equal(c.apps.messages.dbPath, "/x/m.db");
  assert.equal(c.apps.mail.dbPath, "/x/e");
  assert.equal(c.apps.mail.allowSend, true);
  assert.equal(c.apps.music.backend, "native");
  assert.throws(() => loadConfig({ APPLE_MCP_CONFIG: writeBad() }), /Invalid option|backend/i);
  function writeBad(): string {
    const g = join(mkdtempSync(join(tmpdir(), "apple-mcp-cfg-")), "config.json");
    writeFileSync(g, JSON.stringify({ apps: { music: { backend: "other" } } }));
    return g;
  }
});

test("sqlite: integers above 2^53 need readBigInts or safeIntegers", () => {
  const t = createTempDb("CREATE TABLE d(id INTEGER, ns INTEGER); INSERT INTO d VALUES (1, 800000000000000001), (2, 5);");
  try {
    const db = openReadOnly(t.path);
    assert.throws(() => query(db, "SELECT ns FROM d ORDER BY id"), /ERR_OUT_OF_RANGE|out of range|too large/i);
    assert.deepEqual(query(db, "SELECT id, ns FROM d ORDER BY id", [], { readBigInts: true }), [{ id: 1n, ns: 800000000000000001n }, { id: 2n, ns: 5n }]);
    assert.deepEqual(query(db, "SELECT id, ns FROM d ORDER BY id", [], { safeIntegers: true }), [{ id: 1, ns: 800000000000000001n }, { id: 2, ns: 5 }]);
    assert.deepEqual(query(db, "SELECT ns FROM d WHERE id = ?", [2]), [{ ns: 5 }]);
    db.close();
  } finally { t.cleanup(); }
});

test("osascript: APPLE_MCP_OSASCRIPT points at a replacement executable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-fake-"));
  const fake = join(dir, "osascript");
  writeFileSync(fake, `#!/bin/sh\nfor a; do last=$a; done\nprintf '{"n":%s,"last":"%s","lang":"%s"}' "$#" "$last" "$2"\n`);
  chmodSync(fake, 0o755);
  process.env.APPLE_MCP_OSASCRIPT = fake;
  try {
    const r = (await runAppleScript("on run argv\nend run", ["one"])) as { n: number; last: string; lang: string };
    assert.deepEqual(r, { n: 6, last: "one", lang: "AppleScript" });
  } finally { delete process.env.APPLE_MCP_OSASCRIPT; }
});

test("server: error results carry no structuredContent, so output schemas never reject them", async () => {
  const err = toToolError(new Error("boom"));
  assert.ok(err.structuredContent);
  assert.equal(forMcp(err, true).structuredContent, undefined);
  assert.equal(forMcp(err, true).isError, true);
  assert.deepEqual(forMcp(err, false).structuredContent, { error: "internal", message: "boom" });
  const music = ALL_MODULES.find((m) => m.id === "music")!;
  const tool = {
    name: "music_always_fails",
    title: "Always fails",
    description: "Test tool.",
    inputSchema: {},
    outputSchema: { value: z.number() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: false,
    handler: async () => { throw new Error("boom"); },
  };
  music.tools.push(tool);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  try {
    await createServer(loadConfig({ APPLE_MCP_CONFIG: "/nonexistent/config.json", APPLE_MCP_APPS: "music" })).connect(b);
    await client.connect(a);
    const res = await client.callTool({ name: "music_always_fails", arguments: {} });
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent, undefined);
    assert.match(JSON.stringify(res.content), /Internal error: boom/);
  } finally {
    music.tools.splice(music.tools.indexOf(tool), 1);
    await client.close();
  }
});

test("grant: grantApp routes each app to its requester; unknown app throws; dry-run asks for nothing", async () => {
  const calls: string[] = [];
  const fake = Object.fromEntries(GRANTABLE.map((g) => [g, async () => { calls.push(g); return { granted: g !== "calendar", status: g === "calendar" ? "denied" : "granted" }; }])) as Requesters;
  assert.deepEqual(await grantApp("reminders", {}, fake), { app: "reminders", granted: true, status: "granted", dryRun: false });
  const denied = await grantApp("calendar", {}, fake);
  assert.equal(denied.granted, false);
  assert.match(denied.fix ?? "", /Privacy & Security > Calendars/);
  assert.equal((await grantApp("contacts", {}, fake)).granted, true);
  assert.equal((await grantApp("photos", {}, fake)).granted, true);
  assert.deepEqual(calls, ["reminders", "calendar", "contacts", "photos"]);
  calls.length = 0;
  await assert.rejects(grantApp("notes", {}, fake), /Unknown app/);
  const dry = await grantApp("photos", { dryRun: true }, fake);
  assert.deepEqual(dry, { app: "photos", granted: false, status: "not_requested", dryRun: true });
  assert.deepEqual(calls, []);
});
