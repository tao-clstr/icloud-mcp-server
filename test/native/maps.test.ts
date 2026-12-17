// Maps module tests: synthetic store with the real table/column names (no real data), injectable path.
import { test, describe, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/native/config.js";
import { module as maps } from "../../src/native/modules/maps/index.js";
import { MapsStore, MapsUnsupportedError, fold, idFromBlob } from "../../src/native/modules/maps/db.js";
import type { ToolDef } from "../../src/native/modules/types.js";

const DDL = [
  `CREATE TABLE ZFAVORITEITEM ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZHIDDEN INTEGER, ZMUID INTEGER, ZPOSITIONINDEX INTEGER, ZSOURCE INTEGER, ZTYPE INTEGER, ZVERSION INTEGER, ZMAPITEM INTEGER, ZCREATETIME TIMESTAMP, ZLATITUDE FLOAT, ZLONGITUDE FLOAT, ZMAPITEMLASTREFRESHED TIMESTAMP, ZMODIFICATIONTIME TIMESTAMP, ZCUSTOMNAME VARCHAR, ZMAPITEMADDRESS VARCHAR, ZMAPITEMCATEGORY VARCHAR, ZMAPITEMNAME VARCHAR, ZORIGINATINGADDRESSSTRING VARCHAR, ZSHORTCUTIDENTIFIER VARCHAR, ZIDENTIFIER BLOB )`,
  `CREATE TABLE ZCOLLECTION ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZPLACESCOUNT INTEGER, ZPOSITIONINDEX INTEGER, ZCREATETIME TIMESTAMP, ZMODIFICATIONTIME TIMESTAMP, ZCOLLECTIONDESCRIPTION VARCHAR, ZIMAGEURL VARCHAR, ZTITLE VARCHAR, ZIDENTIFIER BLOB, ZIMAGE BLOB )`,
  `CREATE TABLE ZCOLLECTIONITEM ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZPOSITIONINDEX INTEGER, ZDROPPEDPINFLOORORDINAL INTEGER, ZMUID INTEGER, ZORIGIN INTEGER, ZTYPE INTEGER, ZMAPITEM INTEGER, ZMUID1 INTEGER, ZCREATETIME TIMESTAMP, ZMODIFICATIONTIME TIMESTAMP, ZLATITUDE FLOAT, ZLONGITUDE FLOAT, ZMAPITEMLASTREFRESHED TIMESTAMP, ZCUSTOMNAME VARCHAR, ZMAPITEMADDRESS VARCHAR, ZMAPITEMCATEGORY VARCHAR, ZMAPITEMNAME VARCHAR, ZPLACEITEMNOTE VARCHAR, ZIDENTIFIER BLOB, ZORIGINALIDENTIFIER BLOB, ZDROPPEDPINCOORDINATE BLOB, ZTRANSITLINESTORAGE BLOB )`,
  `CREATE TABLE ZHISTORYITEM ( Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZPOSITIONINDEX INTEGER, ZTYPE INTEGER, ZCREATETIME TIMESTAMP, ZMODIFICATIONTIME TIMESTAMP, ZLATITUDE FLOAT, ZLONGITUDE FLOAT, ZCUSTOMNAME VARCHAR, ZLOCATIONDISPLAY VARCHAR, ZQUERY VARCHAR, ZIDENTIFIER BLOB, ZMAPITEMSTORAGE BLOB )`,
  `CREATE TABLE Z_6PLACES ( Z_6COLLECTIONS INTEGER, Z_7PLACES INTEGER, PRIMARY KEY (Z_6COLLECTIONS, Z_7PLACES) )`,
  `CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER)`,
];

const uuid = (n: number): Uint8Array => Uint8Array.from({ length: 16 }, (_, i) => (i === 15 ? n : 0xa0 + i));
const UUID1 = "A0A1A2A3-A4A5-A6A7-A8A9-AAABACADAE01";

function build(path: string, opts: { skipJoin?: boolean } = {}): void {
  const db = new DatabaseSync(path);
  for (const sql of DDL) if (!(opts.skipJoin && sql.includes("Z_6PLACES"))) db.exec(sql);
  const ent = db.prepare("INSERT INTO Z_PRIMARYKEY VALUES (?,?,?,?)");
  for (const [e, n] of [[13, "FavoriteItem"], [14, "HistoryItem"], [20, "HistoryPlaceItem"], [22, "HistorySearchItem"], [16, "HistoryDirectionsItem"]] as const) ent.run(e, n, 0, 0);
  const fav = db.prepare("INSERT INTO ZFAVORITEITEM (Z_PK,Z_ENT,ZHIDDEN,ZPOSITIONINDEX,ZTYPE,ZCREATETIME,ZMODIFICATIONTIME,ZLATITUDE,ZLONGITUDE,ZCUSTOMNAME,ZMAPITEMNAME,ZMAPITEMADDRESS,ZMAPITEMCATEGORY,ZIDENTIFIER) VALUES (?,13,?,?,?,?,?,?,?,?,?,?,?,?)");
  fav.run(1, 0, 0, 1, 700000000, 700000100, 48.8584, 2.2945, null, "Fake Tower", "1 Test Avenue, Faketown", "Landmark", uuid(1));
  fav.run(2, 0, 1, 1, 710000000, 710000100, 40.0, -3.5, "Café de Test", "Cafe Placeholder", "2 Sample Street, Exampleville", "Cafe", uuid(2));
  fav.run(3, 1, 2, 3, 720000000, null, 0, 0, null, "Hidden Spot", "3 Hidden Road", null, uuid(3));
  fav.run(4, 0, 2, 2, 730000000, null, null, null, null, "No Coords Place", null, null, null);
  db.exec(`INSERT INTO ZCOLLECTION (Z_PK,Z_ENT,ZPLACESCOUNT,ZPOSITIONINDEX,ZCREATETIME,ZMODIFICATIONTIME,ZCOLLECTIONDESCRIPTION,ZTITLE) VALUES (1,6,2,0,690000000,690000500,'Synthetic description','Weekend Trip')`);
  db.prepare("UPDATE ZCOLLECTION SET ZIDENTIFIER = ? WHERE Z_PK = 1").run(uuid(1));
  db.exec(`INSERT INTO ZCOLLECTION (Z_PK,Z_ENT,ZPLACESCOUNT,ZPOSITIONINDEX,ZCREATETIME,ZTITLE) VALUES (2,6,0,1,691000000,'Empty Guide'), (3,6,0,2,692000000,'Empty Guide')`);
  const item = db.prepare("INSERT INTO ZCOLLECTIONITEM (Z_PK,Z_ENT,ZPOSITIONINDEX,ZCREATETIME,ZLATITUDE,ZLONGITUDE,ZCUSTOMNAME,ZMAPITEMNAME,ZMAPITEMADDRESS,ZMAPITEMCATEGORY,ZPLACEITEMNOTE,ZIDENTIFIER) VALUES (?,8,?,?,?,?,?,?,?,?,?,?)");
  item.run(10, 1, 691500000, 45.1, 5.7, null, "Second Museum", "9 Museum Lane", "Museum", "closed Mondays", uuid(10));
  item.run(11, 0, 691400000, 45.2, 5.8, null, "First Bakery", "8 Bread Street", "Bakery", null, uuid(11));
  if (!opts.skipJoin) db.exec("INSERT INTO Z_6PLACES VALUES (1,10),(1,11)");
  const hist = db.prepare("INSERT INTO ZHISTORYITEM (Z_PK,Z_ENT,ZCREATETIME,ZMODIFICATIONTIME,ZLATITUDE,ZLONGITUDE,ZCUSTOMNAME,ZLOCATIONDISPLAY,ZQUERY,ZIDENTIFIER,ZMAPITEMSTORAGE) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  hist.run(1, 22, 740000000, 740000000, null, null, null, null, "fake pizza near me", uuid(21), null);
  hist.run(2, 20, 750000000, 750000000, 41.0, 2.0, null, null, null, uuid(22), Uint8Array.from([1, 2, 3]));
  hist.run(3, 16, 745000000, 745000000, null, null, null, "Route to Faketown", null, uuid(23), null);
  db.close();
}

let dir: string;
let dbPath: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "maps-test-"));
  dbPath = join(dir, "MapsSync_0.0.1");
  build(dbPath);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const tool = (name: string): ToolDef => maps.tools.find((t) => t.name === name)!;
async function call(name: string, args: Record<string, unknown> = {}, path = dbPath) {
  const t = tool(name);
  const config = ConfigSchema.parse({});
  const parsed = (await import("zod")).z.object(t.inputSchema).parse(args);
  return t.handler(parsed, { config, appConfig: { dbPath: path }, log: () => {} });
}
const sc = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;

describe("maps: tool surface", () => {
  test("six read-only tools with all four annotations, none writes", () => {
    assert.deepEqual(maps.tools.map((t) => t.name).sort(), ["maps_get_guide", "maps_list_favorites", "maps_list_guides", "maps_list_recents", "maps_search_places", "maps_status"]);
    for (const t of maps.tools) {
      assert.equal(t.write, false, t.name);
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
      assert.equal(t.annotations.readOnlyHint, true, t.name);
    }
  });
});

describe("maps: helpers", () => {
  test("idFromBlob formats 16 bytes as a UUID and falls back otherwise", () => {
    assert.equal(idFromBlob(uuid(1), "x"), UUID1);
    assert.equal(idFromBlob(null, "7"), "7");
    assert.equal(idFromBlob(Uint8Array.from([1, 2]), "7"), "0102");
  });
  test("fold is case and accent insensitive", () => assert.equal(fold("Café DE Test"), "cafe de test"));
});

describe("maps: favorites", () => {
  test("lists visible favorites with names, address, coordinates and ISO dates", async () => {
    const r = sc(await call("maps_list_favorites"));
    assert.equal(r.total, 3);
    assert.equal(r.hasMore, false);
    const tower = r.items.find((f: any) => f.name === "Fake Tower");
    assert.equal(tower.address, "1 Test Avenue, Faketown");
    assert.equal(tower.latitude, 48.8584);
    assert.equal(tower.longitude, 2.2945);
    assert.equal(tower.createdAt, "2023-03-08T20:26:40.000Z");
    assert.equal(tower.id, UUID1);
    const cafe = r.items.find((f: any) => f.customName === "Café de Test");
    assert.equal(cafe.name, "Cafe Placeholder");
  });
  test("a favorite without coordinates or identifier is still returned (null coordinates, row key id)", async () => {
    const r = sc(await call("maps_list_favorites"));
    const p = r.items.find((f: any) => f.name === "No Coords Place");
    assert.equal(p.latitude, null);
    assert.equal(p.longitude, null);
    assert.equal(p.id, "4");
  });
  test("hidden items only with includeHidden; (0,0) coordinates read as unset", async () => {
    const r = sc(await call("maps_list_favorites", { includeHidden: true }));
    assert.equal(r.total, 4);
    const h = r.items.find((f: any) => f.name === "Hidden Spot");
    assert.equal(h.hidden, true);
    assert.equal(h.latitude, null);
  });
  test("pagination", async () => {
    const r = sc(await call("maps_list_favorites", { limit: 2 }));
    assert.equal(r.items.length, 2);
    assert.equal(r.hasMore, true);
    const r2 = sc(await call("maps_list_favorites", { limit: 2, offset: 2 }));
    assert.equal(r2.items.length, 1);
    assert.equal(r2.hasMore, false);
  });
});

describe("maps: guides", () => {
  test("lists guides", async () => {
    const r = sc(await call("maps_list_guides"));
    assert.equal(r.total, 3);
    assert.equal(r.items[0].title, "Weekend Trip");
    assert.equal(r.items[0].placesCount, 2);
    assert.equal(r.items[0].description, "Synthetic description");
  });
  test("get guide by id returns places in position order", async () => {
    const r = sc(await call("maps_get_guide", { id: UUID1 }));
    assert.equal(r.guide.title, "Weekend Trip");
    assert.deepEqual(r.places.items.map((p: any) => p.name), ["First Bakery", "Second Museum"]);
    assert.equal(r.places.items[1].note, "closed Mondays");
    assert.equal(r.places.items[0].latitude, 45.2);
  });
  test("get guide by exact title, accent and case insensitive", async () => {
    const r = sc(await call("maps_get_guide", { id: "weekend TRIP" }));
    assert.equal(r.places.total, 2);
  });
  test("ambiguous title and unknown guide are refused", async () => {
    await assert.rejects(() => call("maps_get_guide", { id: "Empty Guide" }), /Several guides/);
    await assert.rejects(() => call("maps_get_guide", { id: "nope" }), /No guide/);
  });
  test("places pagination", async () => {
    const r = sc(await call("maps_get_guide", { id: UUID1, limit: 1 }));
    assert.equal(r.places.items.length, 1);
    assert.equal(r.places.hasMore, true);
  });
});

describe("maps: recents", () => {
  test("lists recents newest first with kinds derived from entity names", async () => {
    const r = sc(await call("maps_list_recents"));
    assert.equal(r.total, 3);
    assert.deepEqual(r.items.map((i: any) => i.kind), ["place", "directions", "search"]);
    assert.equal(r.items[2].query, "fake pizza near me");
    assert.equal(r.items[1].name, "Route to Faketown");
  });
  test("place items whose details live in the protobuf blob are flagged opaque, not guessed", async () => {
    const r = sc(await call("maps_list_recents", { kind: "place" }));
    assert.equal(r.total, 1);
    assert.equal(r.items[0].detailsOpaque, true);
    assert.equal(r.items[0].name, null);
    assert.equal(r.items[0].latitude, 41);
  });
});

describe("maps: search", () => {
  test("accent-insensitive multi-word search across sources", async () => {
    const r = sc(await call("maps_search_places", { query: "cafe test" }));
    assert.equal(r.total, 1);
    assert.equal(r.items[0].source, "favorite");
    assert.equal(r.items[0].name, "Café de Test");
  });
  test("finds guide places (with guide title) and recent searches", async () => {
    const g = sc(await call("maps_search_places", { query: "museum" }));
    assert.equal(g.items[0].source, "guide");
    assert.equal(g.items[0].guideTitle, "Weekend Trip");
    const note = sc(await call("maps_search_places", { query: "mondays" }));
    assert.equal(note.total, 1);
    const rec = sc(await call("maps_search_places", { query: "pizza", sources: ["recent"] }));
    assert.equal(rec.items[0].source, "recent");
  });
  test("sources filter and no match", async () => {
    assert.equal(sc(await call("maps_search_places", { query: "museum", sources: ["favorite"] })).total, 0);
    assert.equal(sc(await call("maps_search_places", { query: "zzzz" })).total, 0);
  });
});

describe("maps: status and unreadable stores", () => {
  const cfg = (p: string) => ConfigSchema.parse({ apps: { maps: { enabled: true, backend: "native", dbPath: p } } });
  test("status reports counts of a readable store", async () => {
    const s = await maps.status(cfg(dbPath));
    assert.equal(s.available, true);
    assert.match(s.detail, /3 favorites, 3 guides, 3 recents/);
  });
  test("missing database gives an honest unreadable message", async () => {
    const s = await maps.status(cfg(join(dir, "absent")));
    assert.equal(s.available, false);
    assert.match(s.detail, /^Maps data is not readable on this macOS version: /);
  });
  test("a schema without the expected columns is refused, not guessed", () => {
    const p = join(dir, "other");
    const db = new DatabaseSync(p);
    db.exec("CREATE TABLE ZFAVORITEITEM (Z_PK INTEGER PRIMARY KEY, ZSOMETHING TEXT)");
    db.close();
    assert.throws(() => MapsStore.open(p), MapsUnsupportedError);
  });
  test("a non-SQLite file (encrypted or opaque) is reported unreadable", async () => {
    const p = join(dir, "garbage");
    writeFileSync(p, Buffer.alloc(8192, 7));
    const s = await maps.status(cfg(p));
    assert.equal(s.available, false);
    assert.match(s.detail, /Maps data is not readable on this macOS version/);
  });
  test("missing guide join table gives a schema error when reading a guide", async () => {
    const p = join(dir, "nojoin");
    build(p, { skipJoin: true });
    await assert.rejects(() => call("maps_get_guide", { id: UUID1 }, p), /join table/);
    // favorites still work on the same store
    assert.equal(sc(await call("maps_list_favorites", {}, p)).total, 3);
  });
});
