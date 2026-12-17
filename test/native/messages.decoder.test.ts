// Unit tests for the attributedBody (typedstream) decoder, on synthetic blobs.
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { decodeAttributedBody, encodeAttributedBodyForTest } from "../../src/native/modules/messages/decoder.js";

const roundTrip = (s: string) => decodeAttributedBody(encodeAttributedBodyForTest(s));

for (const n of [1, 5, 40, 41, 127, 128, 129, 300, 255, 256, 70000]) {
  test(`decoder: ${n} ASCII characters round-trip without truncation`, () => {
    const s = "abcdefghij".repeat(Math.ceil(n / 10)).slice(0, n);
    const out = roundTrip(s);
    assert.equal(out?.length, n);
    assert.equal(out, s);
  });
}

test("decoder: accents and emoji (length is counted in UTF-8 bytes)", () => {
  for (const s of ["R\u00e9union \u00e0 15h", "\ud83c\udf89", "\u65e5\u672c\u8a9e\u306e\u30e1\u30c3\u30bb\u30fc\u30b8", "caf\u00e9 \ud83d\ude00 ".repeat(100).trim(), "\ud83d\udc4d".repeat(100)]) {
    assert.equal(roundTrip(s), s);
  }
});

test("decoder: strips attachment placeholders and returns empty for attachment-only blobs", () => {
  assert.equal(roundTrip("\ufffc"), "");
  assert.equal(roundTrip("\ufffcLook at this"), "Look at this");
});

test("decoder: newlines, quotes and backslashes survive", () => {
  const s = 'line1\nline2 "quoted" back\\slash';
  assert.equal(roundTrip(s), s);
});

test("decoder: garbage, empty and truncated input never throw", () => {
  assert.equal(decodeAttributedBody(null), null);
  assert.equal(decodeAttributedBody(undefined), null);
  assert.equal(decodeAttributedBody(Buffer.alloc(0)), null);
  assert.equal(decodeAttributedBody(Buffer.from("no marker in here at all, just bytes")), null);
  const blob = encodeAttributedBodyForTest("hello world");
  for (let cut = 0; cut < blob.length; cut += 7) assert.doesNotThrow(() => decodeAttributedBody(blob.subarray(0, cut)));
  const lying = Buffer.from(blob); // length byte larger than the buffer: clamped, not thrown
  assert.doesNotThrow(() => decodeAttributedBody(lying.subarray(0, 90)));
});
