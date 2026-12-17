// Unit tests for the MIME / emlx parser (synthetic messages only).
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { decodeEncodedWords, decodeQuotedPrintable, htmlToText, parseAddressList, parseMime, parseParameterised, splitMultipart } from "../../src/native/modules/mail/mime.js";
import { extractEmlxMessage, shardDirs } from "../../src/native/modules/mail/emlx.js";
import { RAW, emlx } from "./fixtures/mail.js";

test("RFC 2047: B and Q words, charsets, adjacent words join without the space", () => {
  assert.equal(decodeEncodedWords("=?UTF-8?B?Q2Fmw6k=?="), "Café");
  assert.equal(decodeEncodedWords("=?iso-8859-1?Q?caf=E9_noir?="), "café noir");
  assert.equal(decodeEncodedWords("=?UTF-8?Q?caf=C3=A9?= =?UTF-8?Q?_au_lait?="), "café au lait");
  assert.equal(decodeEncodedWords("plain =?utf-8*fr?q?=C3=A9?= text"), "plain é text");
  assert.equal(decodeEncodedWords("=?bogus-charset?B?Q2Fm?="), "Caf");
});

test("quoted-printable: soft breaks, invalid escapes kept", () => {
  assert.equal(decodeQuotedPrintable(Buffer.from("a=3Db=\r\nc=\nd =ZZ")).toString(), "a=bcd =ZZ");
});

test("parameters: quotes, RFC 2231 continuation and charset", () => {
  const p = parseParameterised(`attachment; filename*0*=utf-8''r%C3%A9sum; filename*1*=%C3%A9.txt; x="a;b"`);
  assert.equal(p.value, "attachment");
  assert.equal(p.params.get("filename"), "résumé.txt");
  assert.equal(p.params.get("x"), "a;b");
});

test("address lists: quoted commas, encoded names, bare addresses, comments", () => {
  assert.deepEqual(parseAddressList(`"Doe, Alex" <alex@example.com>, b@example.com, =?utf-8?Q?Zo=C3=AB?= <zoe@example.com>, c@example.com (Carl)`), [
    "Doe, Alex <alex@example.com>", "b@example.com", "Zoë <zoe@example.com>", "c@example.com",
  ]);
  assert.deepEqual(parseAddressList(undefined), []);
});

test("html to text: drops head/style, keeps entities, lists and links", () => {
  const t = htmlToText(`<html><head><title>x</title><style>p{}</style></head><body><p>A&nbsp;&amp;&#233;&#x41;</p><ul><li>one</li><li>two</li></ul><a href="https://example.com/x">link</a><br>end</body></html>`);
  assert.equal(t, "A &éA\n\none\n\ntwo\n\nlink (https://example.com/x)\nend");
});

test("quoted-printable utf-8 body and encoded subject", () => {
  const m = parseMime(Buffer.from(RAW.qpUtf8));
  assert.equal(m.subject, "Café été");
  assert.equal(m.from, "Sam Sender <sam@example.com>");
  assert.deepEqual(m.to, ["Alex Doe <alex@example.com>"]);
  assert.equal(m.date, "2025-10-09T08:53:20.000Z");
  assert.equal(m.text, "Bonjour été café \u{1F600}, suite de la ligne.\nFin.");
  assert.equal(m.hasBody, true);
});

test("multipart/alternative prefers text/plain; html-only is converted", () => {
  assert.equal(parseMime(Buffer.from(RAW.alternative)).text, "PLAIN-PART text");
  const h = parseMime(Buffer.from(RAW.htmlOnly));
  assert.match(h.text, /^Hello world & ééA/);
  assert.match(h.text, /one\s+two/);
  assert.match(h.text, /link \(https:\/\/example.com\/x\)/);
  assert.doesNotMatch(h.text, /color:red/);
});

test("charsets: iso-8859-1 raw bytes and windows-1252 base64", () => {
  assert.equal(parseMime(RAW.latin1).text, "café à Paris");
  assert.equal(parseMime(Buffer.from(RAW.cp1252b64)).text, "\u201cquote\u201d \u20ac5");
});

test("attachments: metadata only, decoded size, rfc822 and RFC 2231 names; bare LF input", () => {
  const a = parseMime(Buffer.from(RAW.withAttachment));
  assert.equal(a.text, "See attached.");
  assert.deepEqual(a.attachments, [{ filename: "report.pdf", contentType: "application/pdf", size: 300 }]);
  const n = parseMime(Buffer.from(RAW.nested));
  assert.equal(n.subject, "Folded subject café au lait");
  assert.deepEqual(n.to, ["a@example.com", "b@example.com"]);
  assert.deepEqual(n.cc, ["Doe, Alex <alex@example.com>"]);
  assert.equal(n.from, "Zoë <zoe@example.com>");
  assert.equal(n.text, "line one\nline two");
  assert.deepEqual(n.attachments.map((x) => [x.filename, x.contentType]), [["résumé.txt", "text/plain"], ["Inner.eml", "message/rfc822"]]);
});

test("a message with no downloadable text has hasBody=false", () => {
  const p = parseMime(Buffer.from(RAW.partial));
  assert.equal(p.hasBody, false);
  assert.equal(p.text, "");
  assert.equal(p.attachments[0]?.filename, "big.pdf");
});

test("malformed input never throws", () => {
  for (const s of ["", "\n\n", "Content-Type: multipart/mixed\n\nx", "Content-Type: multipart/mixed; boundary=b\n\n--b\nContent-Type: text/plain\n\nno end", "Subject: =?utf-8?B?!!!?=\n\n\u0000\u0001", "no headers at all"]) {
    assert.doesNotThrow(() => parseMime(Buffer.from(s)));
  }
  assert.equal(parseMime(Buffer.from("Content-Type: multipart/mixed; boundary=b\n\n--b\nContent-Type: text/plain\n\nno end")).text, "no end");
  assert.deepEqual(splitMultipart(Buffer.from("--b\r\n\r\nA\r\n--b\r\n\r\nB\r\n--b--\r\n"), "b").map(String), ["\r\nA", "\r\nB"]);
});

test("depth bomb is bounded", () => {
  let s = "Subject: deep\nContent-Type: text/plain\n\nleaf";
  for (let i = 0; i < 40; i++) s = `Content-Type: multipart/mixed; boundary=b${i}\n\n--b${i}\n${s}\n--b${i}--\n`;
  assert.doesNotThrow(() => parseMime(Buffer.from(s)));
});

test("emlx framing: byte count, trailing plist, wrong count, sharding", () => {
  const raw = "Subject: x\n\nbody\n";
  assert.equal(extractEmlxMessage(emlx(raw)).toString(), raw);
  assert.equal(extractEmlxMessage(Buffer.from(`999999\n${raw}<?xml version="1.0"?><plist/>`)).toString(), raw);
  assert.equal(extractEmlxMessage(Buffer.from(raw)).toString(), raw);
  assert.equal(shardDirs(999), "");
  assert.equal(shardDirs(1500), "1/");
  assert.equal(shardDirs(12345), "2/1/");
  assert.equal(shardDirs(123456), "3/2/1/");
});
