// Tests of the Messages extras (tapbacks, groups, effects, replies, attachment export/view) on a synthetic chat.db
// with the recent macOS columns. Fictional data only; attachments are generated PNG files in a temp "Attachments" folder.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { z } from "zod";
import { ConfigSchema, type AppConfig } from "../../src/native/config.js";
import { module as messages } from "../../src/native/modules/messages/index.js";

const APPLE_EPOCH = 978307200;
const ns = (iso: string): bigint => BigInt(Math.round(Date.parse(iso) / 1000 - APPLE_EPOCH)) * 1_000_000_000n;

// ---- minimal PNG writer (RGB, gradient) so sips has a real image to decode ----
function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const t = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(t));
  return Buffer.concat([len, t, crc]);
}
function png(w: number, h: number): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (w * 3 + 1);
    raw[o] = 0; raw[o + 1 + x * 3] = x % 256; raw[o + 2 + x * 3] = y % 256; raw[o + 3 + x * 3] = (x * y) % 256;
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const hasSips = existsSync("/usr/bin/sips");
let dir: string, dbPath: string, attRoot: string, outside: string, exportDir: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "apple-mcp-msgx-"));
  dbPath = join(dir, "chat.db");
  attRoot = join(dir, "Attachments");
  exportDir = join(dir, "exports");
  outside = join(dir, "outside.png");
  mkdirSync(join(attRoot, "aa"), { recursive: true });
  writeFileSync(join(attRoot, "aa", "big.png"), png(2000, 1000));
  writeFileSync(join(attRoot, "aa", "small.png"), png(64, 32));
  writeFileSync(join(attRoot, "aa", "doc.pdf"), "%PDF-1.4 synthetic");
  writeFileSync(outside, png(8, 8));
  symlinkSync(outside, join(attRoot, "aa", "link.png"));
  process.env.APPLE_MCP_MESSAGES_ATTACHMENTS_DIR = attRoot;
  process.env.APPLE_MCP_ADDRESSBOOK_DIR = join(dir, "NoAddressBook");

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, style INTEGER, chat_identifier TEXT, service_name TEXT, display_name TEXT, is_archived INTEGER DEFAULT 0);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, service TEXT,
      date INTEGER, date_read INTEGER, is_from_me INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0, associated_message_guid TEXT, associated_message_emoji TEXT,
      cache_has_attachments INTEGER DEFAULT 0, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0,
      thread_originator_guid TEXT, expressive_send_style_id TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER, PRIMARY KEY (chat_id, message_id));
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, transfer_name TEXT, mime_type TEXT, uti TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
  `);
  const ih = db.prepare("INSERT INTO handle VALUES (?,?,?)");
  ih.run(1, "+15550000001", "iMessage"); ih.run(2, "+15550000002", "iMessage"); ih.run(3, "dana@example.invalid", "iMessage");
  const ic = db.prepare("INSERT INTO chat (ROWID, guid, style, chat_identifier, service_name, display_name) VALUES (?,?,?,?,?,?)");
  ic.run(1, "iMessage;-;+15550000001", 45, "+15550000001", "iMessage", "");
  ic.run(2, "iMessage;+;chat1", 43, "chat1", "iMessage", "Crew");
  ic.run(3, "iMessage;+;chat2", 43, "chat2", "iMessage", "");
  const ich = db.prepare("INSERT INTO chat_handle_join VALUES (?,?)");
  for (const [c, h] of [[1, 1], [2, 1], [2, 2], [2, 3], [3, 2], [3, 3]] as const) ich.run(c, h);

  const im = db.prepare("INSERT INTO message (ROWID, guid, text, handle_id, service, date, is_from_me, associated_message_type, associated_message_guid, associated_message_emoji, cache_has_attachments, date_edited, date_retracted, thread_originator_guid, expressive_send_style_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const icm = db.prepare("INSERT INTO chat_message_join VALUES (?,?,?)");
  const add = (id: number, chat: number, iso: string, o: { text?: string | null; handle?: number; me?: boolean; type?: number; target?: string; emoji?: string; att?: boolean; edited?: string; retracted?: string; thread?: string; effect?: string }) => {
    const d = ns(iso);
    im.run(id, `G${id}`, o.text ?? null, o.handle ?? 0, "iMessage", d, o.me ? 1 : 0, o.type ?? 0, o.target ?? null, o.emoji ?? null, o.att ? 1 : 0,
      o.edited ? ns(o.edited) : 0, o.retracted ? ns(o.retracted) : 0, o.thread ?? null, o.effect ?? null);
    icm.run(chat, id, d);
  };
  add(1, 2, "2025-04-01T10:00:00Z", { text: "Plan the trip", handle: 1 });
  add(2, 2, "2025-04-01T10:01:00Z", { text: "Loved", handle: 2, type: 2000, target: "p:0/G1" });        // love by handle 2
  add(3, 2, "2025-04-01T10:02:00Z", { text: "Liked", me: true, type: 2001, target: "p:0/G1" });         // like by me
  add(4, 2, "2025-04-01T10:03:00Z", { text: "Laughed", handle: 3, type: 2003, target: "p:0/G1" });
  add(5, 2, "2025-04-01T10:04:00Z", { text: "Removed a laugh", handle: 3, type: 3003, target: "p:0/G1" }); // cancels #4
  add(6, 2, "2025-04-01T10:05:00Z", { text: "Reacted", handle: 2, type: 2006, target: "bp:G1", emoji: "\u{1F525}" }); // emoji reaction
  add(7, 2, "2025-04-02T09:00:00Z", { text: "Replying inline", me: true, thread: "p:0/G1" });
  add(8, 2, "2025-04-02T09:30:00Z", { text: "Happy birthday", handle: 1, effect: "com.apple.messages.effect.CKConfettiEffect" });
  add(9, 2, "2025-04-03T09:00:00Z", { text: "Fixed", me: true, edited: "2025-04-03T09:05:00Z" });
  add(10, 2, "2025-04-03T10:00:00Z", { text: null, me: true, retracted: "2025-04-03T10:01:00Z" });
  add(11, 1, "2025-04-04T10:00:00Z", { text: "Direct hello", handle: 1, effect: "com.apple.MobileSMS.expressivesend.impact" });
  add(12, 3, "2025-04-05T10:00:00Z", { text: "Unnamed group", handle: 2 });
  add(13, 3, "2025-04-05T10:01:00Z", { text: "Loved", handle: 3, type: 2000, target: "p:0/G12" });
  const ia = db.prepare("INSERT INTO attachment VALUES (?,?,?,?,?,?,?,?)");
  ia.run(1, "A1", join(attRoot, "aa", "big.png"), "big.png", "image/png", "public.png", 1, 0);
  ia.run(2, "A2", join(attRoot, "aa", "small.png"), "small.png", "image/png", "public.png", 1, 0);
  ia.run(3, "A3", join(attRoot, "aa", "doc.pdf"), "doc.pdf", "application/pdf", "com.adobe.pdf", 1, 0);
  ia.run(4, "A4", outside, "outside.png", "image/png", "public.png", 1, 0);        // path outside the attachments folder
  ia.run(5, "A5", join(attRoot, "aa", "link.png"), "link.png", "image/png", "public.png", 1, 0); // symlink escaping the folder
  ia.run(6, "A6", join(attRoot, "aa", "gone.png"), "gone.png", "image/png", "public.png", 1, 0);
  const ija = db.prepare("INSERT INTO message_attachment_join VALUES (?,?)");
  for (let i = 1; i <= 6; i++) ija.run(1, i);
  db.close();
});
after(() => {
  delete process.env.APPLE_MCP_MESSAGES_ATTACHMENTS_DIR; delete process.env.APPLE_MCP_ADDRESSBOOK_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const cfg = (withExport = true): AppConfig => ConfigSchema.parse({ apps: { messages: { dbPath, ...(withExport ? { exportDir } : {}) } } });
async function call(name: string, args: Record<string, unknown>, config: AppConfig = cfg()) {
  const tool = messages.tools.find((t) => t.name === name)!;
  assert.ok(tool, `tool ${name}`);
  return tool.handler(z.object(tool.inputSchema).parse(args), { config, appConfig: config.apps.messages as unknown as Record<string, unknown>, log: () => {} });
}
const data = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;

test("new tools: annotations, write flags, no gating", () => {
  for (const n of ["messages_get_tapbacks", "messages_list_group_chats", "messages_export_attachment", "messages_view_attachment"]) {
    const t = messages.tools.find((x) => x.name === n)!;
    assert.ok(t, n);
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean");
    assert.equal(t.write, n === "messages_export_attachment"); assert.equal(t.enabledWhen, undefined);
  }
  const exp = messages.tools.find((x) => x.name === "messages_export_attachment")!;
  assert.deepEqual([exp.annotations.readOnlyHint, exp.annotations.destructiveHint, exp.annotations.openWorldHint], [false, false, false]);
  assert.equal(messages.tools.find((x) => x.name === "messages_view_attachment")!.annotations.readOnlyHint, true);
});

test("tapbacks of one message: who, which kind, removals cancelled, emoji reaction, sender names", async () => {
  const d = data(await call("messages_get_tapbacks", { messageId: 1 }));
  assert.equal(d.count, 1);
  const tb = d.messages[0].tapbacks.map((t: any) => `${t.sender}:${t.emoji ?? t.kind}`).sort();
  assert.deepEqual(tb, ["+15550000002:love", "+15550000002:\u{1F525}", "me:like"].sort()); // laugh from #4 removed by #5
  assert.deepEqual(d.messages[0].counts, { love: 1, like: 1, "\u{1F525}": 1 });
  assert.equal(d.messages[0].message.text, "Plan the trip");
  assert.equal(d.messages[0].tapbacks.find((t: any) => t.kind === "like").fromMe, true);
});

test("tapbacks of a chat: most recently reacted messages; fully removed ones are skipped", async () => {
  const d = data(await call("messages_get_tapbacks", { chatId: 2 }));
  assert.deepEqual(d.messages.map((m: any) => m.message.id), [1]);
  assert.deepEqual(data(await call("messages_get_tapbacks", { chatId: 3 })).messages.map((m: any) => m.message.id), [12]);
  await assert.rejects(() => call("messages_get_tapbacks", {}), /messageId or chatId/);
  assert.equal(data(await call("messages_get_tapbacks", { messageId: 9 })).messages[0].tapbacks.length, 0);
});

test("read: includeTapbacks attaches net tapbacks; reactions stay hidden; reply, effect, edit dates", async () => {
  const d = data(await call("messages_read", { chatId: 2, includeTapbacks: true }));
  assert.deepEqual(d.messages.map((m: any) => m.id), [10, 9, 8, 7, 1]);
  const by = (id: number) => d.messages.find((m: any) => m.id === id);
  assert.equal(by(1).tapbacks.length, 3);
  assert.equal(by(7).threadOriginatorGuid, "G1");
  assert.equal(by(8).effect, "confetti");
  assert.equal(by(9).editedAt, "2025-04-03T09:05:00.000Z"); assert.equal(by(9).edited, true);
  assert.equal(by(10).retractedAt, "2025-04-03T10:01:00.000Z");
  assert.equal(by(1).threadOriginatorGuid, null); assert.equal(by(1).effect, null);
  const plain = data(await call("messages_read", { chatId: 2 }));
  assert.equal(plain.messages.find((m: any) => m.id === 1).tapbacks, undefined);
  assert.equal(data(await call("messages_read", { chatId: 1 })).messages[0].effect, "impact");
  const withR = data(await call("messages_read", { chatId: 2, includeReactions: true, includeTapbacks: true }));
  assert.equal(withR.messages.find((m: any) => m.id === 2).tapbacks, undefined); // reaction items carry `reaction`, not tapbacks
  assert.equal(withR.messages.find((m: any) => m.id === 6).reaction.emoji, "\u{1F525}");
});

test("group chats: members, name, dates, message count (tapbacks excluded); one group by chatId", async () => {
  const d = data(await call("messages_list_group_chats", {}));
  assert.deepEqual(d.groups.map((g: any) => g.id), [3, 2]); // direct chat 1 excluded, newest first
  const g2 = d.groups.find((g: any) => g.id === 2);
  assert.equal(g2.groupName, "Crew"); assert.equal(g2.participantCount, 3); assert.equal(g2.messageCount, 5);
  assert.equal(g2.firstMessageDate, "2025-04-01T10:00:00.000Z"); assert.equal(g2.lastMessageDate, "2025-04-03T10:00:00.000Z");
  assert.deepEqual(g2.participants.map((p: any) => p.address), ["+15550000001", "+15550000002", "dana@example.invalid"]);
  const g3 = data(await call("messages_list_group_chats", { chatId: 3 })).groups[0];
  assert.equal(g3.groupName, null); assert.equal(g3.name, "+15550000002, dana@example.invalid"); assert.equal(g3.messageCount, 1);
  await assert.rejects(() => call("messages_list_group_chats", { chatId: 1 }), /not a group/);
  assert.equal(data(await call("messages_list_group_chats", { limit: 1, offset: 1 })).groups[0].id, 2);
});

test("export: copies a plain file into the export dir (0700), no overwrite, size cap, plain names only", async () => {
  const r = data(await call("messages_export_attachment", { attachmentId: 3 }));
  assert.equal(r.path, join(exportDir, "3-doc.pdf"));
  assert.equal(readFileSync(r.path, "utf8"), "%PDF-1.4 synthetic");
  assert.equal(statSync(exportDir).mode & 0o777, 0o700);
  const again = data(await call("messages_export_attachment", { attachmentId: 3 }));
  assert.equal(again.path, join(exportDir, "3-doc-1.pdf")); // never overwrites
  const named = data(await call("messages_export_attachment", { attachmentId: 3, fileName: "mine.pdf" }));
  assert.equal(named.path, join(exportDir, "mine.pdf"));
  for (const bad of ["../x.pdf", "a/b.pdf", "..", "x\\y"]) await assert.rejects(() => call("messages_export_attachment", { attachmentId: 3, fileName: bad }), /plain file name/);
  await assert.rejects(() => call("messages_export_attachment", { attachmentId: 3, maxBytes: 5 }), /above maxBytes/);
  await assert.rejects(() => call("messages_export_attachment", { attachmentId: 3, format: "jpeg" }), /only apply to image/);
  assert.ok(readdirSync(exportDir).every((f) => !f.includes("/")));
});

test("export and view refuse paths outside the Messages attachments folder (direct and via symlink), missing files and unknown ids", async () => {
  for (const id of [4, 5]) {
    await assert.rejects(() => call("messages_export_attachment", { attachmentId: id }), /outside the Messages attachments folder/);
    await assert.rejects(() => call("messages_view_attachment", { attachmentId: id }), /outside the Messages attachments folder/);
  }
  await assert.rejects(() => call("messages_export_attachment", { attachmentId: 6 }), /not on this Mac/);
  await assert.rejects(() => call("messages_export_attachment", { attachmentId: 99 }), /No attachment/);
  assert.equal(existsSync(join(exportDir, "4-outside.png")), false);
});

test("export without exportDir configured uses a dedicated temp folder", async () => {
  const r = data(await call("messages_export_attachment", { attachmentId: 3, fileName: "tmp-check.pdf" }, cfg(false)));
  assert.ok(r.path.startsWith(join(tmpdir(), "apple-mcp-messages-export")));
  assert.equal(statSync(join(tmpdir(), "apple-mcp-messages-export")).mode & 0o777, 0o700);
  rmSync(r.path, { force: true });
});

test("export as JPEG with maxDimension (sips)", { skip: !hasSips }, async () => {
  const r = data(await call("messages_export_attachment", { attachmentId: 1, format: "jpeg", maxDimension: 500 }));
  assert.ok(r.path.endsWith(".jpg")); assert.equal(r.mimeType, "image/jpeg"); assert.equal(r.converted, true);
  assert.equal(r.width, 500); assert.equal(r.height, 250);
  assert.deepEqual([...readFileSync(r.path).subarray(0, 3)], [0xff, 0xd8, 0xff]);
});

test("export HEIC to JPEG (sips, when it can write HEIC)", { skip: !hasSips }, async () => {
  const heic = join(attRoot, "aa", "pic.heic");
  try { execFileSync("/usr/bin/sips", ["-s", "format", "heic", join(attRoot, "aa", "small.png"), "--out", heic], { stdio: "ignore" }); } catch { return; }
  const db = new DatabaseSync(dbPath);
  db.prepare("INSERT INTO attachment VALUES (7,'A7',?,?,?,?,1,0)").run(heic, "pic.heic", "image/heic", "public.heic");
  db.prepare("INSERT INTO message_attachment_join VALUES (1,7)").run();
  db.close();
  const r = data(await call("messages_export_attachment", { attachmentId: 7, format: "jpeg" }));
  assert.deepEqual([...readFileSync(r.path).subarray(0, 3)], [0xff, 0xd8, 0xff]);
});

test("view: returns an MCP image block, JPEG at most 1568 px, within maxBytes, temp files removed", { skip: !hasSips }, async () => {
  const before = readdirSync(tmpdir()).filter((f) => f.startsWith("apple-mcp-msgview-")).length;
  const res = await call("messages_view_attachment", { attachmentId: 1 });
  const img = (res.content as any[]).find((c) => c.type === "image");
  assert.equal(img.mimeType, "image/jpeg");
  const bytes = Buffer.from(img.data, "base64");
  assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  const s = data(res);
  assert.equal(s.bytes, bytes.length); assert.ok(s.bytes <= 1_500_000);
  assert.equal(s.width, 1568); assert.equal(s.height, 784);
  assert.equal(JSON.stringify(s).includes(img.data.slice(0, 50)), false); // pixels are not duplicated in structuredContent
  const small = data(await call("messages_view_attachment", { attachmentId: 2 }));
  assert.equal(small.width, 64); // never enlarged
  const tight = await call("messages_view_attachment", { attachmentId: 1, maxBytes: 10_000 }).then((r) => ({ bytes: data(r).bytes as number, err: "" }), (e) => ({ bytes: 0, err: String(e.message) }));
  assert.ok(tight.err ? /maxBytes/.test(tight.err) : tight.bytes <= 10_000);
  assert.equal(readdirSync(tmpdir()).filter((f) => f.startsWith("apple-mcp-msgview-")).length, before);
});

test("view refuses non-images and over-limit inputs", async () => {
  await assert.rejects(() => call("messages_view_attachment", { attachmentId: 3 }), /Not an image/);
  await assert.rejects(() => call("messages_view_attachment", { attachmentId: 1, maxDimension: 2000 }));
});
