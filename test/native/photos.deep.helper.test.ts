// Photos "deep" helper commands against the synthetic store (APPLE_MCP_HELPER_FAKE=1): extended search, getAsset,
// versioned export, image, ocr, exif, collections, collectionAssets and the write commands (createAlbum, addToAlbum,
// removeFromAlbum, setFavorite, importFile, trash). No real library, no prompts. Skipped without a helper binary.
import { test, describe, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, existsSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveHelperPath } from "../../src/native/lib/helper.js";

interface Envelope { ok: boolean; data?: any; error?: { code: string; message: string } }

const HELPER = resolveHelperPath();

function run(cmd: string, payload: unknown = {}, env: Record<string, string> = {}): Envelope {
  const r = spawnSync(HELPER!, [cmd], {
    input: JSON.stringify(payload),
    env: { ...process.env, APPLE_MCP_HELPER_FAKE: "1", ...env },
    encoding: "utf8",
    timeout: 30000,
  });
  return JSON.parse(r.stdout) as Envelope;
}
function ok(cmd: string, payload: unknown = {}, env: Record<string, string> = {}): any {
  const r = run(cmd, payload, env);
  assert.equal(r.ok, true, `${cmd} failed: ${JSON.stringify(r.error)}`);
  return r.data;
}
function fail(cmd: string, payload: unknown, code: string, env: Record<string, string> = {}): string {
  const r = run(cmd, payload, env);
  assert.equal(r.ok, false, `${cmd} should fail`);
  assert.equal(r.error?.code, code, `${cmd}: ${r.error?.message}`);
  return r.error!.message;
}
const A = (n: number): string => `fake-asset-00${n}`;
const ids = (r: { assets: { id: string }[] }): string[] => r.assets.map((a) => a.id.replace("fake-asset-", ""));

function supported(): boolean {
  if (!HELPER) return false;
  const r = spawnSync(HELPER, ["photos.collections"], { input: JSON.stringify({ kind: "smart_album" }), env: { ...process.env, APPLE_MCP_HELPER_FAKE: "1" }, encoding: "utf8", timeout: 20000 });
  try { return JSON.parse(r.stdout).ok === true; } catch { return false; }
}

describe("photos deep helper (synthetic)", { skip: supported() ? false : "no Swift helper binary with the deep Photos commands (run npm run build:helper)" }, () => {
  let tmp: string;
  let imgDir: string;
  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "photos-deep-"));
    imgDir = join(tmp, "img");
    mkdirSync(imgDir, { mode: 0o700 });
  });
  after(() => rmSync(tmp, { recursive: true, force: true }));
  const state = (name: string): Record<string, string> => ({ APPLE_MCP_HELPER_FAKE_STATE: join(tmp, `${name}.json`) });

  describe("search", () => {
    test("results carry subtypes (empty list when none)", () => {
      const r = ok("photos.search", { limit: 50 });
      assert.deepEqual(ids(r), ["007", "006", "005", "004", "003", "002", "001"]);
      for (const a of r.assets) assert.ok(Array.isArray(a.subtypes), a.id);
      const by = Object.fromEntries(r.assets.map((a: any) => [a.id, a.subtypes]));
      assert.deepEqual(by[A(1)], ["hdr", "portrait"]);
      assert.deepEqual(by[A(4)], ["screenshot"]);
      assert.deepEqual(by[A(7)], ["burst"]);
    });

    test("countOnly answers a total and no assets", () => {
      assert.deepEqual(ok("photos.search", { countOnly: true }), { access: "authorized", assets: [], hasMore: false, scanLimited: false, total: 7 });
      assert.equal(ok("photos.search", { countOnly: true, mediaType: "video" }).total, 1);
      assert.equal(ok("photos.search", { countOnly: true, favorite: true }).total, 3);
      assert.equal(ok("photos.search", { countOnly: true, latitude: 48.8566, longitude: 2.3522, radiusKm: 25 }).total, 2);
    });

    test("subtype filter", () => {
      const expected: Record<string, string[]> = {
        selfie: ["002"], live: ["006"], portrait: ["001"], panorama: ["005"], hdr: ["001"], slowmo: ["003"], burst: ["007"],
        timelapse: [], cinematic: [], screen_recording: [], spatial: [],
      };
      for (const [s, want] of Object.entries(expected)) assert.deepEqual(ids(ok("photos.search", { subtype: s })), want, s);
      assert.equal(ok("photos.search", { subtype: "portrait", countOnly: true }).total, 1);
    });

    test("unknown subtype and oversized ids are refused", () => {
      assert.match(fail("photos.search", { subtype: "bokeh" }, "invalid"), /subtype must be one of/);
      assert.match(fail("photos.search", { ids: Array.from({ length: 20001 }, (_, i) => `x${i}`) }, "invalid"), /at most 20000/);
      assert.equal(ok("photos.search", { ids: Array.from({ length: 20000 }, (_, i) => `x${i}`), countOnly: true }).total, 0);
    });

    test("ids restrict the search; unknown ids are ignored; other filters still apply", () => {
      assert.deepEqual(ids(ok("photos.search", { ids: [A(1), A(3), "nope"] })), ["003", "001"]);
      assert.deepEqual(ids(ok("photos.search", { ids: [A(1), A(3)], sort: "date_asc" })), ["001", "003"]);
      assert.deepEqual(ids(ok("photos.search", { ids: [A(1), A(2), A(3)], mediaType: "photo" })), ["002", "001"]);
      assert.deepEqual(ids(ok("photos.search", { ids: [] })), []);
      assert.equal(ok("photos.search", { ids: [A(1), A(2), A(5)], countOnly: true, favorite: true }).total, 2);
      const p = ok("photos.search", { ids: [A(1), A(2), A(5)], limit: 1, offset: 1 });
      assert.deepEqual([ids(p), p.hasMore], [["002"], true]);
    });

    test("hidden assets only with includeHidden", () => {
      assert.equal(ok("photos.search", { countOnly: true }).total, 7);
      assert.equal(ok("photos.search", { countOnly: true, includeHidden: true }).total, 8);
      assert.deepEqual(ids(ok("photos.search", { ids: [A(8)] })), []);
      assert.deepEqual(ids(ok("photos.search", { ids: [A(8)], includeHidden: true })), ["008"]);
    });
  });

  describe("getAsset and export", () => {
    test("getAsset reports edited, hidden, burstId and subtypes", () => {
      const a1 = ok("photos.getAsset", { id: A(1) }).asset;
      assert.equal(a1.edited, true);
      assert.equal(a1.hidden, false);
      assert.deepEqual(a1.subtypes, ["hdr", "portrait"]);
      const a7 = ok("photos.getAsset", { id: A(7) }).asset;
      assert.equal(a7.edited, false);
      assert.equal(a7.burstId, "fake-burst-001");
      assert.equal(ok("photos.getAsset", { id: A(8) }).asset.hidden, true);
      fail("photos.getAsset", { id: "nope" }, "not_found");
    });

    test("export version: edited needs an edited version, current and original always work", () => {
      const dir = mkdtempSync(join(tmp, "exp-"));
      assert.equal(ok("photos.export", { id: A(1), dir, version: "edited" }).mimeType, "image/png");
      assert.equal(ok("photos.export", { id: A(2), dir, version: "current" }).assetId, A(2));
      assert.equal(ok("photos.export", { id: A(2), dir }).assetId, A(2));
      assert.equal(ok("photos.export", { id: A(2), dir, version: "original" }).assetId, A(2));
      assert.match(fail("photos.export", { id: A(2), dir, version: "edited" }, "not_found"), /no edited version/);
      assert.match(fail("photos.export", { id: A(2), dir, version: "bogus" }, "invalid"), /version must be/);
    });
  });

  describe("photos.image", () => {
    test("writes a JPEG within maxDimension, owner-only, one item per id, failures do not stop others", () => {
      const r = ok("photos.image", { ids: [A(1), "nope", A(3), A(4)], dir: imgDir, maxDimension: 100 });
      assert.equal(r.images.length, 4);
      const [photo, missing, video, shot] = r.images;
      assert.equal(photo.ok, true);
      assert.equal(photo.mimeType, "image/jpeg");
      assert.equal(photo.source, "photo");
      assert.ok(Math.max(photo.width, photo.height) <= 100);
      assert.equal(photo.width > photo.height, true, "landscape stays landscape");
      assert.equal(shot.height > shot.width, true, "portrait stays portrait");
      assert.equal(statSync(photo.path).size, photo.bytes);
      // the file lands directly in the requested directory (compared after symlink resolution: /var vs /private/var)
      assert.equal(realpathSync(dirname(photo.path)), realpathSync(imgDir));
      assert.equal(statSync(photo.path).mode & 0o777, 0o600);
      const head = readFileSync(photo.path).subarray(0, 3);
      assert.deepEqual([...head], [0xff, 0xd8, 0xff]);
      assert.deepEqual([missing.ok, missing.errorCode], [false, "not_found"]);
      assert.equal(video.source, "video_poster");
    });

    test("default size is capped by the synthetic picture, never upscaled", () => {
      const r = ok("photos.image", { ids: [A(1)], dir: imgDir });
      assert.ok(r.images[0].width <= 256);
    });

    test("too_large when even the smallest rendition exceeds maxBytes", () => {
      const r = ok("photos.image", { ids: [A(1)], dir: imgDir, maxBytes: 1024 });
      assert.deepEqual([r.images[0].ok, r.images[0].errorCode], [false, "too_large"]);
    });

    test("iCloud-only asset: icloud_only without network, fine with network", () => {
      assert.equal(ok("photos.image", { ids: [A(6)], dir: imgDir, allowNetwork: false }).images[0].errorCode, "icloud_only");
      assert.equal(ok("photos.image", { ids: [A(6)], dir: imgDir }).images[0].ok, true);
    });

    test("argument validation", () => {
      fail("photos.image", { ids: [], dir: imgDir }, "invalid");
      fail("photos.image", { ids: Array.from({ length: 9 }, () => A(1)), dir: imgDir }, "invalid");
      fail("photos.image", { ids: [A(1)], dir: "relative/dir" }, "invalid");
      fail("photos.image", { ids: [A(1)], dir: join(tmp, "missing") }, "invalid");
      fail("photos.image", { ids: [A(1)], dir: imgDir, maxDimension: 10 }, "invalid");
      fail("photos.image", { ids: [A(1)], dir: imgDir, quality: 0 }, "invalid");
    });
  });

  describe("photos.ocr", () => {
    test("returns deterministic text, lines, language and modificationDate", () => {
      const r = ok("photos.ocr", { ids: [A(1), A(5)] });
      assert.equal(r.results[0].ok, true);
      assert.equal(r.results[0].text, "FAKE TEXT IMG_0001.HEIC");
      assert.deepEqual(r.results[0].lines, [{ text: "FAKE TEXT IMG_0001.HEIC", confidence: 0.9 }]);
      assert.equal(r.results[0].language, "en");
      assert.equal(r.results[0].modificationDate, "2024-03-10T10:00:00.000Z");
      assert.equal(r.results[1].text, "FAKE TEXT DSC_0005.JPG");
    });

    test("errors per id: unknown, video, iCloud-only (network off by default)", () => {
      const r = ok("photos.ocr", { ids: ["nope", A(3), A(6), A(1)], level: "fast" });
      assert.deepEqual(r.results.map((x: any) => [x.ok, x.errorCode]), [[false, "not_found"], [false, "unsupported"], [false, "icloud_only"], [true, undefined]]);
      assert.equal(ok("photos.ocr", { ids: [A(6)], allowNetwork: true }).results[0].ok, true);
    });

    test("argument validation", () => {
      fail("photos.ocr", { ids: [] }, "invalid");
      fail("photos.ocr", { ids: Array.from({ length: 21 }, () => A(1)) }, "invalid");
      fail("photos.ocr", { ids: [A(1)], level: "slow" }, "invalid");
    });
  });

  describe("photos.exif", () => {
    test("reads camera, exposure, date, color space and GPS through ImageIO", () => {
      const e = ok("photos.exif", { id: A(1) });
      assert.equal(e.id, A(1));
      assert.deepEqual(e.camera, { make: "FakeCam", model: "FC-1", lens: "FakeLens 24mm", software: "FakeOS 1.0" });
      assert.deepEqual(e.exposure, { iso: 100, fNumber: 1.8, exposureTime: 0.008, focalLength: 6.9, focalLength35mm: 24, flash: false, meteringMode: "pattern", exposureProgram: "normal" });
      assert.equal(e.dateTimeOriginal, "2024-03-10T10:00:00");
      assert.equal(e.offsetTime, "+00:00");
      assert.deepEqual([e.pixelWidth, e.pixelHeight, e.orientation, e.uti], [4032, 3024, 1, "public.jpeg"]);
      assert.equal(typeof e.colorSpace, "string");
      assert.deepEqual(e.gps, { latitude: 48.8566, longitude: 2.3522, altitude: 35, speed: 0, direction: 90 });
      assert.equal(typeof e.fileSizeBytes, "number");
    });

    test("no GPS block when the asset has no location; southern/western hemispheres keep their sign", () => {
      assert.equal(ok("photos.exif", { id: A(4) }).gps, undefined);
      assert.equal(ok("photos.exif", { id: A(5) }).gps.longitude, 139.6503);
    });

    test("errors", () => {
      fail("photos.exif", { id: "nope" }, "not_found");
      assert.match(fail("photos.exif", { id: A(3) }, "invalid"), /only read from photos/);
      fail("photos.exif", { id: A(6), allowNetwork: false }, "invalid");
      assert.equal(ok("photos.exif", { id: A(6) }).id, A(6));
    });
  });

  describe("photos.collections and collectionAssets", () => {
    test("folder: root has the folder and the root-level albums; parentId lists the children", () => {
      const root = ok("photos.collections", { kind: "folder" });
      assert.deepEqual(root.collections.map((c: any) => [c.id, c.kind]), [["fake-folder-trips", "folder"], ["fake-album-shared", "album"]]);
      const kids = ok("photos.collections", { kind: "folder", parentId: "fake-folder-trips" });
      assert.deepEqual(kids.collections.map((c: any) => [c.id, c.kind, c.assetCount, c.parentId, c.estimated]), [["fake-album-holidays", "album", 2, "fake-folder-trips", false]]);
      assert.match(fail("photos.collections", { kind: "folder", parentId: "nope" }, "not_found"), /Folder not found/);
    });

    test("album kind only lists albums", () => {
      assert.deepEqual(ok("photos.collections", { kind: "album" }).collections.map((c: any) => c.id), ["fake-album-shared"]);
    });

    test("smart_album lists computed albums with counts", () => {
      const r = ok("photos.collections", { kind: "smart_album" });
      const by = Object.fromEntries(r.collections.map((c: any) => [c.subtype, c.assetCount]));
      assert.deepEqual(by, { screenshots: 1, favorites: 3, selfies: 1 });
      assert.ok(r.collections.every((c: any) => c.kind === "smart_album"));
    });

    test("memory lists dated memories; moment is refused", () => {
      const r = ok("photos.collections", { kind: "memory" });
      assert.deepEqual(r.collections.map((c: any) => [c.id, c.assetCount, c.subtitle]), [["fake-memory-001", 2, "Paris"], ["fake-memory-002", 2, "Lyon"]]);
      assert.equal(r.collections[0].startDate, "2024-03-10T00:00:00.000Z");
      assert.match(fail("photos.collections", { kind: "moment" }, "invalid"), /not exposed by PhotoKit on macOS/);
    });

    test("paging and validation", () => {
      const p = ok("photos.collections", { kind: "memory", limit: 1, offset: 1 });
      assert.deepEqual([p.collections.map((c: any) => c.id), p.hasMore], [["fake-memory-002"], false]);
      assert.equal(ok("photos.collections", { kind: "memory", limit: 1 }).hasMore, true);
      fail("photos.collections", { kind: "bogus" }, "invalid");
      fail("photos.collections", { kind: "memory", parentId: "x" }, "invalid");
      fail("photos.collections", { kind: "album", limit: 0 }, "invalid");
    });

    test("collectionAssets for album, smart album and memory, with sort and paging", () => {
      assert.deepEqual(ids(ok("photos.collectionAssets", { id: "fake-album-holidays" })), ["002", "001"]);
      assert.deepEqual(ids(ok("photos.collectionAssets", { id: "fake-album-holidays", sort: "date_asc" })), ["001", "002"]);
      assert.deepEqual(ids(ok("photos.collectionAssets", { id: "fake-album-screens" })), ["004"]);
      assert.deepEqual(ids(ok("photos.collectionAssets", { id: "fake-smart-favorites" })), ["007", "005", "001"]);
      assert.deepEqual(ids(ok("photos.collectionAssets", { id: "fake-smart-selfies" })), ["002"]);
      const m = ok("photos.collectionAssets", { id: "fake-memory-002", limit: 1 });
      assert.deepEqual([ids(m), m.hasMore], [["004"], true]);
      assert.ok(Array.isArray(m.assets[0].subtypes));
      fail("photos.collectionAssets", { id: "nope" }, "not_found");
      fail("photos.collectionAssets", { id: "fake-album-holidays", limit: 201 }, "invalid");
    });
  });

  describe("writes", () => {
    test("without a state file nothing persists", () => {
      const c = ok("photos.createAlbum", { title: "Ephemeral" });
      assert.equal(c.id, "fake-album-new-001");
      assert.equal(ok("photos.listAlbums", {}).albums.some((a: any) => a.title === "Ephemeral"), false);
    });

    test("create album, add, list, remove (state file)", () => {
      const env = state("cycle");
      const c = ok("photos.createAlbum", { title: "  Road trip  " }, env);
      assert.deepEqual(c, { id: "fake-album-new-001", title: "Road trip" });
      assert.deepEqual(ok("photos.listAlbums", {}, env).albums.find((a: any) => a.id === c.id), { id: c.id, title: "Road trip", kind: "user", assetCount: 0 });
      assert.deepEqual(ok("photos.collections", { kind: "album" }, env).collections.map((x: any) => x.id), ["fake-album-shared", c.id]);

      assert.deepEqual(ok("photos.addToAlbum", { albumId: c.id, ids: [A(1), A(2), A(1), "nope"] }, env), { albumId: c.id, added: 2, alreadyThere: 0, notFound: ["nope"] });
      assert.deepEqual(ok("photos.addToAlbum", { albumId: c.id, ids: [A(2), A(5)] }, env), { albumId: c.id, added: 1, alreadyThere: 1, notFound: [] });
      assert.equal(ok("photos.listAlbums", {}, env).albums.find((a: any) => a.id === c.id).assetCount, 3);
      assert.deepEqual(ids(ok("photos.search", { albumId: c.id }, env)), ["005", "002", "001"]);
      assert.deepEqual(ids(ok("photos.collectionAssets", { id: c.id, sort: "date_asc" }, env)), ["001", "002", "005"]);

      assert.deepEqual(ok("photos.removeFromAlbum", { albumId: c.id, ids: [A(1), A(7), "nope"] }, env), { albumId: c.id, removed: 1, notInAlbum: 2 });
      assert.deepEqual(ids(ok("photos.search", { albumId: c.id }, env)), ["005", "002"]);
      // the photos themselves are still in the library
      assert.equal(ok("photos.getAsset", { id: A(1) }, env).asset.id, A(1));

      // a second album gets the next id; built-in albums can be edited too
      assert.equal(ok("photos.createAlbum", { title: "Second", folderId: "fake-folder-trips" }, env).id, "fake-album-new-002");
      assert.ok(ok("photos.collections", { kind: "folder", parentId: "fake-folder-trips" }, env).collections.some((x: any) => x.id === "fake-album-new-002"));
      ok("photos.addToAlbum", { albumId: "fake-album-holidays", ids: [A(5)] }, env);
      assert.deepEqual(ids(ok("photos.search", { albumId: "fake-album-holidays" }, env)), ["005", "002", "001"]);
    });

    test("album errors: unknown, smart, shared, bad title/ids", () => {
      const env = state("errors");
      fail("photos.addToAlbum", { albumId: "nope", ids: [A(1)] }, "not_found", env);
      assert.match(fail("photos.addToAlbum", { albumId: "fake-album-screens", ids: [A(1)] }, "invalid", env), /Smart albums/);
      assert.match(fail("photos.addToAlbum", { albumId: "fake-smart-favorites", ids: [A(1)] }, "invalid", env), /Smart albums/);
      assert.match(fail("photos.removeFromAlbum", { albumId: "fake-album-shared", ids: [A(3)] }, "invalid", env), /read-only/);
      fail("photos.addToAlbum", { albumId: "fake-album-holidays", ids: [] }, "invalid", env);
      fail("photos.addToAlbum", { albumId: "fake-album-holidays", ids: Array.from({ length: 501 }, (_, i) => `x${i}`) }, "invalid", env);
      fail("photos.createAlbum", { title: "   " }, "invalid", env);
      fail("photos.createAlbum", { title: "x".repeat(256) }, "invalid", env);
      fail("photos.createAlbum", { title: "ok", folderId: "nope" }, "not_found", env);
    });

    test("setFavorite persists and reports unknown ids", () => {
      const env = state("fav");
      assert.deepEqual(ok("photos.setFavorite", { ids: [A(2), A(3), "nope"], favorite: true }, env), { updated: 2, notFound: ["nope"] });
      assert.deepEqual(ids(ok("photos.search", { favorite: true, sort: "date_asc" }, env)), ["001", "002", "003", "005", "007"]);
      assert.equal(ok("photos.setFavorite", { ids: [A(1)], favorite: false }, env).updated, 1);
      assert.equal(ok("photos.search", { favorite: true, countOnly: true }, env).total, 4);
      assert.equal(ok("photos.getAsset", { id: A(1) }, env).asset.favorite, false);
      fail("photos.setFavorite", { ids: [], favorite: true }, "invalid", env);
    });

    test("importFile adds an asset, optionally to an album, and never touches the source", () => {
      const env = state("import");
      const src = join(tmp, "holiday.png");
      writeFileSync(src, Buffer.from("not really a png, the synthetic store never decodes it"));
      const album = ok("photos.createAlbum", { title: "Imports" }, env).id;
      const r = ok("photos.importFile", { path: src, albumId: album, deleteSource: false }, env);
      assert.deepEqual(r, { id: "fake-asset-imp-001", filename: "holiday.png", mediaType: "photo", albumId: album });
      assert.equal(existsSync(src), true);
      assert.equal(ok("photos.getAsset", { id: r.id }, env).asset.filename, "holiday.png");
      assert.deepEqual(ids(ok("photos.search", { albumId: album }, env)).length, 1);
      const mov = join(tmp, "clip.mov");
      writeFileSync(mov, "x");
      assert.deepEqual(ok("photos.importFile", { path: mov }, env), { id: "fake-asset-imp-002", filename: "clip.mov", mediaType: "video" });
      assert.equal(ok("photos.search", { mediaType: "video", countOnly: true }, env).total, 2);
    });

    test("importFile errors: missing, directory, wrong type, relative, deleteSource, smart album", () => {
      const env = state("import-errors");
      fail("photos.importFile", { path: join(tmp, "absent.jpg") }, "not_found", env);
      fail("photos.importFile", { path: tmp }, "invalid", env);
      const txt = join(tmp, "note.txt"); writeFileSync(txt, "hello");
      assert.match(fail("photos.importFile", { path: txt }, "invalid", env), /Unsupported file type/);
      fail("photos.importFile", { path: "relative.jpg" }, "invalid", env);
      const jpg = join(tmp, "a.jpg"); writeFileSync(jpg, "x");
      assert.match(fail("photos.importFile", { path: jpg, deleteSource: true }, "invalid", env), /never deleted/);
      assert.match(fail("photos.importFile", { path: jpg, albumId: "fake-album-screens" }, "invalid", env), /Smart albums/);
      const empty = join(tmp, "empty.jpg"); writeFileSync(empty, "");
      assert.match(fail("photos.importFile", { path: empty }, "invalid", env), /empty/);
      assert.equal(existsSync(jpg), true);
    });

    test("trash hides assets everywhere and is not repeatable", () => {
      const env = state("trash");
      assert.deepEqual(ok("photos.trash", { ids: [A(5), "nope"] }, env), { trashed: 1, notFound: ["nope"] });
      assert.equal(ok("photos.search", { countOnly: true }, env).total, 6);
      fail("photos.getAsset", { id: A(5) }, "not_found", env);
      assert.equal(ok("photos.image", { ids: [A(5)], dir: imgDir }, env).images[0].errorCode, "not_found");
      assert.deepEqual(ok("photos.trash", { ids: [A(5)] }, env), { trashed: 0, notFound: [A(5)] });
      fail("photos.trash", { ids: [] }, "invalid", env);
      fail("photos.trash", { ids: Array.from({ length: 101 }, (_, i) => `x${i}`) }, "invalid", env);
    });
  });

  test("authorization status is honoured by the deep commands", () => {
    const env = { APPLE_MCP_HELPER_FAKE_ACCESS: "denied" };
    fail("photos.collections", { kind: "memory" }, "permission_denied", env);
    fail("photos.createAlbum", { title: "x" }, "permission_denied", env);
    fail("photos.image", { ids: [A(1)], dir: imgDir }, "permission_denied", env);
    fail("photos.trash", { ids: [A(1)] }, "permission_denied", env);
  });

  test("unknown photos command is still refused", () => {
    fail("photos.nope", {}, "invalid");
  });
});
