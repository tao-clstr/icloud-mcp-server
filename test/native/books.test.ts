// Books module tests: synthetic SQLite databases with the real Core Data table/column names. No real library is touched.
import { test, describe, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidInputError, NotFoundError } from "../../src/native/lib/errors.js";
import { createBooksBackend, resolveBooksPaths } from "../../src/native/modules/books/backend.js";
import { createBackend, module as books } from "../../src/native/modules/books/index.js";

let root: string;
let docs: string;

const APPLE = (iso: string) => Date.parse(iso) / 1000 - 978307200;

function buildLibrary(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE ZBKLIBRARYASSET (Z_PK INTEGER PRIMARY KEY, ZISFINISHED INTEGER, ZISHIDDEN INTEGER, ZISSAMPLE INTEGER, ZISSTOREAUDIOBOOK INTEGER, ZPAGECOUNT INTEGER, ZRATING INTEGER,
      ZCREATIONDATE TIMESTAMP, ZDATEFINISHED TIMESTAMP, ZLASTOPENDATE TIMESTAMP, ZPURCHASEDATE TIMESTAMP, ZREADINGPROGRESS FLOAT,
      ZASSETID VARCHAR, ZAUTHOR VARCHAR, ZBOOKDESCRIPTION VARCHAR, ZGENRE VARCHAR, ZLANGUAGE VARCHAR, ZPATH VARCHAR, ZSORTAUTHOR VARCHAR, ZSORTTITLE VARCHAR, ZTITLE VARCHAR, ZYEAR VARCHAR);
    CREATE TABLE ZBKCOLLECTION (Z_PK INTEGER PRIMARY KEY, ZDELETEDFLAG INTEGER, ZHIDDEN INTEGER, ZCOLLECTIONID VARCHAR, ZTITLE VARCHAR);
    CREATE TABLE ZBKCOLLECTIONMEMBER (Z_PK INTEGER PRIMARY KEY, ZASSET INTEGER, ZCOLLECTION INTEGER, ZASSETID VARCHAR);
  `);
  const ins = db.prepare(`INSERT INTO ZBKLIBRARYASSET (Z_PK,ZISFINISHED,ZISHIDDEN,ZISSAMPLE,ZISSTOREAUDIOBOOK,ZPAGECOUNT,ZCREATIONDATE,ZDATEFINISHED,ZLASTOPENDATE,ZREADINGPROGRESS,ZASSETID,ZAUTHOR,ZGENRE,ZPATH,ZTITLE,ZBOOKDESCRIPTION)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run(1, 0, 0, 0, 0, 300, APPLE("2024-01-01T00:00:00Z"), null, APPLE("2024-06-01T00:00:00Z"), 0.4256, "A1", "Ada Alpha", "Fiction", "/x/a1.epub", "Alpha Tales", "About alpha");
  ins.run(2, 1, 0, 0, 0, 100, APPLE("2024-02-01T00:00:00Z"), APPLE("2024-03-01T00:00:00Z"), APPLE("2024-03-01T00:00:00Z"), 1.0, "B2", "Bob Beta", "History", "/x/b2.pdf", "Beta 100%_x", null);
  ins.run(3, 0, 0, 0, 0, null, APPLE("2024-03-01T00:00:00Z"), null, null, 0.0, "C3", "Cy Gamma", null, null, "Gamma", null);
  ins.run(4, 0, 1, 0, 0, null, APPLE("2024-04-01T00:00:00Z"), null, null, 0.1, "D4", "Di Delta", null, null, "Delta Hidden", null);
  ins.run(5, 0, 0, 0, 1, null, APPLE("2024-05-01T00:00:00Z"), null, APPLE("2024-07-01T00:00:00Z"), 0.9, "E5", "Ed Echo", null, "/x/e5.m4b", "Echo Audio", null);
  ins.run(6, 0, 0, 0, 0, null, null, null, null, null, "F6", "Fay Alpha", null, null, "Alpha Tales II", null); // ambiguous with "Alpha Tales"
  db.exec(`
    INSERT INTO ZBKCOLLECTION VALUES (1,0,0,'WantToRead','Want to Read'),(2,0,0,'C-FIC','Fiction shelf'),(3,1,0,'C-DEL','Deleted'),(4,0,1,'C-HID','Hidden shelf');
    INSERT INTO ZBKCOLLECTIONMEMBER VALUES (1,1,1,'A1'),(2,2,2,'B2'),(3,1,2,'A1'),(4,NULL,2,'CLOUDONLY'),(5,5,1,'E5');
  `);
  db.close();
}

function buildAnnotations(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE ZAEANNOTATION (Z_PK INTEGER PRIMARY KEY, ZANNOTATIONDELETED INTEGER, ZANNOTATIONISUNDERLINE INTEGER, ZANNOTATIONSTYLE INTEGER, ZANNOTATIONTYPE INTEGER,
    ZANNOTATIONCREATIONDATE TIMESTAMP, ZANNOTATIONMODIFICATIONDATE TIMESTAMP, ZANNOTATIONASSETID VARCHAR, ZANNOTATIONLOCATION VARCHAR, ZANNOTATIONNOTE VARCHAR,
    ZANNOTATIONREPRESENTATIVETEXT VARCHAR, ZANNOTATIONSELECTEDTEXT VARCHAR, ZANNOTATIONUUID VARCHAR);`);
  const ins = db.prepare(`INSERT INTO ZAEANNOTATION (Z_PK,ZANNOTATIONDELETED,ZANNOTATIONISUNDERLINE,ZANNOTATIONSTYLE,ZANNOTATIONTYPE,ZANNOTATIONCREATIONDATE,ZANNOTATIONMODIFICATIONDATE,ZANNOTATIONASSETID,ZANNOTATIONLOCATION,ZANNOTATIONNOTE,ZANNOTATIONSELECTEDTEXT,ZANNOTATIONUUID) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run(1, 0, 0, 3, 2, APPLE("2024-05-01T00:00:00Z"), APPLE("2024-05-01T00:00:00Z"), "A1", "epubcfi(/6/4)", null, "The first quoted line", "U1");
  ins.run(2, 0, 0, 4, 2, APPLE("2024-05-02T00:00:00Z"), APPLE("2024-05-03T00:00:00Z"), "A1", "epubcfi(/6/8)", "my remark", "Second quoted line with 50%_literal", "U2");
  ins.run(3, 0, 0, 0, 3, APPLE("2024-05-04T00:00:00Z"), null, "A1", "epubcfi(/6/9)", null, null, "U3"); // bookmark: no text
  ins.run(4, 1, 0, 2, 2, APPLE("2024-05-05T00:00:00Z"), null, "A1", null, null, "Deleted highlight", "U4");
  ins.run(5, 0, 0, 2, 2, APPLE("2024-05-06T00:00:00Z"), null, "B2", null, null, "x".repeat(300), "U5");
  ins.run(6, 0, 0, 0, 2, APPLE("2024-05-07T00:00:00Z"), null, "B2", null, "only a note", null, "U6");
  db.close();
}

before(() => {
  root = mkdtempSync(join(tmpdir(), "books-test-"));
  docs = join(root, "Documents");
  mkdirSync(join(docs, "BKLibrary"), { recursive: true });
  mkdirSync(join(docs, "AEAnnotation"), { recursive: true });
  buildLibrary(join(docs, "BKLibrary", "BKLibrary-1-091020131601.sqlite"));
  buildAnnotations(join(docs, "AEAnnotation", "AEAnnotation_v10312011_1727_local.sqlite"));
});
after(() => rmSync(root, { recursive: true, force: true }));

const be = () => createBooksBackend({ docsDir: docs });
const base = { sort: "title" as const, limit: 50, offset: 0 };

describe("books: paths", () => {
  test("glob picks the newest library file and ignores -wal/-shm", () => {
    const d = mkdtempSync(join(root, "p-"));
    mkdirSync(join(d, "BKLibrary"));
    const old = join(d, "BKLibrary", "BKLibrary-1-1.sqlite");
    const newer = join(d, "BKLibrary", "BKLibrary-2-2.sqlite");
    for (const f of [old, newer, `${newer}-wal`, `${newer}-shm`]) writeFileSync(f, "");
    utimesSync(old, 1000, 1000);
    const p = resolveBooksPaths({ docsDir: d });
    assert.equal(p.library, newer);
    assert.equal(p.annotations, null);
  });

  test("missing container gives nulls and a passive unavailable status", () => {
    const p = resolveBooksPaths({ docsDir: join(root, "nope") });
    assert.deepEqual(p, { library: null, annotations: null });
    const s = createBooksBackend({ docsDir: join(root, "nope") }).status();
    assert.equal(s.available, false);
  });

  test("createBackend maps dbPath kinds", () => {
    assert.equal(createBackend({ dbPath: docs }).status().available, true);
  });
});

describe("books: library", () => {
  test("status reports available", () => {
    const s = be().status();
    assert.equal(s.available, true);
    assert.equal(s.permission, "granted");
  });

  test("lists visible books, excludes hidden, converts progress and dates", () => {
    const r = be().listLibrary({ ...base });
    assert.equal(r.total, 5);
    assert.deepEqual(r.books.map((b) => b.id), ["A1", "F6", "B2", "E5", "C3"]);
    const a = r.books.find((b) => b.id === "A1")!;
    assert.equal(a.progressPercent, 42.6);
    assert.equal(a.lastOpenedAt, "2024-06-01T00:00:00.000Z");
    assert.equal(a.format, "epub");
    assert.deepEqual(a.collections, ["Fiction shelf", "Want to Read"]);
    assert.equal(r.books.find((b) => b.id === "B2")!.finished, true);
    assert.equal(r.books.find((b) => b.id === "E5")!.isAudiobook, true);
  });

  test("includeHidden, search (with LIKE wildcards escaped), status and pagination", () => {
    assert.equal(be().listLibrary({ ...base, includeHidden: true }).total, 6);
    assert.deepEqual(be().listLibrary({ ...base, search: "100%_" }).books.map((b) => b.id), ["B2"]);
    assert.deepEqual(be().listLibrary({ ...base, search: "bob" }).books.map((b) => b.id), ["B2"]);
    assert.deepEqual(be().listLibrary({ ...base, status: "finished" }).books.map((b) => b.id), ["B2"]);
    assert.deepEqual(be().listLibrary({ ...base, status: "reading" }).books.map((b) => b.id).sort(), ["A1", "E5"]);
    assert.deepEqual(be().listLibrary({ ...base, status: "unread" }).books.map((b) => b.id).sort(), ["C3", "F6"]);
    const p = be().listLibrary({ sort: "title", limit: 2, offset: 0 });
    assert.equal(p.books.length, 2);
    assert.equal(p.hasMore, true);
    assert.equal(be().listLibrary({ sort: "title", limit: 2, offset: 4 }).hasMore, false);
  });

  test("sort lastOpened is newest first, descending flag reverses", () => {
    assert.equal(be().listLibrary({ ...base, sort: "lastOpened" }).books[0]!.id, "E5");
    assert.equal(be().listLibrary({ ...base, sort: "progress", descending: false }).books[0]!.id, "C3");
  });

  test("collection filter by title and id; unknown and deleted collections are not found", () => {
    assert.deepEqual(be().listLibrary({ ...base, collection: "fiction shelf" }).books.map((b) => b.id).sort(), ["A1", "B2"]);
    assert.deepEqual(be().listLibrary({ ...base, collection: "WantToRead" }).books.map((b) => b.id).sort(), ["A1", "E5"]);
    assert.throws(() => be().listLibrary({ ...base, collection: "nothing" }), NotFoundError);
    assert.throws(() => be().listLibrary({ ...base, collection: "Deleted" }), NotFoundError);
  });

  test("collections: counts, unresolved members, deleted and hidden handling", () => {
    const c = be().listCollections(false);
    assert.deepEqual(c.map((x) => x.title), ["Fiction shelf", "Want to Read"]);
    assert.deepEqual(c.find((x) => x.id === "C-FIC"), { id: "C-FIC", title: "Fiction shelf", hidden: false, bookCount: 2, unresolvedCount: 1 });
    assert.equal(be().listCollections(true).some((x) => x.title === "Hidden shelf"), true);
  });

  test("getBook by id, by title, ambiguity and not found", () => {
    assert.equal(be().getBook("A1").description, "About alpha");
    assert.equal(be().getBook("gamma").id, "C3");
    assert.equal(be().getBook("alpha tales").id, "A1"); // exact title wins over "Alpha Tales II"
    assert.throws(() => be().getBook("alpha"), InvalidInputError);
    assert.throws(() => be().getBook("zzz"), NotFoundError);
  });
});

describe("books: highlights", () => {
  test("book highlights: text and notes only, deleted and bookmarks skipped, colours mapped", () => {
    const r = be().getHighlights({ book: "A1", includeEmpty: false, limit: 50, offset: 0 });
    assert.equal(r.total, 2);
    assert.deepEqual(r.annotations.map((a) => [a.text, a.note, a.color, a.style]), [
      ["The first quoted line", null, "yellow", 3],
      ["Second quoted line with 50%_literal", "my remark", "pink", 4],
    ]);
    assert.equal(r.annotations[1]!.createdAt, "2024-05-02T00:00:00.000Z");
    assert.equal(r.annotations[1]!.modifiedAt, "2024-05-03T00:00:00.000Z");
    assert.equal(r.annotations[0]!.location, "epubcfi(/6/4)");
  });

  test("includeEmpty brings bookmarks back, pagination works", () => {
    const all = be().getHighlights({ book: "A1", includeEmpty: true, limit: 50, offset: 0 });
    assert.equal(all.total, 3);
    assert.equal(all.annotations[2]!.underline, true);
    const p = be().getHighlights({ book: "A1", includeEmpty: true, limit: 2, offset: 0 });
    assert.equal(p.hasMore, true);
  });

  test("search across books, escapes wildcards, attaches titles", () => {
    const r = be().searchHighlights({ query: "50%_", limit: 10, offset: 0 });
    assert.equal(r.total, 1);
    assert.equal(r.annotations[0]!.bookTitle, "Alpha Tales");
    assert.equal(be().searchHighlights({ query: "REMARK", limit: 10, offset: 0 }).total, 1);
    assert.equal(be().searchHighlights({ query: "only a note", limit: 10, offset: 0 }).annotations[0]!.bookTitle, "Beta 100%_x");
    assert.equal(be().searchHighlights({ query: "Deleted highlight", limit: 10, offset: 0 }).total, 0);
  });

  test("missing annotation database is a clear NotFoundError", () => {
    const d = mkdtempSync(join(root, "noann-"));
    mkdirSync(join(d, "BKLibrary"));
    buildLibrary(join(d, "BKLibrary", "BKLibrary-1-1.sqlite"));
    assert.throws(() => createBooksBackend({ docsDir: d }).getHighlights({ book: "A1", includeEmpty: false, limit: 5, offset: 0 }), NotFoundError);
  });

  test("unexpected schema gives a clear error, not a crash", () => {
    const d = mkdtempSync(join(root, "bad-"));
    mkdirSync(join(d, "BKLibrary"));
    const db = new DatabaseSync(join(d, "BKLibrary", "BKLibrary-1-1.sqlite"));
    db.exec("CREATE TABLE other (x INTEGER)");
    db.close();
    assert.throws(() => createBooksBackend({ docsDir: d }).listLibrary({ ...base }), /ZBKLIBRARYASSET is missing/);
  });
});

describe("books: tools", () => {
  const ctx = () => ({ config: {} as never, appConfig: { dbPath: docs }, log() {} });
  const tool = (n: string) => books.tools.find((t) => t.name === n)!;

  test("all tools are read-only with the four hints", () => {
    const names = books.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["books_get_book", "books_get_highlights", "books_list_collections", "books_list_library", "books_search_highlights", "books_status"]);
    for (const t of books.tools) {
      assert.equal(t.write, false);
      assert.equal(t.annotations.readOnlyHint, true);
      assert.equal(t.annotations.destructiveHint, false);
      assert.equal(t.annotations.idempotentHint, true);
      assert.equal(t.annotations.openWorldHint, false);
    }
  });

  test("books_list_library returns structured content", async () => {
    const res = await tool("books_list_library").handler({ status: "all", sort: "title", includeHidden: false, includeSamples: false, limit: 2, offset: 0 }, ctx());
    const s = res.structuredContent as { total: number; hasMore: boolean; books: unknown[] };
    assert.equal(s.total, 5);
    assert.equal(s.hasMore, true);
    assert.equal(s.books.length, 2);
  });

  test("books_get_highlights truncates long text and flags it", async () => {
    const res = await tool("books_get_highlights").handler({ book: "B2", includeEmpty: false, limit: 10, offset: 0, maxChars: 50 }, ctx());
    const s = res.structuredContent as { annotations: { text: string | null; truncated?: boolean }[] };
    assert.equal(s.annotations.length, 2);
    assert.equal(s.annotations[0]!.truncated, true);
    assert.equal(s.annotations[0]!.text!.length, 53);
  });

  test("module status uses the configured path", async () => {
    const s = await books.status({ apps: { books: { enabled: true, backend: "native", dbPath: docs } } } as never);
    assert.equal(s.available, true);
  });
});
