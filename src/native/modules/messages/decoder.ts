// Decoder for the `message.attributedBody` blob (a typedstream-encoded NSAttributedString).
// Since macOS 13/14 `message.text` is frequently NULL and the visible text only lives in this blob.
//
// Layout around the payload (after the class name of the backing string):
//   ... "NSString" 0x01 0x94 0x84 0x01 0x2B(+) <length> <UTF-8 bytes> 0x86 ...
// The length is a typedstream integer counted in UTF-8 BYTES (not characters):
//   0x00-0x7F   the value itself (1 byte)
//   0x81        the next 2 bytes, little endian
//   0x82        the next 4 bytes, little endian
//   0x83        the next 8 bytes, little endian (never seen for messages, handled anyway)

const OBJECT_REPLACEMENT = /\uFFFC/g;
const MARKERS = ["NSMutableString", "NSString"] as const;

/** Return the message text stored in an attributedBody blob, or null when the blob has no recognisable string. */
export function decodeAttributedBody(blob: Uint8Array | Buffer | null | undefined): string | null {
  if (!blob || blob.length < 12) return null;
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  for (const marker of MARKERS) {
    const found = decodeAfter(buf, marker);
    if (found !== null) return found;
  }
  return null;
}

function decodeAfter(buf: Buffer, marker: string): string | null {
  let from = 0;
  // The class name may appear more than once (class reference tables); try each occurrence.
  for (;;) {
    const at = buf.indexOf(marker, from);
    if (at < 0) return null;
    from = at + marker.length;
    const text = readStringAt(buf, from);
    if (text !== null) return text;
  }
}

function readStringAt(buf: Buffer, start: number): string | null {
  // Skip the few class-reference bytes (0x01 0x94 0x84 0x01) up to the '+' (0x2B) string tag.
  const limit = Math.min(buf.length, start + 12);
  let plus = -1;
  for (let i = start; i < limit; i++) {
    if (buf[i] === 0x2b) { plus = i; break; }
  }
  if (plus < 0) return null;
  let k = plus + 1;
  const first = buf[k];
  if (first === undefined) return null;
  let len: number;
  if (first < 0x80) { len = first; k += 1; }
  else if (first === 0x81) { if (k + 3 > buf.length) return null; len = buf.readUInt16LE(k + 1); k += 3; }
  else if (first === 0x82) { if (k + 5 > buf.length) return null; len = buf.readUInt32LE(k + 1); k += 5; }
  else if (first === 0x83) { if (k + 9 > buf.length) return null; const big = buf.readBigUInt64LE(k + 1); if (big > BigInt(buf.length)) return null; len = Number(big); k += 9; }
  else return null;
  if (len === 0) return "";
  const end = Math.min(buf.length, k + len); // clamp: a corrupt length must not throw
  if (end <= k) return null;
  return new TextDecoder("utf-8").decode(buf.subarray(k, end)).replace(OBJECT_REPLACEMENT, "").trim();
}

/** Encode text the way macOS does. Used by tests to build synthetic blobs. */
export function encodeAttributedBodyForTest(text: string): Buffer {
  const body = Buffer.from(text, "utf8");
  let lenBytes: Buffer;
  if (body.length < 0x80) lenBytes = Buffer.from([body.length]);
  else if (body.length <= 0xffff) { lenBytes = Buffer.alloc(3); lenBytes[0] = 0x81; lenBytes.writeUInt16LE(body.length, 1); }
  else { lenBytes = Buffer.alloc(5); lenBytes[0] = 0x82; lenBytes.writeUInt32LE(body.length, 1); }
  return Buffer.concat([
    Buffer.from([0x04, 0x0b]), Buffer.from("streamtyped"), Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12]),
    Buffer.from("NSAttributedString"), Buffer.from([0x00, 0x84, 0x84, 0x08]), Buffer.from("NSObject"), Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from("NSString"), Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]), lenBytes, body,
    Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x0b, 0x92, 0x84, 0x84, 0x84, 0x0c]), Buffer.from("NSDictionary"), Buffer.from([0x00, 0x94, 0x84, 0x01, 0x69, 0x01, 0x92, 0x84, 0x96, 0x96, 0x1d]),
    Buffer.from("__kIMMessagePartAttributeName"), Buffer.from([0x86, 0x92, 0x84, 0x84, 0x84, 0x08]), Buffer.from("NSNumber"), Buffer.from([0x00, 0x84, 0x84, 0x07]), Buffer.from("NSValue"), Buffer.from([0x00, 0x94, 0x84, 0x01, 0x2a, 0x84, 0x99, 0x99, 0x00, 0x86, 0x86, 0x86]),
  ]);
}
