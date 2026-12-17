// Synthetic NoteStore.sqlite builder + protobuf encoder for the Notes tests. All data is made up at run time.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, deflateSync } from "node:zlib";

// ---- protobuf encoder (test only) ------------------------------------------------------------------------------------
export function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 128) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
const tag = (field: number, wire: number) => varint(field * 8 + wire);
export const fVarint = (field: number, n: number): number[] => [...tag(field, 0), ...varint(n)];
export const fBytes = (field: number, b: Uint8Array | number[]): number[] => [...tag(field, 2), ...varint(b.length), ...b];
export const fStr = (field: number, s: string): number[] => fBytes(field, Buffer.from(s, "utf8"));

export interface RunSpec {
  length: number;
  style?: number;
  indent?: number;
  done?: boolean;
  weight?: number;
  strike?: boolean;
  link?: string;
  attachment?: { id: string; uti: string };
}

export function encodeRun(r: RunSpec): number[] {
  const out: number[] = fVarint(1, r.length);
  if (r.style !== undefined) {
    let ps = fVarint(1, r.style);
    if (r.indent) ps = [...ps, ...fVarint(4, r.indent)];
    if (r.done !== undefined) ps = [...ps, ...fBytes(5, [...fBytes(1, [1, 2, 3, 4]), ...fVarint(2, r.done ? 1 : 0)])];
    out.push(...fBytes(2, ps));
  }
  if (r.weight) out.push(...fVarint(5, r.weight));
  if (r.strike) out.push(...fVarint(7, 1));
  if (r.link) out.push(...fStr(9, r.link));
  if (r.attachment) out.push(...fBytes(12, [...fStr(1, r.attachment.id), ...fStr(2, r.attachment.uti)]));
  return out;
}

/** Encode a note payload: NoteStoreProto{2: Document{2: version, 3: Note{2: text, 5: runs}}}. */
export function encodeNote(text: string, runs: RunSpec[] = []): Uint8Array {
  const note = [...fStr(2, text), ...runs.flatMap((r) => fBytes(5, encodeRun(r)))];
  const doc = [...fVarint(2, 0), ...fBytes(3, note)];
  return Uint8Array.from(fBytes(2, doc));
}
export const gz = (b: Uint8Array): Buffer => gzipSync(b);
export const zl = (b: Uint8Array): Buffer => deflateSync(b);

// ---- fixture database ------------------------------------------------------------------------------------------------
/** Apple seconds for a UTC ISO date. */
export const apple = (iso: string): number => Date.parse(iso) / 1000 - 978307200;

export const STORE_UUID = "AAAAAAAA-0000-4000-8000-000000000001";
export const IDS = {
  hello: "11111111-1111-4111-8111-111111111111",
  accents: "22222222-2222-4222-8222-222222222222",
  long: "33333333-3333-4333-8333-333333333333",
  locked: "44444444-4444-4444-8444-444444444444",
  deleted: "55555555-5555-4555-8555-555555555555",
  trashed: "66666666-6666-4666-8666-666666666666",
  withAtt: "77777777-7777-4777-8777-777777777777",
  rich: "88888888-8888-4888-8888-888888888888",
  broken: "99999999-9999-4999-8999-999999999999",
  zlibNote: "AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA",
  local: "BBBBBBBB-2222-4222-8222-BBBBBBBBBBBB",
} as const;
export const LONG_TEXT = `Long note\n${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(2000)}FINAL-MARKER`;

export interface NotesFixture { path: string; db: DatabaseSync; cleanup(): void }

export function createNotesFixture(): NotesFixture {
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-notes-"));
  const path = join(dir, "NoteStore.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER);
    CREATE TABLE Z_METADATA (Z_VERSION INTEGER PRIMARY KEY, Z_UUID VARCHAR(255), Z_PLIST BLOB);
    CREATE TABLE ZICCLOUDSYNCINGOBJECT (
      Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER,
      ZMARKEDFORDELETION INTEGER, ZISPASSWORDPROTECTED INTEGER, ZISPINNED INTEGER, ZFOLDERTYPE INTEGER,
      ZFOLDER INTEGER, ZPARENT INTEGER, ZOWNER INTEGER, ZNOTE INTEGER, ZMEDIA INTEGER,
      ZCREATIONDATE1 REAL, ZMODIFICATIONDATE1 REAL, ZFILESIZE INTEGER,
      ZIDENTIFIER VARCHAR, ZTITLE1 VARCHAR, ZTITLE2 VARCHAR, ZTITLE VARCHAR, ZSNIPPET VARCHAR, ZNAME VARCHAR,
      ZFILENAME VARCHAR, ZTYPEUTI VARCHAR
    );
    CREATE TABLE ZICNOTEDATA (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZNOTE INTEGER, ZDATA BLOB);
    INSERT INTO Z_PRIMARYKEY (Z_ENT, Z_NAME) VALUES (5,'ICAttachment'),(11,'ICMedia'),(12,'ICNote'),(14,'ICAccount'),(15,'ICFolder');
    INSERT INTO Z_METADATA (Z_VERSION, Z_UUID) VALUES (1, '${STORE_UUID}');
  `);
  const obj = db.prepare(`INSERT INTO ZICCLOUDSYNCINGOBJECT (Z_PK, Z_ENT, ZMARKEDFORDELETION, ZISPASSWORDPROTECTED, ZISPINNED, ZFOLDERTYPE, ZFOLDER, ZPARENT, ZOWNER, ZNOTE, ZMEDIA, ZCREATIONDATE1, ZMODIFICATIONDATE1, ZFILESIZE, ZIDENTIFIER, ZTITLE1, ZTITLE2, ZTITLE, ZSNIPPET, ZNAME, ZFILENAME, ZTYPEUTI)
    VALUES (:pk, :ent, :del, :lock, :pin, :ftype, :folder, :parent, :owner, :note, :media, :cdate, :mdate, :size, :id, :t1, :t2, :t, :snip, :name, :fname, :uti)`);
  const row = (o: Record<string, string | number | null>) => obj.run({ pk: null, ent: null, del: null, lock: null, pin: null, ftype: null, folder: null, parent: null, owner: null, note: null, media: null, cdate: null, mdate: null, size: null, id: null, t1: null, t2: null, t: null, snip: null, name: null, fname: null, uti: null, ...o });
  // accounts
  row({ pk: 1, ent: 14, name: "iCloud", id: "ACC-ICLOUD" });
  row({ pk: 2, ent: 14, name: "On My Mac", id: "ACC-LOCAL" });
  // folders
  row({ pk: 10, ent: 15, ftype: 0, owner: 1, t2: "Notes", id: "FOLDER-NOTES" });
  row({ pk: 11, ent: 15, ftype: 0, owner: 1, t2: "Projects", id: "FOLDER-PROJ" });
  row({ pk: 12, ent: 15, ftype: 0, owner: 1, parent: 11, t2: "2026", id: "FOLDER-2026" });
  row({ pk: 13, ent: 15, ftype: 1, owner: 1, t2: "Recently Deleted", id: "FOLDER-TRASH" });
  row({ pk: 14, ent: 15, ftype: 0, owner: 2, t2: "Notes", id: "FOLDER-LOCAL" });

  const addNote = (pk: number, id: string, title: string, folder: number, mdate: string, data: Buffer | null, extra: Record<string, string | number | null> = {}) => {
    row({ pk, ent: 12, id, t1: title, snip: `snippet of ${title}`, folder, cdate: apple("2026-01-01T00:00:00Z"), mdate: apple(mdate), del: 0, lock: 0, pin: 0, ...extra });
    if (data) db.prepare("INSERT INTO ZICNOTEDATA (ZNOTE, ZDATA) VALUES (?, ?)").run(pk, data);
  };
  const plain = (t: string) => gz(encodeNote(t));
  addNote(100, IDS.hello, "Hello", 10, "2026-03-01T10:00:00Z", plain("Hello\nWorld line"));
  addNote(101, IDS.accents, "Café ☕ naïve", 10, "2026-03-02T10:00:00Z", plain("Café ☕ naïve\nEmoji 😀 and 日本語 text"));
  addNote(102, IDS.long, "Long note", 11, "2026-03-03T10:00:00Z", plain(LONG_TEXT));
  addNote(103, IDS.locked, "Secret", 10, "2026-03-04T10:00:00Z", Buffer.from("not gzip: encrypted"), { lock: 1 });
  addNote(104, IDS.deleted, "Marked deleted", 10, "2026-03-05T10:00:00Z", plain("x"), { del: 1 });
  addNote(105, IDS.trashed, "In trash", 13, "2026-03-06T10:00:00Z", plain("trash body"));
  const attText = `Photo note\nsee \uFFFC end`;
  addNote(106, IDS.withAtt, "Photo note", 12, "2026-03-07T10:00:00Z", gz(encodeNote(attText, [{ length: 11 }, { length: 1, attachment: { id: "ATT-1", uti: "public.jpeg" } }, { length: attText.length - 12 }])));
  row({ pk: 200, ent: 11, media: null, fname: "photo.jpg", size: 2048, id: "MEDIA-1" });
  row({ pk: 201, ent: 5, note: 106, media: 200, uti: "public.jpeg", t: "Photo", id: "ATT-1" });
  row({ pk: 202, ent: 5, note: 106, uti: "com.adobe.pdf", t: "scan.pdf", size: 4096, id: "ATT-2" });
  // rich formatting, run lengths in UTF-16 units
  const rich = "Title\nHeading\nbold and italic plain\nitem one\nitem two\nstep a\nstep b\ntodo open\ntodo done\ncode line\nlink text\n";
  const lens = rich.split("\n").map((l) => l.length + 1);
  addNote(107, IDS.rich, "Title", 10, "2026-03-08T10:00:00Z", zl(encodeNote(rich, [
    { length: lens[0]!, style: 0 }, { length: lens[1]!, style: 1 },
    { length: 4, weight: 1 }, { length: 5 }, { length: 6, weight: 2 }, { length: lens[2]! - 15 },
    { length: lens[3]!, style: 100 }, { length: lens[4]!, style: 100 }, { length: lens[5]!, style: 102 }, { length: lens[6]!, style: 102 },
    { length: lens[7]!, style: 103, done: false }, { length: lens[8]!, style: 103, done: true }, { length: lens[9]!, style: 4 },
    { length: lens[10]!, link: "https://example.com/x" },
  ])));
  addNote(108, IDS.broken, "Broken", 10, "2026-03-09T10:00:00Z", Buffer.from([1, 2, 3, 4]));
  addNote(109, IDS.zlibNote, "Zlib note", 10, "2026-03-10T10:00:00Z", zl(encodeNote("Zlib note\nbody via zlib")));
  addNote(110, IDS.local, "Local note", 14, "2026-03-11T10:00:00Z", plain("Local note\nlives on this Mac"));
  return { path, db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
