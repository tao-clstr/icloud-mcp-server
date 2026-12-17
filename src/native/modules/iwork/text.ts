// Text extraction from iWork archives (.iwa), and a JPEG size probe.
//
// Decompressed .iwa = repeated { varint length; ArchiveInfo; payloads }:
//   ArchiveInfo { uint64 identifier = 1; repeated MessageInfo message_infos = 2 }
//   MessageInfo { uint32 type = 1; repeated uint32 version = 2; uint32 length = 3; ... }
// The payloads of the message_infos follow the ArchiveInfo, back to back.
// Message types used here (stable across Pages/Numbers/Keynote 10-14):
//   2001  TSWP.StorageArchive: { kind = 1; style = 2; repeated string text = 3 }  -> body text, text boxes, shapes
//   6005  TST.TableDataList:   { listType = 1; nextID = 2; repeated ListEntry entries = 3 }, ListEntry { key = 1; refcount = 2; string = 3 }
//         listType 1 = the string table of a Numbers table (every distinct text cell value, NOT in cell order)
// Not decoded: the cell grid of Numbers tables (TST.TableModelArchive tiles, version-dependent binary cell storage), so
// numbers, formulas and the position of strings are unavailable.
import { decodeIwa } from "./snappy.js";
import { readFields, readVarint, type Field } from "./protobuf.js";

export const TYPE_STORAGE = 2001;
export const TYPE_TABLE_DATA_LIST = 6005;

export interface IwaMessage { identifier: number; type: number; payload: Uint8Array }

/** Split a decompressed .iwa into its messages. */
export function parseIwaMessages(data: Uint8Array): IwaMessage[] {
  const out: IwaMessage[] = [];
  let pos = 0;
  while (pos < data.length) {
    const l = readVarint(data, pos);
    pos = l.next;
    if (l.value === 0) break;
    if (pos + l.value > data.length) break; // truncated tail: keep what was read
    const info = readFields(data.subarray(pos, pos + l.value));
    pos += l.value;
    const identifier = info.find((f) => f.field === 1)?.num ?? 0;
    for (const f of info) {
      if (f.field !== 2 || !f.bytes) continue;
      const mi = readFields(f.bytes);
      const type = mi.find((x) => x.field === 1)?.num ?? 0;
      const length = mi.find((x) => x.field === 3)?.num ?? 0;
      if (pos + length > data.length) return out;
      out.push({ identifier, type, payload: data.subarray(pos, pos + length) });
      pos += length;
    }
  }
  return out;
}

const decoder = new TextDecoder("utf-8", { fatal: false });
const str = (f: Field): string => decoder.decode(f.bytes ?? new Uint8Array());

/** Clean one text run: object-replacement characters (inline images, tables) dropped, line/paragraph separators to \n. */
export function cleanText(s: string): string {
  return s.replace(/\uFFFC/g, "").replace(/[\u2028\u2029\r]/g, "\n").replace(/\u0000/g, "");
}

export interface ExtractedTexts { storages: string[]; tableStrings: string[] }

/** Text storages and Numbers string-table entries of one decompressed .iwa, in file order. */
export function extractTexts(data: Uint8Array): ExtractedTexts {
  const storages: string[] = [];
  const tableStrings: string[] = [];
  for (const m of parseIwaMessages(data)) {
    try {
      if (m.type === TYPE_STORAGE) {
        const t = readFields(m.payload).filter((f) => f.field === 3 && f.wire === 2).map((f) => cleanText(str(f))).join("");
        if (t.trim() !== "") storages.push(t);
      } else if (m.type === TYPE_TABLE_DATA_LIST) {
        const fields = readFields(m.payload);
        if ((fields.find((f) => f.field === 1)?.num ?? 0) !== 1) continue;
        for (const e of fields) {
          if (e.field !== 3 || !e.bytes) continue;
          const s = readFields(e.bytes).find((f) => f.field === 3 && f.wire === 2);
          if (s) {
            const t = cleanText(str(s));
            if (t.trim() !== "") tableStrings.push(t);
          }
        }
      }
    } catch {
      // A message we cannot parse is skipped; the others stay readable.
    }
  }
  return { storages, tableStrings };
}

/** Files that never hold document text (styles, view state, calculation engine, metadata). */
const SKIP_IWA = /^Index\/(Metadata|DocumentStylesheet|ViewState|CalculationEngine|AnnotationAuthorStorage|DocumentMetadata|OperationStorage|ActivityStream|Tables\/HeaderStorage)\.iwa$/;

/** Natural reading order of the .iwa files that can hold text: Document, then Slide-N, then Tables, then the rest. */
export function textIwaOrder(names: string[]): string[] {
  const iwa = names.filter((n) => n.startsWith("Index/") && n.endsWith(".iwa") && !SKIP_IWA.test(n));
  const rank = (n: string): number => (n === "Index/Document.iwa" ? 0 : /^Index\/Slide/.test(n) ? 1 : /^Index\/Tables\//.test(n) ? 2 : 3);
  const num = (n: string): number => Number(/(\d+)\.iwa$/.exec(n)?.[1] ?? -1);
  return iwa.sort((a, b) => rank(a) - rank(b) || num(a) - num(b) || a.localeCompare(b));
}

export interface ReadTextResult { skippedCount: number; fileCount: number; storageCount: number; tableStringCount: number; text: string }

export function readDocumentText(pkg: { names: string[]; read(n: string, max: number): Uint8Array }, maxIwaBytes = 256 * 1024 * 1024): ReadTextResult {
  const parts: string[] = [];
  const strings: string[] = [];
  let storageCount = 0;
  const files = textIwaOrder(pkg.names);
  let skippedCount = 0;
  let lastError: unknown;
  for (const name of files) {
    let t: ExtractedTexts;
    try {
      t = extractTexts(decodeIwa(pkg.read(name, maxIwaBytes), maxIwaBytes));
    } catch (e) {
      // e.g. an archive compressed with another codec: skip it, the others stay readable.
      skippedCount++;
      lastError = e;
      continue;
    }
    storageCount += t.storages.length;
    parts.push(...t.storages);
    strings.push(...t.tableStrings);
  }
  if (files.length > 0 && skippedCount === files.length) throw lastError;
  const text = [...parts, ...(strings.length ? ["", "[Numbers string table]", ...strings] : [])].join("\n");
  return { skippedCount, fileCount: files.length, storageCount, tableStringCount: strings.length, text };
}

/** Width and height of a JPEG from its first SOFn marker, or null. */
export function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1]!;
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (b[i + 5]! << 8) | b[i + 6]!, width: (b[i + 7]! << 8) | b[i + 8]! };
    }
    i += 2 + len;
  }
  return null;
}
