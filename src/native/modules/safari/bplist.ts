// Minimal reader for Apple binary property lists ("bplist00"). Needed because `plutil -convert json` refuses
// Safari's Bookmarks.plist (it contains <date> and <data> values, which JSON cannot represent).
// Read-only, pure, bounded (size, object count, nesting depth). Supports the types Safari uses.
import { InvalidInputError } from "../../lib/errors.js";

export type PlistValue = null | boolean | number | bigint | string | Date | Uint8Array | PlistValue[] | { [key: string]: PlistValue };
export type PlistDict = { [key: string]: PlistValue };

const APPLE_EPOCH_MS = 978307200 * 1000;
const MAX_DEPTH = 64;
const MAX_OBJECTS = 2_000_000;

export function isBinaryPlist(buf: Uint8Array): boolean {
  return buf.length >= 8 && Buffer.from(buf.subarray(0, 6)).toString("latin1") === "bplist";
}

export function parseBinaryPlist(input: Uint8Array): PlistValue {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!isBinaryPlist(buf)) throw new InvalidInputError("Not a binary property list (expected a bplist00 header).");
  if (buf.length < 8 + 32) throw new InvalidInputError("Truncated binary property list.");
  const t = buf.length - 32;
  const offsetSize = buf.readUInt8(t + 6);
  const refSize = buf.readUInt8(t + 7);
  const numObjects = Number(buf.readBigUInt64BE(t + 8));
  const topObject = Number(buf.readBigUInt64BE(t + 16));
  const tableOffset = Number(buf.readBigUInt64BE(t + 24));
  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8) throw new InvalidInputError("Corrupt binary property list (bad trailer).");
  if (numObjects < 1 || numObjects > MAX_OBJECTS || topObject >= numObjects) throw new InvalidInputError("Corrupt binary property list (bad object count).");
  if (tableOffset + numObjects * offsetSize > t) throw new InvalidInputError("Corrupt binary property list (bad offset table).");

  const readUInt = (pos: number, size: number): number => {
    if (pos + size > t) throw new InvalidInputError("Corrupt binary property list (read past end).");
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + buf[pos + i]!;
    return v;
  };
  const offsetOf = (idx: number): number => {
    if (idx >= numObjects) throw new InvalidInputError("Corrupt binary property list (bad object reference).");
    const off = readUInt(tableOffset + idx * offsetSize, offsetSize);
    if (off < 8 || off >= t) throw new InvalidInputError("Corrupt binary property list (bad object offset).");
    return off;
  };

  /** Returns [count, offset of first payload byte] for variable-length markers. */
  const lengthOf = (pos: number, nibble: number): [number, number] => {
    if (nibble !== 0xf) return [nibble, pos + 1];
    const m = buf[pos + 1]!;
    if (m >> 4 !== 0x1) throw new InvalidInputError("Corrupt binary property list (bad length marker).");
    const size = 1 << (m & 0xf);
    return [readUInt(pos + 2, size), pos + 2 + size];
  };

  const parse = (idx: number, depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw new InvalidInputError("Binary property list nested too deeply.");
    const pos = offsetOf(idx);
    const marker = buf[pos]!;
    const kind = marker >> 4;
    const low = marker & 0xf;
    switch (kind) {
      case 0x0:
        if (low === 0x8) return false;
        if (low === 0x9) return true;
        return null;
      case 0x1: {
        const size = 1 << low;
        if (size > 8) {
          if (size === 16) return buf.readBigInt64BE(pos + 9);
          throw new InvalidInputError("Unsupported integer size in property list.");
        }
        if (size === 8) {
          const v = buf.readBigInt64BE(pos + 1);
          return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
        }
        return readUInt(pos + 1, size);
      }
      case 0x2:
        return low === 2 ? buf.readFloatBE(pos + 1) : buf.readDoubleBE(pos + 1);
      case 0x3:
        return new Date(APPLE_EPOCH_MS + buf.readDoubleBE(pos + 1) * 1000);
      case 0x4: {
        const [n, start] = lengthOf(pos, low);
        if (start + n > t) throw new InvalidInputError("Corrupt binary property list (data past end).");
        return new Uint8Array(buf.subarray(start, start + n));
      }
      case 0x5: {
        const [n, start] = lengthOf(pos, low);
        if (start + n > t) throw new InvalidInputError("Corrupt binary property list (string past end).");
        return buf.toString("latin1", start, start + n);
      }
      case 0x6: {
        const [n, start] = lengthOf(pos, low);
        if (start + n * 2 > t) throw new InvalidInputError("Corrupt binary property list (string past end).");
        const swapped = Buffer.from(buf.subarray(start, start + n * 2)).swap16();
        return swapped.toString("utf16le");
      }
      case 0x8:
        return readUInt(pos + 1, low + 1);
      case 0xa:
      case 0xc: {
        const [n, start] = lengthOf(pos, low);
        const out: PlistValue[] = [];
        for (let i = 0; i < n; i++) out.push(parse(readUInt(start + i * refSize, refSize), depth + 1));
        return out;
      }
      case 0xd: {
        const [n, start] = lengthOf(pos, low);
        const out: PlistDict = Object.create(null) as PlistDict;
        for (let i = 0; i < n; i++) {
          const k = parse(readUInt(start + i * refSize, refSize), depth + 1);
          const v = parse(readUInt(start + (n + i) * refSize, refSize), depth + 1);
          if (typeof k === "string" && k !== "__proto__") out[k] = v;
        }
        return out;
      }
      default:
        throw new InvalidInputError(`Unsupported property list object type 0x${kind.toString(16)}.`);
    }
  };

  return parse(topObject, 0);
}
