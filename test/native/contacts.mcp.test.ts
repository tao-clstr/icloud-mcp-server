// End-to-end: MCP stdio client against the built server with only the contacts module and the fake helper backend.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveHelperPath } from "../../src/native/lib/helper.js";

const skip = resolveHelperPath() ? false : "no helper binary (set APPLE_MCP_HELPER or run npm run build:helper)";
let dir = "";
before(() => { dir = mkdtempSync(join(tmpdir(), "apple-mcp-contacts-mcp-")); });
after(() => rmSync(dir, { recursive: true, force: true }));

async function connect(env: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "test/native/helpers/stdio-server.ts"],
    env: {
      ...(process.env as Record<string, string>),
      APPLE_MCP_CONFIG: "/nonexistent/config.json",
      APPLE_MCP_APPS: "contacts",
      APPLE_MCP_HELPER_FAKE: "1",
      APPLE_MCP_HELPER_FAKE_STATE: join(dir, "mcp-state.json"),
      ...env,
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "contacts-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

test("lists the contacts tools with annotations; no delete tool", { skip }, async () => {
  const client = await connect();
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["contacts_add_to_group", "contacts_create", "contacts_get", "contacts_get_photo", "contacts_list_group_members", "contacts_list_groups", "contacts_search", "contacts_set_photo", "contacts_status", "contacts_update"]);
    for (const t of tools) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations?.[k], "boolean", `${t.name}.${k}`);
  } finally { await client.close(); }
});

test("status, search, get, create, update, group flow", { skip }, async () => {
  const client = await connect();
  try {
    const st = await client.callTool({ name: "contacts_status", arguments: {} });
    assert.deepEqual([(st.structuredContent as { available: boolean }).available, (st.structuredContent as { permission: string }).permission], [true, "granted"]);

    const s = await client.callTool({ name: "contacts_search", arguments: { phone: "555-0100" } });
    const sc = s.structuredContent as { total: number; contacts: { id: string; container: { name: string } }[] };
    assert.equal(sc.total, 2);

    const g = await client.callTool({ name: "contacts_get", arguments: { id: sc.contacts[0]!.id } });
    assert.equal((g.structuredContent as { notesAvailable: boolean }).notesAvailable, false);

    const c = await client.callTool({ name: "contacts_create", arguments: { givenName: "Pat", familyName: "Mcp", phones: [{ label: "home", value: "+1 555 0177" }] } });
    const created = c.structuredContent as { id: string };
    const u = await client.callTool({ name: "contacts_update", arguments: { id: created.id, org: "Mcp Labs" } });
    assert.equal((u.structuredContent as { org: string }).org, "Mcp Labs");
    const a = await client.callTool({ name: "contacts_add_to_group", arguments: { contactId: created.id, groupId: "fake-group-family" } });
    assert.equal((a.structuredContent as { added: boolean }).added, true);
    const m = await client.callTool({ name: "contacts_list_group_members", arguments: { groupId: "fake-group-family", limit: 100 } });
    assert.equal((m.structuredContent as { total: number }).total, 3);

    const bad = await client.callTool({ name: "contacts_search", arguments: {} });
    assert.equal(bad.isError, true);
    assert.equal((bad.structuredContent as { error: string }).error, "invalid");
  } finally { await client.close(); }
});

test("denied authorization surfaces permission_denied with the Settings instruction", { skip }, async () => {
  const client = await connect({ APPLE_MCP_HELPER_FAKE_AUTH: "denied" });
  try {
    const r = await client.callTool({ name: "contacts_search", arguments: { query: "alex" } });
    assert.equal(r.isError, true);
    const sc = r.structuredContent as { error: string; instruction: string };
    assert.equal(sc.error, "permission_denied");
    assert.match(sc.instruction, /System Settings > Privacy & Security > Contacts/);
    const st = await client.callTool({ name: "contacts_status", arguments: {} });
    assert.equal((st.structuredContent as { permission: string }).permission, "denied");
  } finally { await client.close(); }
});

test("read-only mode hides every write tool", { skip }, async () => {
  const client = await connect({ APPLE_MCP_READONLY: "1" });
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const w of ["contacts_create", "contacts_update", "contacts_add_to_group"]) assert.ok(!names.includes(w), w);
    assert.ok(names.includes("contacts_search"));
  } finally { await client.close(); }
});

test("dry-run never reaches the helper", { skip }, async () => {
  const client = await connect({ APPLE_MCP_DRY_RUN: "1" });
  try {
    const r = await client.callTool({ name: "contacts_create", arguments: { givenName: "Dry" } });
    assert.equal((r.structuredContent as { dryRun: boolean }).dryRun, true);
  } finally { await client.close(); }
});
