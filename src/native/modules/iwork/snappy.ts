// Snappy decoder for iWork .iwa files.
//
// An .iwa file is a sequence of chunks: 1 byte 0x00, 3 bytes little-endian compressed length, then that many bytes of a
// standard Snappy block (varint uncompressed length, then elements), WITHOUT the CRC-32C and stream identifier of the
// official framing format (Apple's variant). Each chunk is an independent block (copies never reach into a previous chunk).
// Verified on real Pages and Keynote files: the chunk payload starts with the length varint.
// Snappy block = varint length, then a sequence of elements; the low 2 bits of the tag byte select the type:
//   00 literal: len-1 in the upper 6 bits (0..59), or 60..63 = 1..4 following little-endian bytes holding len-1
//   01 copy, 1-byte offset: len = 4 + bits 2..4, offset = (bits 5..7 << 8) | next byte
//   10 copy, 2-byte little-endian offset: len = 1 + upper 6 bits
//   11 copy, 4-byte little-endian offset: len = 1 + upper 6 bits

/** Thrown for corrupt or oversized compressed data. */
export class SnappyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnappyError";
  }
}

/** Default cap on decompressed bytes (a decompression-bomb guard). */
export const DEFAULT_MAX_OUTPUT = 256 * 1024 * 1024;

class Out {
  buf = new Uint8Array(65536);
  len = 0;
  constructor(readonly limit: number) {}
  ensure(extra: number): void {
    const need = this.len + extra;
    if (need > this.limit) throw new SnappyError(`decompressed data exceeds ${this.limit} bytes`);
    if (need <= this.buf.length) return;
    let size = this.buf.length;
    while (size < need) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
}

/** Decode one raw Snappy block (no length preamble) from src[start, end) and append it to `out`. */
function decodeBlockInto(src: Uint8Array, start: number, end: number, out: Out): void {
  const base = out.len; // copies must stay inside this block
  let i = start;
  while (i < end) {
    const tag = src[i++]!;
    const type = tag & 3;
    if (type === 0) {
      let len = tag >> 2;
      if (len >= 60) {
        const n = len - 59;
        if (i + n > end) throw new SnappyError("truncated literal length");
        len = 0;
        for (let k = 0; k < n; k++) len += src[i + k]! * 2 ** (8 * k);
        i += n;
      }
      len += 1;
      if (i + len > end) throw new SnappyError("truncated literal");
      out.ensure(len);
      out.buf.set(src.subarray(i, i + len), out.len);
      out.len += len;
      i += len;
      continue;
    }
    let len: number;
    let offset: number;
    if (type === 1) {
      if (i + 1 > end) throw new SnappyError("truncated copy");
      len = 4 + ((tag >> 2) & 7);
      offset = ((tag >> 5) << 8) | src[i++]!;
    } else if (type === 2) {
      if (i + 2 > end) throw new SnappyError("truncated copy");
      len = 1 + (tag >> 2);
      offset = src[i]! | (src[i + 1]! << 8);
      i += 2;
    } else {
      if (i + 4 > end) throw new SnappyError("truncated copy");
      len = 1 + (tag >> 2);
      offset = (src[i]! | (src[i + 1]! << 8) | (src[i + 2]! << 16)) + src[i + 3]! * 2 ** 24;
      i += 4;
    }
    if (offset === 0 || offset > out.len - base) throw new SnappyError("invalid copy offset");
    out.ensure(len);
    // Byte by byte on purpose: the source and destination ranges may overlap (run-length idiom).
    for (let k = 0; k < len; k++) out.buf[out.len + k] = out.buf[out.len + k - offset]!;
    out.len += len;
  }
}

/** Decode a raw Snappy block that has no length preamble (the iWork chunk payload). */
export function snappyDecodeRaw(block: Uint8Array, maxOutput = DEFAULT_MAX_OUTPUT): Uint8Array {
  const out = new Out(maxOutput);
  decodeBlockInto(block, 0, block.length, out);
  return out.buf.slice(0, out.len);
}

/** Decode a standard Snappy block, i.e. with the leading varint holding the uncompressed length (that is what an iWork chunk holds). */
export function snappyDecodeStandard(data: Uint8Array, maxOutput = DEFAULT_MAX_OUTPUT): Uint8Array {
  let pos = 0;
  let expected = 0;
  for (let shift = 0; ; shift += 7) {
    if (pos >= data.length || shift > 28) throw new SnappyError("bad length preamble");
    const b = data[pos++]!;
    expected += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) break;
  }
  if (expected > maxOutput) throw new SnappyError(`decompressed data exceeds ${maxOutput} bytes`);
  const out = new Out(maxOutput);
  decodeBlockInto(data, pos, data.length, out);
  if (out.len !== expected) throw new SnappyError("length preamble does not match decoded size");
  return out.buf.slice(0, out.len);
}

/** Decode a whole .iwa file (all chunks concatenated). */
export function decodeIwa(data: Uint8Array, maxOutput = DEFAULT_MAX_OUTPUT): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  let pos = 0;
  while (pos < data.length) {
    if (pos + 4 > data.length) throw new SnappyError("truncated .iwa chunk header");
    if (data[pos] !== 0) throw new SnappyError(`unexpected .iwa chunk header byte 0x${data[pos]!.toString(16)} (not an iWork snappy stream)`);
    const len = data[pos + 1]! | (data[pos + 2]! << 8) | (data[pos + 3]! << 16);
    pos += 4;
    if (pos + len > data.length) throw new SnappyError("truncated .iwa chunk");
    const part = snappyDecodeStandard(data.subarray(pos, pos + len), maxOutput - total);
    parts.push(part);
    total += part.length;
    pos += len;
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
