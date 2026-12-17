// Reminders extras (sub-tasks, tags, smart lists, flags, attachments, shared) against a synthetic Core Data store that uses the
// real table and column names of the Reminders database. Fictional data only.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../../src/native/config.js";
import { module as remindersModule } from "../../src/native/modules/reminders/index.js";
import { describeFilter, dueToString } from "../../src/native/modules/reminders/store-db.js";

let dir: string;
let dbFile: string;
const CD = 978307200;
const secs = (iso: string) => Date.parse(iso) / 1000 - CD;

// Entity ids as in Z_PRIMARYKEY.
const ENT = { List: 3, SmartList: 4, Hashtag: 32, Assignment: 21, URLAttachment: 26, FileAttachment: 23, Sharee: 36, Reminder: 39 };

function buildStore(file: string, withData: boolean): void {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER);
    CREATE TABLE ZREMCDREMINDER (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZALLDAY INTEGER, ZCOMPLETED INTEGER, ZFLAGGED INTEGER, ZMARKEDFORDELETION INTEGER,
      ZPRIORITY INTEGER, ZLIST INTEGER, ZPARENTREMINDER INTEGER, ZDUEDATE TIMESTAMP, ZCKIDENTIFIER VARCHAR, ZDACALENDARITEMUNIQUEIDENTIFIER VARCHAR, ZTITLE VARCHAR, ZIDENTIFIER BLOB);
    CREATE TABLE ZREMCDBASELIST (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZMARKEDFORDELETION INTEGER, ZSHARINGSTATUS INTEGER, ZNAME VARCHAR, ZSMARTLISTTYPE VARCHAR,
      ZSHAREDOWNERNAME VARCHAR, ZIDENTIFIER BLOB, ZCKIDENTIFIER VARCHAR, ZFILTERDATA BLOB);
    CREATE TABLE ZREMCDBASESECTION (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZMARKEDFORDELETION INTEGER, ZLIST INTEGER, ZDISPLAYNAME VARCHAR);
    CREATE TABLE ZREMCDHASHTAGLABEL (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZCANONICALNAME VARCHAR, ZNAME VARCHAR);
    CREATE TABLE ZREMCDOBJECT (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZMARKEDFORDELETION INTEGER, ZREMINDER1 INTEGER, ZREMINDER2 INTEGER, ZREMINDER3 INTEGER,
      ZHASHTAGLABEL INTEGER, ZASSIGNEE INTEGER, ZURL VARCHAR, ZFILENAME VARCHAR, ZDISPLAYNAME VARCHAR);
  `);
  const ents = db.prepare("INSERT INTO Z_PRIMARYKEY (Z_ENT, Z_NAME) VALUES (?, ?)");
  for (const [n, id] of Object.entries({ REMCDList: 3, REMCDSmartList: 4, REMCDHashtag: 32, REMCDAssignment: 21, REMCDURLAttachment: 26, REMCDFileAttachment: 23, REMCDSharee: 36, REMCDReminder: 39 })) ents.run(id, n);
  if (!withData) return;
  const list = db.prepare("INSERT INTO ZREMCDBASELIST (Z_PK, Z_ENT, ZMARKEDFORDELETION, ZSHARINGSTATUS, ZNAME, ZSMARTLISTTYPE, ZSHAREDOWNERNAME, ZIDENTIFIER, ZCKIDENTIFIER, ZFILTERDATA) VALUES (?,?,?,?,?,?,?,?,?,?)");
  list.run(1, ENT.List, 0, 0, "Home", null, null, null, "list-home", null);
  list.run(2, ENT.List, 0, 1, "Family", null, "Alex", null, "list-family", null);
  list.run(3, ENT.SmartList, 0, 0, null, "com.apple.reminders.smartlist.today", null, "sl-today", "sl-today", null);
  list.run(4, ENT.SmartList, 0, 0, null, "com.apple.reminders.smartlist.flagged", null, Buffer.alloc(16, 0x1a), "sl-flagged", null);
  list.run(5, ENT.SmartList, 0, 0, "Work stuff", null, null, "sl-custom", "sl-custom", Buffer.from('{"tags":["work"],"flagged":true}'));
  list.run(6, ENT.SmartList, 0, 0, "Binary one", null, null, "sl-bin", "sl-bin", Buffer.from([0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x00, 0xff]));
  list.run(7, ENT.SmartList, 1, 0, "Deleted smart", null, null, "sl-del", "sl-del", Buffer.from("{}"));
  db.prepare("INSERT INTO ZREMCDBASESECTION (Z_PK, Z_ENT, ZMARKEDFORDELETION, ZLIST, ZDISPLAYNAME) VALUES (1,6,0,1,'Groceries'),(2,6,0,1,'Chores')").run();

  const rem = db.prepare("INSERT INTO ZREMCDREMINDER (Z_PK, Z_ENT, ZALLDAY, ZCOMPLETED, ZFLAGGED, ZMARKEDFORDELETION, ZPRIORITY, ZLIST, ZPARENTREMINDER, ZDUEDATE, ZCKIDENTIFIER, ZDACALENDARITEMUNIQUEIDENTIFIER, ZTITLE) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const today = Math.floor(Date.now() / 1000 - CD);
  rem.run(1, ENT.Reminder, 0, 0, 0, 0, 0, 1, null, today - 3600, "ID-PARENT", "EXT-PARENT", "Plan trip");
  rem.run(2, ENT.Reminder, 0, 0, 0, 0, 0, 1, 1, null, "ID-CHILD-A", "ID-CHILD-A", "Book hotel");
  rem.run(3, ENT.Reminder, 0, 1, 0, 0, 0, 1, 1, null, "ID-CHILD-B", "ID-CHILD-B", "Buy tickets");
  rem.run(4, ENT.Reminder, 0, 0, 0, 1, 0, 1, 1, null, "ID-CHILD-DEL", "ID-CHILD-DEL", "Deleted child");
  rem.run(5, ENT.Reminder, 0, 0, 1, 0, 1, 1, null, secs("2030-01-05T10:00:00Z"), "ID-FLAG", "ID-FLAG", "Pay rent");
  rem.run(6, ENT.Reminder, 1, 0, 0, 0, 5, 2, null, secs("2030-02-01T00:00:00Z"), "ID-ALLDAY", "ID-ALLDAY", "Birthday");
  rem.run(7, ENT.Reminder, 0, 1, 1, 0, 9, 2, null, null, "ID-DONE-FLAG", "ID-DONE-FLAG", "Old flagged");
  rem.run(8, ENT.Reminder, 0, 0, 0, 0, 0, 2, null, null, "ID-PLAIN", "ID-PLAIN", "Plain");

  db.prepare("INSERT INTO ZREMCDHASHTAGLABEL (Z_PK, Z_ENT, ZCANONICALNAME, ZNAME) VALUES (1,11,'work','Work'),(2,11,'home','home'),(3,11,'unused','Unused')").run();
  const obj = db.prepare("INSERT INTO ZREMCDOBJECT (Z_PK, Z_ENT, ZMARKEDFORDELETION, ZREMINDER3, ZHASHTAGLABEL) VALUES (?,?,?,?,?)");
  obj.run(1, ENT.Hashtag, 0, 5, 1);
  obj.run(2, ENT.Hashtag, 0, 7, 1);
  obj.run(3, ENT.Hashtag, 0, 5, 2);
  obj.run(4, ENT.Hashtag, 1, 8, 1); // deleted link, ignored
  obj.run(5, ENT.Hashtag, 0, 4, 1); // on a deleted reminder, ignored
  const att = db.prepare("INSERT INTO ZREMCDOBJECT (Z_PK, Z_ENT, ZMARKEDFORDELETION, ZREMINDER2, ZURL, ZFILENAME) VALUES (?,?,?,?,?,?)");
  att.run(10, ENT.URLAttachment, 0, 8, "https://example.com/a", null);
  att.run(11, ENT.FileAttachment, 0, 8, null, "doc.pdf");
  att.run(12, ENT.URLAttachment, 1, 6, "https://example.com/gone", null);
  db.prepare("INSERT INTO ZREMCDOBJECT (Z_PK, Z_ENT, ZMARKEDFORDELETION, ZDISPLAYNAME) VALUES (20, ?, 0, 'Sam Partner')").run(ENT.Sharee);
  db.prepare("INSERT INTO ZREMCDOBJECT (Z_PK, Z_ENT, ZMARKEDFORDELETION, ZREMINDER1, ZASSIGNEE) VALUES (21, ?, 0, 6, 20)").run(ENT.Assignment);
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), "rem-extras-"));
  mkdirSync(join(dir, "Stores"));
  dbFile = join(dir, "Stores", "Data-AAAAAAAA-0000.sqlite");
  buildStore(dbFile, true);
  buildStore(join(dir, "Stores", "Data-local.sqlite"), false); // an empty account
  writeFileSync(join(dir, "Stores", "Data-AAAAAAAA-0000.sqlite-wal"), ""); // must not be picked up as a store
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function call(name: string, args: Record<string, unknown> = {}, dbPath = join(dir, "Stores")) {
  const tool = remindersModule.tools.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} missing`);
  const parsed = z.object(tool.inputSchema).parse(args);
  const res = await tool.handler(parsed, { config: ConfigSchema.parse({}), appConfig: { dbPath }, log: () => {} });
  return res.structuredContent as Record<string, any>;
}

const EXTRAS = ["reminders_list_subtasks", "reminders_list_tags", "reminders_list_by_tag", "reminders_list_smart_lists", "reminders_get_smart_list_items", "reminders_list_flagged", "reminders_list_sections", "reminders_list_with_attachments", "reminders_list_shared", "reminders_database_info"];

test("extras are registered read-only next to the existing tools, whose names are unchanged", () => {
  const names = remindersModule.tools.map((t) => t.name);
  for (const n of ["reminders_list_lists", "reminders_list", "reminders_get", "reminders_create", "reminders_update", "reminders_complete", "reminders_delete", "reminders_create_list", "reminders_status"]) assert.ok(names.includes(n), n);
  for (const n of EXTRAS) {
    const t = remindersModule.tools.find((x) => x.name === n)!;
    assert.ok(t, n);
    assert.equal(t.write, false);
    assert.deepEqual({ ...t.annotations, title: undefined }, { title: undefined, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.match(t.description, /never writes the database/);
  }
});

test("database_info finds the stores, ignores -wal files and counts live reminders", async () => {
  const r = await call("reminders_database_info");
  assert.equal(r.count, 2);
  assert.deepEqual(r.stores.map((s: any) => s.reminders).sort(), [0, 7]);
});

test("a single file path works as dbPath", async () => {
  const r = await call("reminders_database_info", {}, dbFile);
  assert.equal(r.count, 1);
});

test("subtasks: children by EventKit id or externalId, deleted ones skipped, completed filter", async () => {
  const r = await call("reminders_list_subtasks", { id: "ID-PARENT" });
  assert.equal(r.found, true);
  assert.equal(r.count, 2);
  assert.deepEqual(r.subtasks.map((s: any) => s.id), ["ID-CHILD-A", "ID-CHILD-B"]);
  assert.ok(r.subtasks.every((s: any) => s.parentId === "ID-PARENT"));
  assert.equal(r.parent.externalId, "EXT-PARENT");
  assert.equal((await call("reminders_list_subtasks", { id: "EXT-PARENT" })).count, 2);
  assert.equal((await call("reminders_list_subtasks", { id: "ID-PARENT", includeCompleted: false })).count, 1);
  assert.equal((await call("reminders_list_subtasks", { id: "ID-PLAIN" })).count, 0);
  const missing = await call("reminders_list_subtasks", { id: "nope" });
  assert.equal(missing.found, false);
});

test("tags: distinct names with counts, deleted links and deleted reminders excluded", async () => {
  const r = await call("reminders_list_tags");
  assert.equal(r.available, true);
  const byName = Object.fromEntries(r.tags.map((t: any) => [t.name, t]));
  assert.deepEqual(byName.Work, { name: "Work", reminders: 2, open: 1 });
  assert.deepEqual(byName.home, { name: "home", reminders: 1, open: 1 });
  assert.equal(byName.Unused, undefined);
});

test("list_by_tag: case-insensitive, # optional, status filter, ids usable with reminders_get", async () => {
  const all = await call("reminders_list_by_tag", { tag: "#WORK", status: "all" });
  assert.deepEqual(all.reminders.map((x: any) => x.id).sort(), ["ID-DONE-FLAG", "ID-FLAG"]);
  const open = await call("reminders_list_by_tag", { tag: "work" });
  assert.deepEqual(open.reminders.map((x: any) => x.id), ["ID-FLAG"]);
  assert.equal(open.reminders[0].priority, "high");
  assert.equal(open.reminders[0].listName, "Home");
  assert.equal(open.reminders[0].due, "2030-01-05T10:00:00.000Z");
  assert.equal((await call("reminders_list_by_tag", { tag: "nothing" })).total, 0);
});

test("flagged: open by default, completed or all on request, paging", async () => {
  assert.deepEqual((await call("reminders_list_flagged")).reminders.map((x: any) => x.id), ["ID-FLAG"]);
  assert.deepEqual((await call("reminders_list_flagged", { status: "completed" })).reminders.map((x: any) => x.id), ["ID-DONE-FLAG"]);
  const p = await call("reminders_list_flagged", { status: "all", limit: 1 });
  assert.equal(p.count, 1);
  assert.equal(p.hasMore, true);
  assert.equal(p.total, 2);
});

test("smart lists: built-in kinds named, custom filter shown when JSON, opaque when binary, deleted skipped", async () => {
  const r = await call("reminders_list_smart_lists");
  const names = r.smartLists.map((l: any) => l.name);
  assert.deepEqual(names, ["Today", "Flagged", "Work stuff", "Binary one"]);
  const custom = r.smartLists.find((l: any) => l.name === "Work stuff");
  assert.match(custom.criteria, /"tags":\["work"\]/);
  assert.equal(custom.evaluable, false);
  const bin = r.smartLists.find((l: any) => l.name === "Binary one");
  assert.match(bin.criteria, /undocumented binary format \(8 bytes\)/);
  assert.equal(r.smartLists[0].evaluable, true);
  assert.equal(r.smartLists[1].id, "1A1A1A1A-1A1A-1A1A-1A1A-1A1A1A1A1A1A"); // 16-byte ZIDENTIFIER blob rendered as a UUID
});

test("smart list items: today includes overdue, flagged evaluated, custom refused honestly", async () => {
  const today = await call("reminders_get_smart_list_items", { smartList: "today" });
  assert.equal(today.evaluated, true);
  assert.deepEqual(today.reminders.map((x: any) => x.id), ["ID-PARENT"]);
  const flagged = await call("reminders_get_smart_list_items", { smartList: "Flagged" });
  assert.deepEqual(flagged.reminders.map((x: any) => x.id), ["ID-FLAG"]);
  const custom = await call("reminders_get_smart_list_items", { smartList: "sl-custom" });
  assert.equal(custom.evaluated, false);
  assert.match(custom.note, /private format/);
  const none = await call("reminders_get_smart_list_items", { smartList: "unknown list" });
  assert.equal(none.evaluated, false);
});

test("sections and attachments and shared", async () => {
  const sec = await call("reminders_list_sections");
  assert.deepEqual(sec.sections.map((s: any) => [s.name, s.listName]), [["Groceries", "Home"], ["Chores", "Home"]]);
  const att = await call("reminders_list_with_attachments");
  assert.equal(att.total, 1);
  assert.equal(att.reminders[0].id, "ID-PLAIN");
  assert.deepEqual(att.reminders[0].attachments, [{ kind: "url", url: "https://example.com/a" }, { kind: "file", fileName: "doc.pdf" }]);
  const sh = await call("reminders_list_shared");
  assert.deepEqual(sh.sharedLists, [{ name: "Family", ownerName: "Alex", store: "aaaaaaaa" }]);
  assert.equal(sh.assigned.length, 1);
  assert.equal(sh.assigned[0].id, "ID-ALLDAY");
  assert.equal(sh.assigned[0].assignee, "Sam Partner");
  assert.equal(sh.assigned[0].due, "2030-02-01");
});

test("tolerant to a store without tag tables and to a missing path", async () => {
  const bare = join(dir, "bare.sqlite");
  const db = new DatabaseSync(bare);
  db.exec("CREATE TABLE ZREMCDREMINDER (Z_PK INTEGER PRIMARY KEY, ZTITLE VARCHAR, ZCKIDENTIFIER VARCHAR); INSERT INTO ZREMCDREMINDER VALUES (1,'x','id-1');");
  db.close();
  const tags = await call("reminders_list_tags", {}, bare);
  assert.equal(tags.available, false);
  assert.match(tags.note, /not found/);
  assert.equal((await call("reminders_list_flagged", {}, bare)).available, false);
  assert.equal((await call("reminders_list_subtasks", { id: "id-1" }, bare)).found, false);
  await assert.rejects(() => call("reminders_list_tags", {}, join(dir, "missing.sqlite")), /not found/);
});

test("the database is never modified", async () => {
  const before = new DatabaseSync(dbFile, { readOnly: true }).prepare("SELECT count(*) AS n FROM ZREMCDREMINDER").get() as { n: number };
  chmodSync(dbFile, 0o444);
  await call("reminders_list_tags");
  await call("reminders_list_subtasks", { id: "ID-PARENT" });
  const after = new DatabaseSync(dbFile, { readOnly: true }).prepare("SELECT count(*) AS n FROM ZREMCDREMINDER").get() as { n: number };
  assert.equal(after.n, before.n);
});

test("date and filter helpers", () => {
  assert.equal(dueToString(secs("2031-03-04T00:00:00Z"), true), "2031-03-04");
  assert.equal(dueToString(secs("2031-03-04T12:30:00Z"), false), "2031-03-04T12:30:00.000Z");
  assert.equal(dueToString(null, false), undefined);
  assert.equal(describeFilter(null).decoded, false);
  assert.equal(describeFilter(new TextEncoder().encode('{"a":1}')).decoded, true);
});
