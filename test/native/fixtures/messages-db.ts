// Synthetic chat.db + AddressBook fixtures for the Messages tests. Fictional people only (+1555 numbers, example.invalid emails).
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAttributedBodyForTest } from "../../../src/native/modules/messages/decoder.js";

const APPLE_EPOCH = 978307200;
/** Apple-epoch nanoseconds for an ISO date. */
export const ns = (iso: string): bigint => BigInt(Math.round(Date.parse(iso) / 1000 - APPLE_EPOCH)) * 1_000_000_000n;

export interface MessagesFixture { dir: string; dbPath: string; addressBookDir: string; attachmentFile: string; cleanup(): void }

export const LONG_TEXT = `needle ${"lorem ipsum ".repeat(30)}end`;

export function createMessagesFixture(opts: { seconds?: boolean } = {}): MessagesFixture {
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-messages-"));
  const dbPath = join(dir, "chat.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, style INTEGER, chat_identifier TEXT, service_name TEXT, display_name TEXT, is_archived INTEGER DEFAULT 0);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, service TEXT,
      date INTEGER, date_read INTEGER, is_from_me INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0,
      associated_message_type INTEGER DEFAULT 0, associated_message_guid TEXT, associated_message_emoji TEXT,
      cache_has_attachments INTEGER DEFAULT 0, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER, PRIMARY KEY (chat_id, message_id));
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, transfer_name TEXT, mime_type TEXT, uti TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
  `);
  const attachmentFile = join(dir, "photo.jpg");
  writeFileSync(attachmentFile, "not really a jpeg");
  const t = (iso: string): number | bigint => (opts.seconds ? Math.round(Date.parse(iso) / 1000 - APPLE_EPOCH) : ns(iso));

  const ih = db.prepare("INSERT INTO handle VALUES (?,?,?)");
  ih.run(1, "+15551230001", "iMessage"); ih.run(2, "+15551230002", "SMS"); ih.run(3, "carol@example.invalid", "iMessage"); ih.run(4, "+15551230099", "iMessage");
  const ic = db.prepare("INSERT INTO chat (ROWID, guid, style, chat_identifier, service_name, display_name) VALUES (?,?,?,?,?,?)");
  ic.run(1, "iMessage;-;+15551230001", 45, "+15551230001", "iMessage", "");
  ic.run(2, "SMS;-;+15551230002", 45, "+15551230002", "SMS", "");
  ic.run(3, "iMessage;+;chat000000000000001", 43, "chat000000000000001", "iMessage", "Project Team");
  ic.run(4, "iMessage;-;+15551230099", 45, "+15551230099", "iMessage", "");
  const ich = db.prepare("INSERT INTO chat_handle_join VALUES (?,?)");
  for (const [c, h] of [[1, 1], [2, 2], [3, 1], [3, 2], [3, 3], [4, 4]] as const) ich.run(c, h);

  const im = db.prepare("INSERT INTO message (ROWID, guid, text, attributedBody, handle_id, service, date, is_from_me, is_read, associated_message_type, associated_message_guid, cache_has_attachments, date_edited, date_retracted) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const icm = db.prepare("INSERT INTO chat_message_join VALUES (?,?,?)");
  const add = (id: number, chats: number[], iso: string, o: { text?: string | null; body?: string; handle?: number; fromMe?: boolean; read?: boolean; atype?: number; aguid?: string | null; att?: boolean; edited?: boolean; retracted?: boolean }) => {
    const d = t(iso);
    im.run(id, `GUID-${id}`, o.text ?? null, o.body === undefined ? null : encodeAttributedBodyForTest(o.body), o.handle ?? 0, "iMessage", d, o.fromMe ? 1 : 0, o.read === false ? 0 : 1,
      o.atype ?? 0, o.aguid ?? null, o.att ? 1 : 0, o.edited ? d : 0, o.retracted ? d : 0);
    for (const c of chats) icm.run(c, id, d);
  };
  add(1, [1], "2025-03-01T10:00:00Z", { text: "Hello Alex, plain text", fromMe: true });
  add(2, [1], "2025-03-01T10:05:00Z", { body: "R\u00e9union \u00e0 15h \ud83c\udf89 demain", handle: 1 });            // text NULL, blob only
  add(3, [1], "2025-03-02T08:00:00Z", { body: LONG_TEXT, handle: 1 });
  add(4, [1, 3], "2025-03-02T09:00:00Z", { body: "Shared in two chats: quarterly budget", handle: 1 });         // chat_message_join duplicates
  add(5, [1], "2025-03-02T09:01:00Z", { text: "Loved \u201cShared\u201d", handle: 0, fromMe: true, atype: 2000, aguid: "p:0/GUID-4" }); // tapback
  add(6, [1], "2025-03-03T12:00:00Z", { text: "I fixed the typo", fromMe: true, edited: true });
  add(7, [1], "2025-03-03T12:30:00Z", { text: null, fromMe: true, retracted: true });
  add(8, [1], "2025-03-04T07:00:00Z", { text: "\ufffc", handle: 1, att: true, read: false });                      // attachment only, unread
  add(9, [2], "2025-03-04T08:00:00Z", { text: "Blake here, budget is approved", handle: 2, read: false });
  add(10, [3], "2025-03-05T09:00:00Z", { text: "Group hello", handle: 3 });
  add(11, [4], "2025-03-06T09:00:00Z", { text: "Unknown number says budget too", handle: 4, read: false });
  const ia = db.prepare("INSERT INTO attachment VALUES (?,?,?,?,?,?,?,?)");
  ia.run(1, "ATT-1", attachmentFile, "photo.jpg", "image/jpeg", "public.jpeg", 17, 0);
  ia.run(2, "ATT-2", "~/Library/Messages/Attachments/zz/missing.pdf", "missing.pdf", "application/pdf", "com.adobe.pdf", 2048, 0);
  const ija = db.prepare("INSERT INTO message_attachment_join VALUES (?,?)");
  ija.run(8, 1); ija.run(8, 2);
  db.close();

  // AddressBook: a root database and one account source; the same number appears twice with different names (root must win).
  const addressBookDir = join(dir, "AddressBook");
  mkdirSync(join(addressBookDir, "Sources", "SRC-B"), { recursive: true });
  mkdirSync(join(addressBookDir, "Sources", "SRC-A"), { recursive: true });
  const mkAb = (file: string, people: { pk: number; first?: string; last?: string; phones?: string[]; emails?: string[] }[]) => {
    const ab = new DatabaseSync(file);
    ab.exec(`CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZNICKNAME TEXT, ZORGANIZATION TEXT);
      CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT, ZORDERINGINDEX INTEGER);
      CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT, ZORDERINGINDEX INTEGER);`);
    for (const p of people) {
      ab.prepare("INSERT INTO ZABCDRECORD (Z_PK, ZFIRSTNAME, ZLASTNAME) VALUES (?,?,?)").run(p.pk, p.first ?? null, p.last ?? null);
      (p.phones ?? []).forEach((n, i) => ab.prepare("INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER, ZORDERINGINDEX) VALUES (?,?,?)").run(p.pk, n, i));
      (p.emails ?? []).forEach((e, i) => ab.prepare("INSERT INTO ZABCDEMAILADDRESS (ZOWNER, ZADDRESS, ZORDERINGINDEX) VALUES (?,?,?)").run(p.pk, e, i));
    }
    ab.close();
  };
  mkAb(join(addressBookDir, "AddressBook-v22.abcddb"), [{ pk: 1, first: "Alex", last: "Example", phones: ["+1 (555) 123-0001"] }]);
  mkAb(join(addressBookDir, "Sources", "SRC-A", "AddressBook-v22.abcddb"), [
    { pk: 1, first: "Alexandra", last: "Duplicate", phones: ["555-123-0001"] },
    { pk: 2, first: "Blake", last: "Sample", phones: ["(555) 123-0002", "555 123 0003"] },
    { pk: 3, first: "Carol", last: "Tester", emails: ["Carol@Example.invalid"] },
  ]);
  mkAb(join(addressBookDir, "Sources", "SRC-B", "AddressBook-v22.abcddb"), [{ pk: 1, first: "Wrong", last: "Source", phones: ["+15551230002"] }]);
  return { dir, dbPath, addressBookDir, attachmentFile, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
