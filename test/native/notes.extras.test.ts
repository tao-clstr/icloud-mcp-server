// Notes extras (sharing, attachment files, tables, tags, pinned) against a synthetic NoteStore built with the real column names.
// Everything is made up at run time: SQLite file, bplist share archives, table CRDT protobuf, PNG images, and a fake Notes container.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync, gzipSync } from "node:zlib";
import { ConfigSchema } from "../../src/native/config.js";
import { InvalidInputError, NotFoundError } from "../../src/native/lib/errors.js";
import { module as notesModule } from "../../src/native/modules/notes/index.js";
import { parseBplist, unarchiveKeyed } from "../../src/native/modules/notes/bplist.js";
import { decodeTable, TableDecodeError } from "../../src/native/modules/notes/table.js";
import { jpegSize } from "../../src/native/modules/photos/view.js";
import { apple, encodeNote, fBytes, fStr, fVarint, gz } from "./fixtures/notes-db.js";

// ---- test-only encoders -------------------------------------------------------------------------------------------------

type PV = null | boolean | number | string | Buffer | { uid: number } | PV[] | { [k: string]: PV };

/** Minimal bplist00 writer (non-negative ints, doubles, strings, data, arrays, dicts, UIDs). */
function bplist(root: PV): Buffer {
  const objs: Buffer[] = [];
  const intBuf = (n: number): Buffer => (n < 256 ? Buffer.from([0x10, n]) : n < 65536 ? Buffer.from([0x11, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(5); b[0] = 0x12; b.writeUInt32BE(n, 1); return b; })());
  const head = (hi: number, n: number): Buffer => (n < 15 ? Buffer.from([hi | n]) : Buffer.concat([Buffer.from([hi | 0xf]), intBuf(n)]));
  const ref = (i: number): Buffer => Buffer.from([i >> 8, i & 255]);
  const add = (v: PV): number => {
    const idx = objs.length;
    objs.push(Buffer.alloc(0));
    let b: Buffer;
    if (v === null) b = Buffer.from([0]);
    else if (typeof v === "boolean") b = Buffer.from([v ? 9 : 8]);
    else if (typeof v === "number") b = Number.isInteger(v) ? intBuf(v) : (() => { const d = Buffer.alloc(9); d[0] = 0x23; d.writeDoubleBE(v, 1); return d; })();
    else if (typeof v === "string") b = /^[\x00-\x7f]*$/.test(v) ? Buffer.concat([head(0x50, v.length), Buffer.from(v, "latin1")]) : Buffer.concat([head(0x60, v.length), Buffer.from(v, "utf16le").swap16()]);
    else if (Buffer.isBuffer(v)) b = Buffer.concat([head(0x40, v.length), v]);
    else if (Array.isArray(v)) b = Buffer.concat([head(0xa0, v.length), ...v.map((x) => ref(add(x)))]);
    else if ("uid" in v && typeof v.uid === "number") b = Buffer.from([0x81, v.uid >> 8, v.uid & 255]);
    else {
      const o = v as { [k: string]: PV };
      const ks = Object.keys(o).map((k) => ref(add(k)));
      const vs = Object.values(o).map((x) => ref(add(x)));
      b = Buffer.concat([head(0xd0, ks.length), ...ks, ...vs]);
    }
    objs[idx] = b;
    return idx;
  };
  add(root);
  const header = Buffer.from("bplist00", "latin1");
  let pos = header.length;
  const offsets = objs.map((o) => { const p = pos; pos += o.length; return p; });
  const table = Buffer.concat(offsets.map((o) => { const b = Buffer.alloc(4); b.writeUInt32BE(o); return b; }));
  const trailer = Buffer.alloc(32);
  trailer[6] = 4; trailer[7] = 2;
  trailer.writeBigUInt64BE(BigInt(objs.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return Buffer.concat([header, ...objs, table, trailer]);
}

type K = null | boolean | number | string | K[] | { $c?: string; [k: string]: K };
/** NSKeyedArchiver-shaped archive: fields of `root` go directly under $top (as CloudKit does). */
function archive(root: { [k: string]: K }): Buffer {
  const objects: PV[] = ["$null"];
  const classes = new Map<string, number>();
  const cls = (name: string): { uid: number } => {
    let i = classes.get(name);
    if (i === undefined) { i = objects.length; objects.push({ $classname: name, $classes: [name, "NSObject"] }); classes.set(name, i); }
    return { uid: i };
  };
  const enc = (v: K): PV => {
    if (v === null) return { uid: 0 };
    if (typeof v === "boolean" || typeof v === "number") return v;
    const push = (o: PV): PV => { objects.push(o); return { uid: objects.length - 1 }; };
    if (typeof v === "string") return push(v);
    if (Array.isArray(v)) { const items = v.map(enc); return push({ $class: cls("NSArray"), "NS.objects": items }); }
    const { $c, ...rest } = v;
    const fields: { [k: string]: PV } = { $class: cls($c ?? "NSDictionary") };
    for (const [k, x] of Object.entries(rest)) fields[k] = enc(x);
    return push(fields);
  };
  const top: { [k: string]: PV } = {};
  for (const [k, v] of Object.entries(root)) top[k] = enc(v);
  return bplist({ $archiver: "NSKeyedArchiver", $version: 100000, $top: top, $objects: objects });
}

interface PSpec { given?: string; family?: string; email?: string; phone?: string; permission: number; accept: number; type: number; me?: boolean }
function shareBlob(parts: PSpec[], opts: { publicPermission?: number; url?: string | null } = {}): Buffer {
  const people = parts.map((p): K => ({
    $c: "CKShareParticipant", Permission: p.permission, AcceptanceStatus: p.accept, Type: p.type, IsCurrentUser: p.me === true,
    UserIdentity: {
      $c: "CKUserIdentity",
      NameComponents: { $c: "NSPersonNameComponents", "NS.nameComponentsPrivate": { $c: "_NSPersonNameComponentsData", "NS.givenName": p.given ?? null, "NS.familyName": p.family ?? null } },
      LookupInfo: { $c: "CKUserIdentityLookupInfo", EmailAddress: p.email ?? null, PhoneNumber: p.phone ?? null },
    },
  }));
  return archive({ PublicPermission: opts.publicPermission ?? 1, URL: opts.url === undefined ? "https://share.invalid/secret-token" : opts.url, LastFetchedParticipants: people, ETag: "$null" });
}

// -- table CRDT protobuf, same layout as the real format --
const oid = (idx: number): number[] => fVarint(6, idx);
const dictMsg = (pairs: [number, number][]): number[] => pairs.flatMap(([k, v]) => fBytes(1, [...fBytes(1, oid(k)), ...fBytes(2, oid(v))]));

interface TableSpec {
  /** Live rows x columns of cell text. */
  cells: string[][];
  /** Rows / columns that exist in the order list but were removed (no mapping), with cells still present for them. */
  removedRow?: boolean;
  removedColumn?: boolean;
}
function tableBlob(t: TableSpec): Buffer {
  const R = t.cells.length;
  const C = t.cells[0]!.length;
  const uuids: Buffer[] = [];
  const newUuid = (): number => { const b = Buffer.alloc(16); b.writeUInt32BE(uuids.length + 1, 12); uuids.push(b); return uuids.length - 1; };
  const entries: number[][] = [[]];
  const push = (b: number[]): number => { entries.push(b); return entries.length - 1; };
  const uuidObj = (u: number): number => push(fBytes(13, [...fVarint(1, 0), ...fBytes(3, [...fVarint(1, 0), ...fBytes(2, fVarint(2, u))])]));
  const noteObj = (text: string): number => push(fBytes(10, fStr(2, text)));
  const dictObj = (pairs: [number, number][]): number => push(fBytes(6, dictMsg(pairs)));

  const axis = (n: number, withRemoved: boolean) => {
    const real: number[] = [];
    const order: { index: number; uuid: Buffer; obj: number; real?: number }[] = [];
    const total = n + (withRemoved ? 1 : 0);
    for (let i = 0; i < total; i++) {
      const ou = newUuid();
      const ru = newUuid();
      const removed = withRemoved && i === 1; // a removed item sits in the middle of the order list
      const o = { index: i, uuid: uuids[ou]!, obj: uuidObj(ou), real: uuidObj(ru) };
      order.push(removed ? { index: o.index, uuid: o.uuid, obj: o.obj } : o);
      if (removed) { real.push(-1); continue; }
      real.push(o.real);
    }
    const live = order.filter((o) => o.real !== undefined);
    const os = push(fBytes(16, [
      ...fBytes(1, [
        ...fBytes(1, [...fBytes(1, fStr(2, "\uFFFC".repeat(order.length))), ...order.flatMap((o) => fBytes(2, [...fVarint(1, o.index), ...fBytes(2, o.uuid)]))]),
        ...fBytes(2, dictMsg(live.map((o) => [o.obj, o.real!] as [number, number]))),
      ]),
      ...fBytes(2, dictMsg(live.map((o) => [o.obj, o.obj] as [number, number]))),
    ]));
    return { os, realObjs: real };
  };
  const rows = axis(R, t.removedRow === true);
  const cols = axis(C, t.removedColumn === true);
  // cellColumns: column real id -> (row real id -> note). Removed row/column still carry a cell.
  const colPairs: [number, number][] = [];
  cols.realObjs.forEach((cObj, cj) => {
    const pairs: [number, number][] = [];
    rows.realObjs.forEach((rObj, ri) => {
      const liveR = rows.realObjs.slice(0, ri).filter((x) => x !== -1).length;
      const liveC = cols.realObjs.slice(0, cj).filter((x) => x !== -1).length;
      const text = rObj === -1 || cObj === -1 ? "ghost" : t.cells[liveR]![liveC]!;
      // a removed row/column has no real-id object: make a throwaway uuid object so the cell dictionary still has a key
      const rk = rObj === -1 ? uuidObj(newUuid()) : rObj;
      pairs.push([rk, noteObj(text)]);
    });
    const ck = cObj === -1 ? uuidObj(newUuid()) : cObj;
    colPairs.push([ck, dictObj(pairs)]);
  });
  const cellColumns = dictObj(colPairs);
  entries[0] = fBytes(13, [...fVarint(1, 1), ...[[1, rows.os], [2, cols.os], [3, cellColumns]].flatMap(([k, o]) => fBytes(3, [...fVarint(k!, 0).slice(0, 0), ...fVarint(1, k!), ...fBytes(2, oid(o!))]))]);
  const data = [
    ...entries.flatMap((e) => fBytes(3, e)),
    ...["UUIDIndex", "crRows", "crColumns", "cellColumns"].flatMap((k) => fStr(4, k)),
    ...["com.apple.CRDT.NSUUID", "com.apple.notes.ICTable"].flatMap((k) => fStr(5, k)),
    ...uuids.flatMap((u) => fBytes(6, u)),
  ];
  return gzipSync(Buffer.from(fBytes(2, [...fVarint(1, 0), ...fBytes(3, data)])));
}

function png(w: number, h: number): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) { raw[o + 1 + x * 3] = (x * 255 / w) | 0; raw[o + 2 + x * 3] = (y * 255 / h) | 0; raw[o + 3 + x * 3] = ((x ^ y) & 255); }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ---- fixture ------------------------------------------------------------------------------------------------------------

const ID = {
  alpha: "A1111111-1111-4111-8111-111111111111", beta: "B2222222-2222-4222-8222-222222222222", gamma: "C3333333-3333-4333-8333-333333333333",
  delta: "D4444444-4444-4444-8444-444444444444", tagged: "E5555555-5555-4555-8555-555555555555", trashShared: "F6666666-6666-4666-8666-666666666666",
  tagged2: "A7777777-7777-4777-8777-777777777777", badShare: "B8888888-8888-4888-8888-888888888888", plain: "C9999999-9999-4999-8999-999999999999",
};

interface Fx { dir: string; db: string; container: string; outside: string; cleanup(): void }
let fx: Fx;
const colsSql = `Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZMARKEDFORDELETION INTEGER, ZISPASSWORDPROTECTED INTEGER, ZISPINNED INTEGER, ZFOLDERTYPE INTEGER,
  ZFOLDER INTEGER, ZPARENT INTEGER, ZOWNER INTEGER, ZNOTE INTEGER, ZNOTE1 INTEGER, ZMEDIA INTEGER, ZINVITATION INTEGER, ZCREATIONDATE1 REAL, ZMODIFICATIONDATE1 REAL, ZFILESIZE INTEGER,
  ZIDENTIFIER VARCHAR, ZTITLE1 VARCHAR, ZTITLE2 VARCHAR, ZTITLE VARCHAR, ZSNIPPET VARCHAR, ZNAME VARCHAR, ZFILENAME VARCHAR, ZTYPEUTI VARCHAR, ZTYPEUTI1 VARCHAR,
  ZGENERATION1 VARCHAR, ZALTTEXT VARCHAR, ZTOKENCONTENTIDENTIFIER VARCHAR, ZSERVERSHAREDATA BLOB, ZMERGEABLEDATA1 BLOB`;

const SHARE_ME_OWNER = (): Buffer => shareBlob([
  { given: "Olivia", family: "Owner", email: "olivia@example.invalid", permission: 3, accept: 2, type: 1, me: true },
  { given: "Rita", family: "Reader", email: "rita@example.invalid", permission: 2, accept: 1, type: 2 },
]);
const SHARE_OTHER_OWNER = (): Buffer => shareBlob([
  { given: "Otto", family: "Other", phone: "+15550100", permission: 3, accept: 2, type: 1 },
  { given: "Me", family: "Myself", email: "me@example.invalid", permission: 3, accept: 2, type: 2, me: true },
], { publicPermission: 3, url: null });

const GEN = "1_AAAAAAAA-0000-4000-8000-0000000000AA";
const inlineUti = (k: string): string => `com.apple.notes.inlinetextattachment.${k}`;

function buildFixture(extraMissingColumn?: string): Fx {
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-notes-extras-"));
  const container = join(dir, "group.com.apple.notes");
  const outside = join(dir, "outside");
  mkdirSync(outside, { recursive: true });
  mkdirSync(container, { recursive: true });
  const dbPath = join(container, "NoteStore.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER);
    CREATE TABLE Z_METADATA (Z_VERSION INTEGER PRIMARY KEY, Z_UUID VARCHAR(255), Z_PLIST BLOB);
    CREATE TABLE ZICCLOUDSYNCINGOBJECT (${colsSql});
    CREATE TABLE ZICNOTEDATA (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZNOTE INTEGER, ZDATA BLOB);
    INSERT INTO Z_PRIMARYKEY (Z_ENT, Z_NAME) VALUES (5,'ICAttachment'),(9,'ICInlineAttachment'),(11,'ICMedia'),(12,'ICNote'),(14,'ICAccount'),(15,'ICFolder');
    INSERT INTO Z_METADATA (Z_VERSION, Z_UUID) VALUES (1, 'AAAAAAAA-0000-4000-8000-000000000001');
  `);
  const names = colsSql.split(",").map((c) => c.trim().split(/\s+/)[0]!).filter((c) => !/^(Z_PK)$/.test(c) || true);
  const ins = db.prepare(`INSERT INTO ZICCLOUDSYNCINGOBJECT (${names.join(",")}) VALUES (${names.map((n) => `:${n}`).join(",")})`);
  const row = (o: Record<string, string | number | Buffer | null>): void => {
    const base: Record<string, string | number | Buffer | null> = {};
    for (const n of names) base[n] = null;
    ins.run({ ...base, ...o } as never);
  };
  const cdate = apple("2026-01-01T00:00:00Z");
  row({ Z_PK: 1, Z_ENT: 14, ZNAME: "iCloud", ZIDENTIFIER: "ACC1" });
  row({ Z_PK: 10, Z_ENT: 15, ZFOLDERTYPE: 0, ZOWNER: 1, ZTITLE2: "Notes", ZIDENTIFIER: "F-NOTES", ZMARKEDFORDELETION: 0 });
  row({ Z_PK: 11, Z_ENT: 15, ZFOLDERTYPE: 0, ZOWNER: 1, ZTITLE2: "Team", ZIDENTIFIER: "F-TEAM", ZMARKEDFORDELETION: 0, ZSERVERSHAREDATA: SHARE_OTHER_OWNER() });
  row({ Z_PK: 12, Z_ENT: 15, ZFOLDERTYPE: 1, ZOWNER: 1, ZTITLE2: "Recently Deleted", ZIDENTIFIER: "F-TRASH", ZMARKEDFORDELETION: 0 });
  row({ Z_PK: 13, Z_ENT: 15, ZFOLDERTYPE: 0, ZOWNER: 1, ZTITLE2: "Plain", ZIDENTIFIER: "F-PLAIN", ZMARKEDFORDELETION: 0 });

  const note = (pk: number, id: string, title: string, folder: number, mdate: string, text: string, extra: Record<string, string | number | Buffer | null> = {}, runs: Parameters<typeof encodeNote>[1] = []): void => {
    row({ Z_PK: pk, Z_ENT: 12, ZIDENTIFIER: id, ZTITLE1: title, ZSNIPPET: `snippet ${title}`, ZFOLDER: folder, ZCREATIONDATE1: cdate, ZMODIFICATIONDATE1: apple(mdate), ZMARKEDFORDELETION: 0, ZISPASSWORDPROTECTED: 0, ZISPINNED: 0, ...extra });
    db.prepare("INSERT INTO ZICNOTEDATA (ZNOTE, ZDATA) VALUES (?, ?)").run(pk, gz(encodeNote(text, runs)));
  };
  note(100, ID.alpha, "Alpha", 10, "2026-03-01T10:00:00Z", "Alpha\nbody", { ZSERVERSHAREDATA: SHARE_ME_OWNER(), ZISPINNED: 1 });
  note(101, ID.beta, "Beta", 11, "2026-03-02T10:00:00Z", "Beta\nin team folder");
  note(102, ID.gamma, "Gamma", 10, "2026-03-03T10:00:00Z", "locked", { ZISPASSWORDPROTECTED: 1 });
  note(103, ID.delta, "Delta", 10, "2026-03-04T10:00:00Z", "Delta\n\uFFFC\uFFFC\uFFFC\uFFFC\uFFFC\uFFFC", {}, [
    { length: 6 }, ...["ATT-PNG", "ATT-PDF", "ATT-TABLE", "ATT-LINK", "ATT-TRAV", "ATT-NOFILE"].map((id) => ({ length: 1, attachment: { id, uti: "public.png" } })),
  ]);
  note(104, ID.tagged, "Tagged", 10, "2026-03-05T10:00:00Z", "Tagged\nhello \uFFFC and \uFFFC then \uFFFC done", { ZISPINNED: 1 }, [
    { length: 13 }, { length: 1, attachment: { id: "IN-1", uti: inlineUti("hashtag") } }, { length: 5 }, { length: 1, attachment: { id: "IN-2", uti: inlineUti("mention") } },
    { length: 6 }, { length: 1, attachment: { id: "IN-3", uti: inlineUti("hashtag") } }, { length: 5 },
  ]);
  note(105, ID.trashShared, "Trashed shared", 12, "2026-03-06T10:00:00Z", "x", { ZSERVERSHAREDATA: SHARE_ME_OWNER() });
  note(106, ID.tagged2, "Tagged two", 10, "2026-03-07T10:00:00Z", "Tagged two\n\uFFFC", {}, [{ length: 11 }, { length: 1, attachment: { id: "IN-4", uti: inlineUti("hashtag") } }]);
  note(107, ID.badShare, "Bad share", 10, "2026-03-08T10:00:00Z", "bad", { ZSERVERSHAREDATA: Buffer.from("this is not a plist at all, just bytes............") });
  note(108, ID.plain, "Plain note", 13, "2026-03-09T10:00:00Z", "plain");

  // inline attachments (entity 9) link to their note through ZNOTE1
  const inline = (pk: number, id: string, notePk: number, kind: string, alt: string, tok: string): void =>
    row({ Z_PK: pk, Z_ENT: 9, ZIDENTIFIER: id, ZNOTE1: notePk, ZTYPEUTI1: inlineUti(kind), ZALTTEXT: alt, ZTOKENCONTENTIDENTIFIER: tok, ZMARKEDFORDELETION: 0 });
  inline(300, "IN-1", 104, "hashtag", "#Project", "PROJECT");
  inline(301, "IN-2", 104, "mention", "@Dana", "DANA");
  inline(302, "IN-3", 104, "hashtag", "#todo", "TODO");
  inline(303, "IN-4", 106, "hashtag", "#project", "PROJECT");

  // media files under <container>/Accounts/<acc>/Media/<media id>/<generation>/<file>
  const media = (pk: number, mid: string, file: string, bytes: Buffer): void => {
    const d = join(container, "Accounts", "ACC1", "Media", mid, GEN);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, file), bytes);
    row({ Z_PK: pk, Z_ENT: 11, ZIDENTIFIER: mid, ZFILENAME: file, ZGENERATION1: GEN });
  };
  media(200, "MEDIA-PNG", "photo.png", png(3200, 1600));
  media(201, "MEDIA-PDF", "scan.pdf", Buffer.from("%PDF-1.4 fake"));
  // symlink escaping the container
  writeFileSync(join(outside, "secret.png"), png(8, 8));
  const ld = join(container, "Accounts", "ACC1", "Media", "MEDIA-LINK", GEN);
  mkdirSync(ld, { recursive: true });
  symlinkSync(join(outside, "secret.png"), join(ld, "link.png"));
  row({ Z_PK: 202, Z_ENT: 11, ZIDENTIFIER: "MEDIA-LINK", ZFILENAME: "link.png", ZGENERATION1: GEN });
  // media row whose database fields try to climb out of the Media folder
  row({ Z_PK: 203, Z_ENT: 11, ZIDENTIFIER: "../../../../outside", ZFILENAME: "secret.png", ZGENERATION1: GEN });
  row({ Z_PK: 204, Z_ENT: 11, ZIDENTIFIER: "MEDIA-MISSING", ZFILENAME: "gone.png", ZGENERATION1: GEN }); // row exists, file does not

  const att = (pk: number, id: string, notePk: number, uti: string, o: Record<string, string | number | Buffer | null>): void =>
    row({ Z_PK: pk, Z_ENT: 5, ZIDENTIFIER: id, ZNOTE: notePk, ZTYPEUTI: uti, ZMARKEDFORDELETION: 0, ...o });
  att(400, "ATT-PNG", 103, "public.png", { ZMEDIA: 200, ZTITLE: "Photo" });
  att(401, "ATT-PDF", 103, "com.adobe.pdf", { ZMEDIA: 201 });
  att(402, "ATT-TABLE", 103, "com.apple.notes.table", { ZMERGEABLEDATA1: tableBlob({ cells: [["h1", "h2"], ["a|b", "multi\nline"], ["é😀", ""]], removedRow: true, removedColumn: false }) });
  att(403, "ATT-LINK", 103, "public.png", { ZMEDIA: 202 });
  att(404, "ATT-TRAV", 103, "public.png", { ZMEDIA: 203 });
  att(405, "ATT-NOFILE", 103, "public.png", { ZMEDIA: 204 });
  att(406, "ATT-LOCKED", 102, "public.png", { ZMEDIA: 200 });

  void extraMissingColumn;
  db.close();
  return { dir, db: dbPath, container, outside, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---- helpers ------------------------------------------------------------------------------------------------------------

let exportDir: string;
before(() => { fx = buildFixture(); exportDir = join(fx.dir, "export"); });
after(() => fx.cleanup());

const config = () => ConfigSchema.parse({});
async function raw(name: string, args: Record<string, unknown> = {}, appConfig: Record<string, unknown> = {}) {
  const tool = notesModule.tools.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} missing`);
  const parsed = (await import("zod")).z.object(tool.inputSchema).parse(args);
  return tool.handler(parsed, { config: config(), appConfig: { dbPath: fx.db, exportDir, ...appConfig }, log: () => {} });
}
async function call(name: string, args: Record<string, unknown> = {}, appConfig: Record<string, unknown> = {}) {
  return (await raw(name, args, appConfig)).structuredContent as Record<string, any>;
}

// ---- tests --------------------------------------------------------------------------------------------------------------

test("new tools: names, annotations, read-only flags", () => {
  const names = notesModule.tools.map((t) => t.name);
  for (const n of ["notes_list_shared", "notes_list_attachments", "notes_export_attachment", "notes_view_attachment", "notes_read_table", "notes_list_tags", "notes_list_pinned"]) assert.ok(names.includes(n), n);
  for (const n of ["notes_list_shared", "notes_list_attachments", "notes_view_attachment", "notes_read_table", "notes_list_tags", "notes_list_pinned"]) {
    const t = notesModule.tools.find((x) => x.name === n)!;
    assert.equal(t.write, false);
    assert.deepEqual([t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.idempotentHint, t.annotations.openWorldHint], [true, false, true, false], n);
  }
  const ex = notesModule.tools.find((t) => t.name === "notes_export_attachment")!;
  assert.deepEqual([ex.write, ex.annotations.readOnlyHint, ex.annotations.destructiveHint, ex.annotations.openWorldHint], [false, false, false, false]);
});

test("bplist + keyed archive: round trip of the writer used by the fixtures", () => {
  const v = unarchiveKeyed(parseBplist(archive({ A: "x", B: [1, "y"], C: { $c: "Foo", d: true, e: null } }))) as Record<string, any>;
  assert.equal(v.A, "x");
  assert.deepEqual(v.B, [1, "y"]);
  assert.deepEqual([v.C.$class, v.C.d, v.C.e], ["Foo", true, null]);
  assert.throws(() => parseBplist(Buffer.from("nope nope nope nope nope nope nope nope nope nope")), /not a bplist/);
});

test("notes_list_shared: shared by me, shared with me, via folder; link never returned", async () => {
  const r = await call("notes_list_shared", { limit: 100 });
  const byTitle = Object.fromEntries(r.items.map((i: any) => [i.title, i]));
  assert.equal(r.total, 4); // Team folder, Alpha, Beta (via folder), Bad share; trashed note excluded
  assert.equal(r.items[0].kind, "folder"); // folders first
  const team = byTitle.Team;
  assert.equal(team.sharing.ownedByMe, false);
  assert.equal(team.sharing.owner.name, "Otto Other");
  assert.equal(team.sharing.owner.phone, "+15550100");
  assert.equal(team.sharing.publicPermission, "read_write");
  assert.equal(team.sharing.hasShareUrl, false);
  assert.deepEqual(team.sharing.participants.map((p: any) => [p.role, p.permission, p.isCurrentUser]), [["owner", "read_write", false], ["private_user", "read_write", true]]);
  const alpha = byTitle.Alpha;
  assert.equal(alpha.sharing.ownedByMe, true);
  assert.equal(alpha.viaFolder, false);
  assert.deepEqual(alpha.sharing.participants.map((p: any) => [p.name, p.email, p.permission, p.acceptance, p.role]), [
    ["Olivia Owner", "olivia@example.invalid", "read_write", "accepted", "owner"], ["Rita Reader", "rita@example.invalid", "read_only", "pending", "private_user"],
  ]);
  assert.equal(alpha.sharing.hasShareUrl, true);
  assert.equal(byTitle.Beta.viaFolder, true);
  assert.equal(byTitle.Beta.sharing.owner.name, "Otto Other");
  assert.equal(byTitle.Beta.folder, "Team");
  assert.ok(!JSON.stringify(r).includes("secret-token") && !JSON.stringify(r).includes("share.invalid"), "share link must not leak");
  assert.equal(byTitle["Bad share"].sharing, null);
  assert.match(byTitle["Bad share"].sharingError, /could not be decoded/);
  assert.ok(!r.items.some((i: any) => i.title === "Trashed shared"));
});

test("notes_list_shared: kind filter and pagination", async () => {
  assert.deepEqual((await call("notes_list_shared", { kind: "folders" })).items.map((i: any) => i.title), ["Team"]);
  const notes = await call("notes_list_shared", { kind: "notes", limit: 2 });
  assert.equal(notes.total, 3);
  assert.equal(notes.items.length, 2);
  assert.equal(notes.hasMore, true);
  assert.equal((await call("notes_list_shared", { kind: "notes", limit: 2, offset: 2 })).items.length, 1);
});

test("notes_list_attachments: ids, kinds, hasFile; locked notes give nothing", async () => {
  const r = await call("notes_list_attachments", { id: ID.delta });
  assert.deepEqual(r.attachments.map((a: any) => [a.index, a.id, a.kind, a.hasFile]), [
    [1, "ATT-PNG", "image", true], [2, "ATT-PDF", "pdf", true], [3, "ATT-TABLE", "table", false],
    [4, "ATT-LINK", "image", false], [5, "ATT-TRAV", "image", false], [6, "ATT-NOFILE", "image", false],
  ]);
  const l = await call("notes_list_attachments", { id: ID.gamma });
  assert.equal(l.locked, true);
  assert.deepEqual(l.attachments, []);
});

test("notes_read still lists attachments without ids (existing shape) and shows the table type", async () => {
  const r = await call("notes_read", { id: ID.delta });
  assert.deepEqual(Object.keys(r.attachments[0]).sort(), ["name", "size", "type"]);
  assert.ok(r.attachments.some((a: any) => a.type === "com.apple.notes.table"));
});

test("notes_export_attachment: copies to the export folder with a plain, non-colliding name", async () => {
  const a = await call("notes_export_attachment", { id: ID.delta, attachment: "ATT-PDF" });
  assert.ok(a.path.startsWith(exportDir));
  assert.equal(a.mimeType, "application/pdf");
  assert.equal(a.bytes, Buffer.from("%PDF-1.4 fake").length);
  assert.equal(statSync(exportDir).mode & 0o777, 0o700);
  assert.equal(statSync(a.path).mode & 0o777, 0o600);
  const b = await call("notes_export_attachment", { id: ID.delta, attachment: "2" }); // by position, same file again
  assert.notEqual(b.path, a.path);
  assert.match(b.fileName, /-1\.pdf$/);
  const named = await call("notes_export_attachment", { id: ID.delta, attachment: "ATT-PDF", fileName: "mine" });
  assert.equal(named.fileName, "mine.pdf");
  for (const bad of ["../x", "a/b", "..", "a\\b", "x\u0000y"]) await assert.rejects(call("notes_export_attachment", { id: ID.delta, attachment: "ATT-PDF", fileName: bad }), InvalidInputError, bad);
  assert.deepEqual(readdirSync(exportDir).sort().length, 3);
  await assert.rejects(call("notes_export_attachment", { id: ID.delta, attachment: "ATT-PDF", maxBytes: 5 }), /above maxBytes/);
});

test("notes_export_attachment: default export folder is private (0700) in the temp dir", async () => {
  const oldTmp = process.env.TMPDIR;
  const t = mkdtempSync(join(tmpdir(), "apple-mcp-notes-tmp-"));
  process.env.TMPDIR = t;
  try {
    const r = await call("notes_export_attachment", { id: ID.delta, attachment: "ATT-PDF" }, { exportDir: undefined });
    assert.ok(r.path.startsWith(join(t, "icloud-mcp-notes-export")) || r.path.includes("icloud-mcp-notes-export"), r.path);
    assert.equal(statSync(r.exportDir).mode & 0o777, 0o700);
    chmodSync(r.exportDir, 0o755); // a pre-existing default folder with loose permissions is tightened again
    await call("notes_export_attachment", { id: ID.delta, attachment: "ATT-PDF" }, { exportDir: undefined });
    assert.equal(statSync(r.exportDir).mode & 0o777, 0o700);
  } finally {
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp;
    rmSync(t, { recursive: true, force: true });
  }
});

test("attachment files: locked note, symlink escape, path traversal in database fields, missing file, tables, unknown ids", async () => {
  await assert.rejects(call("notes_export_attachment", { id: ID.gamma, attachment: "ATT-LOCKED" }), /password protected/);
  await assert.rejects(call("notes_view_attachment", { id: ID.gamma, attachment: "1" }), /password protected/);
  for (const sel of ["ATT-LINK", "ATT-TRAV", "ATT-NOFILE"]) await assert.rejects(call("notes_export_attachment", { id: ID.delta, attachment: sel }), NotFoundError, sel);
  await assert.rejects(call("notes_export_attachment", { id: ID.delta, attachment: "ATT-TABLE" }), /no separate file/);
  await assert.rejects(call("notes_export_attachment", { id: ID.delta, attachment: "99" }), NotFoundError);
  await assert.rejects(call("notes_export_attachment", { id: ID.delta, attachment: "nope" }), NotFoundError);
  assert.ok(!existsSync(join(exportDir, "secret.png")));
});

const hasSips = existsSync("/usr/bin/sips");

test("notes_view_attachment: JPEG block, longest side <= 1568, bytes within limit, no temp files left", { skip: !hasSips }, async () => {
  const before = readdirSync(tmpdir()).filter((n) => n.startsWith("icloud-mcp-notes-view-"));
  const res = await raw("notes_view_attachment", { id: ID.delta, attachment: "ATT-PNG" });
  const img = res.content.find((c: any) => c.type === "image") as { data: string; mimeType: string };
  assert.equal(img.mimeType, "image/jpeg");
  const buf = Buffer.from(img.data, "base64");
  const size = jpegSize(buf)!;
  assert.ok(size, "valid JPEG");
  assert.equal(Math.max(size.width, size.height), 1568);
  assert.equal(size.width / size.height, 2); // aspect ratio kept (3200x1600)
  assert.ok(buf.length <= 1_500_000);
  const meta = res.structuredContent as Record<string, any>;
  assert.equal(meta.bytes, buf.length);
  assert.equal(meta.attachmentId, "ATT-PNG");
  assert.ok(!JSON.stringify(meta).includes(img.data.slice(0, 40)), "no base64 in structured content");
  const small = await raw("notes_view_attachment", { id: ID.delta, attachment: "1", maxDimension: 200, maxBytes: 10_000 });
  const sb = Buffer.from((small.content.find((c: any) => c.type === "image") as any).data, "base64");
  assert.ok(sb.length <= 10_000);
  assert.ok(Math.max(jpegSize(sb)!.width, jpegSize(sb)!.height) <= 200);
  assert.deepEqual(readdirSync(tmpdir()).filter((n) => n.startsWith("icloud-mcp-notes-view-")), before);
  await assert.rejects(call("notes_view_attachment", { id: ID.delta, attachment: "ATT-PDF" }), /Not an image/);
  await assert.rejects(call("notes_view_attachment", { id: ID.delta, attachment: "ATT-LINK" }), NotFoundError);
});

test("notes_read_table: rows x columns, removed row skipped, markdown escaping, truncation", async () => {
  const r = await call("notes_read_table", { id: ID.delta });
  assert.equal(r.tables.length, 1);
  const t = r.tables[0];
  assert.deepEqual([t.attachmentId, t.index, t.rows, t.columns], ["ATT-TABLE", 3, 3, 2]);
  assert.deepEqual(t.cells, [["h1", "h2"], ["a|b", "multi\nline"], ["é😀", ""]]);
  assert.equal(t.markdown, "| h1 | h2 |\n| --- | --- |\n| a\\|b | multi<br>line |\n| é😀 |  |");
  assert.equal(t.truncated, false);
  const cut = (await call("notes_read_table", { id: ID.delta, attachment: "ATT-TABLE", maxCells: 4 })).tables[0];
  assert.equal(cut.cells.length, 2);
  assert.equal(cut.truncated, true);
  assert.equal(cut.rows, 3);
  assert.equal((await call("notes_read_table", { id: ID.delta, attachment: "3" })).tables.length, 1);
  await assert.rejects(call("notes_read_table", { id: ID.delta, attachment: "ATT-PNG" }), /not a table/);
  assert.deepEqual((await call("notes_read_table", { id: ID.alpha })).tables, []);
  assert.equal((await call("notes_read_table", { id: ID.gamma })).locked, true);
});

test("decodeTable: removed columns, wide tables and bad input", () => {
  const wide = decodeTable(tableBlob({ cells: [["a", "b", "c"], ["d", "e", "f"]], removedColumn: true, removedRow: true }));
  assert.deepEqual([wide.rowCount, wide.columnCount], [2, 3]);
  assert.deepEqual(wide.cells, [["a", "b", "c"], ["d", "e", "f"]]);
  const one = decodeTable(tableBlob({ cells: [["only"]] }));
  assert.deepEqual(one.cells, [["only"]]);
  assert.throws(() => decodeTable(Buffer.from("not gzip")), TableDecodeError);
  assert.throws(() => decodeTable(gzipSync(Buffer.from([0x10, 0x00]))), TableDecodeError);
  assert.throws(() => decodeTable(gzipSync(Buffer.from(fBytes(2, [...fVarint(1, 0), ...fBytes(3, fStr(4, "x"))])))), /ICTable/);
});

test("notes_read_table: a corrupt table is reported with an error, never guessed", async () => {
  const d = new DatabaseSync(fx.db);
  d.prepare("UPDATE ZICCLOUDSYNCINGOBJECT SET ZMERGEABLEDATA1 = ? WHERE ZIDENTIFIER = 'ATT-TABLE'").run(Buffer.from("garbage"));
  d.close();
  try {
    const t = (await call("notes_read_table", { id: ID.delta })).tables[0];
    assert.match(t.error, /could not be decoded/);
    assert.deepEqual([t.rows, t.columns, t.cells], [0, 0, []]);
  } finally {
    const d2 = new DatabaseSync(fx.db);
    d2.prepare("UPDATE ZICCLOUDSYNCINGOBJECT SET ZMERGEABLEDATA1 = ? WHERE ZIDENTIFIER = 'ATT-TABLE'").run(tableBlob({ cells: [["h1", "h2"], ["a|b", "multi\nline"], ["é😀", ""]], removedRow: true }));
    d2.close();
  }
});

test("notes_list_tags: counts per tag (case-insensitive), filter by tag, no tags without hashtags", async () => {
  const r = await call("notes_list_tags");
  assert.deepEqual(r.tags, [{ tag: "Project", noteCount: 2 }, { tag: "todo", noteCount: 1 }]);
  const one = await call("notes_list_tags", { tag: "#PROJECT" });
  assert.deepEqual(one.notes.items.map((n: any) => n.title), ["Tagged two", "Tagged"]);
  assert.equal(one.notes.total, 2);
  assert.deepEqual((await call("notes_list_tags", { tag: "nothing" })).notes.items, []);
  const page = await call("notes_list_tags", { limit: 1 });
  assert.equal(page.tags.length, 1);
  assert.equal(page.hasMore, true);
});

test("notes_read: hashtags and mentions appear as their text (inline attachments)", async () => {
  const r = await call("notes_read", { id: ID.tagged });
  assert.equal(r.text, "Tagged\nhello #Project and @Dana then #todo done");
  assert.match(r.markdown, /hello #Project and @Dana then #todo done/);
  // a note without inline attachments is unchanged
  assert.equal((await call("notes_read", { id: ID.alpha })).text, "Alpha\nbody");
});

test("notes_list_pinned: pinned notes only, newest first, paginated, account filter", async () => {
  const r = await call("notes_list_pinned");
  assert.equal(r.total, 2);
  assert.deepEqual(r.items.map((n: any) => [n.title, n.pinned]), [["Tagged", true], ["Alpha", true]]);
  const p = await call("notes_list_pinned", { limit: 1, offset: 1 });
  assert.deepEqual([p.items.length, p.hasMore], [1, false]);
  assert.equal((await call("notes_list_pinned", { account: "iCloud" })).total, 2);
  assert.equal((await call("notes_list_pinned", { account: "Nope" })).total, 0);
});

test("unsupported schemas fail with a clear message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-notes-old-"));
  try {
    const p = join(dir, "NoteStore.sqlite");
    const db = new DatabaseSync(p);
    db.exec(`
      CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER);
      CREATE TABLE ZICCLOUDSYNCINGOBJECT (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZFOLDER INTEGER, ZOWNER INTEGER, ZIDENTIFIER VARCHAR, ZTITLE1 VARCHAR, ZTITLE2 VARCHAR, ZCREATIONDATE1 REAL, ZMODIFICATIONDATE1 REAL);
      CREATE TABLE ZICNOTEDATA (Z_PK INTEGER PRIMARY KEY, ZNOTE INTEGER, ZDATA BLOB);
      INSERT INTO Z_PRIMARYKEY (Z_ENT, Z_NAME) VALUES (12,'ICNote'),(15,'ICFolder');
    `);
    db.close();
    await assert.rejects(call("notes_list_shared", {}, { dbPath: p }), /not supported by this Notes database version \(missing columns ZSERVERSHAREDATA\)/);
    await assert.rejects(call("notes_list_pinned", {}, { dbPath: p }), /missing columns ZISPINNED/);
    assert.deepEqual((await call("notes_list_tags", {}, { dbPath: p })).tags, []); // no inline attachment entity: no tags
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
