// photos_view: image blocks, byte budget, temporary files, per-image errors. Synthetic data only (fake helper).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { z } from "zod";
import { ConfigSchema } from "../../src/native/config.js";
import { setMaxResponseChars } from "../../src/native/lib/result.js";
import { snakeToolDef } from "../../src/native/snake.js";
import type { ToolDef } from "../../src/native/modules/types.js";
import { configurePhotosForTests, module as photos } from "../../src/native/modules/photos/index.js";
import { jpegSize, viewImages } from "../../src/native/modules/photos/view.js";
import { asset, fakeHelper, fakeJpeg, idOf, writeFakeImage, type FakeHelper } from "./photos.fake.js";

const ctx = { config: ConfigSchema.parse({}), appConfig: ConfigSchema.parse({}).apps.photos as unknown as Record<string, unknown>, log: () => {} };
const tool = (name: string): ToolDef => photos.tools.find((t) => t.name === name)!;
const run = (def: ToolDef, args: Record<string, unknown>) => def.handler(z.object(def.inputSchema).parse(args), ctx);

let seenDirs: string[] = [];
let seenModes: number[] = [];

/** Fake `photos.image`: sizes[id] = [w, h, bytes] (scaled down with the requested maxDimension), missing id = not_found. */
function imageHandler(sizes: Record<string, [number, number, number] | "icloud_only" | "boom">, opts: { scaleBytes?: boolean } = {}) {
  return (p: Record<string, unknown>) => {
    const dir = p.dir as string;
    seenDirs.push(dir);
    seenModes.push(statSync(dir).mode & 0o777);
    const maxDim = p.maxDimension as number;
    const images = (p.ids as string[]).map((id) => {
      const s = sizes[id];
      if (!s) return { id, ok: false, error: "no such asset", errorCode: "not_found" };
      if (s === "icloud_only") return { id, ok: false, error: "The original is only in iCloud and the download failed.", errorCode: "icloud_only" };
      if (s === "boom") return { id, ok: true, path: join(dir, "not-a-jpeg.jpg"), bytes: 4 };
      const [w, h, b] = s;
      const scale = Math.min(1, maxDim / Math.max(w, h));
      const bytes = opts.scaleBytes ? Math.round(b * scale * scale) : b;
      return writeFakeImage(dir, id, Math.round(w * scale), Math.round(h * scale), bytes);
    });
    if (sizes[(p.ids as string[])[0]!] === "boom") writeFileSync(join(dir, "not-a-jpeg.jpg"), "nope");
    return { images };
  };
}

function setup(sizes: Parameters<typeof imageHandler>[0], extra: Record<string, (p: Record<string, unknown>) => unknown> = {}, opts: { scaleBytes?: boolean } = {}): FakeHelper {
  const h = fakeHelper([asset(1), asset(2), asset(3)], { "photos.image": imageHandler(sizes, opts), ...extra });
  configurePhotosForTests({ helper: h.call, libraryDb: () => { throw new Error("no db"); }, ocrCache: false });
  return h;
}

beforeEach(() => { seenDirs = []; seenModes = []; setMaxResponseChars(60000); });
afterEach(() => { configurePhotosForTests(undefined); setMaxResponseChars(60000); });

describe("jpegSize", () => {
  it("reads the frame size of a JPEG and rejects other data", () => {
    expect(jpegSize(fakeJpeg(640, 480, 5000))).toEqual({ width: 640, height: 480 });
    expect(jpegSize(fakeJpeg(1, 2, 20))).toEqual({ width: 1, height: 2 });
    expect(jpegSize(Buffer.from("not a jpeg at all"))).toBeUndefined();
    expect(jpegSize(Buffer.alloc(0))).toBeUndefined();
  });
});

describe("photos_view", () => {
  it("returns a text block then an image block per image; bytes match; structured content has no image data", async () => {
    setup({ [idOf(1)]: [1568, 1176, 30_000], [idOf(2)]: [1000, 1500, 20_000] });
    const res = await run(tool("photos_view"), { ids: [idOf(1), idOf(2)] });
    expect(res.isError).toBeFalsy();
    const kinds = res.content.map((c) => c.type);
    expect(kinds).toEqual(["text", "image", "text", "image", "text"]);
    const imgs = res.content.filter((c) => c.type === "image") as { type: "image"; data: string; mimeType: string }[];
    expect(imgs.map((i) => i.mimeType)).toEqual(["image/jpeg", "image/jpeg"]);
    const sizes = imgs.map((i) => ({ bytes: Buffer.from(i.data, "base64").length, ...jpegSize(Buffer.from(i.data, "base64"))! }));
    expect(sizes).toEqual([{ bytes: 30_000, width: 1568, height: 1176 }, { bytes: 20_000, width: 1000, height: 1500 }]);
    const first = (res.content[0] as { text: string }).text;
    expect(first).toContain(idOf(1));
    expect(first).toContain("2024-03-02T10:00:00.000Z");
    expect(first).toContain("1568x1176");
    expect(first).toContain("30000 bytes");
    const sc = res.structuredContent as { images: Record<string, unknown>[]; totalBytes: number };
    expect(sc.totalBytes).toBe(50_000);
    expect(sc.images.every((i) => !("data" in i))).toBe(true);
    expect(JSON.stringify(res.structuredContent)).not.toContain(imgs[0]!.data.slice(0, 40));
  });

  it("really is a decodable JPEG with the reported dimensions (macOS sips decodes it; nothing is displayed)", async () => {
    if (process.platform !== "darwin") return;
    const dir = mkdtempSync(join(tmpdir(), "photos-view-fixture-"));
    try {
      // 120x80 solid PNG -> JPEG with sips.
      const crc = (buf: Buffer) => { let c, crcv = 0xffffffff; for (const b of buf) { c = (crcv ^ b) & 255; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcv = (crcv >>> 8) ^ c; } return (crcv ^ 0xffffffff) >>> 0; };
      const chunk = (type: string, data: Buffer) => { const t = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(t)); return Buffer.concat([len, t, c]); };
      const w = 120, h = 80;
      const raw = Buffer.alloc((w * 3 + 1) * h, 0x80);
      for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
      const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
      writeFileSync(join(dir, "in.png"), Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
      const conv = spawnSync("/usr/bin/sips", ["-s", "format", "jpeg", join(dir, "in.png"), "--out", join(dir, "src.jpg")], { encoding: "utf8" });
      expect(conv.status).toBe(0);
      setup({}, { "photos.image": (p) => { const dst = join(p.dir as string, "x.jpg"); copyFileSync(join(dir, "src.jpg"), dst); return { images: [{ id: idOf(1), ok: true, path: dst, mimeType: "image/jpeg", bytes: statSync(dst).size, width: w, height: h, source: "photo" }] }; } });
      const res = await run(tool("photos_view"), { ids: [idOf(1)] });
      const img = res.content.find((c) => c.type === "image") as { data: string };
      writeFileSync(join(dir, "out.jpg"), Buffer.from(img.data, "base64"));
      const info = spawnSync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", join(dir, "out.jpg")], { encoding: "utf8" }).stdout;
      expect(info).toMatch(/pixelWidth: 120/);
      expect(info).toMatch(/pixelHeight: 80/);
      expect(jpegSize(Buffer.from(img.data, "base64"))).toEqual({ width: 120, height: 80 });
      expect(Buffer.from(img.data, "base64").equals(readFileSync(join(dir, "src.jpg")))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses a private temporary folder (0700) and removes it afterwards", async () => {
    setup({ [idOf(1)]: [800, 600, 10_000] });
    await run(tool("photos_view"), { ids: [idOf(1)] });
    expect(seenDirs).toHaveLength(1);
    expect(seenModes[0]).toBe(0o700);
    expect(existsSync(seenDirs[0]!)).toBe(false);
  });

  it("removes the temporary folder when the helper fails", async () => {
    let dir = "";
    const h = fakeHelper([asset(1)], { "photos.image": (p) => { dir = p.dir as string; writeFakeImage(dir, idOf(1), 10, 10, 100); throw new Error("helper crashed"); } });
    await expect(viewImages(h.call, { ids: [idOf(1)] })).rejects.toThrow("helper crashed");
    expect(dir).not.toBe("");
    expect(existsSync(dir)).toBe(false);
  });

  it("an image that fails does not fail the others (iCloud only, not found, not a JPEG)", async () => {
    setup({ [idOf(1)]: [800, 600, 10_000], [idOf(2)]: "icloud_only" });
    const res = await run(tool("photos_view"), { ids: [idOf(1), idOf(2), "missing/L0/001"] });
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as { images: { id: string; ok: boolean; errorCode?: string; error?: string }[]; shown: number };
    expect(sc.shown).toBe(1);
    expect(sc.images.map((i) => [i.ok, i.errorCode])).toEqual([[true, undefined], [false, "icloud_only"], [false, "not_found"]]);
    const texts = res.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
    expect(texts).toContain("icloud_only");
    expect(texts).toMatch(/only in iCloud/);
    expect(res.content.filter((c) => c.type === "image")).toHaveLength(1);

    setup({ [idOf(1)]: "boom" });
    const bad = await viewImages(fakeHelper([], { "photos.image": imageHandler({ [idOf(1)]: "boom" }) }).call, { ids: [idOf(1)] });
    expect(bad.images[0]).toMatchObject({ ok: false, errorCode: "internal" });
    expect(bad.images[0]!.error).toMatch(/valid JPEG/);
  });

  it("every image failing is an error result with the reasons", async () => {
    setup({ [idOf(1)]: "icloud_only" });
    const res = await run(tool("photos_view"), { ids: [idOf(1)], allowNetwork: false });
    expect(res.isError).toBe(true);
    expect(res.content.some((c) => c.type === "image")).toBe(false);
    expect((res.structuredContent as { error: string }).error).toBe("failed");
  });

  it("splits the byte budget per image and passes the options to the helper", async () => {
    const h = setup({ [idOf(1)]: [800, 600, 1000], [idOf(2)]: [800, 600, 1000] });
    await run(tool("photos_view"), { ids: [idOf(1), idOf(2)], maxTotalBytes: 400_000, maxDimension: 1000, quality: 0.7, allowNetwork: false });
    const p = h.of("photos.image")[0]!;
    expect(p).toMatchObject({ ids: [idOf(1), idOf(2)], maxDimension: 1000, quality: 0.7, maxBytes: 200_000, allowNetwork: false, timeoutSeconds: 60 });
  });

  it("over budget: automatically retries smaller, reports reduced, and ends within budget", async () => {
    // Bytes scale with the square of the dimension: 1568 -> 600 KB each, 1097 -> 294 KB, 768 -> 144 KB.
    const h = setup({ [idOf(1)]: [2048, 1536, 600_000 * 4], [idOf(2)]: [2048, 1536, 600_000 * 4] }, {}, { scaleBytes: true });
    const res = await run(tool("photos_view"), { ids: [idOf(1), idOf(2)], maxTotalBytes: 400_000 });
    const sc = res.structuredContent as { reduced: boolean; totalBytes: number; maxDimension: number; images: { ok: boolean }[] };
    expect(sc.reduced).toBe(true);
    expect(sc.totalBytes).toBeLessThanOrEqual(400_000);
    expect(sc.maxDimension).toBeLessThan(1568);
    expect(h.of("photos.image").length).toBeGreaterThan(1);
    expect(h.of("photos.image").map((p) => p.maxDimension as number)).toEqual([...h.of("photos.image").map((p) => p.maxDimension as number)].sort((a, b) => b - a));
    expect(sc.images.every((i) => i.ok)).toBe(true);
    const text = res.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
    expect(text).toMatch(/made smaller/);
  });

  it("still over budget after the retries: later images are refused with a message, earlier ones kept", async () => {
    setup({ [idOf(1)]: [800, 600, 300_000], [idOf(2)]: [800, 600, 300_000] });
    const res = await run(tool("photos_view"), { ids: [idOf(1), idOf(2)], maxTotalBytes: 400_000 });
    const sc = res.structuredContent as { images: { ok: boolean; errorCode?: string; error?: string }[]; totalBytes: number };
    expect(sc.images.map((i) => i.ok)).toEqual([true, false]);
    expect(sc.images[1]).toMatchObject({ errorCode: "too_large" });
    expect(sc.images[1]!.error).toMatch(/budget/);
    expect(sc.totalBytes).toBe(300_000);
    expect(res.content.filter((c) => c.type === "image")).toHaveLength(1);
  });

  it("limits: 1 to 6 ids, maxDimension up to 2048", () => {
    const shape = z.object(tool("photos_view").inputSchema);
    expect(() => shape.parse({ ids: [] })).toThrow();
    expect(() => shape.parse({ ids: ["a", "b", "c", "d", "e", "f", "g"] })).toThrow();
    expect(() => shape.parse({ ids: ["a"], maxDimension: 2049 })).toThrow();
    expect(shape.parse({ ids: ["a"] })).toMatchObject({ maxDimension: 1568, maxTotalBytes: 4 * 1024 * 1024, quality: 0.8 });
  });

  it("response truncation never cuts image bytes (maxResponseChars applies to text only)", async () => {
    setup({ [idOf(1)]: [800, 600, 50_000] });
    setMaxResponseChars(500);
    const res = await run(tool("photos_view"), { ids: [idOf(1)] });
    const img = res.content.find((c) => c.type === "image") as { data: string };
    expect(img.data.length).toBeGreaterThan(60_000);
    expect(Buffer.from(img.data, "base64").length).toBe(50_000);
    expect(jpegSize(Buffer.from(img.data, "base64"))).toEqual({ width: 800, height: 600 });
  });

  it("image blocks cross the snake_case conversion untouched", async () => {
    setup({ [idOf(1)]: [800, 600, 20_000] });
    const snake = snakeToolDef(tool("photos_view"));
    expect(Object.keys(snake.inputSchema)).toContain("max_total_bytes");
    const args = z.object(snake.inputSchema).parse({ ids: [idOf(1)], max_total_bytes: 1_000_000 });
    const res = await snake.handler(args as never, ctx);
    const img = res.content.find((c) => c.type === "image") as { data: string; mimeType: string };
    expect(img.mimeType).toBe("image/jpeg");
    expect(Buffer.from(img.data, "base64").length).toBe(20_000);
    expect(Object.keys(res.structuredContent as object)).toContain("total_bytes");
    expect(res.content.map((c) => c.type)).toEqual(["text", "image", "text"]);
  });
});
