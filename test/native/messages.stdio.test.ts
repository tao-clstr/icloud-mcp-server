// End-to-end: spawn the built server over stdio with APPLE_MCP_APPS=messages and a synthetic chat.db.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createMessagesFixture, type MessagesFixture } from "./fixtures/messages-db.js";

let fx: MessagesFixture;
before(() => { fx = createMessagesFixture(); });
after(() => fx.cleanup());

async function connect(opts: { allowSend?: boolean; readOnly?: boolean } = {}): Promise<Client> {
  const cfgPath = join(fx.dir, `config-${opts.allowSend ? "send" : "nosend"}-${opts.readOnly ? "ro" : "rw"}.json`);
  writeFileSync(cfgPath, JSON.stringify({ readOnly: !!opts.readOnly, apps: { messages: { dbPath: fx.dbPath, allowSend: !!opts.allowSend } } }));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "test/native/helpers/stdio-server.ts"], stderr: "ignore",
    env: { ...(process.env as Record<string, string>), APPLE_MCP_CONFIG: cfgPath, APPLE_MCP_APPS: "messages", APPLE_MCP_DRY_RUN: "1", APPLE_MCP_ADDRESSBOOK_DIR: fx.addressBookDir },
  });
  const client = new Client({ name: "messages-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

test("tools/list: send tool absent by default, present with allowSend, absent when readOnly", async () => {
  let c = await connect();
  try {
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["messages_export_attachment", "messages_get_attachments", "messages_get_chat", "messages_get_tapbacks", "messages_list_chats", "messages_list_group_chats", "messages_read", "messages_search", "messages_status", "messages_view_attachment"]);
  } finally { await c.close(); }
  c = await connect({ allowSend: true });
  try {
    const { tools } = await c.listTools();
    const send = tools.find((t) => t.name === "messages_send");
    assert.ok(send);
    assert.deepEqual([send.annotations?.readOnlyHint, send.annotations?.destructiveHint, send.annotations?.idempotentHint, send.annotations?.openWorldHint], [false, true, false, true]);
  } finally { await c.close(); }
  c = await connect({ allowSend: true, readOnly: true });
  try { const ro = (await c.listTools()).tools.map((t) => t.name); assert.equal(ro.includes("messages_send"), false); assert.equal(ro.includes("messages_export_attachment"), false, "file-writing export is hidden in read-only mode"); } finally { await c.close(); }
});

test("read tools work over MCP; status is truthful; send is a dry run", async () => {
  const c = await connect({ allowSend: true });
  try {
    const st = await c.callTool({ name: "messages_status", arguments: {} });
    assert.equal((st.structuredContent as any).available, true);
    assert.equal((st.structuredContent as any).permission, "granted");
    const chats = await c.callTool({ name: "messages_list_chats", arguments: { limit: 2 } });
    assert.equal((chats.structuredContent as any).chats.length, 2);
    const s = await c.callTool({ name: "messages_search", arguments: { query: "reunion" } });
    assert.equal((s.structuredContent as any).messages[0].id, 2);
    const r = await c.callTool({ name: "messages_read", arguments: { person: "Alex Example", limit: 2 } });
    assert.equal((r.structuredContent as any).messages.length, 2);
    const bad = await c.callTool({ name: "messages_read", arguments: { chatId: 1, limit: 500 } });
    assert.equal(bad.isError, true);
    const sent = await c.callTool({ name: "messages_send", arguments: { to: "+15551230001", text: "hi", confirmed: true } });
    assert.equal((sent.structuredContent as any).dryRun, true);
    assert.equal((sent.structuredContent as any).sent, false);
  } finally { await c.close(); }
});
