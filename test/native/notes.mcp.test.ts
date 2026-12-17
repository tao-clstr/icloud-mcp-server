// Notes over a real MCP stdio client: APPLE_MCP_APPS=notes, synthetic database, dry-run writes, readOnly gate.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createNotesFixture, IDS, type NotesFixture } from "./fixtures/notes-db.js";

let fx: NotesFixture;
before(() => { fx = createNotesFixture(); });
after(() => fx.cleanup());

async function connect(env: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "test/native/helpers/stdio-server.ts"],
    env: { ...(process.env as Record<string, string>), APPLE_MCP_CONFIG: "/nonexistent/config.json", APPLE_MCP_APPS: "notes", APPLE_MCP_NOTES_DB: fx.path, APPLE_MCP_DRY_RUN: "1", ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "notes-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

test("tools/list exposes the notes tools with explicit annotations", async () => {
  const client = await connect();
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["notes_append", "notes_create", "notes_export_attachment", "notes_list", "notes_list_attachments", "notes_list_folders", "notes_list_pinned", "notes_list_shared", "notes_list_tags", "notes_move", "notes_read", "notes_read_table", "notes_search", "notes_status", "notes_update", "notes_view_attachment"]);
    for (const t of tools) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations?.[k], "boolean", `${t.name}.${k}`);
    assert.equal(tools.find((t) => t.name === "notes_update")!.annotations!.destructiveHint, true);
    assert.equal(tools.find((t) => t.name === "notes_append")!.annotations!.destructiveHint, false);
  } finally { await client.close(); }
});

test("status, list, search and read work end to end", async () => {
  const client = await connect();
  try {
    const st = await client.callTool({ name: "notes_status", arguments: {} });
    assert.equal((st.structuredContent as any).permission, "granted");
    const list = await client.callTool({ name: "notes_list", arguments: { limit: 2 } });
    assert.equal((list.structuredContent as any).total, 9);
    assert.equal((list.structuredContent as any).items.length, 2);
    const search = await client.callTool({ name: "notes_search", arguments: { query: "lives on" } });
    assert.equal((search.structuredContent as any).items[0].id, IDS.local);
    const read = await client.callTool({ name: "notes_read", arguments: { id: IDS.accents } });
    assert.equal((read.structuredContent as any).text, "Café ☕ naïve\nEmoji 😀 and 日本語 text");
    assert.match((read.content as any)[0].text, /Café/);
  } finally { await client.close(); }
});

test("errors come back as tool errors with structured details", async () => {
  const client = await connect();
  try {
    const nf = await client.callTool({ name: "notes_read", arguments: { id: "00000000-0000-4000-8000-000000000000" } });
    assert.equal(nf.isError, true);
    assert.equal((nf.structuredContent as any).error, "not_found");
    const bad = await client.callTool({ name: "notes_list", arguments: { limit: 500 } });
    assert.equal(bad.isError, true);
  } finally { await client.close(); }
});

test("write tools run in dry-run through MCP and never execute AppleScript", async () => {
  const client = await connect();
  try {
    const r = await client.callTool({ name: "notes_create", arguments: { title: 'Say "x"; y', body: "a & b\nc" } });
    assert.equal(r.isError ?? false, false);
    const s = r.structuredContent as any;
    assert.equal(s.dryRun, true);
    assert.deepEqual(s.args, ['<div><h1>Say "x"; y</h1></div><div>a &amp; b</div><div>c</div>', "", ""]);
    const a = await client.callTool({ name: "notes_append", arguments: { id: IDS.hello, text: "more" } });
    assert.equal((a.structuredContent as any).dryRun, true);
  } finally { await client.close(); }
});

test("readOnly gate: write tools are not registered and read tools remain", async () => {
  const client = await connect({ APPLE_MCP_READONLY: "1" });
  try {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["notes_export_attachment", "notes_list", "notes_list_attachments", "notes_list_folders", "notes_list_pinned", "notes_list_shared", "notes_list_tags", "notes_read", "notes_read_table", "notes_search", "notes_status", "notes_view_attachment"]);
    const r = await client.callTool({ name: "notes_create", arguments: { title: "x" } });
    assert.equal(r.isError, true);
  } finally { await client.close(); }
});
