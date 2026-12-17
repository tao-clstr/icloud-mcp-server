// photos_search_text: the text index of Photos first, then Vision on demand. Synthetic data, fake helper and fake library database.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../../src/native/config.js";
import { configurePhotosForTests, module as photos } from "../../src/native/modules/photos/index.js";
import { createNativeBackend } from "../../src/native/modules/photos/native.js";
import type { ToolDef } from "../../src/native/modules/types.js";
import { asset, fakeDb, fakeHelper, idOf, type FakeHelper } from "./photos.fake.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "photos-ocrindex-test-")); });
afterEach(() => { configurePhotosForTests(undefined); rmSync(root, { recursive: true, force: true }); });

const assets = Array.from({ length: 6 }, (_, i) => asset(i + 1));
const scope = { from: "2024-03-01", to: "2024-03-31" };

function helper(list = assets): FakeHelper {
  return fakeHelper(list, {
    "photos.ocr": (p) => ({
      results: (p.ids as string[]).map((id) => ({ id, ok: true, text: `Total TEXT ${id}`, lines: [], language: "en-US", modificationDate: "2024-04-01T00:00:00Z" })),
    }),
  });
}
const ocrIds = (h: FakeHelper) => h.of("photos.ocr").flatMap((p) => p.ids as string[]);
const indexOf = (...n: number[]) => n.map((i) => ({ id: idOf(i), matched: ["ocr"] }));

function make(hits: { id: string; matched: string[] }[], over: Parameters<typeof fakeDb>[0] = {}, list = assets) {
  const h = helper(list);
  const db = fakeDb({ searchText: () => hits, ...over });
  return { h, db, b: createNativeBackend({ helper: h.call, libraryDb: db, ocrCache: false }) };
}

describe("photos_search_text with the Photos text index", () => {
  it("returns index matches without any OCR when maxNewScans is 0", async () => {
    const { b, h, db } = make(indexOf(2, 5));
    const r = await b.searchText({ query: "total", ...scope, maxNewScans: 0 });
    expect(r.matches.map((m) => [m.id, m.source, m.snippet])).toEqual([[idOf(5), "photos_index", ""], [idOf(2), "photos_index", ""]]);
    expect(r).toMatchObject({ fromLibraryIndex: 2, scanned: 0, candidates: 4 });
    expect(h.of("photos.ocr")).toHaveLength(0);
    expect(db.calls).toEqual(["searchText"]);
  });

  it("queries the index with the ocr field and the normalized dates", async () => {
    let seen: Record<string, unknown> = {};
    const { b } = make([], { searchText: (o) => { seen = o; return []; } });
    await b.searchText({ query: "total", ...scope, maxNewScans: 0 });
    expect(seen).toMatchObject({ query: "total", fields: ["ocr"], from: "2024-03-01T00:00:00.000Z", to: "2024-04-01T00:00:00.000Z" });
  });

  it("then continues with Vision on the other candidates; indexed ids are never scanned again", async () => {
    const { b, h } = make(indexOf(1, 3));
    const r = await b.searchText({ query: "total", ...scope, maxNewScans: 10 });
    expect(ocrIds(h).sort()).toEqual([idOf(2), idOf(4), idOf(5), idOf(6)]);
    const by = (s: string) => r.matches.filter((m) => m.source === s).map((m) => m.id).sort();
    expect(by("photos_index")).toEqual([idOf(1), idOf(3)]);
    expect(by("vision")).toEqual([idOf(2), idOf(4), idOf(5), idOf(6)]);
    expect(r.matches.slice(0, 2).every((m) => m.source === "photos_index")).toBe(true); // index results come first
    expect(r.matches.find((m) => m.source === "vision")!.snippet).toMatch(/Total TEXT/);
    expect(r).toMatchObject({ scanned: 4, fromCache: 0, remaining: 0, fromLibraryIndex: 2 });
  });

  it("scanned / remaining keep their meaning with a partial budget", async () => {
    const { b, h } = make(indexOf(1));
    const r = await b.searchText({ query: "total", ...scope, maxNewScans: 2 });
    expect(r).toMatchObject({ scanned: 2, remaining: 3, complete: false });
    expect(ocrIds(h)).toHaveLength(2);
    expect(ocrIds(h)).not.toContain(idOf(1));
  });

  it("limit applies to index and Vision matches together", async () => {
    const { b } = make(indexOf(1, 2, 3));
    const r = await b.searchText({ query: "total", ...scope, maxNewScans: 3, limit: 4 });
    expect(r.matches).toHaveLength(4);
    expect(r.hasMoreMatches).toBe(true);
    const r2 = await b.searchText({ query: "total", ...scope, maxNewScans: 0, limit: 2 });
    expect(r2.matches).toHaveLength(2);
    expect(r2.hasMoreMatches).toBe(true);
  });

  it("restricts index hits to the scope: explicit ids", async () => {
    const { b, h } = make(indexOf(1, 2, 3, 4));
    const r = await b.searchText({ query: "total", ids: [idOf(2), idOf(4), idOf(6)], maxNewScans: 0 });
    expect(r.matches.map((m) => m.id).sort()).toEqual([idOf(2), idOf(4)]);
    expect(r.matches.every((m) => m.source === "photos_index")).toBe(true);
    expect(h.of("photos.ocr")).toHaveLength(0);
  });

  it("restricts index hits to the scope: dates (the helper is asked with the same window) and album", async () => {
    const list = [asset(1), asset(2), asset(3, { creationDate: "2023-01-01T00:00:00.000Z" })];
    const { b, h } = make(indexOf(1, 2, 3), {}, list);
    const r = await b.searchText({ query: "total", ...scope, albumId: "ALB", maxNewScans: 0 });
    expect(r.matches.map((m) => m.id).sort()).toEqual([idOf(1), idOf(2)]);
    expect(h.of("photos.search").every((p) => p.albumId === "ALB" && p.from === "2024-03-01T00:00:00.000Z")).toBe(true);
    expect((h.of("photos.search")[0]!.ids as string[]).sort()).toEqual([idOf(1), idOf(2), idOf(3)]);
  });

  it("ignores videos among the index hits", async () => {
    const list = [asset(1), asset(2, { mediaType: "video" })];
    const { b } = make(indexOf(1, 2), {}, list);
    const r = await b.searchText({ query: "total", ...scope, maxNewScans: 0 });
    expect(r.matches.map((m) => m.id)).toEqual([idOf(1)]);
  });

  it("useLibraryIndex=false: database not queried, Vision only", async () => {
    const { b, h, db } = make(indexOf(1, 2));
    const r = await b.searchText({ query: "total", ...scope, useLibraryIndex: false, maxNewScans: 10 });
    expect(db.calls).toEqual([]);
    expect(ocrIds(h)).toHaveLength(6);
    expect(r.fromLibraryIndex).toBeUndefined();
    expect(r.matches.every((m) => m.source === "vision")).toBe(true);
  });

  it("no library database: behaves as before (Vision only, no index field)", async () => {
    const h = helper();
    const b = createNativeBackend({ helper: h.call, libraryDb: () => { throw new Error("no db"); }, ocrCache: false });
    const r = await b.searchText({ query: "total", ...scope, maxNewScans: 3 });
    expect(r).toMatchObject({ scanned: 3, candidates: 6 });
    expect(r.fromLibraryIndex).toBeUndefined();
    expect(r.matches.every((m) => m.source === "vision")).toBe(true);
    const b2 = createNativeBackend({ helper: helper().call, libraryDb: fakeDb({ ok: false }), ocrCache: false });
    expect((await b2.searchText({ query: "total", ...scope, maxNewScans: 1 })).fromLibraryIndex).toBeUndefined();
  });

  it("a database without search index is skipped; an index failure falls back to Vision with a note", async () => {
    const noIdx = make(indexOf(1), { schema: { hasSearchIndex: false } });
    const r1 = await noIdx.b.searchText({ query: "total", ...scope, maxNewScans: 1 });
    expect(noIdx.db.calls).toEqual([]);
    expect(r1.fromLibraryIndex).toBeUndefined();
    const bad = make([], { searchText: () => { throw new Error("Indexed OCR text is not available in this Photos library version"); } });
    const r2 = await bad.b.searchText({ query: "total", ...scope, maxNewScans: 2 });
    expect(r2.scanned).toBe(2);
    expect(r2.notes?.join(" ")).toMatch(/text index could not be used/);
  });

  it("the tool exposes useLibraryIndex and reports the index share", async () => {
    const h = helper();
    configurePhotosForTests({ helper: h.call, libraryDb: fakeDb({ searchText: () => indexOf(1, 2) }), ocrCache: false });
    const def: ToolDef = photos.tools.find((t) => t.name === "photos_search_text")!;
    expect(def.description).toMatch(/photos_index/);
    const cfg = ConfigSchema.parse({});
    const ctx = { config: cfg, appConfig: cfg.apps.photos as unknown as Record<string, unknown>, log() {} };
    const parsed = z.object(def.inputSchema).parse({ query: "total", from: "2024-03-01", maxNewScans: 0 });
    expect(parsed.useLibraryIndex).toBe(true);
    const res = await def.handler(parsed, ctx);
    expect(res.structuredContent).toMatchObject({ fromLibraryIndex: 2, scanned: 0 });
    expect((res.content[0] as { text: string }).text).toContain("From Photos index 2");
    expect(h.of("photos.ocr")).toHaveLength(0);
  });
});
