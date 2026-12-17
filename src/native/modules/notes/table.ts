// Decoder for Apple Notes tables (attachment type com.apple.notes.table), stored as a CRDT protobuf in
// ZICCLOUDSYNCINGOBJECT.ZMERGEABLEDATA1 (gzip). Layout reverse-engineered from the observed format (macOS 26 database):
//   MergableDataProto { MergableDataObject object = 2 }       MergableDataObject { Data data = 3 }
//   Data  { repeated Entry entry = 3; repeated string key_item = 4; repeated string type_item = 5; repeated bytes uuid_item = 6 }
//   Entry { Register register = 1; List list = 5; Dictionary dictionary = 6; Note note = 10; CustomMap custom_map = 13; OrderedSet ordered_set = 16 }
//   CustomMap { int type_index = 1; repeated { int key_index = 1; ObjectID value = 2 } map = 3 }    (type_item[type_index], key_item[key_index])
//   ObjectID { uint64 unsigned = 2; string text = 4; int object_index = 6 }
//   OrderedSet { Ordering ordering = 1 { Array array = 1 { Note text = 1; repeated { index = 1; bytes uuid = 2 } attachment = 2 }; Dictionary contents = 2 }; Dictionary elements = 2 }
//   Dictionary { repeated { ObjectID key = 1; ObjectID value = 2 } element = 1 }
// Table root = custom_map "com.apple.notes.ICTable" with keys crRows / crColumns (ordered sets of row / column ids) and
// cellColumns (dictionary: column id -> dictionary: row id -> cell Note). Cell text is Note.field 2.
// Anything that does not match this shape throws TableDecodeError: a wrong table is worse than no table.
import { unzipSync } from "node:zlib";
import { readFields, type ProtoField } from "./protobuf.js";

export class TableDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TableDecodeError";
  }
}

export interface DecodedTable {
  rowCount: number;
  columnCount: number;
  /** cells[row][column], empty string for empty cells. */
  cells: string[][];
}

const MAX_RAW = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: false });
const bytesOf = (f: ProtoField[], n: number): Uint8Array | undefined => f.find((x) => x.field === n && x.wire === 2)?.bytes;
const allBytes = (f: ProtoField[], n: number): Uint8Array[] => f.filter((x) => x.field === n && x.wire === 2).map((x) => x.bytes!);
const numOf = (f: ProtoField[], n: number): number | undefined => f.find((x) => x.field === n && x.wire === 0)?.num;

interface ObjRef { index?: number; unsigned?: number }
function objRef(b: Uint8Array | undefined): ObjRef {
  if (!b) return {};
  const f = readFields(b);
  return { index: numOf(f, 6), unsigned: numOf(f, 2) };
}

type Entry =
  | { kind: "custom_map"; type: string; map: Map<string, ObjRef> }
  | { kind: "dictionary"; items: { key: ObjRef; value: ObjRef }[] }
  | { kind: "ordered_set"; order: { index: number; uuid: string }[]; contents: { key: ObjRef; value: ObjRef }[]; elements: ObjRef[] }
  | { kind: "note"; text: string }
  | { kind: "other" };

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

function dictItems(b: Uint8Array | undefined): { key: ObjRef; value: ObjRef }[] {
  if (!b) return [];
  return allBytes(readFields(b), 1).map((e) => {
    const f = readFields(e);
    return { key: objRef(bytesOf(f, 1)), value: objRef(bytesOf(f, 2)) };
  });
}

/** Decode the gzip'd ZMERGEABLEDATA1 blob of a table attachment. */
export function decodeTable(zdata: Uint8Array): DecodedTable {
  let raw: Uint8Array;
  try {
    raw = unzipSync(zdata, { maxOutputLength: MAX_RAW });
  } catch (err) {
    throw new TableDecodeError(`not a gzip stream: ${(err as Error).message}`);
  }
  try {
    return decodeTableProto(raw);
  } catch (err) {
    if (err instanceof TableDecodeError) throw err;
    throw new TableDecodeError(`malformed table data: ${(err as Error).message}`);
  }
}

export function decodeTableProto(raw: Uint8Array): DecodedTable {
  const obj = bytesOf(readFields(raw), 2);
  const data = obj && bytesOf(readFields(obj), 3);
  if (!data) throw new TableDecodeError("no mergeable data object");
  const d = readFields(data);
  const keys = allBytes(d, 4).map((b) => utf8.decode(b));
  const types = allBytes(d, 5).map((b) => utf8.decode(b));
  const uuids = allBytes(d, 6).map(hex);
  const entries: Entry[] = allBytes(d, 3).map((eb): Entry => {
    const e = readFields(eb);
    const cm = bytesOf(e, 13);
    if (cm) {
      const f = readFields(cm);
      const map = new Map<string, ObjRef>();
      for (const m of allBytes(f, 3)) {
        const mf = readFields(m);
        const k = keys[numOf(mf, 1) ?? -1];
        if (k !== undefined) map.set(k, objRef(bytesOf(mf, 2)));
      }
      return { kind: "custom_map", type: types[numOf(f, 1) ?? -1] ?? "", map };
    }
    const dict = bytesOf(e, 6);
    if (dict) return { kind: "dictionary", items: dictItems(dict) };
    const note = bytesOf(e, 10);
    if (note) return { kind: "note", text: utf8.decode(bytesOf(readFields(note), 2) ?? new Uint8Array()) };
    const os = bytesOf(e, 16);
    if (os) {
      const f = readFields(os);
      const ordering = readFields(bytesOf(f, 1) ?? new Uint8Array());
      const array = readFields(bytesOf(ordering, 1) ?? new Uint8Array());
      const order = allBytes(array, 2).map((a) => {
        const af = readFields(a);
        return { index: numOf(af, 1) ?? 0, uuid: hex(bytesOf(af, 2) ?? new Uint8Array()) };
      });
      return { kind: "ordered_set", order, contents: dictItems(bytesOf(ordering, 2)), elements: dictItems(bytesOf(f, 2)).map((x) => x.key) };
    }
    return { kind: "other" };
  });

  const root = entries[0];
  if (!root || root.kind !== "custom_map" || root.type !== "com.apple.notes.ICTable") throw new TableDecodeError("root object is not an ICTable");
  const at = (r: ObjRef | undefined): Entry | undefined => (r?.index === undefined ? undefined : entries[r.index]);

  /** Identity of an NSUUID object (custom_map with a UUIDIndex pointing into uuid_item). */
  const uuidOf = (r: ObjRef | undefined): string | null => {
    const e = at(r);
    if (!e || e.kind !== "custom_map" || e.type !== "com.apple.CRDT.NSUUID") return null;
    const i = e.map.get("UUIDIndex")?.unsigned;
    return i === undefined ? null : uuids[i] ?? null;
  };

  /** Ordered list of live ids (row or column), via the ordered set stored under `name`. */
  const axis = (name: string): string[] => {
    const e = at(root.map.get(name));
    if (!e || e.kind !== "ordered_set") throw new TableDecodeError(`table has no ${name}`);
    const alias = new Map<string, string>();
    for (const c of e.contents) {
      const from = uuidOf(c.key);
      const to = uuidOf(c.value);
      if (from && to) alias.set(from, to);
    }
    const live = new Set(e.elements.map((k) => uuidOf(k)).filter((x): x is string => x !== null));
    const out: string[] = [];
    for (const o of [...e.order].sort((a, b) => a.index - b.index)) {
      const real = alias.get(o.uuid);
      if (real === undefined) continue; // removed row/column
      if (e.elements.length > 0 && !live.has(o.uuid)) continue;
      out.push(real);
    }
    if (new Set(out).size !== out.length) throw new TableDecodeError(`duplicate ids in ${name}`);
    return out;
  };

  const rows = axis("crRows");
  const cols = axis("crColumns");
  const rowIdx = new Map(rows.map((r, i) => [r, i]));
  const colIdx = new Map(cols.map((c, i) => [c, i]));
  const cells: string[][] = rows.map(() => cols.map(() => ""));

  const cc = at(root.map.get("cellColumns"));
  if (!cc || cc.kind !== "dictionary") throw new TableDecodeError("table has no cellColumns");
  for (const col of cc.items) {
    const cid = uuidOf(col.key);
    const rowsDict = at(col.value);
    if (cid === null || !rowsDict || rowsDict.kind !== "dictionary") throw new TableDecodeError("cell column does not resolve");
    const ci = colIdx.get(cid);
    for (const cell of rowsDict.items) {
      const rid = uuidOf(cell.key);
      if (rid === null) throw new TableDecodeError("cell row does not resolve");
      const ri = rowIdx.get(rid);
      if (ci === undefined || ri === undefined) continue; // cell of a removed row or column
      const n = at(cell.value);
      if (n && n.kind === "note") cells[ri]![ci] = n.text;
    }
  }
  if (rows.length === 0 || cols.length === 0) throw new TableDecodeError("table has no rows or no columns");
  return { rowCount: rows.length, columnCount: cols.length, cells };
}

/** Render a table as a markdown table (first row as header). Pipes and newlines inside cells are escaped. */
export function tableToMarkdown(t: DecodedTable): string {
  const esc = (s: string): string => s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
  const line = (r: string[]): string => `| ${r.map(esc).join(" | ")} |`;
  const [head, ...rest] = t.cells;
  return [line(head!), `| ${head!.map(() => "---").join(" | ")} |`, ...rest.map(line)].join("\n");
}
