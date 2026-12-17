// Photos tools: annotations, exposure rules, search planning (library-database id lists), writes and their guards.
// Fake helper and fake library database (synthetic data); the compiled helper's synthetic store is used when it supports
// the new commands, otherwise that section is skipped explicitly.
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../../src/native/config.js";
import { createAppleNativeBackend, UserError } from "../../src/native/adapter/index.js";
import { toToolError, PermissionNeededError } from "../../src/native/lib/errors.js";
import { resolveHelperPath } from "../../src/native/lib/helper.js";
import { isToolExposed } from "../../src/native/server.js";
import type { ToolDef } from "../../src/native/modules/types.js";
import { configurePhotosForTests, module as photos } from "../../src/native/modules/photos/index.js";
import { createNativeBackend, intersectIds, MAX_IDS } from "../../src/native/modules/photos/native.js";
import { asset, fakeDb, fakeHelper, idOf } from "./photos.fake.js";

const cfgOf = (apps: Record<string, unknown> = {}, readOnly = false) => ConfigSchema.parse({ readOnly, apps: { photos: apps } });
const ctxOf = (cfg = cfgOf()) => ({ config: cfg, appConfig: cfg.apps.photos as unknown as Record<string, unknown>, log() {} });
const tool = (name: string): ToolDef => photos.tools.find((t) => t.name === name)!;
const run = (name: string, args: Record<string, unknown>, cfg = cfgOf()) => tool(name).handler(z.object(tool(name).inputSchema).parse(args), ctxOf(cfg));

afterEach(() => configurePhotosForTests(undefined));

/* ---------------- annotations and exposure ---------------- */

const R = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
const EXPECTED: Record<string, { annotations: Record<string, boolean>; write: boolean }> = {
  photos_list_albums: { annotations: { ...R, openWorldHint: false }, write: false },
  photos_search: { annotations: { ...R, openWorldHint: true }, write: false },
  photos_get_asset: { annotations: { ...R, openWorldHint: true }, write: false },
  photos_export: { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }, write: false },
  photos_view: { annotations: { ...R, openWorldHint: true }, write: false },
  photos_search_text: { annotations: { ...R, openWorldHint: false }, write: false },
  photos_read_text: { annotations: { ...R, openWorldHint: true }, write: false },
  photos_list_people: { annotations: { ...R, openWorldHint: false }, write: false },
  photos_list_folders: { annotations: { ...R, openWorldHint: false }, write: false },
  photos_list_memories: { annotations: { ...R, openWorldHint: false }, write: false },
  photos_find_duplicates: { annotations: { ...R, openWorldHint: false }, write: false },
  photos_library_stats: { annotations: { ...R, openWorldHint: false }, write: false },
  photos_create_album: { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, write: true },
  photos_add_to_album: { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, write: true },
  photos_remove_from_album: { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, write: true },
  photos_set_favorite: { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, write: true },
  photos_import: { annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, write: true },
  photos_trash: { annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, write: true },
};

describe("tool definitions", () => {
  it("has exactly the contract's tools (plus photos_status)", () => {
    expect(photos.tools.map((t) => t.name).sort()).toEqual([...Object.keys(EXPECTED), "photos_status"].sort());
  });

  it.each(Object.entries(EXPECTED))("%s: exact annotations, write flag, title and English description", (name, exp) => {
    const t = tool(name);
    expect({ readOnlyHint: t.annotations.readOnlyHint, destructiveHint: t.annotations.destructiveHint, idempotentHint: t.annotations.idempotentHint, openWorldHint: t.annotations.openWorldHint }).toEqual(exp.annotations);
    expect(t.write).toBe(exp.write);
    expect(t.annotations.title).toBeTruthy();
    expect(t.description.length).toBeGreaterThan(60);
    expect(t.outputSchema).toBeUndefined();
    if (exp.write) expect(t.description).toMatch(/^(DESTRUCTIVE )?WRITE:/);
  });

  it("existing tools keep their parameters; new ones are appended", () => {
    expect(Object.keys(tool("photos_search").inputSchema).slice(0, 12)).toEqual(["from", "to", "albumId", "favorite", "mediaType", "latitude", "longitude", "place", "radiusKm", "sort", "limit", "offset"]);
    expect(Object.keys(tool("photos_export").inputSchema).slice(0, 7)).toEqual(["id", "fileName", "maxDimension", "format", "maxBytes", "allowVideo", "timeoutSeconds"]);
    expect(Object.keys(tool("photos_export").inputSchema)[7]).toBe("version");
  });

  it("schemas are bounded", () => {
    const parse = (n: string, a: Record<string, unknown>) => z.object(tool(n).inputSchema).safeParse(a).success;
    expect(parse("photos_search", { limit: 201 })).toBe(false);
    expect(parse("photos_search", { people: [] })).toBe(false);
    expect(parse("photos_search", { subtype: "nope" })).toBe(false);
    expect(parse("photos_search_text", { query: "x", maxNewScans: 201 })).toBe(false);
    expect(parse("photos_search_text", { query: "x", maxNewScans: 200 })).toBe(true);
    expect(parse("photos_read_text", { ids: Array(11).fill("a") })).toBe(false);
    expect(parse("photos_read_text", { ids: Array(10).fill("a") })).toBe(true);
    expect(parse("photos_add_to_album", { albumId: "a", ids: Array(501).fill("a") })).toBe(false);
    expect(parse("photos_set_favorite", { ids: ["a"] })).toBe(false);
    expect(parse("photos_trash", { ids: Array(101).fill("a"), confirm: true })).toBe(false);
    expect(parse("photos_trash", { ids: ["a"] })).toBe(false);
    expect(parse("photos_find_duplicates", { limit: 51 })).toBe(false);
  });
});

describe("exposure by configuration", () => {
  const names = (cfg: ReturnType<typeof cfgOf>) => photos.tools.filter((t) => isToolExposed(t, cfg)).map((t) => t.name);
  const WRITES = Object.entries(EXPECTED).filter(([, v]) => v.write).map(([k]) => k);

  it("read-only mode hides every write tool and keeps the read tools", () => {
    const n = names(cfgOf({}, true));
    for (const w of WRITES) expect(n).not.toContain(w);
    for (const r of ["photos_search", "photos_view", "photos_search_text", "photos_read_text", "photos_list_people", "photos_library_stats", "photos_export"]) expect(n).toContain(r);
    expect(names(cfgOf({ allowDelete: true }, true))).not.toContain("photos_trash");
  });

  it("writes are exposed when not read-only; trash only with allowDelete", () => {
    const n = names(cfgOf());
    for (const w of WRITES.filter((w) => w !== "photos_trash")) expect(n).toContain(w);
    expect(n).not.toContain("photos_trash");
    expect(names(cfgOf({ allowDelete: true }))).toContain("photos_trash");
  });
});

/* ---------------- search planning ---------------- */

const lib = Array.from({ length: 12 }, (_, i) => asset(i + 1));
const ids = (...n: number[]) => n.map(idOf);

function backend(over: Parameters<typeof fakeDb>[0] = {}, assets = lib, handlers: Parameters<typeof fakeHelper>[1] = {}) {
  const h = fakeHelper(assets, handlers);
  const db = fakeDb(over);
  return { b: createNativeBackend({ helper: h.call, libraryDb: db, ocrCache: false }), h, db };
}

describe("intersectIds", () => {
  it("keeps the order of the smallest list and drops what the others miss", () => {
    expect(intersectIds([[...ids(1, 2, 3, 4, 5, 6)], [...ids(6, 3)], [...ids(3, 6, 9)]])).toEqual(ids(6, 3));
    expect(intersectIds([ids(1), []])).toEqual([]);
    expect(intersectIds([])).toEqual([]);
    expect(intersectIds([ids(1, 1, 2)])).toEqual(ids(1, 2));
  });
});

describe("search planning", () => {
  it("passes the old filters unchanged when no database predicate is used (no database access at all)", async () => {
    const { b, h, db } = backend();
    const r = await b.search({ from: "2024-03-01", to: "2024-03-10", favorite: false, limit: 5 });
    expect(db.calls).toEqual([]);
    expect(h.of("photos.search")).toHaveLength(1);
    const p = h.of("photos.search")[0]!;
    expect(p).toMatchObject({ from: "2024-03-01T00:00:00.000Z", to: "2024-03-11T00:00:00.000Z", favorite: false, sort: "date_desc", limit: 5, offset: 0 });
    expect(p).not.toHaveProperty("ids");
    expect(r.idsCapped).toBeUndefined();
  });

  it("intersects people, text and radius lists and sends the result as `ids` to the helper", async () => {
    const { b, h, db } = backend({
      assetsOfPeople: () => ids(1, 2, 3, 4, 5, 6, 7, 8),
      searchText: () => [{ id: idOf(3), matched: ["keyword"] }, { id: idOf(4), matched: ["caption", "place"] }, { id: idOf(7), matched: ["scene"] }, { id: idOf(11), matched: ["title"] }],
      assetsInRadius: () => ids(4, 7, 3, 9, 10),
    });
    const r = await b.search({ people: ["Alice"], text: "beach", latitude: 48.8, longitude: 2.3, radiusKm: 5, from: "2024-03-01" });
    const p = h.of("photos.search")[0]!;
    expect((p.ids as string[]).sort()).toEqual(ids(3, 4, 7).sort());
    expect(p).not.toHaveProperty("latitude"); // handled by the database
    expect(db.calls).toEqual(expect.arrayContaining(["assetsOfPeople", "searchText", "assetsInRadius"]));
    expect(r.matched).toEqual({ [idOf(3)]: ["keyword"], [idOf(4)]: ["caption", "place"], [idOf(7)]: ["scene"] });
    expect(r.idsCapped).toBeUndefined();
  });

  it("text searches Photos' recognized text too, textFields narrows it, and each asset carries matchedIn", async () => {
    let text: Record<string, unknown> = {};
    const { b } = backend({ searchText: (o) => { text = o; return [{ id: idOf(2), matched: ["ocr", "title"] }]; } });
    const r = await b.search({ text: "total" });
    expect(text.fields).toEqual(["title", "filename", "keyword", "caption", "place", "scene", "ocr"]);
    expect(r.assets.map((a) => [a.id, a.matchedIn])).toEqual([[idOf(2), ["ocr", "title"]]]);
    await b.search({ text: "total", textFields: ["ocr", "caption"] });
    expect(text.fields).toEqual(["caption", "ocr"]);
    const { b: b2 } = backend({ schema: { hasSearchIndex: false } });
    await expect(b2.search({ text: "x", textFields: ["ocr"] })).rejects.toThrow(/textFields/);
  });

  it("intersects the most selective list first (smallest list drives the order)", async () => {
    const { b, h } = backend({ assetsOfPeople: () => ids(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), searchText: () => [{ id: idOf(9), matched: ["title"] }, { id: idOf(2), matched: ["title"] }] });
    await b.search({ people: ["A"], text: "x" });
    expect(h.of("photos.search")[0]!.ids).toEqual(ids(9, 2));
  });

  it("people and text options reach the database (match mode, names, dates, fields from the schema)", async () => {
    let people: Record<string, unknown> = {};
    let text: Record<string, unknown> = {};
    const { b } = backend({
      schema: { hasKeywords: false, hasSearchIndex: false },
      assetsOfPeople: (o) => { people = o; return ids(1); },
      searchText: (o) => { text = o; return [{ id: idOf(1), matched: ["title"] }]; },
    });
    await b.search({ people: ["Alice", "Bob"], peopleMatch: "any", text: "chien", from: "2024-03-01", to: "2024-03-02" });
    expect(people).toMatchObject({ names: ["Alice", "Bob"], match: "any", limit: MAX_IDS, from: "2024-03-01T00:00:00.000Z" });
    expect(text.fields).toEqual(["title", "filename", "caption", "place"]);
    expect(text).toMatchObject({ query: "chien", limit: MAX_IDS });
    const { b: b2, db } = backend({ assetsOfPeople: () => ids(1) });
    await b2.search({ people: ["Alice"] });
    expect(db.calls.filter((c) => c === "assetsOfPeople")).toHaveLength(1);
  });

  it("an empty intersection answers without calling the helper search", async () => {
    const { b, h } = backend({ assetsOfPeople: () => ids(1, 2), searchText: () => [{ id: idOf(5), matched: ["title"] }] });
    const r = await b.search({ people: ["A"], text: "x" });
    expect(r).toMatchObject({ assets: [], hasMore: false, total: 0 });
    expect(h.of("photos.search")).toHaveLength(0);
  });

  it("caps the id lists at 20000 and says so (idsCapped)", async () => {
    const big = Array.from({ length: MAX_IDS }, (_, i) => `BIG${i}/L0/001`);
    big[0] = idOf(1);
    const { b, h } = backend({ assetsOfPeople: () => big });
    const r = await b.search({ people: ["A"] });
    expect(r.idsCapped).toBe(true);
    expect(r.notes?.join(" ")).toMatch(/20000/);
    expect((h.of("photos.search")[0]!.ids as string[]).length).toBe(MAX_IDS);
    const { b: b2 } = backend({ assetsOfPeople: () => ids(1, 2) });
    expect((await b2.search({ people: ["A"] })).idsCapped).toBeUndefined();
    await expect(b2.search({ ids: Array.from({ length: MAX_IDS + 1 }, (_, i) => `x${i}`) })).rejects.toThrow(/at most 20000/);
  });

  it("place: names stored by Photos first (no network), geocoding as the fallback", async () => {
    const geo = { name: "Lyon, France", latitude: 45.76, longitude: 4.83 };
    const calls: string[] = [];
    const first = backend({ assetsNearPlaceName: () => ids(2, 3) }, lib, { "photos.geocode": () => { calls.push("geocode"); return geo; } });
    const r1 = await first.b.search({ place: "Lyon" });
    expect(r1.placeSource).toBe("photos_names");
    expect(first.h.of("photos.search")[0]!.ids).toEqual(ids(2, 3));
    expect(calls).toEqual([]);

    const second = backend({ assetsNearPlaceName: () => [], assetsInRadius: () => ids(5) }, lib, { "photos.geocode": () => { calls.push("geocode"); return geo; } });
    const r2 = await second.b.search({ place: "Lyon", radiusKm: 12 });
    expect(calls).toEqual(["geocode"]);
    expect(r2).toMatchObject({ placeSource: "geocoded", place: geo });
    expect(second.h.of("photos.search")[0]!.ids).toEqual(ids(5));
  });

  it("falls back to the helper's geographic scan when the library database is unavailable", async () => {
    const { b, h } = backend({ ok: false });
    await b.search({ latitude: 48.8, longitude: 2.3 });
    expect(h.of("photos.search")[0]).toMatchObject({ latitude: 48.8, longitude: 2.3, radiusKm: 25 });
    expect(h.of("photos.search")[0]).not.toHaveProperty("ids");
  });

  it("people / text without the library database: clear error with the fix", async () => {
    const { b, h } = backend({ ok: false });
    await expect(b.search({ people: ["A"] })).rejects.toThrow(/Searching by people needs the Photos library database.*Full Disk Access/);
    await expect(b.search({ text: "x" })).rejects.toThrow(/Searching by text needs the Photos library database/);
    expect(h.of("photos.search")).toHaveLength(0);
  });

  it("subtype, includeHidden, countOnly and explicit ids reach the helper; coordinates validations are kept", async () => {
    const { b, h } = backend();
    const r = await b.search({ subtype: "selfie", includeHidden: true, countOnly: true, ids: ids(1, 2) });
    expect(h.of("photos.search")[0]).toMatchObject({ subtype: "selfie", includeHidden: true, countOnly: true, ids: ids(1, 2) });
    expect(r.total).toBe(0); // no synthetic asset is a selfie
    expect((await b.search({ countOnly: true, ids: ids(1, 2) })).total).toBe(2);
    await expect(b.search({ place: "x", latitude: 1, longitude: 1 })).rejects.toThrow(/either `place` or/);
    await expect(b.search({ latitude: 1 })).rejects.toThrow(/together/);
    await expect(b.search({ radiusKm: 4 })).rejects.toThrow(/radiusKm needs/);
  });

  it("memoryId uses the database memory list; folderId walks the albums of a folder through the helper", async () => {
    const mem = backend({ assetsOfMemory: () => ids(8, 9) });
    await mem.b.search({ memoryId: "mem-1" });
    expect(mem.h.of("photos.search")[0]!.ids).toEqual(ids(8, 9));

    const nodb = backend({ schema: { hasMemories: false } }, lib, { "photos.collectionAssets": () => ({ access: "authorized", assets: [asset(4)], hasMore: false, scanLimited: false }) });
    await nodb.b.search({ memoryId: "mem-2" });
    expect(nodb.h.of("photos.collectionAssets")[0]).toMatchObject({ id: "mem-2" });
    expect(nodb.h.of("photos.search")[0]!.ids).toEqual(ids(4));

    const fold = backend({}, lib, {
      "photos.collections": (p) => (p.parentId === "F1"
        ? { access: "authorized", collections: [{ id: "A1", title: "a", kind: "album" }, { id: "F2", title: "sub", kind: "folder" }] }
        : { access: "authorized", collections: [{ id: "A2", title: "b", kind: "album" }] }),
      "photos.collectionAssets": (p) => ({ access: "authorized", assets: p.id === "A1" ? [asset(1), asset(2)] : [asset(2), asset(3)], hasMore: false, scanLimited: false }),
    });
    await fold.b.search({ folderId: "F1" });
    expect(new Set(fold.h.of("photos.search")[0]!.ids as string[])).toEqual(new Set(ids(1, 2, 3)));
  });

  it("the tool describes matched fields, place source and the cap in its text", async () => {
    const { h, db } = backend({ assetsOfPeople: () => ids(1, 2), searchText: () => [{ id: idOf(2), matched: ["caption"] }] });
    configurePhotosForTests({ helper: h.call, libraryDb: db, ocrCache: false });
    const res = await run("photos_search", { people: ["A"], text: "x" });
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain(idOf(2));
    expect(text).toContain("matched: caption");
    expect((res.structuredContent as { matched: object }).matched).toEqual({ [idOf(2)]: ["caption"] });
  });
});

/* ---------------- other reads ---------------- */

describe("reads", () => {
  it("photos_get_asset adds EXIF and library metadata; failures become exifError / libraryError, not a failed call", async () => {
    const exif = { id: idOf(1), camera: { make: "Acme" }, pixelWidth: 4032, pixelHeight: 3024 };
    const { b, h } = backend({ assetMeta: () => ({ people: ["Alice"], keywords: ["trip"], caption: "c", ocrText: "x".repeat(3000) }), duplicates: (o) => (o.offset === 0 ? [{ reason: "same_file_signature", assets: ids(1, 2) }] : []) }, lib, { "photos.exif": () => exif });
    const r = await b.getAsset(idOf(1), { duplicates: true });
    expect(r.exif).toEqual(exif);
    expect(r.library).toMatchObject({ people: ["Alice"], keywords: ["trip"], caption: "c", ocrTextTruncated: true });
    expect(r.library!.ocrText).toHaveLength(2000);
    expect(r.duplicates).toEqual([{ reason: "same_file_signature", assets: ids(1, 2) }]);
    expect(r.duplicatesComplete).toBe(true);
    expect(h.of("photos.exif")[0]).toMatchObject({ id: idOf(1), allowNetwork: false });

    const bad = backend({ ok: false }, lib, { "photos.exif": () => { throw new Error("The original is only in iCloud (icloud_only)"); } });
    const r2 = await bad.b.getAsset(idOf(1));
    expect(r2.exifError).toMatch(/iCloud/);
    expect(r2.libraryError).toMatch(/not available/);
    expect(r2.asset.id).toBe(idOf(1));
    const off = await bad.b.getAsset(idOf(1), { exif: false, library: false });
    expect(off.exif).toBeUndefined();
    expect(bad.h.of("photos.exif")).toHaveLength(1);
  });

  it("lists people, memories (database first, PhotoKit fallback), folders (with depth) and duplicates with details", async () => {
    const { b, h } = backend({
      people: (o) => Array.from({ length: Math.min(o.limit, 4) }, (_, i) => ({ id: `p${i}`, name: `P${i}`, assetCount: 10 - i })),
      memories: () => [{ id: "m1", title: "Trip", assetCount: 5 }],
      duplicates: () => [{ reason: "photos_duplicate_flag", assets: ids(1, 2) }, { reason: "same_file_signature", assets: ids(3, 4) }],
    }, lib, {
      "photos.collections": (p) => (p.parentId === "F1"
        ? { access: "authorized", collections: [{ id: "A1", title: "inner", kind: "album", assetCount: 3 }] }
        : { access: "authorized", collections: [{ id: "F1", title: "Top", kind: "folder" }, { id: "A0", title: "Loose", kind: "album", assetCount: 2 }] }),
    });
    const people = await b.listPeople({ limit: 3 });
    expect(people.people).toHaveLength(3);
    expect(people.hasMore).toBe(true);
    expect((await b.listMemories({})).source).toBe("library_database");
    const folders = await b.listFolders({ depth: 2 });
    expect(folders.collections[0]!.children).toEqual([{ id: "A1", title: "inner", kind: "album", assetCount: 3 }]);
    expect((await b.listFolders({})).collections[0]!.children).toBeUndefined();
    const dup = await b.findDuplicates({ limit: 5 });
    expect(dup.groups).toHaveLength(2);
    expect(dup.groups[0]!.details!.map((a) => a.id)).toEqual(ids(1, 2));
    expect(h.of("photos.search").at(-1)).toMatchObject({ includeHidden: true });

    const nodb = backend({ schema: { hasMemories: false } }, lib, { "photos.collections": () => ({ access: "authorized", collections: [{ id: "x", title: "Mem", kind: "memory", assetCount: 7 }] }) });
    expect(await nodb.b.listMemories({})).toMatchObject({ source: "photokit", memories: [{ id: "x", title: "Mem", assetCount: 7 }] });
  });

  it("library stats: counts, schema, database size, OCR cache state; never throws when the database is missing", async () => {
    const { b } = backend();
    const s = await b.libraryStats();
    expect(s.library).toMatchObject({ ok: true, path: "/tmp/fake-photos.sqlite" });
    expect(s.stats).toMatchObject({ assets: 10, videos: 2 });
    expect(s.schema).toMatchObject({ hasPeople: true });
    expect(s.ocrCache).toEqual({ enabled: false });
    const none = await backend({ ok: false }).b.libraryStats();
    expect(none.library.ok).toBe(false);
    expect(none.notes?.join(" ")).toMatch(/Full Disk Access/);
  });

  it("errors are clear and structured: permission denied, limited access note", async () => {
    const h = fakeHelper([], { "photos.search": () => { throw new PermissionNeededError("Photos", "Allow Photos in System Settings."); } });
    configurePhotosForTests({ helper: h.call, libraryDb: fakeDb({ ok: false }), ocrCache: false });
    const err = await run("photos_search", {}).catch((e) => toToolError(e));
    expect(err.isError).toBe(true);
    expect(err.structuredContent).toMatchObject({ error: "permission_denied", instruction: "Allow Photos in System Settings." });

    const lim = fakeHelper([asset(1)], { "photos.search": () => ({ access: "limited", assets: [asset(1)], hasMore: false, scanLimited: false }) });
    configurePhotosForTests({ helper: lim.call, libraryDb: fakeDb({ ok: false }), ocrCache: false });
    const res = await run("photos_search", {});
    expect((res.content[0] as { text: string }).text).toMatch(/Limited/);
  });
});

/* ---------------- writes and guards ---------------- */

describe("writes", () => {
  it("payloads: ids de-duplicated and bounded, title trimmed, deleteSource always false", async () => {
    const { b, h } = backend({}, lib, {
      "photos.createAlbum": (p) => ({ id: "AL1", title: p.title }),
      "photos.addToAlbum": () => ({ albumId: "AL1", added: 2, alreadyThere: 0, notFound: [] }),
      "photos.removeFromAlbum": () => ({ albumId: "AL1", removed: 1, notInAlbum: 0 }),
      "photos.setFavorite": () => ({ updated: 2, notFound: [] }),
      "photos.importFile": () => ({ id: "NEW/L0/001", filename: "a.jpg", mediaType: "photo" }),
      "photos.trash": () => ({ trashed: 1, notFound: [] }),
    });
    expect(await b.createAlbum("  Trip  ", "F1")).toEqual({ id: "AL1", title: "Trip" });
    expect(h.of("photos.createAlbum")[0]).toEqual({ title: "Trip", folderId: "F1" });
    await expect(b.createAlbum("   ")).rejects.toThrow(/title/);
    await b.addToAlbum("AL1", [idOf(1), idOf(1), idOf(2)]);
    expect(h.of("photos.addToAlbum")[0]).toEqual({ albumId: "AL1", ids: ids(1, 2) });
    await expect(b.addToAlbum("AL1", Array.from({ length: 501 }, (_, i) => `i${i}`))).rejects.toThrow(/at most 500/);
    await b.removeFromAlbum("AL1", ids(1));
    await b.setFavorite(ids(1, 2), true);
    expect(h.of("photos.setFavorite")[0]).toEqual({ ids: ids(1, 2), favorite: true });
    const dir = mkdtempSync(join(tmpdir(), "photos-import-"));
    try {
      writeFileSync(join(dir, "a.jpg"), "x");
      await b.importFile(join(dir, "a.jpg"), "AL1");
      expect(h.of("photos.importFile")[0]).toMatchObject({ albumId: "AL1", deleteSource: false });
      await expect(b.importFile("relative.jpg")).rejects.toThrow(/absolute/);
      await expect(b.importFile(join(dir, "missing.jpg"))).rejects.toThrow(/existing file/);
      await expect(b.importFile(dir)).rejects.toThrow(/file/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("trash: refused without allowDelete, refused without confirm, capped at 100 ids", async () => {
    const h = fakeHelper([], { "photos.trash": () => ({ trashed: 1, notFound: [] }) });
    const off = createNativeBackend({ helper: h.call, ocrCache: false });
    await expect(off.trash({ ids: ids(1), confirm: true })).rejects.toThrow(/allowDelete/);
    const on = createNativeBackend({ helper: h.call, ocrCache: false, allowDelete: true });
    await expect(on.trash({ ids: ids(1), confirm: false })).rejects.toThrow(/confirm=true/);
    await expect(on.trash({ ids: Array.from({ length: 101 }, (_, i) => `i${i}`), confirm: true })).rejects.toThrow(/at most 100/);
    expect(h.of("photos.trash")).toHaveLength(0);
    expect(await on.trash({ ids: ids(1), confirm: true })).toEqual({ trashed: 1, notFound: [] });
  });

  it("photos_trash tool: without confirm the helper is never called and the description states recoverability", async () => {
    const h = fakeHelper([], { "photos.trash": () => ({ trashed: 1, notFound: [] }) });
    configurePhotosForTests({ helper: h.call, ocrCache: false });
    const cfg = cfgOf({ allowDelete: true });
    await expect(run("photos_trash", { ids: ids(1), confirm: false }, cfg)).rejects.toThrow(/confirm=true/);
    expect(h.of("photos.trash")).toHaveLength(0);
    const res = await run("photos_trash", { ids: ids(1), confirm: true }, cfg);
    expect(res.isError).toBeFalsy();
    expect(h.of("photos.trash")).toHaveLength(1);
    expect(tool("photos_trash").description).toMatch(/30 days/);
    expect(tool("photos_trash").description).toMatch(/never deletes permanently/);
  });
});

describe("adapter guards (dry run: nothing is sent to Photos)", () => {
  const prev = process.env.APPLE_MCP_DRY_RUN;
  beforeEach(() => { process.env.APPLE_MCP_DRY_RUN = "1"; });
  afterEach(() => { if (prev === undefined) delete process.env.APPLE_MCP_DRY_RUN; else process.env.APPLE_MCP_DRY_RUN = prev; });
  const userError = (re: RegExp) => (e: unknown) => e instanceof UserError && re.test(e.message);

  it("read-only mode refuses every photo write, reads still work", async () => {
    const be = createAppleNativeBackend({ readOnly: true, apps: { photos: { allowDelete: true } } } as never).photos;
    await expect(be.createAlbum("x")).rejects.toSatisfy(userError(/Read-only mode/));
    await expect(be.addToAlbum("a", ["b"])).rejects.toSatisfy(userError(/Read-only mode/));
    await expect(be.removeFromAlbum("a", ["b"])).rejects.toSatisfy(userError(/Read-only mode/));
    await expect(be.setFavorite(["b"], true)).rejects.toSatisfy(userError(/Read-only mode/));
    await expect(be.importFile("/tmp/x.jpg")).rejects.toSatisfy(userError(/Read-only mode/));
    await expect(be.trash({ ids: ["b"], confirm: true })).rejects.toSatisfy(userError(/Read-only mode/));
    expect(((await be.search({ limit: 1 })) as unknown as { command: string }).command).toBe("photos.search");
    expect(((await be.viewImages({ ids: ["a"] }).catch((e) => e)) as Error)).toBeDefined();
  });

  it("writes pass when allowed; trash needs allowDelete; a disabled app refuses everything", async () => {
    const be = createAppleNativeBackend({} as never).photos;
    expect(((await be.setFavorite(["b"], true)) as unknown as { command: string }).command).toBe("photos.setFavorite");
    await expect(be.trash({ ids: ["b"], confirm: true })).rejects.toSatisfy(userError(/allowDelete/));
    const del = createAppleNativeBackend({ apps: { photos: { allowDelete: true } } } as never).photos;
    expect(((await del.trash({ ids: ["b"], confirm: true })) as unknown as { command: string }).command).toBe("photos.trash");
    await expect(del.trash({ ids: ["b"], confirm: false })).rejects.toSatisfy(userError(/confirm=true/));
    const off = createAppleNativeBackend({ apps: { photos: { enabled: false } } } as never).photos;
    await expect(off.search({})).rejects.toSatisfy(userError(/disabled/));
    await expect(off.setFavorite(["b"], true)).rejects.toSatisfy(userError(/disabled/));
  });
});

/* ---------------- against the compiled helper's synthetic store, when it supports the new commands ---------------- */

function helperSupportsDeep(): boolean {
  const p = resolveHelperPath();
  if (!p) return false;
  const r = spawnSync(p, ["photos.collections"], { input: '{"kind":"memory","limit":5,"offset":0}', env: { ...process.env, APPLE_MCP_HELPER_FAKE: "1", APPLE_MCP_DRY_RUN: "" }, encoding: "utf8", timeout: 20000 });
  try { return (JSON.parse(r.stdout) as { ok: boolean }).ok === true; } catch { return false; }
}
const DEEP = helperSupportsDeep();

describe.skipIf(!DEEP)("compiled helper, synthetic store (new commands)", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ["APPLE_MCP_HELPER_FAKE", "APPLE_MCP_DRY_RUN", "APPLE_MCP_HELPER_FAKE_STATE"]) saved[k] = process.env[k];
    dir = mkdtempSync(join(tmpdir(), "photos-deep-"));
    process.env.APPLE_MCP_HELPER_FAKE = "1";
    delete process.env.APPLE_MCP_DRY_RUN;
    process.env.APPLE_MCP_HELPER_FAKE_STATE = join(dir, "state.json");
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  });

  it("collections, search with new filters, view, OCR, exif, create then list album", async () => {
    const b = createNativeBackend({ ocrCachePath: join(dir, "ocr.sqlite"), libraryDb: () => { throw new Error("no db"); }, allowDelete: true });
    const all = await b.search({ limit: 200 });
    expect(all.assets.length).toBeGreaterThan(3);
    expect((await b.search({ countOnly: true })).total).toBe(all.assets.length);
    const memories = await b.listMemories({});
    expect(Array.isArray(memories.memories)).toBe(true);
    const view = await b.viewImages({ ids: [all.assets[0]!.id], maxDimension: 256 });
    expect(view.images[0]).toMatchObject({ ok: true, mimeType: "image/jpeg" });
    expect(Math.max(view.images[0]!.width!, view.images[0]!.height!)).toBeLessThanOrEqual(256);
    const text = await b.readText({ ids: [all.assets[0]!.id] });
    expect(text.results[0]).toMatchObject({ ok: true });
    expect(text.results[0]!.text).toMatch(/FAKE TEXT/);
    expect((await b.readText({ ids: [all.assets[0]!.id] })).results[0]!.cached).toBe(true);
    const album = await b.createAlbum("Synthetic album");
    expect((await b.listAlbums({})).albums.map((a) => a.id)).toContain(album.id);
    expect((await b.addToAlbum(album.id, [all.assets[0]!.id])).added).toBe(1);
    expect((await b.setFavorite([all.assets[1]!.id], true)).updated).toBe(1);
  });
});
