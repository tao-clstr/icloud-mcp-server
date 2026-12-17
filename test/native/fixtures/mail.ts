// Synthetic Mail data for tests: an Envelope Index with the tables/columns the module reads, an Accounts database,
// and .emlx files in the on-disk layout Mail uses. Everything here is invented (example.com addresses).
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ACCT_WORK = "11111111-AAAA-BBBB-CCCC-111111111111";
export const ACCT_HOME = "22222222-AAAA-BBBB-CCCC-222222222222";
export const ACCT_LOCAL = "33333333-AAAA-BBBB-CCCC-333333333333";
const STORE = "99999999-AAAA-BBBB-CCCC-999999999999";

export const T0 = 1_760_000_000; // 2025-10-09T08:53:20Z, Unix seconds

interface Msg {
  id: number;
  mailbox: number;
  prefix?: string;
  subject: string;
  from: [string, string];
  to?: [string, string][];
  cc?: [string, string][];
  date: number;
  read?: 0 | 1;
  flagged?: 0 | 1;
  deleted?: 0 | 1;
  mid: string;
  preview?: string;
  attachments?: string[];
  /** raw message bytes; undefined = no file on disk */
  raw?: string | Buffer;
  partial?: boolean;
  size?: number;
}

const CRLF = (s: string) => s.replace(/\r?\n/g, "\r\n");
const b64 = (s: string | Buffer, enc: BufferEncoding = "utf8") => (typeof s === "string" ? Buffer.from(s, enc) : s).toString("base64").replace(/(.{76})/g, "$1\r\n");

const hdr = (subject: string, extra = "") =>
  `From: Sam Sender <sam@example.com>\nTo: Alex Doe <alex@example.com>\nSubject: ${subject}\nDate: Thu, 09 Oct 2025 08:53:20 +0000\nMessage-ID: <m@example.com>\nMIME-Version: 1.0\n${extra}`;

export const RAW = {
  qpUtf8: CRLF(`${hdr("=?UTF-8?B?Q2Fmw6kgw6l0w6k=?=", 'Content-Type: text/plain; charset="utf-8"\nContent-Transfer-Encoding: quoted-printable\n')}\nBonjour =C3=A9t=C3=A9 caf=C3=A9 =F0=9F=98=80,=\n suite de la ligne.\nFin.\n`),
  alternative: CRLF(`${hdr("Alt", 'Content-Type: multipart/alternative; boundary="ALT"\n')}\n--ALT\nContent-Type: text/plain; charset=utf-8\n\nPLAIN-PART text\n--ALT\nContent-Type: text/html; charset=utf-8\n\n<p>HTML-PART text</p>\n--ALT--\n`),
  htmlOnly: CRLF(`${hdr("Html", "Content-Type: text/html; charset=utf-8\n")}\n<html><head><style>p{color:red}</style></head><body><p>Hello&nbsp;<b>world</b> &amp; &eacute;&#233;&#x41;</p><ul><li>one</li><li>two</li></ul><a href="https://example.com/x">link</a></body></html>\n`),
  latin1: Buffer.concat([Buffer.from(CRLF(`${hdr("Latin1", "Content-Type: text/plain; charset=iso-8859-1\nContent-Transfer-Encoding: 8bit\n")}\n`), "latin1"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0xe0, 0x20, 0x50, 0x61, 0x72, 0x69, 0x73, 0x0a])]),
  cp1252b64: CRLF(`${hdr("Cp1252", "Content-Type: text/plain; charset=windows-1252\nContent-Transfer-Encoding: base64\n")}\n`) + b64(Buffer.from([0x93, 0x71, 0x75, 0x6f, 0x74, 0x65, 0x94, 0x20, 0x80, 0x35, 0x0a])),
  withAttachment: CRLF(`${hdr("Att", 'Content-Type: multipart/mixed; boundary="MIX"\n')}\n--MIX\nContent-Type: text/plain; charset=utf-8\n\nSee attached.\n--MIX\nContent-Type: application/pdf; name="report.pdf"\nContent-Disposition: attachment; filename="report.pdf"\nContent-Transfer-Encoding: base64\n\n`) + b64(Buffer.alloc(300, 7)) + CRLF(`\n--MIX--\n`),
  partial: CRLF(`${hdr("Partial", 'Content-Type: multipart/mixed; boundary="PMIX"\n')}\n--PMIX\nContent-Type: application/pdf; name="big.pdf"\nContent-Disposition: attachment; filename="big.pdf"\nContent-Transfer-Encoding: base64\n\n--PMIX--\n`),
  nested: `From: =?utf-8?Q?Zo=C3=AB?= <zoe@example.com>\nTo: a@example.com,\n b@example.com\nCc: "Doe, Alex" <alex@example.com>\nSubject: Folded\n  subject   =?UTF-8?Q?caf=C3=A9?= =?UTF-8?Q?_au_lait?=\nMessage-ID: <nested@example.com>\nContent-Type: multipart/mixed; boundary=outer\n\n--outer\nContent-Type: multipart/alternative; boundary=inner\n\n--inner\nContent-Type: text/plain; charset=us-ascii\n\nline one\nline two\n--inner\nContent-Type: text/html\n\n<b>ignored</b>\n--inner--\n--outer\nContent-Type: text/plain; name*=utf-8''r%C3%A9sum%C3%A9.txt\nContent-Disposition: attachment; filename*0*=utf-8''r%C3%A9sum; filename*1*=%C3%A9.txt\n\nattached text\n--outer\nContent-Type: message/rfc822\n\nSubject: Inner\n\nbody\n--outer--\n`,
};

export function emlx(raw: string | Buffer): Buffer {
  const body = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  const plist = Buffer.from(`\n<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>flags</key><integer>8590195713</integer></dict></plist>\n`);
  return Buffer.concat([Buffer.from(`${body.length}\n`), body, plist]);
}

export function shard(id: number): string {
  const k = Math.floor(id / 1000);
  return k === 0 ? "" : String(k).split("").reverse().join("/");
}

const MAILBOXES: [number, string][] = [
  [1, `imap://${ACCT_WORK}/INBOX`],
  [2, `imap://${ACCT_WORK}/Sent%20Messages`],
  [3, `imap://${ACCT_WORK}/Drafts`],
  [4, `imap://${ACCT_HOME}/INBOX`],
  [5, `imap://${ACCT_HOME}/Projects/2026`],
  [6, `local://${ACCT_LOCAL}/Archive`],
];

function mailboxSegments(url: string): { account: string; segs: string[] } {
  const m = /^[a-z]+:\/\/([^/]+)\/(.*)$/.exec(url)!;
  return { account: m[1]!, segs: m[2]!.split("/").map(decodeURIComponent) };
}

export const MESSAGES: Msg[] = [
  { id: 1, mailbox: 1, subject: "Café été", from: ["Sam Sender", "sam@example.com"], to: [["Alex Doe", "alex@example.com"]], date: T0, read: 0, mid: "<m1@example.com>", preview: "Bonjour été café", raw: RAW.qpUtf8 },
  { id: 2, mailbox: 1, subject: "Alt", from: ["Sam Sender", "sam@example.com"], to: [["Alex Doe", "alex@example.com"]], date: T0 + 10, read: 1, flagged: 1, mid: "<m2@example.com>", preview: "PLAIN-PART", raw: RAW.alternative },
  { id: 3, mailbox: 1, subject: "Html", from: ["", "news@example.com"], to: [["", "alex@example.com"]], date: T0 + 20, read: 1, mid: "<m3@example.com>", raw: RAW.htmlOnly },
  { id: 4, mailbox: 1, subject: "Latin1", from: ["Sam Sender", "sam@example.com"], to: [["", "alex@example.com"]], date: T0 + 30, read: 1, mid: "<m4@example.com>", raw: RAW.latin1 },
  { id: 5, mailbox: 1, subject: "Cp1252", from: ["Sam Sender", "sam@example.com"], to: [["", "alex@example.com"]], date: T0 + 40, read: 1, mid: "<m5@example.com>", raw: RAW.cp1252b64 },
  { id: 6, mailbox: 1, subject: "Att", from: ["Sam Sender", "sam@example.com"], to: [["", "alex@example.com"]], date: T0 + 50, read: 0, mid: "<m6@example.com>", attachments: ["report.pdf"], raw: RAW.withAttachment },
  { id: 7, mailbox: 1, subject: "Partial", from: ["Sam Sender", "sam@example.com"], to: [["", "alex@example.com"]], date: T0 + 60, read: 1, mid: "<m7@example.com>", preview: "Preview of a body that was never downloaded", attachments: ["big.pdf"], raw: RAW.partial, partial: true },
  { id: 8, mailbox: 1, subject: "No file on disk", from: ["Sam Sender", "sam@example.com"], to: [["", "alex@example.com"]], date: T0 + 70, read: 1, mid: "<m8@example.com>", preview: "Only the database knows this one" },
  { id: 9, mailbox: 1, subject: "Deleted one", from: ["Sam Sender", "sam@example.com"], date: T0 + 80, read: 1, deleted: 1, mid: "<m9@example.com>", raw: RAW.qpUtf8 },
  { id: 1500, mailbox: 2, subject: "Sent thing", from: ["Alex Doe", "alex@example.com"], to: [["Sam Sender", "sam@example.com"]], cc: [["", "boss@example.com"]], date: T0 + 90, read: 1, mid: "<m1500@example.com>", raw: RAW.alternative.replace("Subject: Alt", "Cc: boss@example.com\r\nSubject: Alt") },
  { id: 12345, mailbox: 4, prefix: "Re: ", subject: "Sharded", from: ["Pat Home", "pat@example.com"], to: [["", "alex.home@example.com"]], date: T0 + 100, read: 0, mid: "<m12345@example.com>", raw: RAW.alternative },
  { id: 20, mailbox: 5, subject: "Nested mailbox", from: ["Pat Home", "pat@example.com"], to: [["", "alex.home@example.com"]], date: T0 + 110, read: 1, mid: "<nested@example.com>", raw: RAW.nested },
  { id: 21, mailbox: 6, subject: "Local archive", from: ["Sam Sender", "sam@example.com"], to: [["", "alex@example.com"]], date: T0 + 120, read: 1, mid: "<m21@example.com>", raw: RAW.alternative },
];

export interface MailFixture {
  /** Path to pass as apps.mail.dbPath. */
  dbPath: string;
  /** Fake home: <home>/Library/Mail/V10, <home>/Library/Accounts. */
  home: string;
  root: string;
  cleanup(): void;
}

export function createMailFixture(opts: { withAccountsDb?: boolean } = {}): MailFixture {
  const home = mkdtempSync(join(tmpdir(), "apple-mcp-mail-"));
  const root = join(home, "Library", "Mail", "V10");
  mkdirSync(join(root, "MailData"), { recursive: true });
  const dbPath = join(root, "MailData", "Envelope Index");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE subjects (ROWID INTEGER PRIMARY KEY, subject TEXT);
    CREATE TABLE addresses (ROWID INTEGER PRIMARY KEY, address TEXT, comment TEXT);
    CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT, total_count INTEGER, unread_count INTEGER, deleted_count INTEGER, unseen_count INTEGER);
    CREATE TABLE summaries (ROWID INTEGER PRIMARY KEY, summary TEXT);
    CREATE TABLE message_global_data (ROWID INTEGER PRIMARY KEY, message_id INTEGER, download_state INTEGER, message_id_header TEXT);
    CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, message_id INTEGER, global_message_id INTEGER, remote_id INTEGER, sender INTEGER, subject_prefix TEXT, subject INTEGER, summary INTEGER,
      date_sent INTEGER, date_received INTEGER, mailbox INTEGER, flags INTEGER, read INTEGER, flagged INTEGER, deleted INTEGER, size INTEGER);
    CREATE TABLE recipients (ROWID INTEGER PRIMARY KEY, message INTEGER, address INTEGER, type INTEGER, position INTEGER);
    CREATE TABLE attachments (ROWID INTEGER PRIMARY KEY, message INTEGER, attachment_id TEXT, name TEXT);
  `);
  for (const [id, url] of MAILBOXES) db.prepare("INSERT INTO mailboxes (ROWID, url, total_count, unread_count, deleted_count, unseen_count) VALUES (?, ?, 0, 0, 0, 0)").run(id, url);
  const addr = new Map<string, number>();
  const addrId = (a: string, name: string): number => {
    const k = `${a}\u0000${name}`;
    if (!addr.has(k)) {
      addr.set(k, addr.size + 1);
      db.prepare("INSERT INTO addresses (ROWID, address, comment) VALUES (?, ?, ?)").run(addr.size, a, name);
    }
    return addr.get(k)!;
  };
  let subj = 0;
  let sumId = 0;
  let rcpt = 0;
  for (const m of MESSAGES) {
    subj++;
    db.prepare("INSERT INTO subjects (ROWID, subject) VALUES (?, ?)").run(subj, m.subject);
    let summary: number | null = null;
    if (m.preview) { summary = ++sumId; db.prepare("INSERT INTO summaries (ROWID, summary) VALUES (?, ?)").run(summary, m.preview); }
    db.prepare("INSERT INTO message_global_data (ROWID, message_id, download_state, message_id_header) VALUES (?, ?, 0, ?)").run(m.id, m.id, m.mid);
    db.prepare(
      "INSERT INTO messages (ROWID, message_id, global_message_id, remote_id, sender, subject_prefix, subject, summary, date_sent, date_received, mailbox, flags, read, flagged, deleted, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)",
    ).run(m.id, m.id, m.id, m.id + 7, addrId(m.from[1], m.from[0]), m.prefix ?? "", subj, summary, m.date, m.date, m.mailbox, m.read ?? 0, m.flagged ?? 0, m.deleted ?? 0, m.size ?? 1234);
    let pos = 0;
    for (const [name, a] of m.to ?? []) db.prepare("INSERT INTO recipients (ROWID, message, address, type, position) VALUES (?, ?, ?, 0, ?)").run(++rcpt, m.id, addrId(a, name), pos++);
    for (const [name, a] of m.cc ?? []) db.prepare("INSERT INTO recipients (ROWID, message, address, type, position) VALUES (?, ?, ?, 1, ?)").run(++rcpt, m.id, addrId(a, name), pos++);
    for (const n of m.attachments ?? []) db.prepare("INSERT INTO attachments (ROWID, message, attachment_id, name) VALUES (?, ?, '1', ?)").run(m.id * 10, m.id, n);
    if (m.raw !== undefined) {
      const { account, segs } = mailboxSegments(MAILBOXES.find(([i]) => i === m.mailbox)![1]);
      const dir = join(root, account, ...segs.map((s) => `${s}.mbox`), STORE, "Data", shard(m.id), "Messages");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${m.id}${m.partial ? ".partial" : ""}.emlx`), emlx(m.raw));
    }
  }
  db.close();

  if (opts.withAccountsDb !== false) {
    mkdirSync(join(home, "Library", "Accounts"), { recursive: true });
    const a = new DatabaseSync(join(home, "Library", "Accounts", "Accounts4.sqlite"));
    a.exec("CREATE TABLE ZACCOUNT (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER TEXT, ZACCOUNTDESCRIPTION TEXT, ZUSERNAME TEXT)");
    a.prepare("INSERT INTO ZACCOUNT (ZIDENTIFIER, ZACCOUNTDESCRIPTION, ZUSERNAME) VALUES (?, ?, ?)").run(ACCT_WORK, "Work Mail", "alex@example.com");
    a.prepare("INSERT INTO ZACCOUNT (ZIDENTIFIER, ZACCOUNTDESCRIPTION, ZUSERNAME) VALUES (?, ?, ?)").run(ACCT_HOME, "Home", "alex.home@example.com");
    a.prepare("INSERT INTO ZACCOUNT (ZIDENTIFIER, ZACCOUNTDESCRIPTION, ZUSERNAME) VALUES (?, ?, ?)").run("44444444-0000-0000-0000-000000000000", "Unrelated", "x@example.com");
    a.close();
  }
  return { dbPath, home, root, cleanup: () => { try { chmodSync(home, 0o755); } catch { /* gone */ } rmSync(home, { recursive: true, force: true }); } };
}
