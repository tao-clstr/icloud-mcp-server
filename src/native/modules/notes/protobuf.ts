// Minimal protobuf reader and decoder for the body of an Apple Notes note (ZICNOTEDATA.ZDATA).
//
// ZDATA is a gzip stream (some notes use a zlib wrapper instead, header 78 9c). The decompressed payload is a protobuf message (field numbers observed on macOS 12-26):
//   NoteStoreProto { Document document = 2 }
//   Document       { int32 version = 2; Note note = 3 }
//   Note           { string note_text = 2; repeated AttributeRun attribute_run = 5 }
//   AttributeRun   { int32 length = 1; ParagraphStyle paragraph_style = 2; int32 font_weight = 5;
//                    int32 underlined = 6; int32 strikethrough = 7; string link = 9; AttachmentInfo attachment_info = 12 }
//   ParagraphStyle { int32 style_type = 1; int32 alignment = 2; int32 indent_amount = 4; Todo todo = 5 }
//   Todo           { bytes uuid = 1; bool done = 2 }
//   AttachmentInfo { string attachment_identifier = 1; string type_uti = 2 }
// Run lengths are counted in UTF-16 code units, which matches JavaScript string indexing.
// No dependency: only varint and length-delimited fields are needed; the rest is skipped.
import { unzipSync } from "node:zlib";

export interface ProtoField {
  field: number;
  wire: number;
  /** Numeric value for wire type 0 (varint), 1 (fixed64) and 5 (fixed32). */
  num?: number;
  /** Raw bytes for wire type 2 (length-delimited). */
  bytes?: Uint8Array;
}

/** Thrown for malformed protobuf input. */
export class ProtobufError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtobufError";
  }
}

/** Read a varint at `pos`. Values above 2^53 lose precision (only used for fields we ignore or for -1 detection). */
function readVarint(buf: Uint8Array, pos: number): { value: number; next: number } {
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

/** Decode all top-level fields of a message. Throws ProtobufError on malformed data. */
export function readFields(buf: Uint8Array): ProtoField[] {
  const out: ProtoField[] = [];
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
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new ProtobufError("truncated fixed64");
      out.push({ field, wire, num: 0 });
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new ProtobufError("truncated fixed32");
      out.push({ field, wire, num: 0 });
      pos += 4;
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      pos = len.next;
      if (pos + len.value > buf.length) throw new ProtobufError("truncated length-delimited field");
      out.push({ field, wire, bytes: buf.subarray(pos, pos + len.value) });
      pos += len.value;
    } else {
      throw new ProtobufError(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

function firstBytes(fields: ProtoField[], n: number): Uint8Array | undefined {
  return fields.find((f) => f.field === n && f.wire === 2)?.bytes;
}
function firstNum(fields: ProtoField[], n: number): number | undefined {
  return fields.find((f) => f.field === n && f.wire === 0)?.num;
}
function str(bytes: Uint8Array | undefined): string | undefined {
  return bytes === undefined ? undefined : utf8.decode(bytes);
}

export interface AttributeRun {
  length: number;
  /** Paragraph style type: 0 title, 1 heading, 2 subheading, 4 monospaced, 100 bullet, 101 dash, 102 numbered, 103 checkbox. */
  style?: number;
  indent: number;
  checked?: boolean;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  link?: string;
  attachmentId?: string;
  attachmentType?: string;
}

export interface DecodedNote {
  text: string;
  runs: AttributeRun[];
}

function decodeRun(bytes: Uint8Array): AttributeRun {
  const f = readFields(bytes);
  const run: AttributeRun = { length: firstNum(f, 1) ?? 0, indent: 0, bold: false, italic: false, strike: false };
  const ps = firstBytes(f, 2);
  if (ps) {
    const p = readFields(ps);
    const style = firstNum(p, 1);
    // A 10-byte varint (> 2^53) is the encoding of -1 (default paragraph).
    if (style !== undefined && style < 1000) run.style = style;
    run.indent = Math.min(firstNum(p, 4) ?? 0, 10);
    const todo = firstBytes(p, 5);
    if (todo) run.checked = (firstNum(readFields(todo), 2) ?? 0) !== 0;
  }
  const weight = firstNum(f, 5) ?? 0;
  run.bold = weight === 1 || weight === 3;
  run.italic = weight === 2 || weight === 3;
  run.strike = (firstNum(f, 7) ?? 0) > 0;
  const link = str(firstBytes(f, 9));
  if (link) run.link = link;
  const att = firstBytes(f, 12);
  if (att) {
    const a = readFields(att);
    run.attachmentId = str(firstBytes(a, 1));
    run.attachmentType = str(firstBytes(a, 2));
  }
  return run;
}

/** Decode an already decompressed note protobuf. */
export function decodeNoteProto(buf: Uint8Array): DecodedNote {
  const root = readFields(buf);
  const doc = firstBytes(root, 2);
  if (!doc) throw new ProtobufError("no document message");
  const note = firstBytes(readFields(doc), 3);
  if (!note) throw new ProtobufError("no note message");
  const fields = readFields(note);
  const text = str(firstBytes(fields, 2)) ?? "";
  const runs: AttributeRun[] = [];
  for (const f of fields) {
    if (f.field === 5 && f.wire === 2 && f.bytes) {
      try {
        runs.push(decodeRun(f.bytes));
      } catch {
        break; // formatting is best effort; keep the text
      }
    }
  }
  return { text, runs };
}

const MAX_DECOMPRESSED = 64 * 1024 * 1024;

/** Decompress (gzip or zlib) and decode the ZDATA blob of a note. Throws on corrupt or encrypted data. */
export function decodeNoteData(zdata: Uint8Array): DecodedNote {
  let raw: Uint8Array;
  try {
    raw = unzipSync(zdata, { maxOutputLength: MAX_DECOMPRESSED });
  } catch (err) {
    throw new ProtobufError(`not a gzip or zlib stream: ${(err as Error).message}`);
  }
  return decodeNoteProto(raw);
}
