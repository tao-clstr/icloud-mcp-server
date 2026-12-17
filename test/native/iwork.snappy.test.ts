// Snappy decoder (iWork variant) against hand-computed vectors from the Snappy format description, plus corrupt input.
import { describe, expect, it } from "vitest";
import { decodeIwa, snappyDecodeRaw, snappyDecodeStandard, SnappyError } from "../../src/native/modules/iwork/snappy.js";
import { iwaEncode, snappyEncodeRaw } from "../../src/native/modules/iwork/fixture-builders.js";

const bytes = (s: string): number[] => [...Buffer.from(s, "latin1")];
const dec = (u: Uint8Array): string => Buffer.from(u).toString("latin1");

describe("snappy decoder", () => {
  it("literal only (tag = (len-1) << 2)", () => {
    expect(dec(snappyDecodeRaw(Uint8Array.from([0x10, ...bytes("hello")])))).toBe("hello");
  });
  it("standard block with length preamble", () => {
    expect(dec(snappyDecodeStandard(Uint8Array.from([0x05, 0x10, ...bytes("hello")])))).toBe("hello");
  });
  it("copy with 2-byte offset (type 10)", () => {
    // literal "abc" then copy len 6 offset 3 => abcabcabc
    expect(dec(snappyDecodeRaw(Uint8Array.from([0x08, ...bytes("abc"), 0x16, 0x03, 0x00])))).toBe("abcabcabc");
  });
  it("copy with 1-byte offset (type 01), overlapping run", () => {
    // literal "a", copy len 7 offset 1: tag = ((0)<<5) | ((7-4)<<2) | 1 = 0x0d
    expect(dec(snappyDecodeRaw(Uint8Array.from([0x00, 0x61, 0x0d, 0x01])))).toBe("aaaaaaaa");
  });
  it("copy with 4-byte offset (type 11)", () => {
    // literal "xyz", copy len 3 offset 3: tag = ((3-1)<<2)|3 = 0x0b
    expect(dec(snappyDecodeRaw(Uint8Array.from([0x08, ...bytes("xyz"), 0x0b, 3, 0, 0, 0])))).toBe("xyzxyz");
  });
  it("long literal uses the extra length bytes (tag 60 and 61)", () => {
    const a = Buffer.alloc(100, 0x41);
    expect(snappyDecodeRaw(Uint8Array.from([60 << 2, 99, ...a])).length).toBe(100);
    const b = Buffer.alloc(300, 0x42);
    expect(snappyDecodeRaw(Uint8Array.from([61 << 2, 299 & 255, 299 >> 8, ...b])).length).toBe(300);
  });
  it("rejects bad offsets, truncation and wrong preamble", () => {
    expect(() => snappyDecodeRaw(Uint8Array.from([0x16, 0x03, 0x00]))).toThrow(SnappyError);
    expect(() => snappyDecodeRaw(Uint8Array.from([0x10, 1, 2]))).toThrow(SnappyError);
    expect(() => snappyDecodeStandard(Uint8Array.from([0x07, 0x10, ...bytes("hello")]))).toThrow(SnappyError);
  });
  it("enforces the output cap", () => {
    expect(() => snappyDecodeRaw(Uint8Array.from([0x00, 0x61, 0x1d, 0x01, 0x1d, 0x01, 0x1d, 0x01]), 10)).toThrow(/exceeds/);
  });
  it("decodes a chunk shaped like real iWork data (length varint, copy elements)", () => {
    // 00 + len(3 LE) + [length 9][literal "abc"][copy len 6 offset 3]
    const chunk = [0x09, 0x08, ...bytes("abc"), 0x16, 0x03, 0x00];
    expect(dec(decodeIwa(Uint8Array.from([0, chunk.length, 0, 0, ...chunk])))).toBe("abcabcabc");
  });
  it("decodes a multi-chunk .iwa stream (chunks are independent)", () => {
    const data = Buffer.from("0123456789".repeat(50));
    const iwa = iwaEncode(data, 64);
    expect(Buffer.from(decodeIwa(iwa)).equals(data)).toBe(true);
    expect(Buffer.from(snappyDecodeRaw(snappyEncodeRaw(data))).equals(data)).toBe(true);
  });
  it("rejects a stream that does not start with the iWork chunk header", () => {
    expect(() => decodeIwa(Uint8Array.from([1, 2, 3, 4, 5]))).toThrow(/not an iWork/);
    expect(() => decodeIwa(Uint8Array.from([0, 9, 0, 0, 1]))).toThrow(/truncated/);
    expect(() => decodeIwa(Uint8Array.from([0, 3, 0, 0, 0x05, 0x10, 0x61]))).toThrow(SnappyError);
  });
});
