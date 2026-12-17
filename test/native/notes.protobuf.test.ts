// Notes: protobuf parser, markdown/plain rendering and HTML conversion (no database, no macOS APIs).
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { decodeNoteData, decodeNoteProto, readFields, ProtobufError } from "../../src/native/modules/notes/protobuf.js";
import { escapeHtml, textToHtml, titleAndBodyToHtml, toMarkdown, toPlainText } from "../../src/native/modules/notes/render.js";
import { encodeNote, fBytes, fStr, fVarint, gz, varint, zl } from "./fixtures/notes-db.js";

test("varint encoding round-trips through readFields (including multi-byte values)", () => {
  const f = readFields(Uint8Array.from([...fVarint(1, 300), ...fVarint(2, 0), ...fVarint(3, 2 ** 31)]));
  assert.deepEqual(f.map((x) => x.num), [300, 0, 2 ** 31]);
  assert.deepEqual(varint(300), [0xac, 0x02]);
});

test("decodes long text (2 MB class), accents, CJK and emoji", () => {
  const long = "x".repeat(300_000) + "END";
  assert.equal(decodeNoteData(gz(encodeNote(long))).text, long);
  const s = "Café naïve 日本語 😀👨‍👩‍👧 \u{1F1EB}\u{1F1F7}";
  assert.equal(decodeNoteData(gz(encodeNote(s))).text, s);
});

test("accepts gzip and zlib wrappers and rejects garbage", () => {
  assert.equal(decodeNoteData(zl(encodeNote("zlib body"))).text, "zlib body");
  assert.throws(() => decodeNoteData(Buffer.from("encrypted bytes")), ProtobufError);
  assert.throws(() => decodeNoteData(gzipSync(Buffer.from([0x0a, 0xff]))), ProtobufError);
});

test("rejects structurally invalid protobuf", () => {
  assert.throws(() => readFields(Uint8Array.from([0x12, 0x05, 0x01])), /truncated/);
  assert.throws(() => readFields(Uint8Array.from([0x0b])), /unsupported wire type/);
  assert.throws(() => decodeNoteProto(Uint8Array.from(fVarint(1, 1))), /no document/);
  assert.throws(() => decodeNoteProto(Uint8Array.from(fBytes(2, fVarint(2, 1)))), /no note/);
});

test("ignores unknown fields and tolerates a missing text field", () => {
  const note = [...fVarint(1, 7), ...fStr(2, "kept"), ...fStr(9, "unknown")];
  const doc = [...fVarint(2, 0), ...fBytes(3, note)];
  assert.equal(decodeNoteProto(Uint8Array.from(fBytes(2, doc))).text, "kept");
  assert.equal(decodeNoteProto(Uint8Array.from(fBytes(2, fBytes(3, [])))).text, "");
});

test("plain text drops attachment placeholders", () => {
  const n = decodeNoteProto(encodeNote("a\uFFFCb"));
  assert.equal(toPlainText(n), "ab");
});

test("markdown: headings, inline styles, lists, checkboxes, code, links, attachments", () => {
  const text = "T\nH\nbold ital\nA\nB\n1st\n2nd\nopen\ndone\ncode\nlnk\nsee \uFFFC\n";
  const L = (s: string) => s.length + 1;
  const n = decodeNoteProto(encodeNote(text, [
    { length: L("T"), style: 0 }, { length: L("H"), style: 1 },
    { length: 5, weight: 1 }, { length: 5, weight: 2 },
    { length: L("A"), style: 100 }, { length: L("B"), style: 101 },
    { length: L("1st"), style: 102 }, { length: L("2nd"), style: 102 },
    { length: L("open"), style: 103, done: false }, { length: L("done"), style: 103, done: true },
    { length: L("code"), style: 4 }, { length: L("lnk"), link: "https://example.com" },
    { length: 4 }, { length: 1, attachment: { id: "x", uti: "public.png" } }, { length: 1 },
  ]));
  assert.equal(toMarkdown(n), ["# T", "## H", "**bold** *ital*", "- A", "- B", "1. 1st", "2. 2nd", "- [ ] open", "- [x] done", "```", "code", "```", "[lnk](https://example.com)", "see [attachment]"].join("\n"));
});

test("markdown copes with missing runs and blank lines", () => {
  assert.equal(toMarkdown(decodeNoteProto(encodeNote("a\n\nb"))), "a\n\nb");
});

test("HTML: only & < > are escaped, quotes and semicolons survive, lines become divs", () => {
  assert.equal(escapeHtml(`a & b < c > d "q" 'r'; &quot;`), `a &amp; b &lt; c &gt; d "q" 'r'; &amp;quot;`);
  assert.equal(textToHtml("one\n\n  two <b>"), "<div>one</div><div><br></div><div>&nbsp;&nbsp;two &lt;b&gt;</div>");
  assert.equal(textToHtml("a\r\nb"), "<div>a</div><div>b</div>");
  assert.equal(titleAndBodyToHtml("T\nx", ""), "<div><h1>T x</h1></div>");
  assert.equal(titleAndBodyToHtml("T", "b"), "<div><h1>T</h1></div><div>b</div>");
});
