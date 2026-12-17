// Text extraction, zip/package reading and preview on SYNTHETIC documents built in the test.
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { module as iwork } from "../../src/native/modules/iwork/index.js";
import { buildIwa, buildZip, pbVarint, stringList, storage } from "../../src/native/modules/iwork/fixture-builders.js";
import { openIworkPackage } from "../../src/native/modules/iwork/package.js";
import { extractTexts, jpegSize, parseIwaMessages, readDocumentText, textIwaOrder } from "../../src/native/modules/iwork/text.js";
import { decodeIwa } from "../../src/native/modules/iwork/snappy.js";

const root = mkdtempSync(join(tmpdir(), "iwork-text-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const tool = (name: string) => iwork.tools.find((t) => t.name === name)!;
const ctx = { config: {} as never, appConfig: {}, log: () => {} };

// A 3x2 baseline JPEG header is enough for the size probe (SOF0: height 2, width 3).
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x03, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);

const docIwa = buildIwa([
  { identifier: 1, type: 2001, payload: storage("Hello ", "world\u2029Second\uFFFC paragraph") },
  { identifier: 2, type: 2001, payload: storage("   ") },
  { identifier: 3, type: 9999, payload: pbVarint(1, 5) },
  { identifier: 4, type: 2001, payload: storage("Caf\u00e9 \u{1F600}") },
]);
const tablesIwa = buildIwa([{ identifier: 9, type: 6005, payload: stringList("Name", "Total") }]);
const styleIwa = buildIwa([{ identifier: 8, type: 2001, payload: storage("STYLE NAME MUST NOT APPEAR") }]);
const plist = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>fileFormatVersion</key><string>14.0</string><key>isMultiPage</key><true/><key>revision</key><integer>3</integer></dict></plist>';

describe("iwa parsing and extraction", () => {
  it("parses messages and extracts storage text, cleaning separators and object markers", () => {
    const data = decodeIwa(docIwa);
    expect(parseIwaMessages(data).map((m) => m.type)).toEqual([2001, 2001, 9999, 2001]);
    const t = extractTexts(data);
    expect(t.storages).toEqual(["Hello world\nSecond paragraph", "Caf\u00e9 \u{1F600}"]);
  });
  it("reads the Numbers string table", () => {
    expect(extractTexts(decodeIwa(tablesIwa)).tableStrings).toEqual(["Name", "Total"]);
  });
  it("orders Document, Slide files by number, Tables, and skips style archives", () => {
    const names = ["Index/Tables/DataList.iwa", "Index/Slide-10.iwa", "Index/Slide-2.iwa", "Index/Document.iwa", "Index/DocumentStylesheet.iwa", "Index/Metadata.iwa", "Data/x.png"];
    expect(textIwaOrder(names)).toEqual(["Index/Document.iwa", "Index/Slide-2.iwa", "Index/Slide-10.iwa", "Index/Tables/DataList.iwa"]);
  });
  it("jpegSize reads width and height", () => {
    expect(jpegSize(JPEG)).toEqual({ width: 3, height: 2 });
    expect(jpegSize(Buffer.from("nope"))).toBeNull();
  });
});

describe("packages and tools on synthetic documents", () => {
  const files = { "Index/Document.iwa": docIwa, "Index/DocumentStylesheet.iwa": styleIwa, "Index/Tables/DataList.iwa": tablesIwa, "Metadata/Properties.plist": plist, "preview.jpg": JPEG, "Data/pic.png": "x" };
  const zipPath = join(root, "doc.pages");
  writeFileSync(zipPath, buildZip(files));
  const dirPath = join(root, "pkg.numbers");
  for (const [n, c] of Object.entries(files)) {
    mkdirSync(join(dirPath, n, ".."), { recursive: true });
    writeFileSync(join(dirPath, n), c);
  }

  it("zip and directory packages give the same text", () => {
    for (const p of [zipPath, dirPath]) {
      const pkg = openIworkPackage(p);
      const r = readDocumentText(pkg);
      pkg.close();
      expect(r.text).toBe("Hello world\nSecond paragraph\nCaf\u00e9 \u{1F600}\n\n[Numbers string table]\nName\nTotal");
      expect(r.text).not.toContain("STYLE");
      expect(r.storageCount).toBe(2);
      expect(r.tableStringCount).toBe(2);
    }
  });
  it("stored (uncompressed) zip entries work", () => {
    const p = join(root, "stored.key");
    writeFileSync(p, buildZip({ "Index/Slide.iwa": buildIwa([{ identifier: 1, type: 2001, payload: storage("Slide one") }]) }, true));
    const pkg = openIworkPackage(p);
    expect(readDocumentText(pkg).text).toBe("Slide one");
    pkg.close();
  });
  it("iwork_read_text honours maxChars and offset and reports truncation", async () => {
    const full = "Hello world\nSecond paragraph\nCaf\u00e9 \u{1F600}\n\n[Numbers string table]\nName\nTotal";
    const all = (await tool("iwork_read_text").handler({ path: zipPath, maxChars: 1000, offset: 0 }, ctx)).structuredContent as Record<string, unknown>;
    expect(all.totalChars).toBe(full.length);
    expect(all.truncated).toBe(false);
    const first = (await tool("iwork_read_text").handler({ path: zipPath, maxChars: 100, offset: 0 }, ctx)).structuredContent as Record<string, unknown>;
    expect(first.truncated).toBe(false);
    const part = (await tool("iwork_read_text").handler({ path: zipPath, maxChars: 100, offset: full.length - 10 }, ctx)).structuredContent as Record<string, unknown>;
    expect(part.text).toBe(full.slice(-10));
  });
  it("iwork_read_text reports truncation when the text is longer than maxChars", async () => {
    const p = join(root, "long.pages");
    writeFileSync(p, buildZip({ "Index/Document.iwa": buildIwa([{ identifier: 1, type: 2001, payload: storage("x".repeat(500)) }]) }));
    const sc = (await tool("iwork_read_text").handler({ path: p, maxChars: 100, offset: 0 }, ctx)).structuredContent as Record<string, unknown>;
    expect(sc).toMatchObject({ totalChars: 500, returnedChars: 100, truncated: true, nextOffset: 100 });
  });
  it("iwork_get_info returns properties, preview presence and null page counts", async () => {
    const sc = (await tool("iwork_get_info").handler({ path: zipPath }, ctx)).structuredContent as Record<string, unknown>;
    expect(sc.app).toBe("Pages");
    expect(sc.hasPreview).toBe(true);
    expect(sc.pageCount).toBeNull();
    expect(sc.previewPixels).toEqual({ width: 3, height: 2 });
    expect(sc.properties).toEqual({ fileFormatVersion: "14.0", isMultiPage: true, revision: 3 });
    expect(sc.format).toBe("single-file (zip)");
  });
  it("iwork_get_preview returns an image block with dimensions and writes nothing", async () => {
    const res = await tool("iwork_get_preview").handler({ path: dirPath }, ctx);
    const img = res.content[0] as { type: string; data: string; mimeType: string };
    expect(img.type).toBe("image");
    expect(img.mimeType).toBe("image/jpeg");
    expect(Buffer.from(img.data, "base64").equals(JPEG)).toBe(true);
    expect(res.structuredContent).toMatchObject({ width: 3, height: 2, bytes: JPEG.length });
  });
  it("preview of a document without one is a clear error", async () => {
    const p = join(root, "nop.pages");
    writeFileSync(p, buildZip({ "Index/Document.iwa": docIwa }));
    await expect(tool("iwork_get_preview").handler({ path: p }, ctx)).rejects.toThrow(/no preview/);
  });
  it("rejects wrong extensions, missing files, and non-iWork zips", async () => {
    await expect(tool("iwork_read_text").handler({ path: join(root, "a.txt"), maxChars: 100, offset: 0 }, ctx)).rejects.toThrow(/\.pages/);
    await expect(tool("iwork_read_text").handler({ path: join(root, "missing.pages"), maxChars: 100, offset: 0 }, ctx)).rejects.toThrow(/not found/);
    const p = join(root, "bad.pages");
    writeFileSync(p, buildZip({ "hello.txt": "x" }));
    await expect(tool("iwork_read_text").handler({ path: p, maxChars: 100, offset: 0 }, ctx)).rejects.toThrow(/No Index/);
    const old = join(root, "old.pages");
    writeFileSync(old, buildZip({ "index.xml.gz": "x" }));
    await expect(tool("iwork_read_text").handler({ path: old, maxChars: 100, offset: 0 }, ctx)).rejects.toThrow(/'09/);
  });
});

describe("tolerance", () => {
  it("skips an archive that is not snappy data but fails when none is readable", () => {
    const good = buildIwa([{ identifier: 1, type: 2001, payload: storage("ok") }]);
    const mk = (files: Record<string, Buffer>) => ({ names: Object.keys(files), read: (n: string) => files[n]! });
    const r = readDocumentText(mk({ "Index/Document.iwa": good, "Index/Other.iwa": Buffer.from("bvxn\u0010\u0002\u0000\u0000") }));
    expect(r.text).toBe("ok");
    expect(r.skippedCount).toBe(1);
    expect(() => readDocumentText(mk({ "Index/Document.iwa": Buffer.from("bvxn....") }))).toThrow(/not an iWork/);
  });
  it("reads archives from a nested Index.zip", () => {
    const inner = buildZip({ "Document.iwa": buildIwa([{ identifier: 1, type: 2001, payload: storage("nested") }]) });
    const p = join(root, "nested.pages");
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "Index.zip"), inner);
    const pkg = openIworkPackage(p);
    expect(readDocumentText(pkg).text).toBe("nested");
    pkg.close();
  });
});
