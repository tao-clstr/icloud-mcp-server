// Notes: backend + tool handlers against a synthetic NoteStore fixture. Writes run only in dry-run.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { ConfigSchema } from "../../src/native/config.js";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../src/native/lib/errors.js";
import { createBackend, module as notesModule } from "../../src/native/modules/notes/index.js";
import { createNativeBackend } from "../../src/native/modules/notes/native.js";
import { CREATE_SCRIPT, UPDATE_SCRIPT } from "../../src/native/modules/notes/scripts.js";
import { createNotesFixture, IDS, LONG_TEXT, STORE_UUID, type NotesFixture } from "./fixtures/notes-db.js";

let fx: NotesFixture;
before(() => { fx = createNotesFixture(); process.env.APPLE_MCP_DRY_RUN = "1"; });
after(() => { fx.cleanup(); delete process.env.APPLE_MCP_DRY_RUN; });

const config = () => ConfigSchema.parse({});
async function call(name: string, args: Record<string, unknown> = {}) {
  const tool = notesModule.tools.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} missing`);
  const parsed = (await import("zod")).z.object(tool.inputSchema).parse(args);
  const res = await tool.handler(parsed, { config: config(), appConfig: { dbPath: fx.path }, log: () => {} });
  return res.structuredContent as Record<string, any>;
}
const backend = () => createNativeBackend({ dbPath: fx.path });

test("tool set and annotations", () => {
  const names = notesModule.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["notes_append", "notes_create", "notes_export_attachment", "notes_list", "notes_list_attachments", "notes_list_folders", "notes_list_pinned", "notes_list_shared", "notes_list_tags", "notes_move", "notes_read", "notes_read_table", "notes_search", "notes_status", "notes_update", "notes_view_attachment"]);
  assert.ok(!names.some((n) => /delete|trash|remove/.test(n)));
  for (const t of notesModule.tools) {
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
    // notes_export_attachment only creates a file in the export folder (see notes.extras.test.ts)
    if (!t.write && t.name !== "notes_export_attachment") assert.deepEqual([t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.idempotentHint], [true, false, true], t.name);
    else assert.equal(t.annotations.readOnlyHint, false, t.name);
  }
  const w = Object.fromEntries(notesModule.tools.filter((t) => t.write).map((t) => [t.name, t.annotations.destructiveHint]));
  assert.deepEqual(w, { notes_create: false, notes_update: true, notes_append: false, notes_move: false });
});

test("notes_list_folders: accounts, nested path, counts; trash excluded", async () => {
  const { folders } = await call("notes_list_folders");
  const key = folders.map((f: any) => `${f.account}/${f.path}:${f.noteCount}`);
  assert.deepEqual(new Set(key), new Set(["On My Mac/Notes:1", "iCloud/Notes:6", "iCloud/Projects:1", "iCloud/Projects/2026:1"]));
});

test("notes_list: excludes deleted/trashed, sorted by modification, paginated, exact total", async () => {
  const r = await call("notes_list", { limit: 3 });
  assert.equal(r.total, 9); // 11 notes - marked deleted - in trash
  assert.equal(r.items.length, 3);
  assert.equal(r.hasMore, true);
  assert.deepEqual(r.items.map((n: any) => n.title), ["Local note", "Zlib note", "Broken"]);
  const next = await call("notes_list", { limit: 100, offset: 3 });
  assert.equal(next.items.length, 6);
  assert.equal(next.hasMore, false);
  const ids = [...r.items, ...next.items].map((n: any) => n.id);
  assert.ok(!ids.includes(IDS.deleted) && !ids.includes(IDS.trashed));
  assert.equal(r.items[0].createdAt, "2026-01-01T00:00:00.000Z");
  assert.equal(r.items[0].modifiedAt, "2026-03-11T10:00:00.000Z");
});

test("notes_list: folder / account filters and sort=created", async () => {
  assert.equal((await call("notes_list", { account: "On My Mac" })).total, 1);
  assert.equal((await call("notes_list", { folder: "projects" })).total, 1);
  assert.equal((await call("notes_list", { folder: "FOLDER-2026" })).total, 1);
  assert.equal((await call("notes_list", { folder: "Notes", account: "iCloud" })).total, 6);
  assert.equal((await call("notes_list", { sort: "created" })).total, 9);
  assert.equal((await call("notes_list", { folder: "Nope" })).total, 0);
});

test("locked notes are listed without snippet and never readable", async () => {
  const l = (await call("notes_list", { limit: 100 })).items.find((n: any) => n.id === IDS.locked);
  assert.equal(l.locked, true);
  assert.equal(l.snippet, null);
  const r = await call("notes_read", { id: IDS.locked });
  assert.equal(r.locked, true);
  assert.equal(r.text, null);
  assert.equal(r.markdown, null);
  assert.deepEqual(r.attachments, []);
});

test("notes_read: text, markdown, dates, folder and account", async () => {
  const r = await call("notes_read", { id: IDS.hello });
  assert.equal(r.title, "Hello");
  assert.equal(r.text, "Hello\nWorld line");
  assert.equal(r.markdown, "Hello\nWorld line");
  assert.equal(r.folder, "Notes");
  assert.equal(r.account, "iCloud");
  assert.equal(r.locked, false);
  assert.equal(r.truncated, false);
  const lower = await call("notes_read", { id: IDS.hello.toLowerCase() });
  assert.equal(lower.id, IDS.hello);
});

test("notes_read: accents, emoji, zlib body, rich markdown", async () => {
  assert.equal((await call("notes_read", { id: IDS.accents })).text, "Café ☕ naïve\nEmoji 😀 and 日本語 text");
  assert.equal((await call("notes_read", { id: IDS.zlibNote })).text, "Zlib note\nbody via zlib");
  const md = (await call("notes_read", { id: IDS.rich })).markdown as string;
  assert.equal(md, ["# Title", "## Heading", "**bold** and *italic* plain", "- item one", "- item two", "1. step a", "2. step b", "- [ ] todo open", "- [x] todo done", "```", "code line", "```", "[link text](https://example.com/x)"].join("\n"));
});

test("notes_read: long body is truncated at maxChars and reports its length", async () => {
  const r = await call("notes_read", { id: IDS.long, maxChars: 1000 });
  assert.equal(r.text.length, 1000);
  assert.equal(r.truncated, true);
  assert.equal(r.textLength, LONG_TEXT.length);
  const full = await backend().readNote(IDS.long, 10_000_000);
  assert.ok(full.text!.endsWith("FINAL-MARKER"));
  assert.equal(full.truncated, false);
  // both renderings are capped so the structured result stays under the response size limit
  const both = await call("notes_read", { id: IDS.long, maxChars: 50000 });
  assert.equal(both.text.length, 25000);
  const one = await call("notes_read", { id: IDS.long, maxChars: 50000, format: "text" });
  assert.equal(one.text.length, 50000);
  assert.equal(one.markdown, null);
  assert.equal(one.truncated, true);
});

test("notes_read: attachments are metadata only (name, type, size)", async () => {
  const r = await call("notes_read", { id: IDS.withAtt });
  assert.deepEqual(r.attachments, [
    { name: "photo.jpg", type: "public.jpeg", size: 2048 },
    { name: "scan.pdf", type: "com.adobe.pdf", size: 4096 },
  ]);
  assert.ok(!JSON.stringify(r).includes("base64"));
  assert.equal(r.text, "Photo note\nsee  end");
  assert.match(r.markdown, /see \[attachment\] end/);
});

test("notes_read: undecodable body is reported, not thrown; unknown/deleted ids are not found", async () => {
  const r = await call("notes_read", { id: IDS.broken });
  assert.equal(r.text, null);
  assert.match(r.bodyError, /could not be decoded/);
  await assert.rejects(call("notes_read", { id: IDS.deleted }), NotFoundError);
  await assert.rejects(call("notes_read", { id: IDS.trashed }), NotFoundError);
  await assert.rejects(call("notes_read", { id: "00000000-0000-4000-8000-000000000000" }), NotFoundError);
});

test("notes_read accepts the AppleScript x-coredata id", async () => {
  const r = await call("notes_read", { id: `x-coredata://${STORE_UUID}/ICNote/p100` });
  assert.equal(r.id, IDS.hello);
});

test("notes_search: title and body, accent/case insensitive, AND of words, excerpts", async () => {
  const body = await call("notes_search", { query: "LIVES on" });
  assert.deepEqual(body.items.map((n: any) => n.id), [IDS.local]);
  assert.equal(body.items[0].matchedIn, "body");
  assert.match(body.items[0].excerpt, /lives on this Mac/);
  const acc = await call("notes_search", { query: "cafe naive" });
  assert.deepEqual(acc.items.map((n: any) => n.id), [IDS.accents]);
  assert.equal(acc.items[0].matchedIn, "title");
  assert.equal((await call("notes_search", { query: "emoji 日本語" })).items.length, 1);
  assert.equal((await call("notes_search", { query: "world zzz" })).items.length, 0);
  assert.equal((await call("notes_search", { query: "FINAL-MARKER" })).items[0].id, IDS.long);
});

test("notes_search: never matches deleted/trashed/locked content; scoped by folder", async () => {
  assert.equal((await call("notes_search", { query: "trash body" })).items.length, 0);
  assert.equal((await call("notes_search", { query: "encrypted" })).items.length, 0);
  assert.equal((await call("notes_search", { query: "secret" })).items[0].id, IDS.locked); // title only
  assert.equal((await call("notes_search", { query: "body", folder: "Projects" })).items.length, 0);
  const p = await call("notes_search", { query: "note", limit: 2 });
  assert.equal(p.items.length, 2);
  assert.equal(p.hasMore, true);
  assert.ok(p.scanned >= 2);
});

test("schema detection: clear errors for unknown schemas and missing file", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-notes-bad-"));
  try {
    const p = join(dir, "x.sqlite");
    const db = new DatabaseSync(p);
    db.exec("CREATE TABLE ZICCLOUDSYNCINGOBJECT (Z_PK INTEGER, Z_ENT INTEGER); CREATE TABLE ZICNOTEDATA (ZNOTE INTEGER, ZDATA BLOB);");
    db.close();
    await assert.rejects(createNativeBackend({ dbPath: p }).listNotes({ sort: "modified", limit: 5, offset: 0 }), /Unrecognised Notes database schema.*missing columns ZTITLE1/);
    const q = join(dir, "y.sqlite");
    new DatabaseSync(q).close();
    await assert.rejects(createNativeBackend({ dbPath: q }).listFolders(), /does not look like NoteStore/);
    await assert.rejects(createNativeBackend({ dbPath: join(dir, "missing.sqlite") }).listFolders(), /not found/);
    const st = await createNativeBackend({ dbPath: join(dir, "missing.sqlite") }).status();
    assert.equal(st.available, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("status: granted on the fixture; backend selection", async () => {
  const st = await notesModule.status({ ...config(), apps: { ...config().apps, notes: { enabled: true, dbPath: fx.path } as any } });
  assert.equal(st.available, true);
  assert.equal(st.permission, "granted");
  assert.throws(() => createBackend({ backend: "imap" }), InvalidInputError);
  assert.equal(createBackend({ backend: "native", dbPath: fx.path }).id, "native");
});

// ---- writes (dry-run only) -------------------------------------------------------------------------------------------
const NASTY = `He said "hi"; C:\\temp & <b>bold</b> &quot; 'x'\nsecond line`;

test("notes_create dry-run: script constant + argv carry the data, nothing is interpolated", async () => {
  const r = await call("notes_create", { title: `T "q"; \\ & x`, body: NASTY, folder: `Fo"l;d\\er`, account: "iCloud" });
  assert.equal(r.dryRun, true);
  assert.equal(r.script, CREATE_SCRIPT);
  assert.deepEqual(r.args, [
    `<div><h1>T "q"; \\ &amp; x</h1></div><div>He said "hi"; C:\\temp &amp; &lt;b&gt;bold&lt;/b&gt; &amp;quot; 'x'</div><div>second line</div>`,
    `Fo"l;d\\er`,
    "iCloud",
  ]);
  for (const bit of ["He said", "second line", "Fo\"l", "iCloud"]) assert.ok(!r.script.includes(bit), bit);
  assert.match(r.script, /with timeout of 60 seconds/);
  assert.match(r.script, /on run argv/);
});

test("notes_create: default folder/account pass empty strings; title newlines are flattened", async () => {
  const r = await call("notes_create", { title: "A\nB" });
  assert.deepEqual(r.args, ["<div><h1>A B</h1></div>", "", ""]);
});

test("notes_update dry-run: id mapped to x-coredata, title kept when omitted, attachments protected", async () => {
  const r = await call("notes_update", { id: IDS.hello, body: NASTY });
  assert.equal(r.script, UPDATE_SCRIPT);
  assert.equal(r.args[0], `x-coredata://${STORE_UUID}/ICNote/p100`);
  assert.equal(r.args[1], "");
  assert.ok(r.args[2].includes("&amp;quot;"));
  const t = await call("notes_update", { id: IDS.hello, title: "N <x> & \"y\"", body: "b" });
  assert.equal(t.args[1], `N &lt;x&gt; &amp; "y"`);
  await assert.rejects(call("notes_update", { id: IDS.withAtt, body: "x" }), /attachment/);
  const forced = await call("notes_update", { id: IDS.withAtt, body: "x", dropAttachments: true });
  assert.equal(forced.dryRun, true);
});

test("notes_append dry-run: fragment only; refuses attachments, locked and unknown notes", async () => {
  const r = await call("notes_append", { id: IDS.hello, text: "more; \"stuff\" & \\ \nline2" });
  assert.deepEqual(r.args, [`x-coredata://${STORE_UUID}/ICNote/p100`, `<div>more; "stuff" &amp; \\ </div><div>line2</div>`]);
  assert.match(r.script, /set body of theNote to \(body of theNote\) & fragmentHtml/);
  await assert.rejects(call("notes_append", { id: IDS.withAtt, text: "x" }), InvalidInputError);
  await assert.rejects(call("notes_append", { id: IDS.locked, text: "x" }), /password protected/);
  await assert.rejects(call("notes_append", { id: IDS.trashed, text: "x" }), NotFoundError);
});

test("notes_move dry-run: folder and account via argv", async () => {
  const r = await call("notes_move", { id: IDS.hello, folder: `Pro"j;`, account: "iCloud" });
  assert.deepEqual(r.args, [`x-coredata://${STORE_UUID}/ICNote/p100`, `Pro"j;`, "iCloud"]);
  assert.match(r.script, /move theNote to theFolder/);
  await assert.rejects(call("notes_move", { id: IDS.locked, folder: "x" }), /password protected/);
});

test("input bounds are enforced by the schemas", async () => {
  await assert.rejects(call("notes_list", { limit: 101 }));
  await assert.rejects(call("notes_list", { limit: 0 }));
  await assert.rejects(call("notes_search", { query: "" }));
  await assert.rejects(call("notes_read", { id: IDS.hello, maxChars: 5_000_000 }));
});

test("permission errors carry exact instructions", async () => {
  const { chmodSync, writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-notes-perm-"));
  const p = join(dir, "NoteStore.sqlite");
  writeFileSync(p, "");
  chmodSync(p, 0o000);
  try {
    if (process.getuid?.() === 0) return; // root can read anything
    await assert.rejects(createNativeBackend({ dbPath: p }).listFolders(), (e: unknown) => {
      assert.ok(e instanceof PermissionNeededError);
      assert.match(e.instruction, /Full Disk Access/);
      assert.match(e.instruction, /Claude Desktop/);
      return true;
    });
    const st = await createNativeBackend({ dbPath: p }).status();
    assert.equal(st.permission, "denied");
    assert.match(st.fix ?? "", /Full Disk Access/);
  } finally { chmodSync(p, 0o600); rmSync(dir, { recursive: true, force: true }); }
});
