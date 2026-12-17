// Safari: binary plist reader, checked against plutil-generated files (dates, data, unicode, nesting, corruption).
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBinaryPlist, parseBinaryPlist } from "../../src/native/modules/safari/bplist.js";
import { writeBinaryPlist } from "./fixtures/safari-fixtures.js";

let dir: string;
before(() => { dir = mkdtempSync(join(tmpdir(), "safari-bplist-")); });
after(() => rmSync(dir, { recursive: true, force: true }));

test("round trip of every type Safari uses", () => {
  const f = join(dir, "a.plist");
  const long = "é".repeat(40) + " ünï 日本 😀";
  writeBinaryPlist(f, {
    s: "ascii", u: long, t: true, n: false, i: 42, big: 70000, neg: -5, huge: 5000000000, r: 1.5,
    d: new Date("2026-03-01T10:00:00Z"), b: new Uint8Array([1, 2, 3, 255]),
    a: ["x", 1, { k: "v" }], long: "z".repeat(300), nested: { a: { b: { c: [] } } },
  });
  const buf = readFileSync(f);
  assert.ok(isBinaryPlist(buf));
  const v = parseBinaryPlist(buf) as Record<string, any>;
  assert.equal(v.s, "ascii");
  assert.equal(v.u, long);
  assert.equal(v.t, true);
  assert.equal(v.n, false);
  assert.equal(v.i, 42);
  assert.equal(v.big, 70000);
  assert.equal(v.neg, -5);
  assert.equal(v.huge, 5000000000);
  assert.equal(v.r, 1.5);
  assert.equal(v.d.toISOString(), "2026-03-01T10:00:00.000Z");
  assert.deepEqual([...v.b], [1, 2, 3, 255]);
  assert.deepEqual(JSON.parse(JSON.stringify(v.a)), ["x", 1, { k: "v" }]);
  assert.equal(v.long.length, 300);
  assert.deepEqual(JSON.parse(JSON.stringify(v.nested)), { a: { b: { c: [] } } });
});

test("rejects non-binary, truncated and corrupt input without crashing", () => {
  assert.throws(() => parseBinaryPlist(Buffer.from("<?xml version=\"1.0\"?><plist/>")), /Not a binary/);
  const f = join(dir, "b.plist");
  writeBinaryPlist(f, { a: [1, 2, 3], b: "text" });
  const good = readFileSync(f);
  assert.throws(() => parseBinaryPlist(good.subarray(0, 20)), /Truncated|Corrupt/);
  const bad = Buffer.from(good);
  bad.writeBigUInt64BE(9999n, bad.length - 24); // topObject out of range
  assert.throws(() => parseBinaryPlist(bad), /Corrupt/);
  const bad2 = Buffer.from(good);
  bad2.writeBigUInt64BE(BigInt(bad2.length), bad2.length - 8); // offset table past the end
  assert.throws(() => parseBinaryPlist(bad2), /Corrupt/);
  writeFileSync(join(dir, "c.bin"), "bplist00");
  assert.throws(() => parseBinaryPlist(readFileSync(join(dir, "c.bin"))), /Truncated|Corrupt/);
});

test("a self-referencing array is rejected by the depth guard", () => {
  // Hand-built plist: object 0 is an array whose only element is object 0.
  const objs = Buffer.from([0xa1, 0x00]);
  const header = Buffer.from("bplist00", "latin1");
  const table = Buffer.from([8]);
  const trailer = Buffer.alloc(32);
  trailer.writeUInt8(1, 6); trailer.writeUInt8(1, 7);
  trailer.writeBigUInt64BE(1n, 8); trailer.writeBigUInt64BE(0n, 16); trailer.writeBigUInt64BE(BigInt(8 + objs.length), 24);
  assert.throws(() => parseBinaryPlist(Buffer.concat([header, objs, table, trailer])), /nested too deeply/);
});
