// Handler-level tests of the Messages tools against a synthetic chat.db (no real data, no app, no permission).
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { z } from "zod";
import { ConfigSchema, type AppConfig } from "../../src/native/config.js";
import { module as messages } from "../../src/native/modules/messages/index.js";
import { NativeMessagesBackend } from "../../src/native/modules/messages/native.js";
import { createNativeBackend } from "../../src/native/modules/messages/native.js";
import { isToolExposed } from "../../src/native/server.js";
import { toToolError } from "../../src/native/lib/errors.js";
import { createMessagesFixture, LONG_TEXT, type MessagesFixture } from "./fixtures/messages-db.js";

let fx: MessagesFixture;
let fxSec: MessagesFixture;
const cfg = (dbPath: string, allowSend = false, readOnly = false): AppConfig => ConfigSchema.parse({ readOnly, apps: { messages: { dbPath, allowSend } } });

async function call(name: string, args: Record<string, unknown>, config: AppConfig = cfg(fx.dbPath)) {
  const tool = messages.tools.find((t) => t.name === name)!;
  assert.ok(tool, `tool ${name}`);
  const parsed = z.object(tool.inputSchema).parse(args);
  return tool.handler(parsed, { config, appConfig: config.apps.messages as unknown as Record<string, unknown>, log: () => {} });
}
const data = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;

before(() => {
  fx = createMessagesFixture();
  fxSec = createMessagesFixture({ seconds: true });
  process.env.APPLE_MCP_ADDRESSBOOK_DIR = fx.addressBookDir;
});
after(() => { delete process.env.APPLE_MCP_ADDRESSBOOK_DIR; fx.cleanup(); fxSec.cleanup(); });

test("every tool has the four annotations; reads are readOnly/non-destructive/idempotent", () => {
  assert.deepEqual(messages.tools.map((t) => t.name).sort(), ["messages_export_attachment", "messages_get_attachments", "messages_get_chat", "messages_get_tapbacks", "messages_list_chats", "messages_list_group_chats", "messages_read", "messages_search", "messages_send", "messages_status", "messages_view_attachment"]);
  for (const t of messages.tools) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
  for (const t of messages.tools.filter((x) => x.name !== "messages_send" && x.name !== "messages_export_attachment")) {
    assert.equal(t.write, false); assert.equal(t.annotations.readOnlyHint, true); assert.equal(t.annotations.destructiveHint, false); assert.equal(t.annotations.idempotentHint, true);
  }
  // Exporting copies a file to disk: it must count as a write (hidden in read-only mode), like mail_export_attachment.
  const exp = messages.tools.find((t) => t.name === "messages_export_attachment")!;
  assert.deepEqual([exp.write, exp.annotations.readOnlyHint, exp.annotations.destructiveHint], [true, false, false]);
  const send = messages.tools.find((t) => t.name === "messages_send")!;
  assert.deepEqual([send.write, send.annotations.destructiveHint, send.annotations.openWorldHint, send.annotations.readOnlyHint], [true, true, true, false]);
});

test("send gate: hidden by default, exposed with allowSend, hidden again in readOnly", () => {
  const send = messages.tools.find((t) => t.name === "messages_send")!;
  assert.equal(isToolExposed(send, cfg(fx.dbPath)), false);
  assert.equal(isToolExposed(send, cfg(fx.dbPath, true)), true);
  assert.equal(isToolExposed(send, cfg(fx.dbPath, true, true)), false);
  assert.equal(isToolExposed(messages.tools.find((t) => t.name === "messages_search")!, cfg(fx.dbPath, false, true)), true);
});

test("list_chats: order, participants with resolved names, unread counts, group flag", async () => {
  const d = data(await call("messages_list_chats", {}));
  assert.deepEqual(d.chats.map((c: any) => c.id), [4, 3, 2, 1]);
  const alex = d.chats.find((c: any) => c.id === 1);
  assert.equal(alex.name, "Alex Example"); // root address book wins over the duplicate sources
  assert.equal(alex.unreadCount, 1); // only the attachment message; tapback and sent messages are not unread
  assert.equal(alex.lastMessage.hasAttachments, true);
  assert.equal(d.chats.find((c: any) => c.id === 2).name, "Blake Sample"); // SRC-A sorts before SRC-B
  const group = d.chats.find((c: any) => c.id === 3);
  assert.equal(group.isGroup, true); assert.equal(group.name, "Project Team"); assert.equal(group.participants.length, 3);
  assert.equal(d.chats.find((c: any) => c.id === 4).name, "+15551230099"); // unknown number stays raw
  assert.equal(d.contactsResolved, true);
});

test("list_chats: unreadOnly, person filter, pagination", async () => {
  assert.deepEqual(data(await call("messages_list_chats", { unreadOnly: true })).chats.map((c: any) => c.id), [4, 2, 1]);
  assert.deepEqual(data(await call("messages_list_chats", { person: "blake" })).chats.map((c: any) => c.id).sort(), [2, 3]);
  assert.deepEqual(data(await call("messages_list_chats", { person: "555-123-0001" })).chats.map((c: any) => c.id).sort(), [1, 3]);
  assert.deepEqual(data(await call("messages_list_chats", { limit: 2, offset: 1 })).chats.map((c: any) => c.id), [3, 2]);
  assert.equal(data(await call("messages_list_chats", { person: "nobody at all" })).count, 0);
});

test("get_chat: details and not-found", async () => {
  const d = data(await call("messages_get_chat", { chatId: 1 }));
  assert.equal(d.chat.messageCount, 8); assert.equal(d.chat.identifier, "+15551230001");
  assert.equal(d.chat.firstMessageDate, "2025-03-01T10:00:00.000Z");
  await assert.rejects(() => call("messages_get_chat", { chatId: 999 }), /No chat/);
});

test("read: direction, ISO dates, blob-only text decoded, reactions hidden, edited/unsent flagged", async () => {
  const d = data(await call("messages_read", { chatId: 1 }));
  const ids = d.messages.map((m: any) => m.id);
  assert.deepEqual(ids, [8, 7, 6, 4, 3, 2, 1]); // newest first, tapback #5 hidden
  const by = (id: number) => d.messages.find((m: any) => m.id === id);
  assert.equal(by(2).text, "R\u00e9union \u00e0 15h \ud83c\udf89 demain");
  assert.equal(by(2).direction, "received"); assert.equal(by(2).sender, "Alex Example"); assert.equal(by(2).date, "2025-03-01T10:05:00.000Z");
  assert.equal(by(1).direction, "sent"); assert.equal(by(1).sender, "me");
  assert.equal(by(3).text, LONG_TEXT.trim()); // long blob, not cut at ~40 characters
  assert.equal(by(6).edited, true); assert.equal(by(7).retracted, true); assert.equal(by(8).hasAttachments, true);
  assert.equal(by(8).text, null);
  const withReactions = data(await call("messages_read", { chatId: 1, includeReactions: true }));
  const tap = withReactions.messages.find((m: any) => m.id === 5);
  assert.deepEqual(tap.reaction, { kind: "love", removed: false, targetGuid: "GUID-4" });
});

test("read: pagination cursor, by person, truncation, errors", async () => {
  const p1 = data(await call("messages_read", { chatId: 1, limit: 3 }));
  assert.deepEqual(p1.messages.map((m: any) => m.id), [8, 7, 6]); assert.equal(p1.nextBeforeId, 6);
  const p2 = data(await call("messages_read", { chatId: 1, limit: 3, beforeId: p1.nextBeforeId }));
  assert.deepEqual(p2.messages.map((m: any) => m.id), [4, 3, 2]);
  const last = data(await call("messages_read", { chatId: 1, limit: 10, beforeId: 2 }));
  assert.equal(last.nextBeforeId, null);
  assert.equal(data(await call("messages_read", { person: "Alex" })).chatId, 1);
  assert.deepEqual(data(await call("messages_read", { chatId: 1, since: "2025-03-03T00:00:00Z" })).messages.map((m: any) => m.id), [8, 7, 6]);
  assert.deepEqual(data(await call("messages_read", { chatId: 1, before: "2025-03-01T10:01:00Z" })).messages.map((m: any) => m.id), [1]);
  const short = data(await call("messages_read", { chatId: 1, textMax: 50 })).messages.find((m: any) => m.id === 3);
  assert.equal(short.textTruncated, true); assert.ok(short.text.length < 120);
  await assert.rejects(() => call("messages_read", {}), /chatId or person/);
  await assert.rejects(() => call("messages_read", { person: "Nobody Here" }), /No direct chat/);
  await assert.rejects(() => call("messages_read", { chatId: 1, since: "garbage" }), /ISO 8601/);
  await assert.rejects(() => call("messages_read", { chatId: 1, limit: 101 }));
});

test("a message in two chats is returned once and never breaks any tool", async () => {
  const r = data(await call("messages_search", { query: "quarterly budget" }));
  assert.equal(r.count, 1); assert.equal(r.messages[0].id, 4);
  assert.deepEqual(data(await call("messages_read", { chatId: 3 })).messages.map((m: any) => m.id), [10, 4]);
  assert.equal(data(await call("messages_get_chat", { chatId: 3 })).chat.messageCount, 2);
});

test("search: matches blob-only text, case and accent insensitive, filters", async () => {
  assert.deepEqual(data(await call("messages_search", { query: "REUNION" })).messages.map((m: any) => m.id), [2]); // accent-insensitive, text column is NULL
  assert.deepEqual(data(await call("messages_search", { query: "needle" })).messages.map((m: any) => m.id), [3]);
  assert.deepEqual(data(await call("messages_search", { query: "lorem end" })).messages.map((m: any) => m.id), [3]);
  assert.deepEqual(data(await call("messages_search", { query: "budget" })).messages.map((m: any) => m.id), [11, 9, 4]);
  assert.deepEqual(data(await call("messages_search", { query: "budget", person: "Blake" })).messages.map((m: any) => m.id), [9]);
  assert.deepEqual(data(await call("messages_search", { query: "budget", chatId: 3 })).messages.map((m: any) => m.id), [4]);
  assert.deepEqual(data(await call("messages_search", { query: "budget", since: "2025-03-04T00:00:00Z" })).messages.map((m: any) => m.id), [11, 9]);
  assert.deepEqual(data(await call("messages_search", { query: "budget", until: "2025-03-04T00:00:00Z" })).messages.map((m: any) => m.id), [4]);
  assert.deepEqual(data(await call("messages_search", { query: "hello", direction: "sent" })).messages.map((m: any) => m.id), [1]);
  assert.equal(data(await call("messages_search", { query: "loved" })).count, 0); // tapbacks excluded
  assert.equal(data(await call("messages_search", { query: "loved", includeReactions: true })).count, 1);
  assert.equal(data(await call("messages_search", { query: "budget", limit: 1 })).count, 1);
  const none = data(await call("messages_search", { query: "budget", person: "Nobody Matches" }));
  assert.equal(none.personMatched, false); assert.equal(none.count, 0);
});

test("attachments: metadata only, ~ expanded, existence flag, mime filter", async () => {
  const d = data(await call("messages_get_attachments", { messageId: 8 }));
  assert.equal(d.count, 2);
  const img = d.attachments.find((a: any) => a.mimeType === "image/jpeg");
  assert.equal(img.fileName, "photo.jpg"); assert.equal(img.sizeBytes, 17); assert.equal(img.existsOnDisk, true); assert.equal(img.path, fx.attachmentFile);
  const pdf = d.attachments.find((a: any) => a.mimeType === "application/pdf");
  assert.equal(pdf.existsOnDisk, false); assert.ok(!pdf.path.startsWith("~"));
  assert.equal(data(await call("messages_get_attachments", { chatId: 1, mimeTypePrefix: "image/" })).count, 1);
  assert.equal(JSON.stringify(d).includes("not really a jpeg"), false);
  await assert.rejects(() => call("messages_get_attachments", {}), /messageId or chatId/);
});

test("older macOS databases with second-resolution dates work", async () => {
  const b = new NativeMessagesBackend({ dbPath: fxSec.dbPath, addressBookDir: fxSec.addressBookDir });
  const r = await b.readMessages({ chatId: 1, limit: 20, includeReactions: false, textMax: 1000 });
  assert.equal(r.messages.find((m) => m.id === 2)?.date, "2025-03-01T10:05:00.000Z");
  const s = await b.searchMessages({ query: "reunion", limit: 5, since: "2025-03-01T00:00:00Z", includeReactions: false, textMax: 100 });
  assert.deepEqual(s.messages.map((m) => m.id), [2]);
});

test("createNativeBackend works without the MCP server", async () => {
  const b = createNativeBackend({ apps: { messages: { dbPath: fx.dbPath } } }, { addressBookDir: fx.addressBookDir });
  assert.equal(b.id, "native");
  assert.equal((await b.listChats({ limit: 5, offset: 0, unreadOnly: false, includeArchived: false, textMax: 50 })).chats.length, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(await b.getChat(1))), await b.getChat(1)); // plain JSON data
});

test("status: truthful, never throws; missing database reported", async () => {
  const s = await messages.status(cfg(fx.dbPath, true));
  assert.equal(s.available, true); assert.equal(s.permission, "granted"); assert.match(s.detail, /Sending is enabled/);
  const missing = await messages.status(cfg("/nonexistent/dir/chat.db"));
  assert.equal(missing.available, false); assert.match(missing.detail, /not found/);
});

test("unreadable database gives a Full Disk Access instruction and no message content", async () => {
  const { chmodSync } = await import("node:fs");
  const f = createMessagesFixture();
  try {
    chmodSync(f.dbPath, 0o000);
    if (process.getuid && process.getuid() === 0) return; // root ignores file modes
    const res = toToolError(await call("messages_list_chats", {}, cfg(f.dbPath)).catch((e) => e));
    assert.equal(res.isError, true);
    const text = JSON.stringify(res);
    assert.match(text, /Full Disk Access/); assert.match(text, /Claude Desktop/); assert.match(text, /Terminal/);
    assert.doesNotMatch(text, /budget|Hello/);
    const st = await messages.status(cfg(f.dbPath));
    assert.equal(st.permission, "denied"); assert.match(st.fix ?? "", /Full Disk Access/);
  } finally { chmodSync(f.dbPath, 0o600); f.cleanup(); }
});

test("missing address book falls back to raw numbers without failing", async () => {
  const saved = process.env.APPLE_MCP_ADDRESSBOOK_DIR;
  process.env.APPLE_MCP_ADDRESSBOOK_DIR = "/nonexistent/AddressBook";
  try {
    const d = data(await call("messages_list_chats", {}));
    assert.equal(d.contactsResolved, false);
    assert.equal(d.chats.find((c: any) => c.id === 1).name, "+15551230001");
  } finally { process.env.APPLE_MCP_ADDRESSBOOK_DIR = saved; }
});

test("unknown backend name is rejected clearly", async () => {
  const config = cfg(fx.dbPath);
  (config.apps.messages as any).backend = "imap";
  await assert.rejects(() => call("messages_list_chats", {}, config), /Unknown Messages backend/);
});
