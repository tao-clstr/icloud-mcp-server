// messages_send: dry-run only. Nothing is ever sent and Messages is never launched.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { z } from "zod";
import { ConfigSchema, type AppConfig } from "../../src/native/config.js";
import { module as messages } from "../../src/native/modules/messages/index.js";
import { SEND_SCRIPT, buildSendArgs } from "../../src/native/modules/messages/send.js";
import { createMessagesFixture, type MessagesFixture } from "./fixtures/messages-db.js";

let fx: MessagesFixture;
let config: AppConfig;
before(() => {
  process.env.APPLE_MCP_DRY_RUN = "1";
  fx = createMessagesFixture();
  process.env.APPLE_MCP_ADDRESSBOOK_DIR = fx.addressBookDir;
  config = ConfigSchema.parse({ apps: { messages: { dbPath: fx.dbPath, allowSend: true } } });
});
after(() => { delete process.env.APPLE_MCP_DRY_RUN; delete process.env.APPLE_MCP_ADDRESSBOOK_DIR; fx.cleanup(); });

async function send(args: Record<string, unknown>) {
  const tool = messages.tools.find((t) => t.name === "messages_send")!;
  return tool.handler(z.object(tool.inputSchema).parse(args), { config, appConfig: config.apps.messages as unknown as Record<string, unknown>, log: () => {} });
}
const data = (r: Awaited<ReturnType<typeof send>>) => r.structuredContent as any;

test("description tells the model to show the draft first", () => {
  const t = messages.tools.find((x) => x.name === "messages_send")!;
  assert.match(t.description, /must show the draft/i);
});

test("without confirmed=true nothing is sent and a draft is returned", async () => {
  const d = data(await send({ to: "+15551230001", text: "hi" }));
  assert.equal(d.sent, false); assert.equal(d.needsConfirmation, true); assert.equal(d.draft.text, "hi");
  assert.equal(d.result, undefined);
});

test("dry run returns script and argv; hostile text is only ever in argv", async () => {
  const hostile = 'He said "hi" \\ and\nnew line; tell application "Finder" to quit \u{1F389}';
  const d = data(await send({ to: "+1 (555) 123-0001", text: hostile, confirmed: true }));
  assert.equal(d.dryRun, true); assert.equal(d.sent, false);
  assert.deepEqual(d.result.args, ["buddy", "+15551230001", hostile, "", "iMessage", "0"]);
  assert.equal(d.result.script, SEND_SCRIPT);
  assert.equal(d.result.script.includes("Finder"), false);
  assert.equal(d.result.script.includes("+15551230001"), false);
  assert.equal(d.result.language, "AppleScript");
});

test("recipient by contact name resolves to exactly one address; ambiguity is an error", async () => {
  assert.equal(data(await send({ to: "Alex Example", text: "x", confirmed: true })).result.args[1], "+15551230001");
  await assert.rejects(() => send({ to: "Blake", text: "x", confirmed: true }), /several addresses/); // two numbers
  await assert.rejects(() => send({ to: "Zed Nobody", text: "x", confirmed: true }), /No contact matches/);
  await assert.rejects(() => send({ to: "Al", text: "x", confirmed: true }), /Several contacts match/);
  assert.equal(data(await send({ to: "carol@example.invalid", text: "x", confirmed: true })).result.args[1], "carol@example.invalid");
});

test("group chat is addressed by chat guid", async () => {
  const d = data(await send({ chatId: 3, text: "hello team", confirmed: true }));
  assert.deepEqual(d.result.args.slice(0, 3), ["chat", "iMessage;+;chat000000000000001", "hello team"]);
  await assert.rejects(() => send({ chatId: 999, text: "x", confirmed: true }), /No chat/);
});

test("attachments: existing absolute file only; SMS service passed through", async () => {
  const d = data(await send({ to: "+15551230002", text: "", attachmentPath: fx.attachmentFile, service: "SMS", confirmed: true }));
  assert.deepEqual(d.result.args, ["buddy", "+15551230002", "", fx.attachmentFile, "SMS", "0"]);
  await assert.rejects(() => send({ to: "+15551230002", text: "x", attachmentPath: "/nonexistent/file.png", confirmed: true }), /existing file/);
  await assert.rejects(() => send({ to: "+15551230002", text: "x", attachmentPath: "relative.png", confirmed: true }), /existing file/);
  await assert.rejects(() => send({ to: "+15551230002", text: "", confirmed: true }), /text or attachmentPath/);
  await assert.rejects(() => send({ text: "x", confirmed: true }), /`to` or `chatId`/);
});

test("buildSendArgs: SMS fallback flag and chat target", () => {
  assert.deepEqual(buildSendArgs({ address: "+15550000000", text: "t", smsFallback: true }), ["buddy", "+15550000000", "t", "", "iMessage", "1"]);
  assert.equal(buildSendArgs({ chatGuid: "g", text: "t", smsFallback: false })[0], "chat");
});

test("the script source is constant and reads every value from argv", () => {
  assert.match(SEND_SCRIPT, /^on run argv/);
  for (let i = 1; i <= 6; i++) assert.match(SEND_SCRIPT, new RegExp(`item ${i} of argv`));
  assert.doesNotMatch(SEND_SCRIPT, /\$\{/);
});
