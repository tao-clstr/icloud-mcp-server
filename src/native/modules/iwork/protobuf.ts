// Minimal protobuf wire reader (varint and length-delimited fields are enough for iWork archives; other wire types are skipped).

export class ProtobufError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtobufError";
  }
}

export interface Field {
  field: number;
  wire: number;
  /** Value for wire type 0 (varint), 1 and 5 (fixed, as unsigned number). */
  num?: number;
  /** Bytes for wire type 2. */
  bytes?: Uint8Array;
}

export function readVarint(buf: Uint8Array, pos: number): { value: number; next: number } {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < 10; i++) {
    if (pos + i >= buf.length) throw new ProtobufError("truncated varint");
    const b = buf[pos + i]!;
    value += (b & 0x7f) * scale;
    if ((b & 0x80) === 0) return { value, next: pos + i + 1 };
    scale *= 128;
  }
  throw new ProtobufError("varint too long");
}

export function readFields(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (field === 0) throw new ProtobufError("invalid field number 0");
    if (wire === 0) {
      const v = readVarint(buf, pos);
      pos = v.next;
      out.push({ field, wire, num: v.value });
    } else if (wire === 2) {
      const l = readVarint(buf, pos);
      pos = l.next;
      if (pos + l.value > buf.length) throw new ProtobufError("truncated length-delimited field");
      out.push({ field, wire, bytes: buf.subarray(pos, pos + l.value) });
      pos += l.value;
    } else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      if (pos + n > buf.length) throw new ProtobufError("truncated fixed field");
      let v = 0;
      for (let k = n - 1; k >= 0; k--) v = v * 256 + buf[pos + k]!;
      out.push({ field, wire, num: v });
      pos += n;
    } else {
      throw new ProtobufError(`unsupported wire type ${wire}`);
    }
  }
  return out;
}
