// OCR cache and the OCR flows (photos_read_text, photos_search_text) with a fake helper. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../../src/native/config.js";
import { configurePhotosForTests, module as photos } from "../../src/native/modules/photos/index.js";
import { createNativeBackend } from "../../src/native/modules/photos/native.js";
import { matchesWords, normalizeForSearch, openOcrCache, queryWords } from "../../src/native/modules/photos/ocr-cache.js";
import type { ToolDef } from "../../src/native/modules/types.js";
import { asset, fakeHelper, idOf, type FakeHelper } from "./photos.fake.js";

let root: string;
let cachePath: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "photos-ocr-test-")); cachePath = join(root, "cache-dir", "photos-ocr.sqlite"); });
afterEach(() => { configurePhotosForTests(undefined); rmSync(root, { recursive: true, force: true }); });

describe("ocr cache", () => {
  it("creates its folder 0700 and file 0600, with the documented columns", () => {
    const c = openOcrCache(cachePath);
    expect(statSync(join(root, "cache-dir")).mode & 0o777).toBe(0o700);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
    c.put([{ id: "A", modificationDate: "2024-01-01T00:00:00Z", language: "fr-FR", text: "Hello", linesCount: 1 }]);
    const e = c.get(["A"]).get("A")!;
    expect(Object.keys(e).sort()).toEqual(["id", "language", "linesCount", "modificationDate", "scannedAt", "text"]);
    expect(e).toMatchObject({ id: "A", modificationDate: "2024-01-01T00:00:00Z", language: "fr-FR", text: "Hello", linesCount: 1 });
    expect(Date.parse(e.scannedAt)).not.toBeNaN();
    c.close();
  });

  it("search is by words, case and accent insensitive, and restricted to the given ids", () => {
    const c = openOcrCache(cachePath);
    c.put([
      { id: "1", modificationDate: null, language: "fr", text: "Facture ÉLECTRICITÉ du 3 mars\nTotal 42,10 €", linesCount: 2 },
      { id: "2", modificationDate: null, language: "en", text: "ELECTRICITE bill, March", linesCount: 1 },
      { id: "3", modificationDate: null, language: "!icloud_only", text: "", linesCount: 0 },
    ]);
    expect(c.search("electricite")).toEqual(expect.arrayContaining(["1", "2"]));
    expect(c.search("ELECTRICITE facture")).toEqual(["1"]);
    expect(c.search("facture mars total")).toEqual(["1"]);
    expect(c.search("electricite", ["2", "9"])).toEqual(["2"]);
    expect(c.search("zzz")).toEqual([]);
    expect(c.search("   ")).toEqual([]);
    expect(c.count()).toBe(3);
    c.close();
  });

  it("replaces an entry for the same id and survives reopening", () => {
    let c = openOcrCache(cachePath);
    c.put([{ id: "1", modificationDate: "v1", language: "en", text: "old words", linesCount: 1 }]);
    c.put([{ id: "1", modificationDate: "v2", language: "en", text: "new words", linesCount: 1 }]);
    c.close();
    c = openOcrCache(cachePath);
    expect(c.count()).toBe(1);
    expect(c.get(["1"]).get("1")).toMatchObject({ modificationDate: "v2", text: "new words" });
    expect(c.search("old")).toEqual([]);
    c.close();
  });

  it("handles many ids in one lookup (chunked)", () => {
    const c = openOcrCache(cachePath);
    const ids = Array.from({ length: 1500 }, (_, i) => `id${i}`);
    c.put(ids.map((id) => ({ id, modificationDate: null, language: "en", text: `text ${id}`, linesCount: 1 })));
    expect(c.get(ids).size).toBe(1500);
    expect(c.search("text", ids, 5000)).toHaveLength(1500);
    c.close();
  });

  it("normalization helpers", () => {
    expect(normalizeForSearch("  Crème   BRÛLÉE ")).toBe("creme brulee");
    expect(queryWords("Été  Naïve")).toEqual(["ete", "naive"]);
    expect(matchesWords("une creme brulee", ["creme", "brulee"])).toBe(true);
    expect(matchesWords("une creme", ["creme", "brulee"])).toBe(false);
    expect(matchesWords("x", [])).toBe(false);
  });
});

/* ---------------- flows ---------------- */

const TEXTS: Record<string, string> = {};
function ocrHelper(assets = Array.from({ length: 5 }, (_, i) => asset(i + 1)), over: Record<string, (p: Record<string, unknown>) => unknown> = {}): FakeHelper {
  return fakeHelper(assets, {
    "photos.ocr": (p) => ({
      results: (p.ids as string[]).map((id) => {
        const t = TEXTS[id];
        if (t === "icloud_only") return { id, ok: false, error: "only in iCloud", errorCode: "icloud_only" };
        if (t === "timeout") return { id, ok: false, error: "timed out", errorCode: "timeout" };
        const n = assets.findIndex((a) => a.id === id) + 1;
        return { id, ok: true, text: t ?? `FAKE TEXT ${id}`, lines: [{ text: t ?? `FAKE TEXT ${id}`, confidence: 0.9 }], language: "en-US", modificationDate: `2024-04-0${n}T00:00:00Z` };
      }),
    }),
    ...over,
  });
}
const ocrCalls = (h: FakeHelper) => h.of("photos.ocr").flatMap((p) => p.ids as string[]);

describe("photos_read_text", () => {
  it("miss then hit: the second call does not run OCR", async () => {
    const h = ocrHelper();
    const b = createNativeBackend({ helper: h.call, ocrCachePath: cachePath, libraryDb: () => { throw new Error("no db"); } });
    const first = await b.readText({ ids: [idOf(1), idOf(2)] });
    expect(first.results.map((r) => [r.ok, r.cached, r.text])).toEqual([[true, false, `FAKE TEXT ${idOf(1)}`], [true, false, `FAKE TEXT ${idOf(2)}`]]);
    expect(first.cacheEnabled).toBe(true);
    const second = await b.readText({ ids: [idOf(2), idOf(1), idOf(3)] });
    expect(second.results.map((r) => [r.id, r.cached])).toEqual([[idOf(2), true], [idOf(1), true], [idOf(3), false]]);
    expect(ocrCalls(h)).toEqual([idOf(1), idOf(2), idOf(3)]);
    const again = await b.readText({ ids: [idOf(1)], refresh: true });
    expect(again.results[0]!.cached).toBe(false);
    expect(ocrCalls(h)).toHaveLength(4);
  });

  it("custom languages, fast level and lines bypass the cache (it only stores the default scan)", async () => {
    const h = ocrHelper();
    const b = createNativeBackend({ helper: h.call, ocrCachePath: cachePath });
    await b.readText({ ids: [idOf(1)], languages: ["fr-FR"] });
    await b.readText({ ids: [idOf(1)], level: "fast" });
    const lines = await b.readText({ ids: [idOf(1)], includeLines: true });
    expect(lines.results[0]!.lines).toEqual([{ text: `FAKE TEXT ${idOf(1)}`, confidence: 0.9 }]);
    expect(openOcrCache(cachePath).count()).toBe(0);
    expect(h.of("photos.ocr")[0]).toMatchObject({ languages: ["fr-FR"], level: "accurate", allowNetwork: false, maxDimension: 2560 });
  });

  it("per-image errors do not fail the call; text is truncated with maxChars", async () => {
    TEXTS[idOf(2)] = "icloud_only";
    TEXTS[idOf(3)] = "x".repeat(500);
    try {
      const b = createNativeBackend({ helper: ocrHelper().call, ocrCachePath: cachePath });
      const r = await b.readText({ ids: [idOf(1), idOf(2), idOf(3)], maxChars: 100 });
      expect(r.results[1]).toMatchObject({ ok: false, errorCode: "icloud_only" });
      expect(r.results[2]).toMatchObject({ ok: true, truncated: true });
      expect(r.results[2]!.text).toHaveLength(100);
    } finally { delete TEXTS[idOf(2)]; delete TEXTS[idOf(3)]; }
  });

  it("ocrCache=false: nothing is stored and every call scans", async () => {
    const h = ocrHelper();
    const b = createNativeBackend({ helper: h.call, ocrCache: false, ocrCachePath: cachePath });
    expect((await b.readText({ ids: [idOf(1)] })).cacheEnabled).toBe(false);
    await b.readText({ ids: [idOf(1)] });
    expect(ocrCalls(h)).toHaveLength(2);
    expect(existsSync(cachePath)).toBe(false);
  });

  it("limits ids to 10 and refuses empty lists", async () => {
    const b = createNativeBackend({ helper: ocrHelper().call, ocrCachePath: cachePath });
    await expect(b.readText({ ids: Array.from({ length: 11 }, (_, i) => `x${i}`) })).rejects.toThrow(/at most 10/);
    await expect(b.readText({ ids: [] })).rejects.toThrow(/at least one/);
  });
});

describe("photos_search_text", () => {
  const scope = { from: "2024-03-01", to: "2024-03-31" };

  it("requires a scope", async () => {
    const b = createNativeBackend({ helper: ocrHelper().call, ocrCachePath: cachePath });
    await expect(b.searchText({ query: "fake" })).rejects.toThrow(/scope is required/);
    await expect(b.searchText({ query: "  " , ...scope })).rejects.toThrow(/at least one word/);
  });

  it("scans in resumable batches: scanned / fromCache / remaining, then everything comes from the cache", async () => {
    const assets = Array.from({ length: 5 }, (_, i) => asset(i + 1));
    TEXTS[idOf(4)] = "Reçu de PARKING: 12 EUR";
    try {
      const h = ocrHelper(assets);
      const b = createNativeBackend({ helper: h.call, ocrCachePath: cachePath });
      const r1 = await b.searchText({ query: "parking recu", ...scope, maxNewScans: 2 });
      expect(r1).toMatchObject({ candidates: 5, scanned: 2, fromCache: 0, remaining: 3, complete: false, cacheEnabled: true });
      const r2 = await b.searchText({ query: "parking recu", ...scope, maxNewScans: 2 });
      expect(r2).toMatchObject({ scanned: 2, fromCache: 2, remaining: 1 });
      const r3 = await b.searchText({ query: "parking recu", ...scope, maxNewScans: 2 });
      expect(r3).toMatchObject({ scanned: 1, fromCache: 4, remaining: 0, complete: true });
      expect(r3.matches.map((m) => m.id)).toEqual([idOf(4)]);
      expect(r3.matches[0]!.snippet).toBe("Reçu de PARKING: 12 EUR");
      const r4 = await b.searchText({ query: "parking", ...scope, maxNewScans: 2 });
      expect(r4).toMatchObject({ scanned: 0, fromCache: 5, remaining: 0 });
      expect(r4.matches[0]).toMatchObject({ cached: true });
      // each image was read exactly once
      expect([...ocrCalls(h)].sort()).toEqual(assets.map((a) => a.id).sort());
      expect(Math.max(...h.of("photos.ocr").map((p) => (p.ids as string[]).length))).toBeLessThanOrEqual(20);
    } finally { delete TEXTS[idOf(4)]; }
  });

  it("a changed modificationDate invalidates the cached text when the search result carries it", async () => {
    const assets = [asset(1, { modificationDate: "2024-04-01T00:00:00Z" })];
    const h = ocrHelper(assets);
    const b = createNativeBackend({ helper: h.call, ocrCachePath: cachePath });
    await b.searchText({ query: "fake", ...scope });
    expect((await b.searchText({ query: "fake", ...scope })).fromCache).toBe(1);
    assets[0]!.modificationDate = "2024-05-05T00:00:00Z"; // edited in Photos
    const r = await b.searchText({ query: "fake", ...scope });
    expect(r).toMatchObject({ fromCache: 0, scanned: 1 });
    expect(ocrCalls(h)).toHaveLength(2);
  });

  it("iCloud-only images are skipped, remembered, and do not block progress; transient errors stay remaining", async () => {
    TEXTS[idOf(1)] = "icloud_only";
    TEXTS[idOf(2)] = "timeout";
    try {
      const assets = Array.from({ length: 3 }, (_, i) => asset(i + 1));
      const h = ocrHelper(assets);
      const b = createNativeBackend({ helper: h.call, ocrCachePath: cachePath });
      const r1 = await b.searchText({ query: "fake", ...scope });
      expect(r1).toMatchObject({ scanned: 1, unreadable: 1, remaining: 1, complete: false });
      expect(h.of("photos.ocr")[0]!.allowNetwork).toBe(false);
      expect(r1.notes?.join(" ")).toMatch(/iCloud only/);
      const r2 = await b.searchText({ query: "fake", ...scope });
      // the iCloud-only one is not asked again; the timed-out one is retried
      expect(r2).toMatchObject({ unreadable: 1, fromCache: 1, remaining: 1 });
      expect(ocrCalls(h).filter((id) => id === idOf(1))).toHaveLength(1);
      expect(ocrCalls(h).filter((id) => id === idOf(2))).toHaveLength(2);
    } finally { delete TEXTS[idOf(1)]; delete TEXTS[idOf(2)]; }
  });

  it("ignores videos and screens candidates by scope (explicit ids)", async () => {
    const assets = [asset(1), asset(2, { mediaType: "video" }), asset(3)];
    const h = ocrHelper(assets);
    const b = createNativeBackend({ helper: h.call, ocrCachePath: cachePath });
    const r = await b.searchText({ query: "fake", ids: [idOf(1), idOf(2)] });
    expect(r.candidates).toBe(1);
    expect(ocrCalls(h)).toEqual([idOf(1)]);
  });

  it("without the cache: scans and matches inside the call, warns that resuming rescans", async () => {
    const h = ocrHelper();
    const b = createNativeBackend({ helper: h.call, ocrCache: false, ocrCachePath: cachePath });
    const r = await b.searchText({ query: "fake", ...scope, maxNewScans: 3 });
    expect(r).toMatchObject({ cacheEnabled: false, scanned: 3, remaining: 2 });
    expect(r.matches).toHaveLength(3);
    expect(r.notes?.join(" ")).toMatch(/cache is disabled/);
    expect(existsSync(cachePath)).toBe(false);
  });

  it("the tool reads apps.photos.ocrCache and describes how to resume", async () => {
    const h = ocrHelper();
    configurePhotosForTests({ helper: h.call, ocrCachePath: cachePath });
    const def: ToolDef = photos.tools.find((t) => t.name === "photos_search_text")!;
    expect(def.description).toMatch(/remaining/);
    expect(def.description).toMatch(/photos-ocr\.sqlite/);
    const cfg = ConfigSchema.parse({ apps: { photos: { ocrCache: false } } });
    const res = await def.handler(z.object(def.inputSchema).parse({ query: "fake", from: "2024-03-01", maxNewScans: 2 }), { config: cfg, appConfig: cfg.apps.photos as unknown as Record<string, unknown>, log() {} });
    expect(res.structuredContent).toMatchObject({ cacheEnabled: false, scanned: 2 });
    expect(existsSync(cachePath)).toBe(false);
    const cfg2 = ConfigSchema.parse({});
    const res2 = await def.handler(z.object(def.inputSchema).parse({ query: "fake", from: "2024-03-01", maxNewScans: 2 }), { config: cfg2, appConfig: cfg2.apps.photos as unknown as Record<string, unknown>, log() {} });
    expect(res2.structuredContent).toMatchObject({ cacheEnabled: true, scanned: 2 });
    expect(existsSync(cachePath)).toBe(true);
  });
});
