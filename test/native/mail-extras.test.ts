// Mail extras: rules, VIPs, attachments (list / export / view) and the extra mail_search filters.
// Everything is synthetic: plists and .emlx files are built here, on top of the shared Mail fixture.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ConfigSchema, type AppConfig } from "../../src/native/config.js";
import { isToolExposed } from "../../src/native/server.js";
import { module as mail } from "../../src/native/modules/mail/index.js";
import { parseXmlPlist, readPlist } from "../../src/native/modules/mail/plist.js";
import { sanitizeFileName } from "../../src/native/modules/mail/attachments.js";
import { parseMime, parseMimeWithParts, decodeAttachmentBody } from "../../src/native/modules/mail/mime.js";
import { T0, createMailFixture, emlx, type MailFixture } from "./fixtures/mail.js";

let fx: MailFixture;
let exportDir: string;
let config: AppConfig;

/** A solid-colour PNG (RGB8), built with zlib so no image tool is needed to make the fixture. */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const b64 = (b: Buffer) => b.toString("base64").replace(/(.{76})/g, "$1\r\n");
const HEAD = "From: Sam Sender <sam@example.com>\r\nTo: Alex Doe <alex@example.com>\r\nSubject: Pic\r\nDate: Thu, 09 Oct 2025 08:53:20 +0000\r\nMessage-ID: <pic@example.com>\r\nMIME-Version: 1.0\r\n";
const PNG_MSG = (name: string, file: Buffer) =>
  `${HEAD}Content-Type: multipart/mixed; boundary="B"\r\n\r\n--B\r\nContent-Type: text/plain\r\n\r\nPicture inside.\r\n--B\r\nContent-Type: image/png; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(file)}\r\n--B--\r\n`;

const BIG_PNG = png(2400, 1200);
const SMALL_PNG = png(40, 20);

before(() => {
  fx = createMailFixture();
  // Extra synthetic messages: 30 = big PNG, 31 = small PNG with an unsafe file name, 32 = plain text, one more PDF later in time.
  const db = new DatabaseSync(fx.dbPath);
  const add = (id: number, subject: string, date: number, att: string[], raw: string | Buffer, flagged = 0) => {
    db.prepare("INSERT INTO subjects (ROWID, subject) VALUES (?, ?)").run(1000 + id, subject);
    db.prepare("INSERT INTO messages (ROWID, message_id, global_message_id, remote_id, sender, subject_prefix, subject, summary, date_sent, date_received, mailbox, flags, read, flagged, deleted, size) VALUES (?, ?, ?, ?, 1, '', ?, NULL, ?, ?, 1, 0, 1, ?, 0, 100)").run(id, id, id, id, 1000 + id, date, date, flagged);
    for (const n of att) db.prepare("INSERT INTO attachments (ROWID, message, attachment_id, name) VALUES (?, ?, '1', ?)").run(id * 10 + att.indexOf(n), id, n);
    const mbox = join(fx.root, "11111111-AAAA-BBBB-CCCC-111111111111", "INBOX.mbox");
    const store = readdirSync(mbox).find((n) => /^[0-9A-F]{8}-/.test(n))!;
    const dir = join(mbox, store, "Data", "Messages");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.emlx`), emlx(raw));
  };
  add(30, "Big picture", T0 + 500, ["Photo.PNG"], PNG_MSG("Photo.PNG", BIG_PNG), 1);
  add(31, "Unsafe name", T0 + 600, ["..%2F..%2Fevil.png"], PNG_MSG("../../evil.png", SMALL_PNG));
  add(32, "Text only", T0 + 700, [], `${HEAD}Content-Type: text/plain\r\n\r\nnothing attached\r\n`);
  db.close();

  exportDir = join(realpathSync(fx.home), "exports");
  config = ConfigSchema.parse({ apps: { mail: { dbPath: fx.dbPath, exportDir } } });
  // Rules and VIPs live next to the Envelope Index.
  const data = join(fx.root, "MailData");
  const rule = (name: string, active: string, extra: string) => `<dict><key>RuleName</key><string>${name}</string><key>Active</key>${active}<key>AllCriteriaMustBeSatisfied</key><true/><key>Criteria</key><array><dict><key>Header</key><string>From</string><key>Qualifier</key><string>Contains</string><key>Expression</key><string>news@example.com</string></dict><dict><key>Header</key><string>Subject</string></dict></array>${extra}<key>SomethingNew</key><integer>1</integer></dict>`;
  writeFileSync(join(data, "SyncedRules.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><array>${rule("Newsletters &amp; co", "<true/>", "<key>MailboxURL</key><string>imap://11111111-AAAA-BBBB-CCCC-111111111111/Projects%2FNews</string><key>MarkRead</key><true/>")}${rule("Old rule", "<false/>", "<key>Deletes</key><true/>")}</array></plist>`);
  writeFileSync(join(data, "UnsyncedRules.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>rules</key><array>${rule("Local", "<string>YES</string>", "<key>MarkFlagged</key><true/>")}</array></dict></plist>`);
  writeFileSync(join(data, "VIPSenders.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><array><dict><key>name</key><string>Vera Vip</string><key>emailAddresses</key><array><string>vera@example.com</string><string>vera.work@example.com</string></array></dict><dict><key>emailAddresses</key><array><string>vera@example.com</string></array></dict></array></plist>`);
  writeFileSync(join(data, "VIPMailboxes.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict/></plist>`);
});
after(() => fx.cleanup());

const tool = (name: string) => mail.tools.find((t) => t.name === name)!;
async function call(name: string, args: Record<string, unknown>, cfg: AppConfig = config): Promise<CallToolResult> {
  const t = tool(name);
  const parsed = z.object(t.inputSchema).parse(args);
  return t.handler(parsed, { config: cfg, appConfig: cfg.apps.mail as unknown as Record<string, unknown>, log: () => {} });
}
const data = (r: CallToolResult) => r.structuredContent as Record<string, any>;
const text = (r: CallToolResult) => (r.content[0] as { text: string }).text;

test("plist: XML types, escapes, binary conversion through plutil", () => {
  const v = parseXmlPlist(`<?xml version="1.0"?><!DOCTYPE plist><plist version="1.0"><dict><key>a&amp;b</key><string>x &lt; y &#65;</string><key>n</key><integer>7</integer><key>r</key><real>1.5</real><key>t</key><true/><key>f</key><false/><key>d</key><date>2025-01-01T00:00:00Z</date><key>blob</key><data>AAAA</data><key>e</key><string/><key>l</key><array><string>1</string><dict/></array></dict></plist>`);
  assert.deepEqual(v, { "a&b": "x < y A", n: 7, r: 1.5, t: true, f: false, d: "2025-01-01T00:00:00Z", blob: "<data 3 bytes>", e: "", l: ["1", {}] });
  assert.throws(() => parseXmlPlist("<plist><dict><key>k</key></plist>"));
  if (process.platform === "darwin") {
    const src = join(fx.home, "src.plist");
    const bin = join(fx.home, "bin.plist");
    writeFileSync(src, `<?xml version="1.0"?><plist version="1.0"><dict><key>k</key><array><string>v</string><date>2025-01-01T00:00:00Z</date></array></dict></plist>`);
    execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", bin, src]);
    assert.equal(readFileSync(bin).subarray(0, 8).toString(), "bplist00");
    assert.deepEqual(readPlist(bin), { k: ["v", "2025-01-01T00:00:00Z"] });
  }
});

test("mail_list_rules: names, on/off, readable criteria and actions, unknown keys, both files", async () => {
  const r = await call("mail_list_rules", {});
  const d = data(r);
  assert.equal(d.count, 3);
  assert.equal(d.enabledCount, 2);
  assert.deepEqual(d.rules.map((x: any) => [x.name, x.enabled]), [["Newsletters & co", true], ["Old rule", false], ["Local", true]]);
  const first = d.rules[0];
  assert.equal(first.match, "all");
  assert.deepEqual(first.criteria, ['From contains "news@example.com"', "Subject"]);
  assert.deepEqual(first.actions, ['move to "Projects/News"', "mark as read"]);
  assert.deepEqual(first.unknownKeys, ["SomethingNew"]);
  assert.deepEqual(d.rules[1].actions, ["move to Trash"]);
  assert.deepEqual(d.rules[2].actions, ["flag"]);
  assert.deepEqual(d.files.map((f: any) => [f.kind, f.entries]), [["synced", 2], ["unsynced", 1]]);
  assert.match(text(r), /\[off\] Old rule/);
  assert.equal(data(await call("mail_list_rules", { enabledOnly: true })).count, 2);
});

test("mail_list_rules: no plist means a clear note, a corrupt plist is reported not thrown", async () => {
  const empty = createMailFixture();
  try {
    const cfg = ConfigSchema.parse({ apps: { mail: { dbPath: empty.dbPath } } });
    const d = data(await call("mail_list_rules", {}, cfg));
    assert.equal(d.count, 0);
    assert.match(d.note, /no rules/i);
    writeFileSync(join(empty.root, "MailData", "SyncedRules.plist"), "this is not a plist");
    const bad = data(await call("mail_list_rules", {}, cfg));
    assert.equal(bad.count, 0);
    assert.equal(bad.files[0].entries, 0);
    assert.ok(bad.files[0].error);
  } finally {
    empty.cleanup();
  }
});

test("mail_list_vips: dict entries, dedupe, empty VIPMailboxes, and the honest empty note", async () => {
  const d = data(await call("mail_list_vips", {}));
  assert.equal(d.count, 1);
  assert.deepEqual(d.vips[0].addresses, ["vera@example.com", "vera.work@example.com"]);
  assert.equal(d.vips[0].name, "Vera Vip");
  assert.deepEqual(d.files.map((f: any) => [f.file.split("/").pop(), f.entries]), [["VIPSenders.plist", 1], ["VIPMailboxes.plist", 0]]);
  const none = createMailFixture();
  try {
    const cfg = ConfigSchema.parse({ apps: { mail: { dbPath: none.dbPath } } });
    assert.match(data(await call("mail_list_vips", {}, cfg)).note, /No VIPSenders\.plist/);
    writeFileSync(join(none.root, "MailData", "VIPMailboxes.plist"), `<?xml version="1.0"?><plist version="1.0"><dict/></plist>`);
    const e = data(await call("mail_list_vips", {}, cfg));
    assert.equal(e.count, 0);
    assert.match(e.note, /hold no addresses/);
  } finally {
    none.cleanup();
  }
});

test("mime: attachment parts decode to the original bytes and line up with the metadata", () => {
  const { parsed, parts } = parseMimeWithParts(Buffer.from(PNG_MSG("a.png", SMALL_PNG), "latin1"));
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parts.length, 1);
  assert.ok(decodeAttachmentBody(parts[0]!).equals(SMALL_PNG));
  assert.equal(parsed.attachments[0]!.size, SMALL_PNG.length);
  assert.deepEqual(parseMime(Buffer.from(PNG_MSG("a.png", SMALL_PNG), "latin1")), parsed);
});

test("mail_list_attachments per message: index, name, type, size; partial and missing files are explained", async () => {
  const ok6 = data(await call("mail_list_attachments", { folder: "Work Mail/INBOX", uid: 6 }));
  assert.deepEqual(ok6.attachments, [{ index: 0, filename: "report.pdf", contentType: "application/pdf", size: 300 }]);
  const part = data(await call("mail_list_attachments", { folder: "Work Mail/INBOX", uid: 7 }));
  assert.equal(part.partial, true);
  assert.equal(part.attachments[0].size, 0);
  assert.match(part.note, /not downloaded/);
  const none = data(await call("mail_list_attachments", { folder: "Work Mail/INBOX", uid: 8 }));
  assert.equal(none.fileOnDisk, false);
  assert.equal(none.count, 0);
  const rs = await call("mail_list_attachments", { uid: 6 }).catch((e: Error) => e);
  assert.ok(rs instanceof Error && /folder is required/.test(rs.message));
});

test("mail_list_attachments search: extension, kind, name, period, paging", async () => {
  const pdf = data(await call("mail_list_attachments", { extensions: ["pdf"] }));
  assert.deepEqual(pdf.messages.map((m: any) => m.uid), [7, 6]);
  assert.deepEqual(pdf.messages[1].attachmentNames, ["report.pdf"]);
  assert.equal(pdf.hasMore, false);
  const img = data(await call("mail_list_attachments", { kind: "image" }));
  assert.deepEqual(img.messages.map((m: any) => m.uid), [31, 30]);
  assert.deepEqual(data(await call("mail_list_attachments", { extensions: [".PNG"] })).messages.map((m: any) => m.uid), [31, 30]);
  assert.deepEqual(data(await call("mail_list_attachments", { name: "report" })).messages.map((m: any) => m.uid), [6]);
  assert.deepEqual(data(await call("mail_list_attachments", { since: new Date((T0 + 55) * 1000).toISOString() })).messages.map((m: any) => m.uid), [31, 30, 7]);
  assert.deepEqual(data(await call("mail_list_attachments", { before: new Date((T0 + 55) * 1000).toISOString() })).messages.map((m: any) => m.uid), [6]);
  const p1 = data(await call("mail_list_attachments", { limit: 2 }));
  assert.equal(p1.hasMore, true);
  const p2 = data(await call("mail_list_attachments", { limit: 2, offset: 2 }));
  assert.deepEqual([...p1.messages, ...p2.messages].map((m: any) => m.uid), [31, 30, 7, 6]);
  assert.equal(p2.hasMore, false);
  // LIKE wildcards in user input are literal.
  assert.equal(data(await call("mail_list_attachments", { name: "_" })).count, 0);
  assert.equal(data(await call("mail_list_attachments", { name: "%2F" })).count, 1);
  assert.equal(data(await call("mail_list_attachments", { extensions: ["p_f"] })).count, 0);
  assert.equal(data(await call("mail_list_attachments", { folder: "Home/INBOX" })).count, 0);
});

test("mail_search: flaggedOnly and hasAttachments filters; defaults unchanged", async () => {
  const flagged = data(await call("mail_search", { flaggedOnly: true }));
  assert.deepEqual(flagged.messages.map((m: any) => m.uid), [30, 2]);
  const att = data(await call("mail_search", { hasAttachments: true, limit: 100 }));
  assert.deepEqual(att.messages.map((m: any) => m.uid).sort((a: number, b: number) => a - b), [6, 7, 30, 31]);
  assert.ok(data(await call("mail_search", { limit: 100 })).count > 8);
});

test("mail_export_attachment: writes one file in the export dir, 0600/0700, never overwrites", async () => {
  const r = await call("mail_export_attachment", { folder: "Work Mail/INBOX", uid: 6, index: 0 });
  const d = data(r);
  assert.equal(d.path, join(exportDir, "6-0-report.pdf"));
  assert.equal(d.bytes, 300);
  assert.equal(statSync(d.path).mode & 0o777, 0o600);
  assert.equal(statSync(exportDir).mode & 0o777, 0o700);
  assert.ok(readFileSync(d.path).equals(Buffer.alloc(300, 7)));
  const again = data(await call("mail_export_attachment", { folder: "Work Mail/INBOX", uid: 6, index: 0 }));
  assert.equal(again.path, join(exportDir, "6-0-2-report.pdf"));
  assert.equal(readdirSync(exportDir).length, 2);
});

test("mail_export_attachment: names are sanitised, never escape the folder; limits and errors", async () => {
  const u = data(await call("mail_export_attachment", { folder: "Work Mail/INBOX", uid: 31, index: 0 }));
  assert.equal(u.path, join(exportDir, "31-0-evil.png"));
  const c = data(await call("mail_export_attachment", { folder: "Work Mail/INBOX", uid: 31, index: 0, fileName: "../../../tmp/.hidden\u0000/x:y?.png" }));
  assert.equal(c.path.startsWith(`${exportDir}/`), true);
  assert.equal(c.fileName, "31-0-x_y_.png");
  for (const [raw, want] of [["", "attachment"], ["..", "attachment"], ["a/b\\c.txt", "c.txt"], [".bashrc", "bashrc"], ["  ", "attachment"], [`${"x".repeat(300)}.pdf`, `${"x".repeat(96)}.pdf`]] as const) assert.equal(sanitizeFileName(raw), want);
  const fail = async (args: Record<string, unknown>) => call("mail_export_attachment", { folder: "Work Mail/INBOX", ...args }).then(() => "no error", (e: Error) => e.message);
  assert.match(await fail({ uid: 6, index: 0, maxBytes: 100 }), /above the limit/);
  assert.match(await fail({ uid: 6, index: 5 }), /index 5 does not exist/);
  assert.match(await fail({ uid: 7, index: 0 }), /not downloaded/i);
  assert.match(await fail({ uid: 8, index: 0 }), /no copy of this message/i);
  assert.match(await fail({ uid: 999, index: 0 }), /No message with uid/);
  assert.deepEqual(readdirSync(exportDir).filter((n) => n.includes("..")), []);
});

test("mail_export_attachment: default folder is a private temp folder", async () => {
  const cfg = ConfigSchema.parse({ apps: { mail: { dbPath: fx.dbPath } } });
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = join(realpathSync(fx.home), "tmp"); // keeps the default folder inside the fixture, removed by cleanup
  mkdirSync(process.env.TMPDIR, { recursive: true });
  try {
    const d = data(await call("mail_export_attachment", { folder: "Work Mail/INBOX", uid: 6, index: 0 }, cfg));
    assert.match(d.path, /tmp\/apple-mcp-mail-export\/6-0-/);
    assert.equal(statSync(join(d.path, "..")).mode & 0o777, 0o700);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
  }
});

const darwin = process.platform === "darwin" && existsSync("/usr/bin/sips");

test("mail_view_attachment: image block, JPEG, longest side <= 1568, nothing left behind", { skip: !darwin }, async () => {
  const r = await call("mail_view_attachment", { folder: "Work Mail/INBOX", uid: 30, index: 0 });
  assert.equal(r.content.length, 2);
  const img = r.content[1] as { type: string; data: string; mimeType: string };
  assert.equal(img.type, "image");
  assert.equal(img.mimeType, "image/jpeg");
  const bytes = Buffer.from(img.data, "base64");
  assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  const d = data(r);
  assert.equal(d.originalWidth, 2400);
  assert.equal(d.width, 1568);
  assert.equal(d.height, 784);
  assert.equal(d.bytes, bytes.length);
  assert.ok(bytes.length <= 1_000_000);
  assert.ok(!JSON.stringify(d).includes(img.data.slice(0, 40)));
});

test("mail_view_attachment: small images are not enlarged, smaller maxDimension honoured, byte limit enforced, non-images refused", { skip: !darwin }, async () => {
  const small = data(await call("mail_view_attachment", { folder: "Work Mail/INBOX", uid: 31, index: 0 }));
  assert.deepEqual([small.width, small.height], [40, 20]);
  const mid = data(await call("mail_view_attachment", { folder: "Work Mail/INBOX", uid: 30, index: 0, maxDimension: 300 }));
  assert.equal(mid.width, 300);
  const fail = (args: Record<string, unknown>) => call("mail_view_attachment", { folder: "Work Mail/INBOX", ...args }).then(() => "no error", (e: Error) => e.message);
  assert.match(await fail({ uid: 6, index: 0 }), /not a supported image/);
  assert.match(await fail({ uid: 30, index: 3 }), /index 3 does not exist/);
  assert.match(await fail({ uid: 30, index: 0, maxBytes: 20000 }), /^(no error|The image is still larger)/);
});

test("tool inventory: annotations, write flags, read-only gating, no send path", () => {
  const added = ["mail_list_rules", "mail_list_vips", "mail_list_attachments", "mail_export_attachment", "mail_view_attachment"];
  const names = mail.tools.map((t) => t.name);
  assert.deepEqual(names.slice(-5), added);
  for (const n of added) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof tool(n).annotations[k], "boolean", `${n}.${k}`);
  for (const n of ["mail_list_rules", "mail_list_vips", "mail_list_attachments", "mail_view_attachment"]) {
    assert.deepEqual([tool(n).write, tool(n).annotations.readOnlyHint, tool(n).annotations.destructiveHint, tool(n).annotations.openWorldHint], [false, true, false, false], n);
  }
  const ex = tool("mail_export_attachment");
  assert.deepEqual([ex.write, ex.annotations.readOnlyHint, ex.annotations.destructiveHint, ex.annotations.openWorldHint], [true, false, false, false]);
  const ro = ConfigSchema.parse({ readOnly: true, apps: { mail: { dbPath: fx.dbPath } } });
  const exposed = mail.tools.filter((t) => isToolExposed(t, ro)).map((t) => t.name);
  assert.ok(added.filter((n) => n !== "mail_export_attachment").every((n) => exposed.includes(n)));
  assert.ok(!exposed.includes("mail_export_attachment"));
  assert.match(tool("mail_list_rules").description, /cannot be created, changed or switched/);
  assert.match(tool("mail_list_vips").description, /cannot be added or removed/);
  assert.ok(!mail.tools.some((t) => /send/.test(t.name) && added.includes(t.name)));
});
