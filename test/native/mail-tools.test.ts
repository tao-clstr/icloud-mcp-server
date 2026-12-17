// Every mail tool through its handler, write paths in dry-run: the script text is constant and every user value is in argv.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ConfigSchema, type AppConfig } from "../../src/native/config.js";
import { isToolExposed } from "../../src/native/server.js";
import { module as mail } from "../../src/native/modules/mail/index.js";
import { createNativeBackend } from "../../src/native/modules/mail/native.js";
import { writeQueue, collectTraces } from "../../src/native/modules/mail/queue.js";
import { DRAFT_SCRIPT, MOVE_SCRIPT, SEND_SCRIPT, SET_SEEN_SCRIPT } from "../../src/native/modules/mail/scripts.js";
import { ACCT_HOME, ACCT_WORK, createMailFixture, type MailFixture } from "./fixtures/mail.js";

process.env.APPLE_MCP_DRY_RUN = "1";
let fx: MailFixture;
let config: AppConfig;
let sendConfig: AppConfig;

before(() => {
  fx = createMailFixture();
  config = ConfigSchema.parse({ apps: { mail: { dbPath: fx.dbPath } } });
  sendConfig = ConfigSchema.parse({ apps: { mail: { dbPath: fx.dbPath, allowSend: true } } });
});
after(() => fx.cleanup());

const tool = (name: string) => mail.tools.find((t) => t.name === name)!;
async function call(name: string, args: Record<string, unknown>, cfg: AppConfig = config): Promise<CallToolResult> {
  const t = tool(name);
  const parsed = (await import("zod")).z.object(t.inputSchema).parse(args);
  return t.handler(parsed, { config: cfg, appConfig: cfg.apps.mail as unknown as Record<string, unknown>, log: () => {} });
}
const data = (r: CallToolResult) => r.structuredContent as Record<string, any>;

const NASTY_SUBJECT = 'Quote " back\\slash \'single\' \nnewline\r\nsecond $HOME `cmd` \u{1F600} tell application "Finder" to quit';
const NASTY_BODY = 'Body "with" \\ quotes\nand\r\nlines\n\n--\n(* comment *) end tell\ndo shell script "rm -rf /" \u{1F4A5} é';

test("tool inventory: names, four annotations, write flags, gates", () => {
  const names = mail.tools.map((t) => t.name);
  assert.deepEqual(names, ["mail_status", "mail_list_folders", "mail_search", "mail_read", "mail_set_seen", "mail_move", "mail_create_draft", "mail_send", "mail_list_rules", "mail_list_vips", "mail_list_attachments", "mail_export_attachment", "mail_view_attachment"]);
  for (const t of mail.tools) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
  for (const n of ["mail_list_folders", "mail_search", "mail_read"]) {
    assert.deepEqual(tool(n).annotations, { title: tool(n).annotations.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.equal(tool(n).write, false);
  }
  assert.deepEqual([tool("mail_set_seen").write, tool("mail_set_seen").annotations.idempotentHint, tool("mail_set_seen").annotations.destructiveHint, tool("mail_set_seen").annotations.readOnlyHint], [true, true, false, false]);
  assert.deepEqual([tool("mail_move").write, tool("mail_move").annotations.destructiveHint, tool("mail_move").annotations.readOnlyHint], [true, false, false]);
  assert.deepEqual([tool("mail_create_draft").write, tool("mail_create_draft").annotations.destructiveHint, tool("mail_create_draft").annotations.openWorldHint], [true, false, false]);
  for (const n of ["mail_list_rules", "mail_list_vips", "mail_list_attachments", "mail_view_attachment"]) {
    assert.deepEqual([tool(n).write, tool(n).annotations.readOnlyHint, tool(n).annotations.destructiveHint, tool(n).annotations.idempotentHint], [false, true, false, true], n);
  }
  assert.deepEqual([tool("mail_export_attachment").write, tool("mail_export_attachment").annotations.readOnlyHint], [true, false]);
  const send = tool("mail_send");
  assert.deepEqual([send.write, send.annotations.destructiveHint, send.annotations.openWorldHint, send.annotations.readOnlyHint], [true, true, true, false]);
  assert.match(send.description, /show the draft to the user first/);
});

test("gates: allowSend hides mail_send; readOnly hides every write tool", () => {
  const exposed = (cfg: AppConfig) => mail.tools.filter((t) => isToolExposed(t, cfg)).map((t) => t.name);
  assert.ok(!exposed(config).includes("mail_send"));
  assert.ok(exposed(config).includes("mail_create_draft"));
  assert.ok(exposed(sendConfig).includes("mail_send"));
  const ro = ConfigSchema.parse({ readOnly: true, apps: { mail: { dbPath: fx.dbPath, allowSend: true } } });
  assert.deepEqual(exposed(ro), ["mail_status", "mail_list_folders", "mail_search", "mail_read", "mail_list_rules", "mail_list_vips", "mail_list_attachments", "mail_view_attachment"]);
  assert.ok(!exposed(ro).includes("mail_export_attachment"));
});

test("mail_send refuses to run when allowSend is off even if called directly", async () => {
  await assert.rejects(() => call("mail_send", { to: ["a@example.com"], subject: "s", text: "t" }), /Sending is disabled/);
});

test("read tools: list, search (defaults and limit), read", async () => {
  const f = data(await call("mail_list_folders", {}));
  assert.equal(f.count, 6);
  assert.equal(data(await call("mail_list_folders", { account: "home" })).count, 2);
  assert.equal(data(await call("mail_list_folders", { account: ACCT_WORK })).count, 3);
  const s = data(await call("mail_search", { limit: 2 }));
  assert.equal(s.count, 2);
  assert.equal(s.messages[0].uid, 21);
  assert.equal(data(await call("mail_search", { unseenOnly: true, folder: "Work Mail/INBOX" })).count, 2);
  await assert.rejects(() => call("mail_search", { limit: 101 }), /too_big|<=100|100/);
  const r = await call("mail_read", { folder: "Work Mail/INBOX", uid: 1 });
  assert.equal(data(r).message.text, "Bonjour été café \u{1F600}, suite de la ligne.\nFin.");
  assert.match((r.content[0] as { text: string }).text, /^Subject: Café été\nFrom: Sam Sender <sam@example.com>/);
  const partial = await call("mail_read", { folder: "Work Mail/INBOX", uid: 7 });
  assert.equal(data(partial).message.bodyAvailable, false);
  assert.match((partial.content[0] as { text: string }).text, /body not downloaded by Mail; preview: Preview of a body/);
  const cut = data(await call("mail_read", { folder: "Work Mail/INBOX", uid: 1, maxChars: 5 }));
  assert.deepEqual([cut.message.text, cut.message.truncated], ["Bonjo", true]);
});

test("mail_set_seen: constant script, values only in argv, message located by Message-ID", async () => {
  const r = data(await call("mail_set_seen", { folder: "Work Mail/INBOX", uid: 1, seen: true }));
  assert.equal(r.seen, true);
  const sc = r.dryRun.scripts[0];
  assert.equal(sc.script, SET_SEEN_SCRIPT);
  assert.deepEqual(sc.args, [ACCT_WORK, "<m1@example.com>", "true", "1", "INBOX"]);
  const un = data(await call("mail_set_seen", { folder: "Home/Projects/2026", uid: 20, seen: false }));
  assert.deepEqual(un.dryRun.scripts[0].args, [ACCT_HOME, "<nested@example.com>", "false", "2", "Projects", "2026"]);
  const local = data(await call("mail_set_seen", { folder: "On My Mac/Archive", uid: 21 }));
  assert.deepEqual(local.dryRun.scripts[0].args.slice(0, 1), [""], "local mailboxes have no account id");
  await assert.rejects(() => call("mail_set_seen", { folder: "Work Mail/INBOX", uid: 999 }), /No message with uid 999/);
  await assert.rejects(() => call("mail_set_seen", { folder: "Home/INBOX", uid: 1 }), /No message with uid 1/);
});

test("mail_move: source and destination in argv, same-folder rejected, cross-account allowed", async () => {
  const r = data(await call("mail_move", { folder: "Work Mail/INBOX", uid: 2, destination: "Home/Projects/2026" }));
  assert.equal(r.folder, "Home/Projects/2026");
  assert.equal(r.uid, undefined, "the new uid is unknown until Mail re-indexes");
  assert.equal(r.dryRun.scripts[0].script, MOVE_SCRIPT);
  assert.deepEqual(r.dryRun.scripts[0].args, [ACCT_WORK, "<m2@example.com>", "1", ACCT_HOME, "2", "INBOX", "Projects", "2026"]);
  await assert.rejects(() => call("mail_move", { folder: "Work Mail/INBOX", uid: 2, destination: "Work Mail/INBOX" }), /already in/);
  await assert.rejects(() => call("mail_move", { folder: "Work Mail/INBOX", uid: 2, destination: "Work Mail/Trash" }), /not found/i);
});

test("mail_create_draft: injection-proof, nothing sent, warnings for ignored fields", async () => {
  const r = data(await call("mail_create_draft", {
    to: ["alex@example.com"], cc: ["c@example.com"], bcc: ["b@example.com"], subject: NASTY_SUBJECT, text: NASTY_BODY, html: "<b>x</b>", inReplyTo: "<x@example.com>", account: "work mail",
  }));
  const sc = r.dryRun.scripts[0];
  assert.equal(sc.script, DRAFT_SCRIPT);
  assert.ok(!sc.script.includes("send msg") && sc.script.includes("save msg"));
  assert.deepEqual(sc.args, [
    ACCT_WORK, 'Quote " back\\slash \'single\'  newline second $HOME `cmd` \u{1F600} tell application "Finder" to quit', NASTY_BODY, "1", "1", "1", "alex@example.com", "c@example.com", "b@example.com",
  ]);
  for (const bad of ["Finder", "rm -rf", "\u{1F600}", "back\\slash"]) assert.ok(!sc.script.includes(bad), `script must not contain user data (${bad})`);
  assert.equal(r.folder, "Work Mail/Drafts");
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings.join(" "), /html was ignored.*inReplyTo was ignored/);
});

test("mail_create_draft: default account, empty recipients allowed, unknown account rejected", async () => {
  const r = data(await call("mail_create_draft", { subject: "s", text: "t" }));
  assert.deepEqual(r.dryRun.scripts[0].args, ["", "s", "t", "0", "0", "0"]);
  assert.equal(r.folder, "Drafts");
  await assert.rejects(() => call("mail_create_draft", { subject: "s", text: "t", account: "Nobody" }), /Unknown account "Nobody". Known accounts: Home, Work Mail/);
});

test("mail_send: same script family, recipients validated, accepted lists everyone", async () => {
  const r = data(await call("mail_send", { to: ["alex@example.com", "d@example.com"], cc: ["c@example.com"], subject: NASTY_SUBJECT, text: NASTY_BODY }, sendConfig));
  assert.equal(r.dryRun.scripts[0].script, SEND_SCRIPT);
  assert.ok(SEND_SCRIPT.includes("send msg") && !SEND_SCRIPT.includes("save msg"));
  assert.equal(r.dryRun.scripts[0].args[2], NASTY_BODY);
  assert.deepEqual(r.dryRun.scripts[0].args.slice(3, 6), ["2", "1", "0"]);
  assert.deepEqual(r.accepted, ["alex@example.com", "d@example.com", "c@example.com"]);
  assert.equal(r.messageId, "");
  for (const bad of ["not an address", "a@b@c", "x@example.com\nBcc: evil@example.com", "<a@example.com>", "a@example.com, b@example.com", '"a"@example.com', "@example.com"]) {
    await assert.rejects(() => call("mail_send", { to: [bad], subject: "s", text: "t" }, sendConfig), /not a valid email address/, bad);
  }
  await assert.rejects(() => call("mail_send", { to: [], subject: "s", text: "t" }, sendConfig), /At least one recipient/);
});

test("script sources are constants without user data placeholders", () => {
  for (const s of [SET_SEEN_SCRIPT, MOVE_SCRIPT, DRAFT_SCRIPT, SEND_SCRIPT]) {
    assert.match(s, /on run argv/);
    assert.match(s, /with timeout of 60 seconds/);
    assert.doesNotMatch(s, /\$\{|%s|\{0\}/);
  }
});

test("writes are serialised through one queue, in call order", async () => {
  const order: string[] = [];
  let running = 0;
  let maxRunning = 0;
  const job = (name: string, ms: number) => writeQueue.run(async () => {
    running++; maxRunning = Math.max(maxRunning, running);
    order.push(`start:${name}`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`end:${name}`);
    running--;
    if (name === "b") throw new Error("boom");
  }, 0);
  const results = await Promise.allSettled([job("a", 30), job("b", 5), job("c", 1)]);
  assert.deepEqual(order, ["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"]);
  assert.equal(maxRunning, 1);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"], "a failing job does not block the next");
});

test("concurrent backend writes keep their order", async () => {
  const b = createNativeBackend(config, { writeGapMs: 0 });
  const { traces } = await collectTraces(async () => {
    await Promise.all([1, 2, 3, 4, 5].map((n) => b.createDraft({ to: [], subject: `s${n}`, text: "t" })));
  });
  assert.deepEqual(traces.map((t) => t.args[1]), ["s1", "s2", "s3", "s4", "s5"]);
  assert.equal(writeQueue.pending, 0);
});
