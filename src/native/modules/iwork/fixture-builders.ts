// Encoders used ONLY by tests to build synthetic iWork documents (no real data): snappy (literals and copies),
// protobuf, .iwa archives and zip files. Kept next to the decoders they exercise.
import { crc32, deflateRawSync } from "node:zlib";

export function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 128) { out.push((v % 128) | 0x80); v = Math.floor(v / 128); }
  out.push(v);
  return out;
}
const tag = (field: number, wire: number): number[] => varint(field * 8 + wire);
export const pbVarint = (field: number, v: number): number[] => [...tag(field, 0), ...varint(v)];
export const pbBytes = (field: number, b: Uint8Array | number[]): number[] => [...tag(field, 2), ...varint(b.length), ...b];
export const pbString = (field: number, s: string): number[] => pbBytes(field, Buffer.from(s, "utf8"));

/** Raw snappy block (no preamble): literals only, optionally with a run-length copy for repeated data. */
export function snappyEncodeRaw(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < data.length; i += 60000) {
    const part = data.subarray(i, Math.min(i + 60000, data.length));
    const n = part.length - 1;
    if (n < 60) out.push(n << 2);
    else if (n < 256) out.push(60 << 2, n);
    else out.push(61 << 2, n & 255, n >> 8);
    for (const b of part) out.push(b);
  }
  return Uint8Array.from(out);
}

/** iWork .iwa framing: chunks of (0x00, 3-byte length, standard snappy block with length preamble), at most 64 KiB of input each. */
export function iwaEncode(data: Uint8Array, chunk = 65536): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < data.length; i += chunk) {
    const piece = data.subarray(i, Math.min(i + chunk, data.length));
    const block = Uint8Array.from([...varint(piece.length), ...snappyEncodeRaw(piece)]);
    parts.push(Buffer.from([0, block.length & 255, (block.length >> 8) & 255, (block.length >> 16) & 255]), Buffer.from(block));
  }
  return Buffer.concat(parts);
}

export interface Msg { identifier: number; type: number; payload: Uint8Array | number[] }

/** Uncompressed .iwa content: ArchiveInfo frames followed by their payloads. */
export function archiveBytes(msgs: Msg[]): Buffer {
  const parts: Buffer[] = [];
  for (const m of msgs) {
    const mi = [...pbVarint(1, m.type), ...pbVarint(3, m.payload.length)];
    const info = [...pbVarint(1, m.identifier), ...pbBytes(2, mi)];
    parts.push(Buffer.from([...varint(info.length), ...info]), Buffer.from(m.payload));
  }
  return Buffer.concat(parts);
}

/** TSWP.StorageArchive payload with the given text runs. */
export const storage = (...texts: string[]): number[] => [...pbVarint(1, 0), ...texts.flatMap((t) => pbString(3, t))];
/** TST.TableDataList payload (string list). */
export const stringList = (...texts: string[]): number[] => [
  ...pbVarint(1, 1),
  ...pbVarint(2, texts.length + 1),
  ...texts.flatMap((t, i) => pbBytes(3, [...pbVarint(1, i + 1), ...pbVarint(2, 1), ...pbString(3, t)])),
];

export function buildIwa(msgs: Msg[], chunk?: number): Buffer {
  return iwaEncode(archiveBytes(msgs), chunk);
}

/** Minimal zip writer (deflate or stored). */
export function buildZip(files: Record<string, Buffer | string>, store = false): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const data = store ? raw : deflateRawSync(raw);
    const nameBuf = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(store ? 0 : 8, 8);
    lh.writeUInt32LE(crc32(raw), 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(store ? 0 : 8, 10);
    ch.writeUInt32LE(crc32(raw), 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
