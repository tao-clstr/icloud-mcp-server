// Read path of the native backend against a synthetic Envelope Index + .emlx tree. No Mail, no permissions.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/native/config.js";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../src/native/lib/errors.js";
import { createNativeBackend } from "../../src/native/modules/mail/native.js";
import { module as mail } from "../../src/native/modules/mail/index.js";
import { ACCT_HOME, ACCT_WORK, createMailFixture, type MailFixture } from "./fixtures/mail.js";

process.env.APPLE_MCP_DRY_RUN = "1";
let fx: MailFixture;
const cfgFor = (dbPath: string) => ConfigSchema.parse({ apps: { mail: { dbPath } } });
const backend = () => createNativeBackend(cfgFor(fx.dbPath));

before(() => { fx = createMailFixture(); });
after(() => fx.cleanup());

test("listFolders: multi-account paths, names from the accounts database, live counts, special use", async () => {
  const folders = await backend().listFolders();
  assert.deepEqual(folders.map((f) => f.path), [
    "Home/INBOX", "Home/Projects/2026", "On My Mac/Archive", "Work Mail/Drafts", "Work Mail/INBOX", "Work Mail/Sent Messages",
  ]);
  const inbox = folders.find((f) => f.path === "Work Mail/INBOX")!;
  assert.deepEqual({ name: inbox.name, specialUse: inbox.specialUse, messages: inbox.messages, unseen: inbox.unseen, account: inbox.account, accountId: inbox.accountId }, {
    name: "INBOX", specialUse: "inbox", messages: 8, unseen: 2, account: "Work Mail", accountId: ACCT_WORK,
  });
  assert.equal(folders.find((f) => f.path === "Work Mail/Sent Messages")!.specialUse, "sent");
  assert.equal(folders.find((f) => f.path === "Home/Projects/2026")!.name, "2026");
  assert.equal(folders.find((f) => f.path === "Home/INBOX")!.accountId, ACCT_HOME);
});

test("account name falls back to a short id when the accounts database is missing", async () => {
  const bare = createMailFixture({ withAccountsDb: false });
  try {
    const folders = await createNativeBackend(cfgFor(bare.dbPath)).listFolders();
    assert.ok(folders.some((f) => f.path === "Account 11111111/INBOX"));
    assert.ok(folders.some((f) => f.path === "On My Mac/Archive"));
  } finally { bare.cleanup(); }
});

test("search: newest first, deleted excluded, summary shape", async () => {
  const all = await backend().search({ limit: 100 });
  assert.equal(all.length, 12);
  assert.ok(!all.some((m) => m.uid === 9));
  assert.deepEqual(all.map((m) => m.date), [...all.map((m) => m.date)].sort().reverse());
  const m = all.find((x) => x.uid === 2)!;
  assert.deepEqual(m, {
    folder: "Work Mail/INBOX", uid: 2, subject: "Alt", from: "Sam Sender <sam@example.com>", to: ["Alex Doe <alex@example.com>"],
    date: "2025-10-09T08:53:30.000Z", seen: true, flagged: true, hasAttachments: false, account: "Work Mail", accountId: ACCT_WORK,
  });
  assert.equal(all.find((x) => x.uid === 12345)!.subject, "Re: Sharded");
  assert.equal(all.find((x) => x.uid === 6)!.hasAttachments, true);
  assert.deepEqual(all.find((x) => x.uid === 1500)!.to, ["Sam Sender <sam@example.com>"], "cc recipients are not listed in `to`");
});

test("search filters: folder, unseen, from, to, subject, text, since/before, limit", async () => {
  const b = backend();
  const ids = async (q: Parameters<typeof b.search>[0]) => (await b.search(q)).map((m) => m.uid);
  assert.deepEqual(await ids({ folder: "Home/INBOX" }), [12345]);
  assert.deepEqual(await ids({ folder: "work mail/inbox", unseenOnly: true }), [6, 1], "folder match is case-insensitive");
  assert.deepEqual(await ids({ from: "pat@" }), [20, 12345]);
  assert.deepEqual(await ids({ from: "sam sender", folder: "Work Mail/Sent Messages" }), []);
  assert.deepEqual(await ids({ to: "alex.home" }), [20, 12345]);
  assert.deepEqual(await ids({ to: "boss@example.com" }), [1500], "cc recipients are searchable through `to`");
  assert.deepEqual(await ids({ subject: "sharded" }), [12345], "subject includes the Re: prefix and is case-insensitive");
  assert.deepEqual(await ids({ subject: "re: sh" }), [12345]);
  assert.deepEqual(await ids({ text: "never downloaded" }), [7], "text matches Mail's body preview");
  assert.deepEqual(await ids({ text: "news@example" }), [3], "text matches the sender");
  assert.deepEqual(await ids({ text: "100%" }), [], "LIKE wildcards in input are escaped");
  assert.deepEqual(await ids({ text: "_" }), []);
  assert.deepEqual(await ids({ since: "2025-10-09T08:54:10Z", before: "2025-10-09T08:54:30Z" }), [7, 6]);
  assert.deepEqual(await ids({ since: "2025-10-09" , limit: 3 }), [21, 20, 12345]);
  assert.equal((await b.search({ limit: 100 })).length, 12);
  assert.equal((await b.search({})).length, 12, "default limit 20 is above the fixture size");
  await assert.rejects(() => b.search({ since: "not a date" }), /Invalid ISO 8601/);
  await assert.rejects(() => b.search({ limit: 0 }), InvalidInputError);
  await assert.rejects(() => b.search({ folder: "Nope/INBOX" }), NotFoundError);
  await assert.rejects(() => b.search({ folder: "INBOX" }), /several accounts/);
});

test("search with searchBody scans downloaded bodies; plain text search does not", async () => {
  const b = backend();
  assert.deepEqual((await b.search({ text: "HTML-PART" })).map((m) => m.uid), []);
  assert.deepEqual((await b.search({ text: "PLAIN-PART", searchBody: true })).map((m) => m.uid), [21, 12345, 1500, 2]);
  assert.deepEqual((await b.search({ text: "suite de la ligne", searchBody: true, folder: "Work Mail/INBOX" })).map((m) => m.uid), [1]);
});

test("read: quoted-printable utf-8 message with emoji, ids and totals", async () => {
  const m = await backend().read("Work Mail/INBOX", 1);
  assert.equal(m.subject, "Café été");
  assert.equal(m.text, "Bonjour été café \u{1F600}, suite de la ligne.\nFin.");
  assert.deepEqual({ bodyAvailable: m.bodyAvailable, partial: m.partial, truncated: m.truncated, seen: m.seen, messageId: m.messageId, sizeBytes: m.sizeBytes, cc: m.cc, attachments: m.attachments }, {
    bodyAvailable: true, partial: false, truncated: false, seen: false, messageId: "<m1@example.com>", sizeBytes: 1234, cc: [], attachments: [],
  });
  assert.equal(m.preview, "Bonjour été café");
});

test("read: each encoding variant", async () => {
  const b = backend();
  assert.equal((await b.read("Work Mail/INBOX", 2)).text, "PLAIN-PART text");
  assert.match((await b.read("Work Mail/INBOX", 3)).text, /^Hello world & ééA/);
  assert.equal((await b.read("Work Mail/INBOX", 4)).text, "café à Paris");
  assert.equal((await b.read("Work Mail/INBOX", 5)).text, "\u201cquote\u201d \u20ac5");
  const att = await b.read("Work Mail/INBOX", 6);
  assert.equal(att.text, "See attached.");
  assert.deepEqual(att.attachments, [{ filename: "report.pdf", contentType: "application/pdf", size: 300 }]);
  assert.equal(att.hasAttachments, true);
});

test("read: sharded id, nested mailbox, headers from the file (cc, folded subject, no personal data leaks from the db)", async () => {
  const b = backend();
  assert.equal((await b.read("Home/INBOX", 12345)).text, "PLAIN-PART text");
  const n = await b.read("Home/Projects/2026", 20);
  assert.deepEqual(n.to, ["a@example.com", "b@example.com"]);
  assert.deepEqual(n.cc, ["Doe, Alex <alex@example.com>"]);
  assert.deepEqual(n.attachments.map((a) => a.filename), ["résumé.txt", "Inner.eml"]);
  assert.equal((await b.read("On My Mac/Archive", 21)).account, "On My Mac");
  assert.deepEqual((await b.read("Work Mail/Sent Messages", 1500)).cc, ["boss@example.com"]);
});

test("read: partial .emlx without text is reported, not faked", async () => {
  const m = await backend().read("Work Mail/INBOX", 7);
  assert.deepEqual({ text: m.text, bodyAvailable: m.bodyAvailable, partial: m.partial, preview: m.preview }, { text: "", bodyAvailable: false, partial: true, preview: "Preview of a body that was never downloaded" });
  assert.deepEqual(m.attachments, [{ filename: "big.pdf", contentType: "application/pdf", size: 0 }]);
});

test("read: message known to the database but with no file on disk", async () => {
  const m = await backend().read("Work Mail/INBOX", 8);
  assert.deepEqual({ text: m.text, bodyAvailable: m.bodyAvailable, partial: m.partial, subject: m.subject, messageId: m.messageId }, { text: "", bodyAvailable: false, partial: false, subject: "No file on disk", messageId: "<m8@example.com>" });
  assert.deepEqual(m.to, ["alex@example.com"], "falls back to the recipients table");
});

test("read: maxChars truncation is explicit", async () => {
  const m = await backend().read("Work Mail/INBOX", 1, 10);
  assert.equal(m.text, "Bonjour ét");
  assert.equal(m.truncated, true);
  assert.equal((await backend().read("Work Mail/INBOX", 1, 1000)).truncated, false);
});

test("read: wrong folder, unknown uid, deleted message, bad arguments", async () => {
  const b = backend();
  await assert.rejects(() => b.read("Home/INBOX", 1), NotFoundError);
  await assert.rejects(() => b.read("Work Mail/INBOX", 424242), NotFoundError);
  await assert.rejects(() => b.read("Work Mail/INBOX", 9), NotFoundError);
  await assert.rejects(() => b.read("Work Mail/INBOX", 0), InvalidInputError);
  await assert.rejects(() => b.read("Work Mail/INBOX", 1, 0), InvalidInputError);
});

test("a row id pointing to a path-like mailbox cannot escape the Mail folder", async () => {
  const evil = createMailFixture();
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(evil.dbPath);
    db.prepare("UPDATE mailboxes SET url = ? WHERE ROWID = 1").run(`imap://${ACCT_WORK}/%2E%2E`);
    db.close();
    const folders = await createNativeBackend(cfgFor(evil.dbPath)).listFolders();
    assert.ok(folders.some((f) => f.path === "Work Mail/.."));
    const m = await createNativeBackend(cfgFor(evil.dbPath)).read("Work Mail/..", 1);
    assert.equal(m.bodyAvailable, false);
  } finally { evil.cleanup(); }
});

test("unsupported schema: names the missing columns, no data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-mail-bad-"));
  try {
    mkdirSync(join(dir, "V99", "MailData"), { recursive: true });
    const { DatabaseSync } = await import("node:sqlite");
    const p = join(dir, "V99", "MailData", "Envelope Index");
    const db = new DatabaseSync(p);
    db.exec("CREATE TABLE messages (ROWID INTEGER PRIMARY KEY); CREATE TABLE mailboxes (ROWID INTEGER PRIMARY KEY, url TEXT)");
    db.close();
    await assert.rejects(() => createNativeBackend(cfgFor(p)).listFolders(), /Unsupported Mail database layout \(missing: messages\.subject.*subjects\.ROWID/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("missing database: clear error; unreadable folder: PermissionNeededError with the Full Disk Access instruction", async () => {
  await assert.rejects(() => createNativeBackend(cfgFor("/nonexistent/V10/MailData/Envelope Index")).listFolders(), /Mail database not found/);
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-mail-locked-"));
  try {
    mkdirSync(join(dir, "V10", "MailData"), { recursive: true });
    const p = join(dir, "V10", "MailData", "Envelope Index");
    writeFileSync(p, "");
    chmodSync(join(dir, "V10", "MailData"), 0o000);
    await assert.rejects(() => createNativeBackend(cfgFor(p)).listFolders(), (e: unknown) => {
      assert.ok(e instanceof PermissionNeededError);
      assert.match(e.instruction, /Full Disk Access/);
      assert.match(e.instruction, /~\/Library\/Mail is additionally protected/);
      return true;
    });
  } finally {
    chmodSync(join(dir, "V10", "MailData"), 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status(): granted on the fixture, never throws on a missing or locked database", async () => {
  const ok = await mail.status(cfgFor(fx.dbPath));
  assert.equal(ok.available, true);
  assert.equal(ok.permission, "granted");
  const missing = await mail.status(cfgFor("/nonexistent/V10/MailData/Envelope Index"));
  assert.equal(missing.available, false);
  assert.equal(missing.permission, "unknown");
});
