// End to end over MCP stdio: the real server entry point, APPLE_MCP_APPS=mail, a synthetic database, dry-run writes.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ACCT_WORK, createMailFixture, type MailFixture } from "./fixtures/mail.js";

let fx: MailFixture;
let cfgDir: string;
before(() => { fx = createMailFixture(); cfgDir = mkdtempSync(join(tmpdir(), "apple-mcp-cfg-")); });
after(() => { fx.cleanup(); rmSync(cfgDir, { recursive: true, force: true }); });

async function connect(mail: Record<string, unknown> = {}, env: Record<string, string> = {}): Promise<Client> {
  const cfg = join(cfgDir, `config-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(cfg, JSON.stringify({ apps: { mail: { dbPath: fx.dbPath, ...mail } } }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "test/native/helpers/stdio-server.ts"],
    env: { ...(process.env as Record<string, string>), APPLE_MCP_CONFIG: cfg, APPLE_MCP_APPS: "mail", APPLE_MCP_DRY_RUN: "1", ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "mail-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}
const structured = (r: unknown) => (r as { structuredContent: Record<string, any> }).structuredContent;
const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]!).text;

test("tools/list: read + write tools, mail_send hidden without allowSend, all four hints", async () => {
  const c = await connect();
  try {
    const { tools } = await c.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["mail_create_draft", "mail_export_attachment", "mail_list_attachments", "mail_list_folders", "mail_list_rules", "mail_list_vips", "mail_move", "mail_read", "mail_search", "mail_set_seen", "mail_status", "mail_view_attachment"]);
    for (const t of tools) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations?.[k], "boolean", `${t.name}.${k}`);
    const search = tools.find((t) => t.name === "mail_search")!;
    assert.equal((search.inputSchema.properties as any).limit.default, 20);
    assert.equal((search.inputSchema.properties as any).limit.maximum, 100);
  } finally { await c.close(); }
});

test("allowSend exposes mail_send with destructive + openWorld hints", async () => {
  const c = await connect({ allowSend: true });
  try {
    const send = (await c.listTools()).tools.find((t) => t.name === "mail_send")!;
    assert.ok(send);
    assert.deepEqual({ ...send.annotations, title: undefined }, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true, title: undefined });
  } finally { await c.close(); }
});

test("readOnly hides every write tool", async () => {
  const c = await connect({ allowSend: true }, { APPLE_MCP_READONLY: "1" });
  try {
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name).sort(), ["mail_list_attachments", "mail_list_folders", "mail_list_rules", "mail_list_vips", "mail_read", "mail_search", "mail_status", "mail_view_attachment"]);
  } finally { await c.close(); }
});

test("status, list, search, read through the client", async () => {
  const c = await connect();
  try {
    const st = structured(await c.callTool({ name: "mail_status", arguments: {} }));
    assert.deepEqual([st.app, st.available, st.permission], ["mail", true, "granted"]);
    const folders = structured(await c.callTool({ name: "mail_list_folders", arguments: {} }));
    assert.equal(folders.count, 6);
    assert.ok(folders.folders.every((f: any) => f.account && f.accountId && f.path.startsWith(f.account + "/")));
    const found = structured(await c.callTool({ name: "mail_search", arguments: { text: "caf", folder: "Work Mail/INBOX", limit: 5 } }));
    assert.deepEqual(found.messages.map((m: any) => m.uid), [1]);
    const read = structured(await c.callTool({ name: "mail_read", arguments: { folder: found.messages[0].folder, uid: found.messages[0].uid } }));
    assert.equal(read.message.subject, "Café été");
    assert.equal(read.message.bodyAvailable, true);
  } finally { await c.close(); }
});

test("write tools over MCP in dry-run return the script and argv, never execute", async () => {
  const c = await connect({ allowSend: true });
  try {
    const seen = structured(await c.callTool({ name: "mail_set_seen", arguments: { folder: "Work Mail/INBOX", uid: 1, seen: true } }));
    assert.equal(seen.dryRun.scripts[0].args[0], ACCT_WORK);
    const mv = structured(await c.callTool({ name: "mail_move", arguments: { folder: "Work Mail/INBOX", uid: 1, destination: "Home/INBOX" } }));
    assert.equal(mv.folder, "Home/INBOX");
    const draft = structured(await c.callTool({ name: "mail_create_draft", arguments: { to: ["a@example.com"], subject: 'He said "hi"\\\n', text: "x\ny" } }));
    assert.equal(draft.dryRun.scripts[0].args[1], 'He said "hi"\\');
    const sent = structured(await c.callTool({ name: "mail_send", arguments: { to: ["a@example.com"], subject: "s", text: "t" } }));
    assert.deepEqual(sent.accepted, ["a@example.com"]);
    assert.equal(sent.dryRun.scripts[0].language, "AppleScript");
  } finally { await c.close(); }
});

test("errors are structured tool errors", async () => {
  const c = await connect();
  try {
    const nf = await c.callTool({ name: "mail_read", arguments: { folder: "Work Mail/INBOX", uid: 424242 } });
    assert.equal(nf.isError, true);
    assert.match(text(nf), /^Not found: No message with uid 424242/);
    const bad = await c.callTool({ name: "mail_search", arguments: { since: "yesterday-ish" } });
    assert.equal(bad.isError, true);
    const missingFolder = await c.callTool({ name: "mail_search", arguments: { folder: "Nope/INBOX" } });
    assert.match(text(missingFolder), /^Not found: Folder "Nope\/INBOX" not found/);
  } finally { await c.close(); }
});

test("an unreadable database reports permission_denied with the Full Disk Access instruction", async () => {
  const { chmodSync } = await import("node:fs");
  const c = await connect({ dbPath: join(fx.root, "MailData", "Envelope Index") });
  chmodSync(join(fx.root, "MailData"), 0o000);
  try {
    const res = await c.callTool({ name: "mail_list_folders", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(text(res), /^Cannot read the Mail database\. Grant Full Disk Access to the host app.*~\/Library\/Mail is additionally protected/);
    const st = structured(await c.callTool({ name: "mail_status", arguments: {} }));
    assert.deepEqual([st.available, st.permission], [false, "denied"]);
    assert.match(st.fix, /Full Disk Access/);
  } finally { chmodSync(join(fx.root, "MailData"), 0o755); await c.close(); }
});
