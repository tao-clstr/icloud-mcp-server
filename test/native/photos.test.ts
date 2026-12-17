// Photos module tests. Pure TS tests always run; helper tests run the compiled Swift helper with the synthetic
// backend (APPLE_MCP_HELPER_FAKE=1) and are skipped when no helper binary supports it. No real library, no prompts.
import { test, describe, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { resolveHelperPath } from "../../src/native/lib/helper.js";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../src/native/lib/errors.js";
import { loadConfig } from "./helpers/legacy.js";
import { createBackend, module as photos } from "../../src/native/modules/photos/index.js";
import { createNativeBackend, normalizeRange, resolveExportDir, sanitizeFileName } from "../../src/native/modules/photos/native.js";
import type { PhotosBackend } from "../../src/native/modules/photos/backend.js";

function fakeHelperSupported(): boolean {
  const p = resolveHelperPath();
  if (!p) return false;
  const r = spawnSync(p, ["photos.authStatus"], { input: "{}", env: { ...process.env, APPLE_MCP_HELPER_FAKE: "1" }, encoding: "utf8", timeout: 20000 });
  try { return JSON.parse(r.stdout).data?.backend === "fake"; } catch { return false; }
}
const HAS_HELPER = fakeHelperSupported();

// ---- pure TS -------------------------------------------------------------------------------------------

describe("photos: pure", () => {
  test("sanitizeFileName accepts plain names and strips media extensions", () => {
    assert.equal(sanitizeFileName("holiday"), "holiday");
    assert.equal(sanitizeFileName("holiday.JPG"), "holiday");
    assert.equal(sanitizeFileName("a b-c_d.v2"), "a b-c_d.v2");
  });

  test("sanitizeFileName refuses traversal, absolute paths and directories", () => {
    for (const bad of ["../x", "..", "a/../b", "/etc/passwd", "~/x", "a/b", "a\\b", "C:\\x", ".hidden", "", "x\0y", ".jpg"]) {
      assert.throws(() => sanitizeFileName(bad), InvalidInputError, `should refuse ${JSON.stringify(bad)}`);
    }
  });

  test("normalizeRange: bare `to` date is inclusive of that day, `from` is inclusive", () => {
    assert.deepEqual(normalizeRange("2024-03-10", "2024-03-10"), { from: "2024-03-10T00:00:00.000Z", to: "2024-03-11T00:00:00.000Z" });
    assert.deepEqual(normalizeRange(undefined, "2024-03-10T12:00:00Z"), { to: "2024-03-10T12:00:00.000Z" });
    assert.throws(() => normalizeRange("2024-03-11T00:00:00Z", "2024-03-10T00:00:00Z"), InvalidInputError);
    assert.throws(() => normalizeRange("garbage"), /Invalid ISO 8601/);
  });

  test("resolveExportDir defaults to a dedicated temp folder and expands ~", () => {
    assert.equal(basename(resolveExportDir()), "apple-mcp-photos-export");
    assert.ok(resolveExportDir().startsWith(tmpdir()) || resolveExportDir().includes("apple-mcp-photos-export"));
    assert.ok(!resolveExportDir("~/x").startsWith("~"));
    assert.equal(resolveExportDir("/tmp/some-dir"), "/tmp/some-dir");
  });

  test("backend selection: native by default, unknown backend refused", () => {
    assert.equal(createBackend({}).id, "native");
    assert.equal(createBackend({ backend: "native" }).id, "native");
    assert.throws(() => createBackend({ backend: "icloud" }), InvalidInputError);
  });

  test("tools: four explicit annotations, expected values, limit default 25 max 200", () => {
    // The deep tools (view, OCR, writes...) are covered by photos.tools.test.ts; this checks the original ones.
    const original = ["photos_export", "photos_get_asset", "photos_list_albums", "photos_search", "photos_status"];
    const names = photos.tools.map((t) => t.name);
    for (const n of original) assert.ok(names.includes(n), n);
    for (const t of photos.tools.filter((t) => original.includes(t.name))) {
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
      assert.equal(t.write, false, `${t.name} must not be a write tool (library is never modified)`);
      assert.equal(t.annotations.destructiveHint, false);
      assert.equal(t.annotations.idempotentHint, true);
    }
    const by = Object.fromEntries(photos.tools.map((t) => [t.name, t]));
    for (const n of ["photos_list_albums", "photos_search", "photos_get_asset"]) assert.equal(by[n]!.annotations.readOnlyHint, true);
    assert.equal(by.photos_search!.annotations.openWorldHint, true);
    assert.equal(by.photos_export!.annotations.readOnlyHint, false);
    assert.equal(by.photos_export!.annotations.openWorldHint, true);
    for (const n of ["photos_search", "photos_list_albums"]) {
      const lim = by[n]!.inputSchema.limit as import("zod").ZodType;
      assert.equal(lim.parse(undefined), 25);
      assert.throws(() => lim.parse(201));
      assert.equal(lim.parse(200), 200);
    }
  });

  test("tools are exposed when the server is read-only (only the write tools are hidden)", async () => {
    const { isToolExposed } = await import("../../src/native/server.js");
    const cfg = loadConfig({ APPLE_MCP_CONFIG: "/nonexistent/config.json", APPLE_MCP_READONLY: "1" });
    assert.equal(cfg.readOnly, true);
    for (const t of photos.tools) assert.equal(isToolExposed(t, cfg), !t.write, t.name);
  });

  test("status in dry-run reports the helper without prompting", async () => {
    const prev = process.env.APPLE_MCP_DRY_RUN;
    process.env.APPLE_MCP_DRY_RUN = "1";
    try {
      const cfg = loadConfig({ APPLE_MCP_CONFIG: "/nonexistent/config.json" });
      const s = await photos.status(cfg);
      assert.equal(s.app, "photos");
      assert.ok(["unknown"].includes(s.permission));
    } finally {
      if (prev === undefined) delete process.env.APPLE_MCP_DRY_RUN; else process.env.APPLE_MCP_DRY_RUN = prev;
    }
  });

  test("export sends a validated payload (dry-run) and refuses traversal before calling the helper", async () => {
    const prev = process.env.APPLE_MCP_DRY_RUN;
    process.env.APPLE_MCP_DRY_RUN = "1";
    const dir = mkdtempSync(join(tmpdir(), "photos-dry-"));
    try {
      const b = createNativeBackend({ exportDir: dir });
      const res = (await b.exportAsset({ id: "x", fileName: "ok.jpg" })) as unknown as { command: string; payload: Record<string, unknown> };
      assert.equal(res.command, "photos.export");
      assert.equal(res.payload.dir, dir);
      assert.equal(res.payload.stem, "ok");
      assert.equal(res.payload.maxBytes, 50 * 1024 * 1024);
      assert.equal(res.payload.allowVideo, false);
      await assert.rejects(b.exportAsset({ id: "x", fileName: "../escape" }), InvalidInputError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (prev === undefined) delete process.env.APPLE_MCP_DRY_RUN; else process.env.APPLE_MCP_DRY_RUN = prev;
    }
  });
});

// ---- against the compiled helper with the synthetic store -----------------------------------------------

function pngSize(path: string): { w: number; h: number } {
  const b = readFileSync(path);
  assert.equal(b.subarray(1, 4).toString("latin1"), "PNG");
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

describe("photos: synthetic helper", { skip: HAS_HELPER ? false : "no Swift helper binary with the synthetic backend (set APPLE_MCP_HELPER or run npm run build:helper)" }, () => {
  let dir: string;
  let b: PhotosBackend;
  const saved: Record<string, string | undefined> = {};
  const setEnv = (k: string, v: string | undefined) => { if (!(k in saved)) saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };

  before(() => {
    setEnv("APPLE_MCP_HELPER_FAKE", "1");
    setEnv("APPLE_MCP_HELPER_FAKE_ACCESS", undefined);
    dir = mkdtempSync(join(tmpdir(), "photos-test-"));
    b = createNativeBackend({ exportDir: join(dir, "exports") });
  });
  after(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  });

  const ids = (r: { assets: { id: string }[] }) => r.assets.map((a) => a.id.replace("fake-asset-", ""));

  test("authStatus is passive and reports the synthetic backend", async () => {
    const a = await b.authStatus();
    assert.deepEqual(a, { status: "authorized", granted: true, limited: false, backend: "fake" });
  });

  test("search by date range (from inclusive, to exclusive, bare `to` includes the day)", async () => {
    assert.deepEqual(ids(await b.search({ from: "2024-03-01", to: "2024-03-31", sort: "date_asc" })), ["001", "002"]);
    assert.deepEqual(ids(await b.search({ from: "2024-03-10", to: "2024-03-10" })), ["001"]);
    assert.equal(normalizeRange("2024-03-10T10:00:00Z", "2024-03-10T10:00:01Z").to, "2024-03-10T10:00:01.000Z");
    assert.deepEqual(ids(await b.search({ from: "2024-03-10T10:00:00Z", to: "2024-03-10T10:00:01Z" })), ["001"]);
    assert.deepEqual(ids(await b.search({ from: "2024-03-10T10:00:01Z", to: "2024-03-10T12:00:00Z" })), []);
    const all = await b.search({ limit: 200 });
    assert.equal(all.assets.length, 7);
    assert.deepEqual(ids(all), ["007", "006", "005", "004", "003", "002", "001"]);
  });

  test("search returns id, date, size, location, original file name and iCloud flag", async () => {
    const r = await b.search({ from: "2024-03-10", to: "2024-03-10" });
    const a = r.assets[0]!;
    assert.deepEqual(
      { id: a.id, d: a.creationDate, w: a.width, h: a.height, f: a.filename, i: a.icloudOnly, loc: a.location, t: a.mediaType, fav: a.favorite },
      { id: "fake-asset-001", d: "2024-03-10T10:00:00.000Z", w: 4032, h: 3024, f: "IMG_0001.HEIC", i: false, loc: { latitude: 48.8566, longitude: 2.3522 }, t: "photo", fav: true },
    );
    assert.equal((await b.search({ from: "2025-02-01", to: "2025-02-01" })).assets[0]!.icloudOnly, true);
  });

  test("search by album, favorites and media type", async () => {
    const albums = await b.listAlbums({});
    assert.deepEqual(albums.albums.map((a) => [a.title, a.kind, a.assetCount]), [["Holidays", "user", 2], ["Family trip", "shared", 2]]);
    assert.equal((await b.listAlbums({ includeSmart: true })).albums.length, 3);
    assert.deepEqual(ids(await b.search({ albumId: "fake-album-holidays", sort: "date_asc" })), ["001", "002"]);
    await assert.rejects(b.search({ albumId: "nope" }), NotFoundError);
    assert.deepEqual(ids(await b.search({ favorite: true, sort: "date_asc" })), ["001", "005", "007"]);
    assert.deepEqual(ids(await b.search({ favorite: false, sort: "date_asc" })), ["002", "003", "004", "006"]);
    assert.deepEqual(ids(await b.search({ mediaType: "video" })), ["003"]);
    assert.deepEqual(ids(await b.search({ mediaType: "screenshot" })), ["004"]);
    assert.deepEqual(ids(await b.search({ mediaType: "photo", sort: "date_asc" })), ["001", "002", "005", "006", "007"]);
  });

  test("search by radius and by place name; coordinates and place are exclusive", async () => {
    assert.deepEqual(ids(await b.search({ latitude: 48.8566, longitude: 2.3522, radiusKm: 10, sort: "date_asc" })), ["001", "002"]);
    assert.deepEqual(ids(await b.search({ latitude: 48.8566, longitude: 2.3522, radiusKm: 1 })), ["001"]);
    assert.deepEqual(ids(await b.search({ latitude: 48.8566, longitude: 2.3522, radiusKm: 1000, sort: "date_asc" })), ["001", "002", "003", "007"]);
    const lyon = await b.search({ place: "Lyon", radiusKm: 20, sort: "date_asc" });
    assert.deepEqual(ids(lyon), ["003", "007"]);
    assert.equal(lyon.place?.name, "Lyon, France");
    await assert.rejects(b.search({ place: "Paris", latitude: 1, longitude: 1 }), InvalidInputError);
    await assert.rejects(b.search({ latitude: 1 }), InvalidInputError);
    await assert.rejects(b.search({ radiusKm: 5 }), InvalidInputError);
    await assert.rejects(b.search({ place: "Atlantis-not-a-place" }), NotFoundError);
  });

  test("paging with limit/offset and hasMore", async () => {
    const p1 = await b.search({ limit: 3, sort: "date_asc" });
    assert.deepEqual([ids(p1), p1.hasMore], [["001", "002", "003"], true]);
    const p3 = await b.search({ limit: 3, offset: 6, sort: "date_asc" });
    assert.deepEqual([ids(p3), p3.hasMore], [["007"], false]);
  });

  test("getAsset returns detail metadata; unknown id is not_found", async () => {
    const r = await b.getAsset("fake-asset-003");
    assert.equal(r.asset.mediaType, "video");
    assert.equal(r.asset.duration, 12.5);
    assert.ok(r.asset.resources && r.asset.resources.length > 0);
    await assert.rejects(b.getAsset("missing"), NotFoundError);
  });

  test("export writes a PNG inside the export folder and returns path + MIME", async () => {
    const r = await b.exportAsset({ id: "fake-asset-005" });
    assert.equal(dirname(r.path), b.exportDir());
    assert.equal(r.mimeType, "image/png");
    assert.equal(statSync(r.path).size, r.bytes);
    assert.deepEqual(pngSize(r.path), { w: r.width, h: r.height });
    assert.equal(r.converted, false);
  });

  test("export with maxDimension re-encodes as a smaller JPEG; custom fileName; re-export is idempotent", async () => {
    const r = await b.exportAsset({ id: "fake-asset-001", maxDimension: 64, fileName: "small.png" });
    assert.equal(basename(r.path), "small.jpg");
    assert.equal(r.mimeType, "image/jpeg");
    assert.ok(Math.max(r.width!, r.height!) <= 64);
    assert.deepEqual([...readFileSync(r.path).subarray(0, 2)], [0xff, 0xd8]);
    const again = await b.exportAsset({ id: "fake-asset-001", maxDimension: 64, fileName: "small" });
    assert.equal(again.path, r.path);
  });

  test("export refuses traversal and absolute file names and writes nothing outside the folder", async () => {
    const before = new Set(readdirSync(dir));
    for (const bad of ["../evil", "/tmp/evil", "sub/evil", ".."]) {
      await assert.rejects(b.exportAsset({ id: "fake-asset-001", fileName: bad }), InvalidInputError, bad);
    }
    assert.deepEqual(new Set(readdirSync(dir)), before);
  });

  test("the helper itself also refuses a traversal stem and a relative directory", async () => {
    const { runHelper } = await import("../../src/native/lib/helper.js");
    await assert.rejects(runHelper("photos.export", { id: "fake-asset-001", dir: b.exportDir(), stem: "../x" }), InvalidInputError);
    await assert.rejects(runHelper("photos.export", { id: "fake-asset-001", dir: "relative/dir" }), InvalidInputError);
    await assert.rejects(runHelper("photos.export", { id: "fake-asset-001", dir: join(b.exportDir(), "missing") }), InvalidInputError);
  });

  test("export: videos need allowVideo, maxBytes is enforced, iCloud-only gives a clear error, unknown id", async () => {
    await assert.rejects(b.exportAsset({ id: "fake-asset-003" }), /allowVideo/);
    const v = await b.exportAsset({ id: "fake-asset-003", allowVideo: true });
    assert.equal(v.mimeType, "video/quicktime");
    assert.ok(v.path.endsWith(".mov"));
    await assert.rejects(b.exportAsset({ id: "fake-asset-001", maxBytes: 10 }), /maxBytes/);
    assert.equal(existsSync(join(b.exportDir(), "IMG_0001_asset001.png")), false);
    await assert.rejects(b.exportAsset({ id: "fake-asset-006", timeoutSeconds: 5 }), /iCloud/);
    await assert.rejects(b.exportAsset({ id: "missing" }), NotFoundError);
  });

  test("permission states: denied/not_determined raise permission_denied with the Settings path; limited is reported", async () => {
    setEnv("APPLE_MCP_HELPER_FAKE_ACCESS", "denied");
    await assert.rejects(b.search({}), (e: unknown) => e instanceof PermissionNeededError && /Privacy & Security > Photos/.test(e.instruction));
    assert.equal((await b.authStatus()).status, "denied");
    const cfg = loadConfig({ APPLE_MCP_CONFIG: "/nonexistent/config.json" });
    assert.equal((await photos.status(cfg)).permission, "denied");
    setEnv("APPLE_MCP_HELPER_FAKE_ACCESS", "not_determined");
    await assert.rejects(b.listAlbums({}), PermissionNeededError);
    assert.equal((await photos.status(cfg)).permission, "unknown");
    setEnv("APPLE_MCP_HELPER_FAKE_ACCESS", "limited");
    assert.equal((await b.search({})).access, "limited");
    const s = await photos.status(cfg);
    assert.equal(s.permission, "granted");
    assert.match(s.detail, /Limited/);
    setEnv("APPLE_MCP_HELPER_FAKE_ACCESS", undefined);
    assert.equal((await photos.status(cfg)).permission, "granted");
  });
});
