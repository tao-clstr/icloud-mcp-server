// Behaviour of the adapter on synthetic data only: Mail/Notes/Messages from fixture databases, Calendar/Contacts/Reminders
// against the helper's synthetic store (APPLE_MCP_HELPER_FAKE=1; skipped when no helper binary is available), and writes in
// dry-run (APPLE_MCP_DRY_RUN=1). No EventKit, Contacts, Photos or osascript call is ever made for real.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAppleNativeBackend, UserError, type NativeBackend } from "../../src/native/adapter/index.js";
import { decodeEventId, encodeEventId, priorityLabel, recurrenceToRule } from "../../src/native/adapter/convert.js";
import { createMailFixture, type MailFixture } from "./fixtures/mail.js";
import { createMessagesFixture, type MessagesFixture } from "./fixtures/messages-db.js";
import { createNotesFixture, IDS, type NotesFixture } from "./fixtures/notes-db.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const userError = (re: RegExp) => (e: unknown) => e instanceof UserError && re.test(e.message);

/* ---------- helper (synthetic EventKit/Contacts store) ---------- */

function findHelper(): string | null {
  for (const c of [process.env.APPLE_MCP_HELPER, join(root, "helper", ".build", "release", "apple-mcp-helper"), join(root, "bin", "apple-mcp-helper")]) {
    if (!c || !existsSync(c)) continue;
    const env = { ...process.env, APPLE_MCP_HELPER_FAKE: "1", APPLE_MCP_DRY_RUN: "" };
    const ok = ["calendar.listCalendars", "reminders.lists"].every((cmd) => {
      const r = spawnSync(c, [cmd], { input: "{}", env, encoding: "utf8", timeout: 10000 });
      try { return (JSON.parse(r.stdout) as { ok: boolean }).ok === true; } catch { return false; }
    });
    if (ok) return c;
  }
  return null;
}
const HELPER = findHelper();
const skipHelper = HELPER ? false : "no helper binary with the calendar/reminders/contacts handlers found (set APPLE_MCP_HELPER or run npm run build:helper)";
const tmp = mkdtempSync(join(tmpdir(), "apple-mcp-adapter-"));
let stateN = 0;

const ENV_KEYS = ["APPLE_MCP_DRY_RUN", "APPLE_MCP_HELPER", "APPLE_MCP_HELPER_FAKE", "APPLE_MCP_HELPER_FAKE_AUTH", "APPLE_MCP_HELPER_FAKE_STATE", "APPLE_MCP_ADDRESSBOOK_DIR"];
function resetEnv(): void { for (const k of ENV_KEYS) delete process.env[k]; }
/** Fresh synthetic store, persisted in a temp file shared by the helper calls of one test. */
function fakeHelper(extra: Record<string, string> = {}): void {
  resetEnv();
  process.env.APPLE_MCP_HELPER = HELPER ?? "";
  process.env.APPLE_MCP_HELPER_FAKE = "1";
  process.env.APPLE_MCP_HELPER_FAKE_STATE = join(tmp, `state-${++stateN}.json`);
  Object.assign(process.env, extra);
}
function dryRun(): void { resetEnv(); process.env.APPLE_MCP_DRY_RUN = "1"; }

let mailFx: MailFixture;
let notesFx: NotesFixture;
let msgFx: MessagesFixture;
before(() => { mailFx = createMailFixture(); notesFx = createNotesFixture(); msgFx = createMessagesFixture(); });
after(() => { resetEnv(); mailFx.cleanup(); notesFx.cleanup(); msgFx.cleanup(); rmSync(tmp, { recursive: true, force: true }); });

const mailBackend = (extra: Record<string, unknown> = {}, apps: Record<string, unknown> = {}): NativeBackend =>
  createAppleNativeBackend({ ...extra, apps: { mail: { dbPath: mailFx.dbPath, ...apps } } } as never);

/* ---------- pure conversions ---------- */

test("convert: recurrence rule, event id with occurrence, priority labels", () => {
  assert.equal(recurrenceToRule({ frequency: "weekly", interval: 2, daysOfWeek: ["mon", "wed"], count: 5 }), "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5");
  assert.equal(recurrenceToRule({ frequency: "daily", until: "2026-12-31" }), "FREQ=DAILY;UNTIL=20261231");
  assert.equal(recurrenceToRule({ frequency: "yearly", until: "2026-12-31T10:00:00.000Z" }), "FREQ=YEARLY;UNTIL=20261231T100000Z");
  const id = encodeEventId("ABC:123/456", "2026-03-04T16:00:00+01:00");
  assert.deepEqual(decodeEventId(id), { id: "ABC:123/456", occurrenceDate: "2026-03-04T16:00:00+01:00" });
  assert.deepEqual(decodeEventId("plain-id"), { id: "plain-id" });
  assert.deepEqual([0, 1, 4, 5, 6, 9].map(priorityLabel), ["none", "high", "high", "medium", "low", "low"]);
  assert.throws(() => priorityLabel(10), RangeError);
});

/* ---------- Mail (fixture Envelope Index) ---------- */

test("mail: bare INBOX merges the inboxes of every account, newest first, and honours limit", async () => {
  dryRun();
  const b = mailBackend();
  const folders = await b.mail.listFolders();
  assert.ok(folders.some((f) => f.path === "Work Mail/INBOX") && folders.some((f) => f.path === "Home/INBOX"));
  const hits = await b.mail.search({ folder: "INBOX", limit: 100 });
  assert.ok(hits.some((m) => m.folder === "Work Mail/INBOX") && hits.some((m) => m.folder === "Home/INBOX"));
  assert.ok(hits.every((m) => /\/INBOX$/.test(m.folder)));
  assert.deepEqual(hits.map((m) => m.date), [...hits.map((m) => m.date)].sort().reverse());
  assert.equal((await b.mail.search({ folder: "inbox", limit: 3 })).length, 3);
  const exact = await b.mail.search({ folder: "Home/INBOX" });
  assert.deepEqual(exact.map((m) => m.uid), [12345]);
  const sent = await b.mail.search({ folder: "Sent", limit: 10 });
  assert.deepEqual(sent.map((m) => m.uid), [1500]);
  const unseen = await b.mail.search({ folder: "INBOX", unseenOnly: true, limit: 100 });
  assert.ok(unseen.length > 0 && unseen.every((m) => m.seen === false));
});

test("mail: read resolves a bare folder name, returns the contract shape; unknown folder is a UserError", async () => {
  dryRun();
  const b = mailBackend();
  const m = await b.mail.read("INBOX", 2, 1000);
  assert.equal(m.subject, "Alt");
  assert.match(m.text, /PLAIN-PART/);
  assert.equal(typeof m.truncated, "boolean");
  assert.ok(Array.isArray(m.attachments) && Array.isArray(m.cc) && Array.isArray(m.to));
  const home = await b.mail.read("INBOX", 12345);
  assert.equal(home.folder, "Home/INBOX");
  await assert.rejects(() => b.mail.read("Nope/Folder", 1), userError(/not found/i));
  await assert.rejects(() => b.mail.read("INBOX", 999999), userError(/not found/i));
});

test("mail writes: readOnly and allowSend guards come first; allowed writes only reach the dry-run", async () => {
  dryRun();
  const msg = { to: ["pat@example.com"], subject: "Hi", text: "Body" };
  // default config: send is off
  await assert.rejects(() => mailBackend().mail.send(msg), userError(/Sending is disabled.*apps\.mail\.allowSend/));
  // readOnly wins over allowSend
  const ro = mailBackend({ readOnly: true }, { allowSend: true });
  await assert.rejects(() => ro.mail.send(msg), userError(/Read-only mode/));
  await assert.rejects(() => ro.mail.setSeen("Work Mail/INBOX", 1, true), userError(/Read-only mode/));
  await assert.rejects(() => ro.mail.move("Work Mail/INBOX", 1, "Work Mail/Drafts"), userError(/Read-only mode/));
  await assert.rejects(() => ro.mail.createDraft(msg), userError(/Read-only mode/));
  // reads still work in readOnly mode
  assert.ok((await ro.mail.listFolders()).length > 0);
  // allowed: the native backend runs in dry-run and reports the recipients it would have handed to Mail
  const rw = mailBackend({}, { allowSend: true });
  const sent = await rw.mail.send(msg);
  assert.deepEqual(sent.accepted, ["pat@example.com"]);
  assert.equal(typeof sent.messageId, "string");
  assert.equal(await rw.mail.setSeen("Work Mail/INBOX", 1, true), undefined);
  const draft = await rw.mail.createDraft(msg);
  assert.equal(typeof draft.folder, "string");
  await assert.rejects(() => rw.mail.send({ ...msg, to: ["not an address"] }), userError(/valid email/i));
});

test("mail: a disabled app is refused with a UserError", async () => {
  dryRun();
  const b = createAppleNativeBackend({ apps: { mail: { enabled: false, dbPath: mailFx.dbPath } } } as never);
  await assert.rejects(() => b.mail.listFolders(), userError(/mail is disabled/));
});

test("mail: a missing or locked database becomes a UserError (locked: with the Full Disk Access instruction)", async () => {
  dryRun();
  const missing = createAppleNativeBackend({ apps: { mail: { dbPath: join(tmp, "no", "such", "V10", "MailData", "Envelope Index") } } } as never);
  await assert.rejects(() => missing.mail.listFolders(), userError(/Mail database not found/));
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-adapter-locked-"));
  try {
    mkdirSync(join(dir, "V10", "MailData"), { recursive: true });
    const p = join(dir, "V10", "MailData", "Envelope Index");
    writeFileSync(p, "");
    chmodSync(join(dir, "V10", "MailData"), 0o000);
    const locked = createAppleNativeBackend({ apps: { mail: { dbPath: p } } } as never);
    await assert.rejects(() => locked.mail.search({ folder: "INBOX" }), userError(/Full Disk Access/));
  } finally {
    chmodSync(join(dir, "V10", "MailData"), 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- Notes (fixture NoteStore) ---------- */

test("notes: reads work, writes obey readOnly, allowed writes stay in dry-run", async () => {
  dryRun();
  const cfg = { apps: { notes: { dbPath: notesFx.path } } };
  const b = createAppleNativeBackend(cfg as never);
  const hit = await b.notes.searchNotes({ query: "FINAL-MARKER", limit: 5, offset: 0 });
  assert.equal(hit.items[0]?.id, IDS.long);
  assert.ok((await b.notes.listFolders()).length > 0);
  const out = await b.notes.createNote({ title: "T", body: "B" });
  assert.equal(out.dryRun, true);
  const ro = createAppleNativeBackend({ readOnly: true, ...cfg } as never);
  assert.ok((await ro.notes.listFolders()).length > 0);
  for (const call of [
    () => ro.notes.createNote({ title: "T", body: "B" }),
    () => ro.notes.updateNote({ id: IDS.long, body: "x", dropAttachments: false }),
    () => ro.notes.appendToNote({ id: IDS.long, text: "x" }),
    () => ro.notes.moveNote({ id: IDS.long, folder: "Notes" }),
  ]) await assert.rejects(call, userError(/Read-only mode/));
});

/* ---------- Messages (fixture chat.db) ---------- */

test("messages: reads work; send needs allowSend and respects readOnly; SMS fallback comes from the config only", async () => {
  dryRun();
  process.env.APPLE_MCP_ADDRESSBOOK_DIR = msgFx.addressBookDir;
  const base = { apps: { messages: { dbPath: msgFx.dbPath } } };
  const b = createAppleNativeBackend(base as never);
  const chats = await b.messages.listChats({ limit: 5, offset: 0, unreadOnly: false, includeArchived: false, textMax: 50 });
  assert.ok(chats.chats.length > 0);
  const req = { address: "+15551230001", text: "hi" };
  await assert.rejects(() => b.messages.send(req, { smsFallback: true }), userError(/Sending is disabled.*apps\.messages\.allowSend/));
  const roSend = createAppleNativeBackend({ readOnly: true, apps: { messages: { dbPath: msgFx.dbPath, allowSend: true } } } as never);
  await assert.rejects(() => roSend.messages.send(req, { smsFallback: false }), userError(/Read-only mode/));
  const rw = createAppleNativeBackend({ apps: { messages: { dbPath: msgFx.dbPath, allowSend: true } } } as never);
  const res = (await rw.messages.send(req, { smsFallback: true })) as { dryRun?: boolean; args?: string[] };
  assert.equal(res.dryRun, true);
  assert.equal(res.args?.at(-1), "0", "the caller's smsFallback=true is replaced by the configured value (false)");
  await assert.rejects(() => rw.messages.send({ text: "x" }, { smsFallback: false }), userError(/exactly one of address or chatGuid/));
  await assert.rejects(() => rw.messages.send({ ...req, attachmentPath: "relative.png" }, { smsFallback: false }), userError(/absolute path/));
});

/* ---------- Photos / Music ---------- */

test("photos: requestAccess is never reachable; a disabled app is refused", async () => {
  dryRun();
  const b = createAppleNativeBackend();
  await assert.rejects(() => b.photos.requestAccess(), userError(/grant photos/));
  const off = createAppleNativeBackend({ apps: { photos: { enabled: false } } } as never);
  await assert.rejects(() => off.photos.listAlbums({}), userError(/photos is disabled/));
  assert.equal(typeof b.photos.exportDir(), "string", "sync methods stay sync");
});

test("music: playback and library changes obey readOnly; reads and allowed writes only reach the dry-run", async () => {
  dryRun();
  const rw = createAppleNativeBackend();
  const now = (await rw.music.nowPlaying()) as { dryRun?: boolean };
  assert.equal(now.dryRun, true);
  assert.equal(((await rw.music.play({ kind: "track", id: "X" })) as { dryRun?: boolean }).dryRun, true);
  const ro = createAppleNativeBackend({ readOnly: true });
  assert.equal(((await ro.music.nowPlaying()) as { dryRun?: boolean }).dryRun, true);
  await assert.rejects(() => ro.music.playback({ action: "pause" }), userError(/Read-only mode/));
  await assert.rejects(() => ro.music.play({ kind: "track", id: "X" }), userError(/Read-only mode/));
  await assert.rejects(() => ro.music.createPlaylist({ name: "x" }), userError(/Read-only mode/));
  await assert.rejects(() => ro.music.addToPlaylist({ playlistId: "p", trackIds: ["t"] }), userError(/Read-only mode/));
});

/* ---------- status / verify ---------- */

test("status lists every app without prompting; verify passes when something is usable and fails with a short message otherwise", async () => {
  dryRun();
  const b = createAppleNativeBackend({ apps: { mail: { dbPath: mailFx.dbPath }, notes: { dbPath: notesFx.path } } } as never);
  const st = await b.status();
  assert.deepEqual(st.map((s) => s.app).sort(), ["books", "calendar", "contacts", "files", "iwork", "mail", "maps", "messages", "music", "notes", "photos", "podcasts", "reminders", "safari", "shortcuts", "voicememos"]);
  assert.equal(st.find((s) => s.app === "mail")?.available, true);
  await b.verify();
  const none = createAppleNativeBackend({ apps: Object.fromEntries(["messages", "notes", "reminders", "calendar", "contacts", "photos", "music", "mail", "files", "safari", "voicememos", "shortcuts", "books", "podcasts", "iwork", "maps"].map((a) => [a, { enabled: false }])) } as never);
  assert.ok((await none.status()).every((s) => !s.available && /Disabled/.test(s.detail)));
  await assert.rejects(() => none.verify(), (e: unknown) => e instanceof UserError && /No Apple app is usable/.test(e.message) && e.message.length <= 400);
});

/* ---------- Calendar / Contacts / Reminders against the synthetic helper ---------- */

test("calendar: contract shapes against the synthetic store, occurrences, create/update/delete round trip", { skip: skipHelper }, async () => {
  fakeHelper();
  const b = createAppleNativeBackend();
  const cals = await b.calendar.listCalendars();
  assert.deepEqual(cals.map((c) => c.id).sort(), ["fake-cal-holidays", "fake-cal-personal", "fake-cal-work"]);
  assert.equal(cals.find((c) => c.id === "fake-cal-holidays")?.readOnly, true);
  assert.ok(cals.every((c) => Array.isArray(c.components)));

  const march = await b.calendar.listEvents(undefined, "2026-03-01T00:00:00Z", "2026-03-31T00:00:00Z");
  const titles = march.map((e) => e.title);
  assert.ok(titles.includes("Dentist") && titles.includes("Project review"));
  const dentist = march.find((e) => e.title === "Dentist")!;
  assert.equal(dentist.calendarId, "fake-cal-personal");
  assert.equal(typeof dentist.uid, "string");
  assert.equal(dentist.allDay, false);
  assert.ok(march.every((e) => e.attendees === undefined || e.attendees.every((a) => typeof a === "string")));
  assert.ok(march.every((e) => e.recurrence === undefined || typeof e.recurrence === "string"));
  const onlyWork = await b.calendar.listEvents("fake-cal-work", "2026-03-01T00:00:00Z", "2026-03-31T00:00:00Z");
  assert.ok(onlyWork.length > 0 && onlyWork.every((e) => e.calendarId === "fake-cal-work"));

  const created = await b.calendar.createEvent("fake-cal-personal", { title: "Adapter test", start: "2026-06-01T10:00:00+02:00", end: "2026-06-01T11:00:00+02:00", location: "Room 1" });
  assert.equal(created.title, "Adapter test");
  assert.equal(created.calendarId, "fake-cal-personal");
  const updated = await b.calendar.updateEvent(created.id, { title: "Adapter test 2", location: "Room 2" });
  assert.equal(updated.title, "Adapter test 2");
  assert.equal(updated.location, "Room 2");
  await b.calendar.deleteEvent(created.id);
  const after = await b.calendar.listEvents("fake-cal-personal", "2026-06-01T00:00:00Z", "2026-06-02T00:00:00Z");
  assert.ok(!after.some((e) => e.title.startsWith("Adapter test")));
  await assert.rejects(() => b.calendar.createEvent("fake-cal-personal", { title: "x", start: "2026-06-01T10:00:00Z", attendees: ["a@example.com"] }), userError(/Attendees cannot be added/));
  await assert.rejects(() => b.calendar.createEvent("fake-cal-holidays", { title: "x", start: "2026-06-01T10:00:00Z" }), (e: unknown) => e instanceof Error);
});

test("calendar: readOnly refuses writes before the helper is called; reads still work", { skip: skipHelper }, async () => {
  fakeHelper();
  const b = createAppleNativeBackend({ readOnly: true });
  await assert.rejects(() => b.calendar.createEvent("fake-cal-personal", { title: "x", start: "2026-06-01T10:00:00Z" }), userError(/Read-only mode/));
  await assert.rejects(() => b.calendar.updateEvent("fake-evt-dentist", { title: "x" }), userError(/Read-only mode/));
  await assert.rejects(() => b.calendar.deleteEvent("fake-evt-dentist"), userError(/Read-only mode/));
  assert.equal((await b.calendar.listCalendars()).length, 3);
  const none = await b.calendar.listEvents("fake-cal-personal", "2026-06-01T00:00:00Z", "2026-06-02T00:00:00Z");
  assert.ok(!none.some((e) => e.title === "x"), "nothing was created");
});

test("contacts: search/get/create/update contract shapes against the synthetic store", { skip: skipHelper }, async () => {
  fakeHelper();
  const b = createAppleNativeBackend();
  const found = await b.contacts.search("Alex", 5);
  assert.ok(found.length > 0);
  const c = found[0]!;
  for (const k of ["id", "uid", "fullName"] as const) assert.equal(typeof c[k], "string", k);
  assert.ok(Array.isArray(c.emails) && Array.isArray(c.phones));
  assert.equal((await b.contacts.get(c.id)).id, c.id);
  const created = await b.contacts.create({ givenName: "Adapter", familyName: "Tester", emails: ["adapter@example.com"], phones: ["+15550100"] });
  assert.equal(created.fullName, "Adapter Tester");
  assert.deepEqual(created.emails, ["adapter@example.com"]);
  const updated = await b.contacts.update(created.id, { org: "Example Corp" });
  assert.equal(updated.org, "Example Corp");
  assert.deepEqual((await b.contacts.search("Adapter")).map((x) => x.id), [created.id]);
  await assert.rejects(() => b.contacts.create({ givenName: "N", note: "not writable" }), (e: unknown) => e instanceof UserError);
  await assert.rejects(() => b.contacts.get("does-not-exist"), userError(/not found/i));
  const ro = createAppleNativeBackend({ readOnly: true });
  await assert.rejects(() => ro.contacts.create({ givenName: "No" }), userError(/Read-only mode/));
  await assert.rejects(() => ro.contacts.update(c.id, { org: "No" }), userError(/Read-only mode/));
  assert.ok((await ro.contacts.search("Alex")).length > 0);
});

test("reminders: lists, listing with includeCompleted, full create/update/complete/delete cycle", { skip: skipHelper }, async () => {
  fakeHelper();
  const b = createAppleNativeBackend();
  const { lists, unavailableReason } = await b.reminders.listLists();
  assert.equal(unavailableReason, undefined);
  assert.deepEqual(lists.map((l) => l.name).sort(), ["Groceries", "Work"]);
  assert.deepEqual(Object.keys(lists[0]!).sort(), ["id", "name"]);
  const open = await b.reminders.list(undefined);
  assert.ok(open.length > 0 && open.every((r) => r.completed === false));
  const all = await b.reminders.list(undefined, true);
  assert.ok(all.length >= open.length);
  const groceries = lists.find((l) => l.name === "Groceries")!;
  const created = await b.reminders.create({ title: "Adapter reminder", listId: groceries.id, due: "2026-07-01", priority: 1, notes: "n" });
  assert.equal(created.title, "Adapter reminder");
  assert.equal(created.listId, groceries.id);
  assert.equal(created.completed, false);
  assert.equal(created.priority, 1);
  assert.equal(created.notes, "n");
  assert.ok((await b.reminders.list(groceries.id)).some((r) => r.id === created.id));
  const updated = await b.reminders.update(created.id, { title: "Adapter reminder 2", notes: null, priority: 5 });
  assert.equal(updated.title, "Adapter reminder 2");
  assert.equal(updated.notes, undefined);
  assert.equal(updated.priority, 5);
  const done = await b.reminders.complete(created.id);
  assert.equal(done.completed, true);
  assert.ok(!(await b.reminders.list(groceries.id)).some((r) => r.id === created.id), "completed reminders are hidden by default");
  assert.ok((await b.reminders.list(groceries.id, true)).some((r) => r.id === created.id && r.completed));
  assert.equal((await b.reminders.complete(created.id, false)).completed, false);
  assert.deepEqual(await b.reminders.delete(created.id), { deleted: true, id: created.id, title: "Adapter reminder 2" });
  await assert.rejects(() => b.reminders.get(created.id), userError(/not found/i));
  await assert.rejects(() => b.reminders.create({ title: "x", priority: 12 }), (e: unknown) => e instanceof RangeError);
});

test("reminders: readOnly refuses every write", { skip: skipHelper }, async () => {
  fakeHelper();
  const b = createAppleNativeBackend({ readOnly: true });
  await assert.rejects(() => b.reminders.create({ title: "x" }), userError(/Read-only mode/));
  await assert.rejects(() => b.reminders.update("any", { title: "x" }), userError(/Read-only mode/));
  await assert.rejects(() => b.reminders.complete("any"), userError(/Read-only mode/));
  await assert.rejects(() => b.reminders.delete("any"), userError(/Read-only mode/));
  assert.ok((await b.reminders.list(undefined)).length > 0);
});

test("permission denied becomes a UserError that carries the exact instruction", { skip: skipHelper }, async () => {
  fakeHelper({ APPLE_MCP_HELPER_FAKE_AUTH: "denied" });
  const b = createAppleNativeBackend();
  await assert.rejects(() => b.calendar.listCalendars(), userError(/System Settings > Privacy & Security > Calendars/));
  await assert.rejects(() => b.reminders.list(undefined), userError(/Reminders/));
  await assert.rejects(() => b.reminders.listLists(), userError(/System Settings|grant reminders/));
  await assert.rejects(() => b.contacts.search("Alex"), userError(/Contacts|permission/i));
  const st = await b.status();
  assert.equal(st.find((s) => s.app === "calendar")?.permission, "denied");
  assert.equal(st.find((s) => s.app === "reminders")?.permission, "denied");
});

test("dry-run: allowed writes to EventKit/Contacts are not executed and say so", async () => {
  dryRun();
  const b = createAppleNativeBackend();
  await assert.rejects(() => b.reminders.create({ title: "x" }), userError(/Dry run/));
  await assert.rejects(() => b.calendar.deleteEvent("e"), userError(/Dry run/));
  await assert.rejects(() => b.contacts.create({ givenName: "x" }), userError(/Dry run/));
});

/* ---------- optional options of the common tools ---------- */

test("options: the backend lists exactly the options the MCP tool layer declares", async () => {
  dryRun();
  const { OPTION_KEYS } = await import("../../src/mcp.js");
  const b = mailBackend();
  assert.deepEqual([...(b.supportedOptions ?? [])].sort(), [...OPTION_KEYS].sort());
});

test("options: mail account filter, all_folders and search_body", async () => {
  dryRun();
  const b = mailBackend();
  const all = await b.mail.listFolders();
  const work = await b.mail.listFolders({ account: "Work Mail" });
  assert.ok(work.length > 0 && work.length < all.length);
  assert.ok(work.every((f) => f.path.startsWith("Work Mail/")));
  assert.deepEqual(await b.mail.listFolders({ account: "no such account" }), []);
  const inbox = await b.mail.search({ folder: "Work Mail/INBOX", limit: 100 });
  const everywhere = await b.mail.search({ folder: "Work Mail/INBOX", limit: 100 }, { allFolders: true });
  assert.ok(everywhere.length > inbox.length, "folder is ignored with allFolders");
  const plain = await b.mail.search({ folder: "Work Mail/INBOX", text: "caf", limit: 5 }, { searchBody: false });
  assert.deepEqual(plain.map((m) => m.subject), ["Café été"]);
  await b.mail.search({ folder: "Work Mail/INBOX", text: "caf", limit: 5 }, { searchBody: true }); // accepted, no throw
});

test("options: the send gate still applies when an account is given", async () => {
  dryRun();
  const b = mailBackend();
  await assert.rejects(() => b.mail.send({ to: ["a@example.com"], subject: "s", text: "t" }, { account: "Work Mail" }), userError(/allow|disabled|send/i));
});

test("options: calendar pages, filters, clear_fields, span and recurrence", { skip: skipHelper }, async () => {
  fakeHelper();
  const b = createAppleNativeBackend();
  const range: [string, string] = ["2026-03-01T00:00:00Z", "2026-03-31T00:00:00Z"];
  const every = await b.calendar.listEvents(undefined, ...range);
  assert.ok(every.length >= 2);
  const first = await b.calendar.listEvents(undefined, ...range, { limit: 1 });
  assert.equal(first.length, 1);
  const rest = await b.calendar.listEvents(undefined, ...range, { limit: 200, offset: 1 });
  assert.equal(rest.length, every.length - 1);
  const both = await b.calendar.listEvents(undefined, ...range, { calendarIds: ["fake-cal-personal", "fake-cal-work"] });
  assert.ok(both.every((e) => ["fake-cal-personal", "fake-cal-work"].includes(e.calendarId)));
  const text = await b.calendar.listEvents(undefined, ...range, { text: "dentist" });
  assert.ok(text.length > 0 && text.every((e) => /dentist/i.test(e.title)));

  const created = await b.calendar.createEvent("fake-cal-personal", { title: "Opt", start: "2026-06-01T10:00:00+02:00", end: "2026-06-01T11:00:00+02:00", location: "Room 1" }, { url: "https://example.com/e", alarms: [10] });
  assert.equal(created.url, "https://example.com/e");
  const cleared = await b.calendar.updateEvent(created.id, { title: "Opt 2" }, { clearFields: ["location"] });
  assert.equal(cleared.title, "Opt 2");
  assert.equal(cleared.location, undefined);
  await assert.rejects(() => b.calendar.updateEvent(created.id, { title: "x" }, { clearFields: ["url"], url: "https://example.com/y" }), userError(/cannot be set and cleared/));
  const moved = await b.calendar.updateEvent(created.id, {}, { calendarId: "fake-cal-work", span: "this_event" });
  assert.equal(moved.calendarId, "fake-cal-work");
  await b.calendar.deleteEvent(created.id, { span: "future_events" });
});

test("options: contacts filters and extra fields, reminders filters and pages", { skip: skipHelper }, async () => {
  fakeHelper();
  const b = createAppleNativeBackend();
  const byName = await b.contacts.search("", 5, { name: "Alex" });
  assert.ok(byName.length > 0);
  await assert.rejects(() => b.contacts.search("", 5, {}), (e: unknown) => e instanceof Error);
  const created = await b.contacts.create({ givenName: "Opt", familyName: "Extras" }, { nickname: "Optie", jobTitle: "Tester", addresses: [{ city: "Paris" }] });
  assert.equal(created.fullName, "Opt Extras");
  const updated = await b.contacts.update(created.id, {}, { department: "QA" });
  assert.equal(updated.id, created.id);

  const open = await b.reminders.list(undefined);
  const all = await b.reminders.list(undefined, false, { status: "all" });
  assert.ok(all.length >= open.length);
  const page = await b.reminders.list(undefined, false, { status: "all", limit: 1 });
  assert.equal(page.length, 1);
  const sorted = await b.reminders.list(undefined, false, { status: "all", sort: "title", order: "desc" });
  const titles = sorted.map((r) => r.title);
  assert.deepEqual(titles, [...titles].sort((x, y) => y.localeCompare(x)));
  await assert.rejects(() => b.reminders.list(undefined, false, { dueFrom: "not a date" }), userError(/dueFrom must be an ISO 8601/));
});
