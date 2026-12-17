// Photos SQLite complement (library-db.ts): every method against a SYNTHETIC library built here (node:sqlite, written under the OS temp
// directory) with the real table/column names of Photos.sqlite and search/psi.sqlite. No real library is read or copied.
import { test, describe, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../src/native/lib/errors.js";
import { openPhotosLibraryDb, psiHalvesToUuid, toLocalIdentifier, toUuid, uuidToPsiHalves, type PhotosLibraryDbHandle } from "../../src/native/modules/photos/library-db.js";
import { boundingBox, decodeReverseLocation, haversineKm } from "../../src/native/modules/photos/library-db-geo.js";

// ---- tiny bplist00 writer + NSKeyedArchiver builder (to fake ZREVERSELOCATIONDATA) -------------------------------------

class Uid { constructor(readonly n: number) {} }
type P = string | number | boolean | Uid | P[] | { [k: string]: P };

function bplist(root: P): Buffer {
  const objs: P[] = [];
  const index = (v: P): number => {
    const i = objs.length;
    objs.push(v);
    return i;
  };
  const refs = new Map<number, number[]>();
  const walk = (v: P): number => {
    const i = index(v);
    if (Array.isArray(v)) refs.set(i, v.map(walk));
    else if (typeof v === "object" && !(v instanceof Uid)) {
      const keys = Object.keys(v);
      const ks = keys.map((k) => walk(k));
      const vs = keys.map((k) => walk((v as { [k: string]: P })[k]!));
      refs.set(i, [...ks, ...vs]);
    }
    return i;
  };
  walk(root);
  const refSize = objs.length < 256 ? 1 : 2;
  const refBuf = (n: number) => { const b = Buffer.alloc(refSize); if (refSize === 1) b.writeUInt8(n); else b.writeUInt16BE(n); return b; };
  const head = (type: number, len: number): Buffer => {
    if (len < 15) return Buffer.from([(type << 4) | len]);
    const b = Buffer.alloc(4);
    b.writeUInt16BE(len, 2);
    return Buffer.concat([Buffer.from([(type << 4) | 0xf, 0x11]), b.subarray(2)]); // 0x11 = 2-byte integer follows
  };
  const chunks: Buffer[] = [Buffer.from("bplist00", "latin1")];
  const offsets: number[] = [];
  let pos = 8;
  objs.forEach((v, i) => {
    let b: Buffer;
    if (typeof v === "boolean") b = Buffer.from([v ? 0x09 : 0x08]);
    else if (typeof v === "number") {
      if (Number.isInteger(v)) { const x = Buffer.alloc(8); x.writeBigInt64BE(BigInt(v)); b = Buffer.concat([Buffer.from([0x13]), x]); }
      else { const x = Buffer.alloc(8); x.writeDoubleBE(v); b = Buffer.concat([Buffer.from([0x23]), x]); }
    } else if (typeof v === "string") {
      if (/^[\x00-\x7f]*$/.test(v)) b = Buffer.concat([head(5, v.length), Buffer.from(v, "latin1")]);
      else { const u = Buffer.from(v, "utf16le").swap16(); b = Buffer.concat([head(6, v.length), u]); }
    } else if (v instanceof Uid) b = Buffer.from([0x80, v.n]);
    else if (Array.isArray(v)) b = Buffer.concat([head(0xa, v.length), ...refs.get(i)!.map(refBuf)]);
    else b = Buffer.concat([head(0xd, Object.keys(v).length), ...refs.get(i)!.map(refBuf)]);
    offsets.push(pos);
    chunks.push(b);
    pos += b.length;
  });
  const offsetSize = 4;
  const table = Buffer.alloc(offsets.length * offsetSize);
  offsets.forEach((o, i) => table.writeUInt32BE(o, i * offsetSize));
  const trailer = Buffer.alloc(32);
  trailer.writeUInt8(offsetSize, 6);
  trailer.writeUInt8(refSize, 7);
  trailer.writeBigUInt64BE(BigInt(objs.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return Buffer.concat([...chunks, table, trailer]);
}

/** NSKeyedArchiver archive of a PLRevGeoLocationInfo with the fields the decoder reads. */
function revGeoBlob(a: { subLocality?: string; city: string; state?: string; country: string; places?: string[] }): Buffer {
  const objects: P[] = ["$null"];
  const add = (v: P): Uid => { objects.push(v); return new Uid(objects.length - 1); };
  const cls = (name: string): Uid => add({ $classname: name, $classes: [name, "NSObject"] });
  const arrayOf = (items: P[]): Uid => add({ $class: cls("NSMutableArray"), "NS.objects": items });
  const info = (name: string): Uid => add({ $class: cls("PLRevGeoMapItemAdditionalPlaceInfo"), name: add(name), placeType: 1, area: 0.5, dominantOrderType: 0 });
  const postal = add({
    $class: cls("CNPostalAddress"),
    _city: add(a.city), _country: add(a.country), _state: add(a.state ?? ""), _subLocality: add(a.subLocality ?? ""),
    _subAdministrativeArea: add(""), _street: add(""), _postalCode: add(""), _ISOCountryCode: add("XX"), _formattedAddress: add(""),
  });
  const sorted = arrayOf((a.places ?? []).map(info));
  const mapItem = add({ $class: cls("PLRevGeoMapItem"), sortedPlaceInfos: sorted, finalPlaceInfos: arrayOf([]), backupPlaceInfos: arrayOf([]) });
  const root = add({ $class: cls("PLRevGeoLocationInfo"), postalAddress: postal, mapItem, version: 5, isHome: false, countryCode: add("XX") });
  return bplist({ $archiver: "NSKeyedArchiver", $version: 100000, $objects: objects as P[], $top: { root } });
}

// ---- synthetic library ------------------------------------------------------------------------------------------------

const apple = (iso: string): number => Date.parse(iso) / 1000 - 978307200;
const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const L = (n: number): string => `${U(n)}/L0/001`;

interface Asset { n: number; kind?: 0 | 1; date: string; fav?: 0 | 1; hidden?: 0 | 1; trashed?: 0 | 1; file: string; lat?: number; lon?: number; title?: string; caption?: string; origName?: string; hash?: string; dupMeta?: number; revloc?: Buffer }

const ASSETS: Asset[] = [
  { n: 1, date: "2024-03-10T10:00:00Z", fav: 1, file: "IMG_0001.HEIC", lat: 48.8566, lon: 2.3522, title: "Sunset walk", caption: "Evening stroll by the river", hash: "H-A", revloc: revGeoBlob({ subLocality: "Le Marais", city: "Paris", state: "Ile-de-France", country: "France", places: ["Place des Vosges"] }) },
  { n: 2, date: "2024-03-11T09:00:00Z", file: "IMG_0002.HEIC", lat: 48.8606, lon: 2.3, caption: "100% sure it was here", hash: "H-DUP" },
  { n: 3, kind: 1, date: "2023-07-01T12:00:00Z", file: "MOV_0003.MOV", lat: 40.7128, lon: -74.006, hash: "H-C" },
  { n: 4, date: "2022-01-05T08:00:00Z", file: "scan_invoice.png", origName: "Receipt-Scan.png", hash: "H-D" },
  { n: 5, hidden: 1, date: "2024-03-12T10:00:00Z", file: "IMG_0005.HEIC", lat: 48.8566, lon: 2.3522, caption: "Hidden gem", hash: "H-E" },
  { n: 6, trashed: 1, date: "2024-03-13T10:00:00Z", file: "IMG_0006.HEIC", lat: 48.8566, lon: 2.3522, hash: "H-F" },
  { n: 7, date: "2021-05-05T05:00:00Z", file: "IMG_0007.HEIC", lat: 35.0, lon: 179.9, hash: "H-G" },
  { n: 8, date: "2021-05-06T05:00:00Z", file: "IMG_0008.HEIC", lat: 35.0, lon: -179.9, hash: "H-H" },
  { n: 9, date: "2020-02-02T02:00:00Z", file: "IMG_0009.HEIC", caption: "100 percent coverage", hash: "H-DUP" },
  { n: 10, date: "2019-09-09T09:00:00Z", file: "IMG_0010.HEIC", hash: "H-J", dupMeta: 1 },
  { n: 11, date: "2019-09-09T09:00:10Z", file: "IMG_0011.HEIC", hash: "H-K", dupMeta: 1 },
  { n: 12, trashed: 1, date: "2019-09-09T09:00:20Z", file: "IMG_0012.HEIC", hash: "H-L", dupMeta: 1 }, // trashed member of a flagged group
];

function createPhotosDb(path: string, opts: { entity?: { keywords: string; attr: string; kw: string; mem: string; memAsset: string; memCol: string }; skip?: string[]; withDuplicateColumns?: boolean } = {}): void {
  const skip = new Set(opts.skip ?? []);
  const ent = opts.entity ?? { keywords: "Z_1KEYWORDS", attr: "Z_1ASSETATTRIBUTES", kw: "Z_52KEYWORDS", mem: "Z_3MEMORIESBEING", memAsset: "Z_3", memCol: "Z_56" };
  const db = new DatabaseSync(path);
  const dupCols = opts.withDuplicateColumns === false ? "" : ", ZDUPLICATEMETADATAMATCHINGALBUM INTEGER, ZDUPLICATEPERCEPTUALMATCHINGALBUM INTEGER";
  db.exec(`
    CREATE TABLE ZASSET (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZKIND INTEGER, ZFAVORITE INTEGER, ZHIDDEN INTEGER, ZTRASHEDSTATE INTEGER, ZADDITIONALATTRIBUTES INTEGER,
      ZDATECREATED TIMESTAMP, ZLATITUDE FLOAT, ZLONGITUDE FLOAT, ZFILENAME VARCHAR, ZUUID VARCHAR${dupCols});
    CREATE INDEX Z_Asset_byUuidIndex ON ZASSET (ZUUID COLLATE BINARY ASC);
    CREATE TABLE ZADDITIONALASSETATTRIBUTES (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZASSET INTEGER, ZASSETDESCRIPTION INTEGER, ZTITLE VARCHAR, ZORIGINALFILENAME VARCHAR, ZORIGINALSTABLEHASH VARCHAR, ZREVERSELOCATIONDATA BLOB);
    CREATE INDEX ZADDITIONALASSETATTRIBUTES_ZASSET_INDEX ON ZADDITIONALASSETATTRIBUTES (ZASSET);
    CREATE INDEX Z_AdditionalAssetAttributes_byMasterFingerPrintIndex ON ZADDITIONALASSETATTRIBUTES (ZORIGINALSTABLEHASH COLLATE BINARY ASC);
    CREATE TABLE ZASSETDESCRIPTION (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZASSETATTRIBUTES INTEGER, ZLONGDESCRIPTION VARCHAR);
    CREATE TABLE ZGENERICALBUM (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZKIND INTEGER, ZTRASHEDSTATE INTEGER, ZTITLE VARCHAR, ZDUPLICATETYPE INTEGER);
  `);
  if (!skip.has("keywords")) db.exec(`
    CREATE TABLE ZKEYWORD (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZSHORTCUT VARCHAR, ZTITLE VARCHAR, ZUUID VARCHAR);
    CREATE TABLE ${ent.keywords} (${ent.attr} INTEGER, ${ent.kw} INTEGER, PRIMARY KEY (${ent.attr}, ${ent.kw})) WITHOUT ROWID;
    CREATE INDEX ${ent.keywords}_${ent.kw}_INDEX ON ${ent.keywords} (${ent.kw}, ${ent.attr});`);
  if (!skip.has("people")) db.exec(`
    CREATE TABLE ZPERSON (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZDETECTIONTYPE INTEGER, ZFACECOUNT INTEGER, ZMERGETARGETPERSON INTEGER, ZDISPLAYNAME VARCHAR, ZFULLNAME VARCHAR, ZPERSONUUID VARCHAR);
    CREATE TABLE ZDETECTEDFACE (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZHIDDEN INTEGER, ZISINTRASH INTEGER, ZASSETFORFACE INTEGER, ZPERSONFORFACE INTEGER);
    CREATE INDEX ZDETECTEDFACE_ZASSETFORFACE_INDEX ON ZDETECTEDFACE (ZASSETFORFACE);
    CREATE INDEX Z_DetectedFace_byPersonAssetIndex ON ZDETECTEDFACE (ZPERSONFORFACE, ZASSETFORFACE);`);
  if (!skip.has("memories")) db.exec(`
    CREATE TABLE ZMEMORY (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZPENDINGSTATE INTEGER, ZREJECTED INTEGER, ZENDDATE TIMESTAMP, ZSTARTDATE TIMESTAMP, ZSUBTITLE VARCHAR, ZTITLE VARCHAR, ZUUID VARCHAR);
    CREATE TABLE ${ent.mem}CURATEDASSETS (${ent.memAsset}CURATEDASSETS INTEGER, ${ent.memCol}MEMORIESBEINGCURATEDASSETS INTEGER, PRIMARY KEY (${ent.memAsset}CURATEDASSETS, ${ent.memCol}MEMORIESBEINGCURATEDASSETS)) WITHOUT ROWID;
    CREATE TABLE ${ent.mem}EXTENDEDCURATEDASSETS (${ent.memAsset}EXTENDEDCURATEDASSETS INTEGER, ${ent.memCol}MEMORIESBEINGEXTENDEDCURATEDASSETS INTEGER, PRIMARY KEY (${ent.memAsset}EXTENDEDCURATEDASSETS, ${ent.memCol}MEMORIESBEINGEXTENDEDCURATEDASSETS)) WITHOUT ROWID;
    CREATE TABLE ${ent.mem}REPRESENTATIVEASSETS (${ent.memAsset}REPRESENTATIVEASSETS INTEGER, ${ent.memCol}MEMORIESBEINGREPRESENTATIVEASSETS INTEGER);`);

  const insAsset = db.prepare(`INSERT INTO ZASSET (Z_PK, Z_ENT, ZKIND, ZFAVORITE, ZHIDDEN, ZTRASHEDSTATE, ZADDITIONALATTRIBUTES, ZDATECREATED, ZLATITUDE, ZLONGITUDE, ZFILENAME, ZUUID${opts.withDuplicateColumns === false ? "" : ", ZDUPLICATEMETADATAMATCHINGALBUM"}) VALUES (?,3,?,?,?,?,?,?,?,?,?,?${opts.withDuplicateColumns === false ? "" : ",?"})`);
  const insAddl = db.prepare("INSERT INTO ZADDITIONALASSETATTRIBUTES (Z_PK, Z_ENT, ZASSET, ZASSETDESCRIPTION, ZTITLE, ZORIGINALFILENAME, ZORIGINALSTABLEHASH, ZREVERSELOCATIONDATA) VALUES (?,1,?,?,?,?,?,?)");
  const insDesc = db.prepare("INSERT INTO ZASSETDESCRIPTION (Z_PK, Z_ENT, ZASSETATTRIBUTES, ZLONGDESCRIPTION) VALUES (?,6,?,?)");
  for (const a of ASSETS) {
    const base = [a.n, a.kind ?? 0, a.fav ?? 0, a.hidden ?? 0, a.trashed ?? 0, a.n, apple(a.date), a.lat ?? -180, a.lon ?? -180, a.file, U(a.n)] as (string | number | null)[];
    insAsset.run(...(opts.withDuplicateColumns === false ? base : [...base, a.dupMeta ?? null]));
    insDesc.run(a.n, a.n, a.caption ?? null);
    if (!a.caption) db.exec(`DELETE FROM ZASSETDESCRIPTION WHERE Z_PK = ${a.n}`);
    insAddl.run(a.n, a.n, a.caption ? a.n : null, a.title ?? null, a.origName ?? a.file, a.hash ?? null, a.revloc ?? null);
  }
  db.exec("INSERT INTO ZGENERICALBUM (Z_PK, Z_ENT, ZKIND, ZTRASHEDSTATE, ZTITLE, ZDUPLICATETYPE) VALUES (1,32,1510,0,NULL,1), (2,32,2,0,'Album A',NULL), (3,32,2,0,'Album B',NULL), (4,32,2,1,'Trashed album',NULL), (5,32,4000,0,'Folder',NULL), (6,32,1506,0,NULL,NULL)");

  if (!skip.has("keywords")) {
    db.exec("INSERT INTO ZKEYWORD (Z_PK, Z_ENT, ZTITLE, ZUUID) VALUES (1,52,'holiday','K1'), (2,52,'family','K2'), (3,52,'50%_off','K3')");
    // attributes 1 and 2 have "holiday"; 2 also "family"; 6 (trashed) "holiday"; 9 "50%_off"
    for (const [attr, kw] of [[1, 1], [2, 1], [2, 2], [6, 1], [9, 3]]) db.exec(`INSERT INTO ${ent.keywords} (${ent.attr}, ${ent.kw}) VALUES (${attr}, ${kw})`);
  }
  if (!skip.has("people")) {
    db.exec(`INSERT INTO ZPERSON (Z_PK, Z_ENT, ZDETECTIONTYPE, ZFACECOUNT, ZMERGETARGETPERSON, ZDISPLAYNAME, ZFULLNAME, ZPERSONUUID) VALUES
      (1,59,1,0,NULL,'Alice','Alice Martin','P-ALICE'),
      (2,59,1,0,NULL,'Bob','Bob Stone','P-BOB'),
      (3,59,1,0,2,'Bobby','Bobby Stone','P-BOBBY'),
      (4,59,1,0,NULL,NULL,NULL,'P-UNNAMED'),
      (5,59,3,0,NULL,'Rex','','P-REX'),
      (6,59,1,0,NULL,'','','P-EMPTY')`);
    const faces: [number, number, number][] = [[1, 1, 0], [1, 2, 0], [2, 1, 0], [3, 3, 0], [5, 1, 0], [6, 1, 0], [2, 4, 0], [4, 1, 1], [12, 1, 0]];
    faces.forEach(([asset, person, trash], i) => db.exec(`INSERT INTO ZDETECTEDFACE (Z_PK, Z_ENT, ZHIDDEN, ZISINTRASH, ZASSETFORFACE, ZPERSONFORFACE) VALUES (${i + 1},23,0,${trash},${asset},${person})`));
  }
  if (!skip.has("memories")) {
    db.exec(`INSERT INTO ZMEMORY (Z_PK, Z_ENT, ZPENDINGSTATE, ZREJECTED, ZSTARTDATE, ZENDDATE, ZSUBTITLE, ZTITLE, ZUUID) VALUES
      (1,56,0,0,${apple("2024-03-01T00:00:00Z")},${apple("2024-03-31T00:00:00Z")},'March','Trip to the coast','MEM-1'),
      (2,56,0,0,${apple("2025-01-01T00:00:00Z")},${apple("2025-01-05T00:00:00Z")},NULL,'New Year','MEM-2'),
      (3,56,0,1,${apple("2020-01-01T00:00:00Z")},${apple("2020-01-02T00:00:00Z")},NULL,'Rejected','MEM-3'),
      (4,56,2,0,${apple("2020-02-01T00:00:00Z")},${apple("2020-02-02T00:00:00Z")},NULL,'Pending','MEM-4')`);
    const cur = `${ent.mem}CURATEDASSETS`;
    const ext = `${ent.mem}EXTENDEDCURATEDASSETS`;
    for (const a of [1, 2]) db.exec(`INSERT INTO ${cur} VALUES (${a}, 1)`);
    for (const a of [1, 2, 3, 5, 6]) db.exec(`INSERT INTO ${ext} VALUES (${a}, 1)`); // 5 hidden, 6 trashed
    db.exec(`INSERT INTO ${ext} VALUES (4, 2)`);
  }
  db.close();
}

function createPsi(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE groups (category INT2, owning_groupid INT, content_string TEXT, normalized_string TEXT, lookup_identifier TEXT, score REAL, token_ranges_0 INT8, token_ranges_1 INT8);
    CREATE TABLE ga (groupid INT, assetid INT, PRIMARY KEY (groupid, assetid)) WITHOUT ROWID;
    CREATE INDEX ga_groupid ON ga (groupid);
    CREATE TABLE assets (uuid_0 INT, uuid_1 INT, creationDate INT);
    CREATE INDEX asset_pk ON assets (uuid_0, uuid_1);
  `);
  const insAsset = db.prepare("INSERT INTO assets (rowid, uuid_0, uuid_1, creationDate) VALUES (?,?,?,0)");
  for (const a of ASSETS) {
    const [h0, h1] = uuidToPsiHalves(U(a.n));
    insAsset.run(100 + a.n, h0, h1);
  }
  let gid = 0;
  const group = (category: number, content: string, assets: number[]): void => {
    gid += 1;
    db.prepare("INSERT INTO groups (rowid, category, content_string, normalized_string, lookup_identifier) VALUES (?,?,?,?,'')").run(gid, category, content, content.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase());
    for (const a of assets) db.prepare("INSERT INTO ga (groupid, assetid) VALUES (?,?)").run(gid, 100 + a);
  };
  group(5, "Paris", [1, 2, 5, 6]);
  group(12, "France", [1, 2, 5, 6]);
  group(10, "Le Marais, Paris", [1]);
  group(5, "New York", [3]);
  group(7, "Île-de-France", [1, 2]);
  group(1500, "Beach", [1]);
  group(1500, "Dog", [2, 5]);
  group(1500, "Sky", [1, 2, 3]);
  group(1203, "Invoice", [4]);
  group(1203, "Total", [4, 1]);
  group(1203, "e-mail", [4]);
  group(1203, "Paris", [3]); // OCR word, not a place
  group(1200, "holiday", [1, 2]); // psi keyword category: never read (Photos.sqlite is authoritative)
  db.close();
}

// ---- fixtures -------------------------------------------------------------------------------------------------------------

let dir = "";
let lib: PhotosLibraryDbHandle;
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
let photosHashBefore = "";
let psiHashBefore = "";

before(() => {
  dir = mkdtempSync(join(tmpdir(), "photos-librarydb-test-"));
  createPhotosDb(join(dir, "Photos.sqlite"));
  mkdirSyncSafe(join(dir, "search"));
  createPsi(join(dir, "search", "psi.sqlite"));
  photosHashBefore = sha(join(dir, "Photos.sqlite"));
  psiHashBefore = sha(join(dir, "search", "psi.sqlite"));
  lib = openPhotosLibraryDb({ dbPath: join(dir, "Photos.sqlite") });
});
after(() => {
  lib?.close();
  rmSync(dir, { recursive: true, force: true });
});
const mkdirSyncSafe = (p: string): void => { mkdirSync(p, { recursive: true }); };

/** A fresh synthetic library (own directory) for the schema-variant tests. */
function variant(name: string, build: (photos: string, psi: string) => void): { path: string; lib: PhotosLibraryDbHandle } {
  const d = join(dir, name);
  mkdirSyncSafe(join(d, "search"));
  build(join(d, "Photos.sqlite"), join(d, "search", "psi.sqlite"));
  return { path: join(d, "Photos.sqlite"), lib: openPhotosLibraryDb({ dbPath: join(d, "Photos.sqlite") }) };
}

const throwsInvalid = (fn: () => unknown, re: RegExp) => assert.throws(fn, (e: unknown) => e instanceof InvalidInputError && re.test(e.message));

// ---- tests ------------------------------------------------------------------------------------------------------------------

describe("identifiers", () => {
  test("localIdentifier <-> ZUUID", () => {
    assert.equal(toLocalIdentifier("ABCDEF01-2345-4678-89AB-CDEF01234567"), "ABCDEF01-2345-4678-89AB-CDEF01234567/L0/001");
    assert.equal(toUuid("abcdef01-2345-4678-89ab-cdef01234567/L0/001"), "ABCDEF01-2345-4678-89AB-CDEF01234567");
    assert.equal(toUuid("ABCDEF01-2345-4678-89AB-CDEF01234567"), "ABCDEF01-2345-4678-89AB-CDEF01234567");
    assert.throws(() => toUuid("not-an-id"), InvalidInputError);
    assert.throws(() => toUuid("../../etc/passwd/L0/001"), InvalidInputError);
  });
  test("psi.sqlite stores a uuid as two little-endian int64 halves", () => {
    const uuid = "01234567-89AB-4DEF-8123-456789ABCDEF";
    const [a, b] = uuidToPsiHalves(uuid);
    assert.equal(a, BigInt.asIntN(64, 0xef4dab8967452301n));
    assert.equal(b, BigInt.asIntN(64, 0xefcdab8967452381n));
    assert.equal(psiHalvesToUuid(a, b), uuid);
  });
});

describe("geometry + archive decoding", () => {
  test("bounding box contains the circle, wraps the antimeridian, covers the poles", () => {
    const b = boundingBox(35, 179.9, 50);
    assert.equal(b.lonRanges.length, 2);
    assert.ok(b.lonRanges.some(([lo, hi]) => lo <= 179.9 && hi >= 179.9));
    assert.ok(b.lonRanges.some(([lo, hi]) => lo <= -179.9 && hi >= -179.9));
    assert.deepEqual(boundingBox(89.9, 10, 100).lonRanges, [[-180, 180]]);
    const small = boundingBox(10, 10, 1);
    assert.ok(small.latMin < 10 && small.latMax > 10 && small.lonRanges.length === 1);
    assert.ok(Math.abs(haversineKm(0, 0, 0, 1) - 111.19) < 0.2);
  });
  test("reverse-location archive: names most specific first; garbage returns []", () => {
    const names = decodeReverseLocation(revGeoBlob({ subLocality: "Le Marais", city: "Paris", state: "Ile-de-France", country: "France", places: ["Place des Vosges", "Paris"] }));
    assert.deepEqual(names, ["Le Marais", "Paris", "Ile-de-France", "France", "Place des Vosges"]);
    assert.deepEqual(decodeReverseLocation(Buffer.from("not a plist at all, definitely not")), []);
    assert.deepEqual(decodeReverseLocation(null), []);
    assert.deepEqual(decodeReverseLocation(bplist({ $archiver: "NSKeyedArchiver", $objects: ["$null"], $top: { root: new Uid(0) } })), []);
  });
});

describe("available() and stats()", () => {
  test("available: path, flags", () => {
    const a = lib.available();
    assert.equal(a.ok, true);
    assert.equal(a.path, join(dir, "Photos.sqlite"));
    assert.deepEqual(a.schema, { hasPeople: true, hasKeywords: true, hasCaptions: true, hasPlaces: true, hasMemories: true, hasSearchIndex: true, hasDuplicates: true });
  });
  test("stats: live assets only, hidden/trashed counted apart, Core Data dates as ISO UTC", () => {
    const s = lib.stats();
    // 12 assets: #5 hidden, #6 and #12 trashed -> 9 live (8 photos + 1 video)
    assert.deepEqual({ ...s }, { assets: 9, photos: 8, videos: 1, favorites: 1, hidden: 1, trashed: 2, people: 3, albums: 2, memories: 2, earliest: "2019-09-09T09:00:00.000Z", latest: "2024-03-11T09:00:00.000Z" });
  });
});

describe("people()", () => {
  test("named only, merged person folded into its target, live assets counted", () => {
    const p = lib.people({ limit: 50, offset: 0 });
    assert.deepEqual(p.map((x) => [x.name, x.assetCount, x.faceCount, x.id, x.kind]), [
      ["Alice Martin", 2, 2, "P-ALICE", "person"],
      ["Bob Stone", 2, 2, "P-BOB", "person"], // asset 1 + asset 3 (through the merged Bobby)
      ["Rex", 0, 0, "P-REX", "detection_type_3"],
    ]);
  });
  test("name filter, minAssets, paging", () => {
    assert.deepEqual(lib.people({ name: "ali", limit: 10, offset: 0 }).map((x) => x.name), ["Alice Martin"]);
    assert.deepEqual(lib.people({ name: "zzz", limit: 10, offset: 0 }), []);
    assert.deepEqual(lib.people({ limit: 10, offset: 0, minAssets: 1 }).map((x) => x.name), ["Alice Martin", "Bob Stone"]);
    assert.deepEqual(lib.people({ limit: 1, offset: 1 }).map((x) => x.name), ["Bob Stone"]);
    assert.deepEqual(lib.people({ name: "%", limit: 10, offset: 0 }), []); // LIKE wildcards are escaped
  });
  test("bad paging is rejected", () => {
    assert.throws(() => lib.people({ limit: 0, offset: 0 }), InvalidInputError);
    assert.throws(() => lib.people({ limit: 5, offset: -1 }), InvalidInputError);
  });
});

describe("assetsOfPeople()", () => {
  test("any / all by name, newest first, hidden and trashed excluded", () => {
    assert.deepEqual(lib.assetsOfPeople({ names: ["Alice"], match: "any", limit: 10 }), [L(2), L(1)]);
    assert.deepEqual(lib.assetsOfPeople({ names: ["alice martin", "bob stone"], match: "any", limit: 10 }), [L(2), L(1), L(3)]);
    assert.deepEqual(lib.assetsOfPeople({ names: ["Alice", "Bob"], match: "all", limit: 10 }), [L(1)]);
    assert.deepEqual(lib.assetsOfPeople({ names: ["Alice"], match: "any", limit: 1 }), [L(2)]);
  });
  test("by personId, merged persons resolve to their target, unknown people", () => {
    assert.deepEqual(lib.assetsOfPeople({ personIds: ["P-BOBBY"], match: "any", limit: 10 }), [L(1), L(3)]);
    assert.deepEqual(lib.assetsOfPeople({ personIds: ["P-ALICE", "P-BOB"], match: "all", limit: 10 }), [L(1)]);
    assert.deepEqual(lib.assetsOfPeople({ names: ["Nobody Here"], match: "any", limit: 10 }), []);
    assert.deepEqual(lib.assetsOfPeople({ names: ["Alice", "Nobody Here"], match: "all", limit: 10 }), []);
    assert.deepEqual(lib.assetsOfPeople({ names: ["Alice", "Nobody Here"], match: "any", limit: 10 }), [L(2), L(1)]);
  });
  test("dates and includeHidden", () => {
    assert.deepEqual(lib.assetsOfPeople({ names: ["Alice"], match: "any", from: "2024-03-11T00:00:00Z", limit: 10 }), [L(2)]);
    assert.deepEqual(lib.assetsOfPeople({ names: ["Alice"], match: "any", to: "2024-03-10", limit: 10 }), [L(1)]); // bare date = through that day
    assert.deepEqual(lib.assetsOfPeople({ names: ["Alice"], match: "any", limit: 10, includeHidden: true }), [L(5), L(2), L(1)]);
    assert.throws(() => lib.assetsOfPeople({ match: "any", limit: 10 }), InvalidInputError);
    assert.throws(() => lib.assetsOfPeople({ names: ["Alice"], match: "any", from: "garbage", limit: 10 }), InvalidInputError);
  });
});

describe("searchText()", () => {
  test("keyword (Photos.sqlite join table), trashed excluded", () => {
    assert.deepEqual(lib.searchText({ query: "holiday", fields: ["keyword"], limit: 10 }), [{ id: L(2), matched: ["keyword"] }, { id: L(1), matched: ["keyword"] }]);
    assert.deepEqual(lib.searchText({ query: "FAMILY", fields: ["keyword"], limit: 10 }).map((r) => r.id), [L(2)]);
  });
  test("caption, title, filename (current and original)", () => {
    assert.deepEqual(lib.searchText({ query: "river", fields: ["caption"], limit: 10 }), [{ id: L(1), matched: ["caption"] }]);
    assert.deepEqual(lib.searchText({ query: "sunset", fields: ["title"], limit: 10 }), [{ id: L(1), matched: ["title"] }]);
    assert.deepEqual(lib.searchText({ query: "invoice", fields: ["filename"], limit: 10 }), [{ id: L(4), matched: ["filename"] }]);
    assert.deepEqual(lib.searchText({ query: "receipt-scan", fields: ["filename"], limit: 10 }), [{ id: L(4), matched: ["filename"] }]);
  });
  test("LIKE wildcards in the query are literal", () => {
    assert.deepEqual(lib.searchText({ query: "100%", fields: ["caption"], limit: 10 }).map((r) => r.id), [L(2)]);
    assert.deepEqual(lib.searchText({ query: "%", fields: ["caption"], limit: 10 }).map((r) => r.id), [L(2)]);
    assert.deepEqual(lib.searchText({ query: "_", fields: ["caption"], limit: 10 }), []);
    assert.deepEqual(lib.searchText({ query: "50%_off", fields: ["keyword"], limit: 10 }).length, 1);
  });
  test("place, scene and OCR come from the search index", () => {
    assert.deepEqual(lib.searchText({ query: "paris", fields: ["place"], limit: 10 }).map((r) => r.id), [L(2), L(1)]);
    assert.deepEqual(lib.searchText({ query: "marais", fields: ["place"], limit: 10 }).map((r) => r.id), [L(1)]); // word start inside a place string
    assert.deepEqual(lib.searchText({ query: "ile de", fields: ["place"], limit: 10 }), []); // not a substring search
    assert.deepEqual(lib.searchText({ query: "ile-de", fields: ["place"], limit: 10 }).map((r) => r.id), [L(2), L(1)]); // accents folded
    assert.deepEqual(lib.searchText({ query: "dog", fields: ["scene"], limit: 10 }).map((r) => r.id), [L(2)]); // 5 is hidden
    assert.deepEqual(lib.searchText({ query: "invoice", fields: ["ocr"], limit: 10 }), [{ id: L(4), matched: ["ocr"] }]);
    assert.deepEqual(lib.searchText({ query: "total invoice", fields: ["ocr"], limit: 10 }).map((r) => r.id), [L(4)]); // every word must be on the asset
    assert.deepEqual(lib.searchText({ query: "inv", fields: ["ocr"], limit: 10 }).map((r) => r.id), [L(4)]); // prefix
    assert.deepEqual(lib.searchText({ query: "e-mail", fields: ["ocr"], limit: 10 }).map((r) => r.id), [L(4)]); // punctuation kept in the word
    assert.deepEqual(lib.searchText({ query: "paris", fields: ["ocr"], limit: 10 }).map((r) => r.id), [L(3)]); // not confused with the place
  });
  test("several fields: matched lists every touched field; dates; includeHidden", () => {
    const r = lib.searchText({ query: "paris", fields: ["place", "ocr", "caption"], limit: 10 });
    assert.deepEqual(r, [{ id: L(2), matched: ["place"] }, { id: L(1), matched: ["place"] }, { id: L(3), matched: ["ocr"] }]);
    const both = lib.searchText({ query: "sunset", fields: ["title", "filename", "caption"], limit: 10 });
    assert.deepEqual(both, [{ id: L(1), matched: ["title"] }]);
    assert.deepEqual(lib.searchText({ query: "paris", fields: ["place"], from: "2024-03-11T00:00:00Z", limit: 10 }).map((r2) => r2.id), [L(2)]);
    assert.deepEqual(lib.searchText({ query: "hidden", fields: ["caption"], limit: 10 }), []);
    assert.deepEqual(lib.searchText({ query: "hidden", fields: ["caption"], limit: 10, includeHidden: true }).map((r2) => r2.id), [L(5)]);
    assert.deepEqual(lib.searchText({ query: "paris", fields: ["place"], limit: 1 }).length, 1);
  });
  test("validation", () => {
    assert.throws(() => lib.searchText({ query: "  ", fields: ["title"], limit: 5 }), InvalidInputError);
    assert.throws(() => lib.searchText({ query: "x", fields: [], limit: 5 }), InvalidInputError);
    assert.throws(() => lib.searchText({ query: "x", fields: ["bogus" as never], limit: 5 }), InvalidInputError);
    assert.throws(() => lib.searchText({ query: "a", fields: ["ocr"], limit: 5 }), InvalidInputError); // one-letter OCR query
  });
});

describe("places", () => {
  test("assetsNearPlaceName: stored place names, no network, newest first, live only", () => {
    assert.deepEqual(lib.assetsNearPlaceName({ name: "Paris", limit: 10 }), [L(2), L(1)]);
    assert.deepEqual(lib.assetsNearPlaceName({ name: "france", limit: 10 }), [L(2), L(1)]);
    assert.deepEqual(lib.assetsNearPlaceName({ name: "new york", limit: 10 }), [L(3)]);
    assert.deepEqual(lib.assetsNearPlaceName({ name: "paris", limit: 10, includeHidden: true }), [L(5), L(2), L(1)]);
    assert.deepEqual(lib.assetsNearPlaceName({ name: "atlantis", limit: 10 }), []);
  });
  test("assetsInRadius: exact distance after the bounding box, sentinel coordinates excluded", () => {
    assert.deepEqual(lib.assetsInRadius({ latitude: 48.8566, longitude: 2.3522, radiusKm: 1, limit: 10 }), [L(1)]);
    assert.deepEqual(lib.assetsInRadius({ latitude: 48.8566, longitude: 2.3522, radiusKm: 5, limit: 10 }), [L(2), L(1)]); // #2 is ~3.9 km away
    assert.deepEqual(lib.assetsInRadius({ latitude: 48.8566, longitude: 2.3522, radiusKm: 5, limit: 1 }), [L(2)]);
    assert.deepEqual(lib.assetsInRadius({ latitude: 48.8566, longitude: 2.3522, radiusKm: 5, from: "2024-03-11T00:00:00Z", limit: 10 }), [L(2)]);
    assert.deepEqual(lib.assetsInRadius({ latitude: 48.8566, longitude: 2.3522, radiusKm: 1, limit: 10, includeHidden: true }), [L(5), L(1)]);
    assert.deepEqual(lib.assetsInRadius({ latitude: 40.7128, longitude: -74.006, radiusKm: 10, limit: 10 }), [L(3)]);
  });
  test("assetsInRadius across the antimeridian and with a huge radius", () => {
    assert.deepEqual(lib.assetsInRadius({ latitude: 35, longitude: 179.95, radiusKm: 30, limit: 10 }), [L(8), L(7)]);
    assert.deepEqual(lib.assetsInRadius({ latitude: 35, longitude: 179.95, radiusKm: 5, limit: 10 }), [L(7)]);
    const all = lib.assetsInRadius({ latitude: 0, longitude: 0, radiusKm: 20015, limit: 100 });
    assert.equal(all.length, 5); // live assets with a location; the "-180" sentinel never matches
  });
  test("assetsInRadius validation", () => {
    for (const bad of [{ latitude: 91, longitude: 0, radiusKm: 1 }, { latitude: 0, longitude: 181, radiusKm: 1 }, { latitude: 0, longitude: 0, radiusKm: 0 }, { latitude: Number.NaN, longitude: 0, radiusKm: 1 }, { latitude: 0, longitude: 0, radiusKm: 99999 }]) {
      assert.throws(() => lib.assetsInRadius({ ...bad, limit: 5 }), InvalidInputError);
    }
  });
});

describe("assetMeta()", () => {
  test("everything known about one asset", () => {
    const m = lib.assetMeta(L(1));
    assert.deepEqual(m.people, ["Alice Martin", "Bob Stone"]);
    assert.deepEqual(m.keywords, ["holiday"]);
    assert.equal(m.caption, "Evening stroll by the river");
    assert.equal(m.title, "Sunset walk");
    assert.deepEqual(m.placeNames, ["Le Marais", "Paris", "Ile-de-France", "France", "Place des Vosges"]);
    assert.deepEqual([...(m.sceneLabels ?? [])].sort(), ["Beach", "Sky"]);
    assert.equal(m.ocrText, "Total");
  });
  test("merged person is reported under the target's name; sparse asset", () => {
    assert.deepEqual(lib.assetMeta(L(3)).people, ["Bob Stone"]);
    const sparse = lib.assetMeta(L(9));
    assert.deepEqual({ ...sparse }, { people: [], keywords: ["50%_off"], caption: "100 percent coverage" });
    assert.deepEqual(lib.assetMeta(L(4)).ocrText?.split(" ").sort(), ["Invoice", "Total", "e-mail"]);
  });
  test("unknown or malformed ids", () => {
    assert.throws(() => lib.assetMeta(L(999)), NotFoundError);
    assert.throws(() => lib.assetMeta("garbage"), InvalidInputError);
  });
});

describe("memories", () => {
  test("list: pending and rejected hidden, newest first, count of live assets over curated + extended", () => {
    assert.deepEqual(lib.memories({ limit: 10, offset: 0 }), [
      { id: "MEM-2", title: "New Year", startDate: "2025-01-01T00:00:00.000Z", endDate: "2025-01-05T00:00:00.000Z", assetCount: 1 },
      { id: "MEM-1", title: "Trip to the coast", subtitle: "March", startDate: "2024-03-01T00:00:00.000Z", endDate: "2024-03-31T00:00:00.000Z", assetCount: 3 },
    ]);
    assert.deepEqual(lib.memories({ limit: 1, offset: 1 }).map((m) => m.id), ["MEM-1"]);
    assert.deepEqual(lib.memories({ limit: 5, offset: 2 }), []);
  });
  test("assets of a memory: union of curated + extended, live only, newest first", () => {
    assert.deepEqual(lib.assetsOfMemory("MEM-1", 10), [L(2), L(1), L(3)]);
    assert.deepEqual(lib.assetsOfMemory("MEM-1", 10, true), [L(5), L(2), L(1), L(3)]);
    assert.deepEqual(lib.assetsOfMemory("MEM-1", 2), [L(2), L(1)]);
    assert.deepEqual(lib.assetsOfMemory("MEM-404", 10), []);
  });
});

describe("duplicates()", () => {
  test("flagged groups first, then identical original signature; trashed members ignored", () => {
    assert.deepEqual(lib.duplicates({ limit: 10, offset: 0 }), [
      { reason: "photos_duplicate_flag", assets: [L(11), L(10)] }, // #12 is in the trash
      { reason: "same_file_signature", assets: [L(2), L(9)] },
    ]);
  });
  test("paging walks across both kinds", () => {
    assert.deepEqual(lib.duplicates({ limit: 1, offset: 0 }).map((g) => g.reason), ["photos_duplicate_flag"]);
    assert.deepEqual(lib.duplicates({ limit: 1, offset: 1 }).map((g) => g.reason), ["same_file_signature"]);
    assert.deepEqual(lib.duplicates({ limit: 1, offset: 2 }), []);
  });
});

describe("read-only guarantee", () => {
  test("no method changed the database files", () => {
    assert.equal(sha(join(dir, "Photos.sqlite")), photosHashBefore);
    assert.equal(sha(join(dir, "search", "psi.sqlite")), psiHashBefore);
  });
  test("a write attempt through the same opener is refused", () => {
    // The module has no write path; this documents that openReadOnly (used for both files) refuses writes.
    const probe = new DatabaseSync(join(dir, "Photos.sqlite"), { readOnly: true });
    assert.throws(() => probe.exec("DELETE FROM ZASSET"));
    probe.close();
  });
});

describe("schema variants: a missing feature raises InvalidInputError, the rest keeps working", () => {
  test("no people tables", () => {
    const v = variant("no-people", (p, s) => { createPhotosDb(p, { skip: ["people"] }); createPsi(s); });
    const a = v.lib.available();
    assert.equal(a.ok, true);
    assert.equal(a.schema.hasPeople, false);
    assert.equal(a.schema.hasKeywords, true);
    throwsInvalid(() => v.lib.people({ limit: 5, offset: 0 }), /People is not available in this Photos library version/);
    throwsInvalid(() => v.lib.assetsOfPeople({ names: ["x"], match: "any", limit: 5 }), /not available in this Photos library version/);
    assert.deepEqual(v.lib.searchText({ query: "holiday", fields: ["keyword"], limit: 5 }).length, 2);
    assert.deepEqual(v.lib.assetMeta(L(1)).people, []); // assetMeta degrades instead of throwing
    assert.equal(v.lib.stats().people, 0);
    v.lib.close();
  });
  test("no keyword join table", () => {
    const v = variant("no-keywords", (p, s) => { createPhotosDb(p, { skip: ["keywords"] }); createPsi(s); });
    assert.equal(v.lib.available().schema.hasKeywords, false);
    throwsInvalid(() => v.lib.searchText({ query: "holiday", fields: ["keyword"], limit: 5 }), /Keywords is not available in this Photos library version/);
    throwsInvalid(() => v.lib.searchText({ query: "holiday", fields: ["title", "keyword"], limit: 5 }), /Keywords is not available/);
    assert.equal(v.lib.searchText({ query: "river", fields: ["caption"], limit: 5 }).length, 1);
    assert.deepEqual(v.lib.assetMeta(L(1)).keywords, []);
    v.lib.close();
  });
  test("no memories tables", () => {
    const v = variant("no-memories", (p, s) => { createPhotosDb(p, { skip: ["memories"] }); createPsi(s); });
    assert.equal(v.lib.available().schema.hasMemories, false);
    throwsInvalid(() => v.lib.memories({ limit: 5, offset: 0 }), /Memories is not available in this Photos library version/);
    throwsInvalid(() => v.lib.assetsOfMemory("MEM-1", 5), /Memories is not available/);
    assert.equal(v.lib.stats().memories, 0);
    v.lib.close();
  });
  test("no search index: place, scene, OCR unavailable; Photos.sqlite features still work", () => {
    const v = variant("no-psi", (p) => { createPhotosDb(p); });
    const a = v.lib.available();
    assert.equal(a.ok, true);
    assert.equal(a.schema.hasSearchIndex, false);
    assert.equal(a.schema.hasPlaces, false);
    assert.match(a.reason ?? "", /search index/i);
    throwsInvalid(() => v.lib.searchText({ query: "paris", fields: ["place"], limit: 5 }), /Place names is not available in this Photos library version/);
    throwsInvalid(() => v.lib.searchText({ query: "dog", fields: ["scene"], limit: 5 }), /Scene labels is not available/);
    throwsInvalid(() => v.lib.searchText({ query: "dog", fields: ["ocr"], limit: 5 }), /Indexed OCR text is not available/);
    throwsInvalid(() => v.lib.assetsNearPlaceName({ name: "paris", limit: 5 }), /Place names is not available/);
    assert.equal(v.lib.searchText({ query: "holiday", fields: ["keyword"], limit: 5 }).length, 2);
    assert.equal(v.lib.assetsInRadius({ latitude: 48.8566, longitude: 2.3522, radiusKm: 5, limit: 5 }).length, 2);
    const meta = v.lib.assetMeta(L(1));
    assert.equal(meta.sceneLabels, undefined);
    assert.equal(meta.ocrText, undefined);
    assert.ok(meta.placeNames && meta.placeNames.length > 0); // the per-asset archive is still decoded
    v.lib.close();
  });
  test("psi.sqlite with an unexpected schema is treated as absent", () => {
    const v = variant("bad-psi", (p, s) => {
      createPhotosDb(p);
      const db = new DatabaseSync(s);
      db.exec("CREATE TABLE groups (x INTEGER); CREATE TABLE ga (y INTEGER); CREATE TABLE assets (z INTEGER)");
      db.close();
    });
    assert.equal(v.lib.available().schema.hasSearchIndex, false);
    throwsInvalid(() => v.lib.searchText({ query: "dog", fields: ["scene"], limit: 5 }), /not available in this Photos library version/);
    v.lib.close();
  });
  test("no duplicate columns and no hash: duplicates unavailable", () => {
    const v = variant("no-dups", (p, s) => {
      createPhotosDb(p, { withDuplicateColumns: false });
      const db = new DatabaseSync(p);
      db.exec("DROP INDEX Z_AdditionalAssetAttributes_byMasterFingerPrintIndex; ALTER TABLE ZADDITIONALASSETATTRIBUTES DROP COLUMN ZORIGINALSTABLEHASH");
      db.close();
      createPsi(s);
    });
    assert.equal(v.lib.available().schema.hasDuplicates, false);
    throwsInvalid(() => v.lib.duplicates({ limit: 5, offset: 0 }), /Duplicate detection is not available in this Photos library version/);
    v.lib.close();
  });
  test("only the signature source present: duplicates still served from it", () => {
    const v = variant("sig-only", (p, s) => { createPhotosDb(p, { withDuplicateColumns: false }); createPsi(s); });
    assert.deepEqual(v.lib.duplicates({ limit: 5, offset: 0 }).map((g) => g.reason), ["same_file_signature"]);
    v.lib.close();
  });
  test("other Core Data entity numbers (macOS version drift) are discovered", () => {
    const v = variant("other-entities", (p, s) => {
      createPhotosDb(p, { entity: { keywords: "Z_2KEYWORDS", attr: "Z_2ASSETATTRIBUTES", kw: "Z_60KEYWORDS", mem: "Z_5MEMORIESBEING", memAsset: "Z_5", memCol: "Z_71" } });
      createPsi(s);
    });
    assert.equal(v.lib.available().schema.hasKeywords, true);
    assert.equal(v.lib.available().schema.hasMemories, true);
    assert.deepEqual(v.lib.searchText({ query: "holiday", fields: ["keyword"], limit: 5 }).map((r) => r.id), [L(2), L(1)]);
    assert.deepEqual(v.lib.assetsOfMemory("MEM-1", 10), [L(2), L(1), L(3)]);
    assert.equal(v.lib.memories({ limit: 5, offset: 0 })[1]?.assetCount, 3);
    v.lib.close();
  });
  test("not a Photos database at all", () => {
    const v = variant("alien", (p) => {
      const db = new DatabaseSync(p);
      db.exec("CREATE TABLE unrelated (a INTEGER)");
      db.close();
    });
    const a = v.lib.available();
    assert.equal(a.ok, false);
    assert.match(a.reason ?? "", /unrecognised schema/);
    assert.deepEqual(a.schema, { hasPeople: false, hasKeywords: false, hasCaptions: false, hasPlaces: false, hasMemories: false, hasSearchIndex: false, hasDuplicates: false });
    assert.throws(() => v.lib.stats(), InvalidInputError);
    v.lib.close();
  });
});

describe("library missing or locked", () => {
  test("missing file: available() reports it, methods raise InvalidInputError", () => {
    const l = openPhotosLibraryDb({ dbPath: join(dir, "nope", "Photos.sqlite") });
    const a = l.available();
    assert.equal(a.ok, false);
    assert.match(a.reason ?? "", /not found/);
    assert.throws(() => l.stats(), InvalidInputError);
    assert.throws(() => l.people({ limit: 1, offset: 0 }), InvalidInputError);
  });
  test("unreadable file (what a missing Full Disk Access looks like): PermissionNeededError with the fix", () => {
    if (process.getuid?.() === 0) return; // root ignores file modes
    const d = join(dir, "locked");
    mkdirSyncSafe(d);
    const p = join(d, "Photos.sqlite");
    createPhotosDb(p);
    chmodSync(p, 0o000);
    try {
      const l = openPhotosLibraryDb({ dbPath: p });
      const a = l.available();
      assert.equal(a.ok, false);
      assert.match(a.reason ?? "", /Full Disk Access/);
      assert.throws(() => l.stats(), (e: unknown) => e instanceof PermissionNeededError && e.app === "Full Disk Access" && /System Settings/.test(e.instruction));
      assert.throws(() => l.people({ limit: 1, offset: 0 }), PermissionNeededError);
      chmodSync(p, 0o600); // granting access later works without reopening the handle
      assert.equal(l.available().ok, true);
      assert.equal(l.stats().assets, 9);
      l.close();
    } finally {
      chmodSync(p, 0o600);
    }
  });
  test("a text file is not a database", () => {
    const d = join(dir, "text");
    mkdirSyncSafe(d);
    writeFileSync(join(d, "Photos.sqlite"), "this is not sqlite");
    const l = openPhotosLibraryDb({ dbPath: join(d, "Photos.sqlite") });
    assert.equal(l.available().ok, false);
  });
});

describe("scale: 40 000 synthetic assets stay far below 500 ms per query", () => {
  const N = 40000;
  let big: PhotosLibraryDbHandle;
  before(() => {
    const d = join(dir, "big");
    mkdirSyncSafe(join(d, "search"));
    createPhotosDb(join(d, "Photos.sqlite"));
    const db = new DatabaseSync(join(d, "Photos.sqlite"));
    db.exec("BEGIN");
    const ins = db.prepare("INSERT INTO ZASSET (Z_PK, Z_ENT, ZKIND, ZFAVORITE, ZHIDDEN, ZTRASHEDSTATE, ZADDITIONALATTRIBUTES, ZDATECREATED, ZLATITUDE, ZLONGITUDE, ZFILENAME, ZUUID) VALUES (?,3,0,0,0,0,?,?,?,?,?,?)");
    const insX = db.prepare("INSERT INTO ZADDITIONALASSETATTRIBUTES (Z_PK, Z_ENT, ZASSET, ZORIGINALFILENAME, ZORIGINALSTABLEHASH) VALUES (?,1,?,?,?)");
    for (let i = 100; i < 100 + N; i++) {
      ins.run(i, i, 400_000_000 + i * 600, (i % 180) - 90 + 0.5, (i % 360) - 180 + 0.5, `IMG_${i}.HEIC`, U(i));
      insX.run(i, i, `IMG_${i}.HEIC`, `hash-${i % 39000}`);
    }
    db.exec("COMMIT");
    db.close();
    createPsi(join(d, "search", "psi.sqlite"));
    big = openPhotosLibraryDb({ dbPath: join(d, "Photos.sqlite") });
  });
  after(() => big?.close());
  const timed = (name: string, f: () => unknown) => {
    const t = performance.now();
    f();
    const ms = performance.now() - t;
    assert.ok(ms < 500, `${name} took ${ms.toFixed(0)} ms`);
  };
  test("queries", () => {
    timed("stats", () => big.stats());
    timed("searchText filename", () => assert.ok(big.searchText({ query: "IMG_1234", fields: ["filename", "title", "caption", "keyword"], limit: 50 }).length > 0));
    timed("searchText place+scene+ocr", () => big.searchText({ query: "paris", fields: ["place", "scene", "ocr"], limit: 50 }));
    timed("assetsInRadius", () => assert.ok(big.assetsInRadius({ latitude: 10.5, longitude: 100.5, radiusKm: 300, limit: 100 }).length > 0));
    timed("duplicates", () => assert.ok(big.duplicates({ limit: 50, offset: 0 }).length > 0));
    timed("assetMeta", () => big.assetMeta(L(5000)));
  });
});
