// photos_view backend: the Swift helper writes JPEG copies into a private temporary folder, this code reads them into
// memory (base64) and ALWAYS deletes the folder, even on error. Nothing is written to the repository or the library.
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, isAbsolute } from "node:path";
import { InvalidInputError } from "../../lib/errors.js";
import type { HelperCall } from "./helper-call.js";
import type { ImageErrorCode, PhotoAsset, ViewedImage, ViewRequest, ViewResult } from "./backend.js";

export const VIEW_MAX_IDS = 6;
export const VIEW_DEFAULT_DIMENSION = 1568;
export const VIEW_MAX_DIMENSION = 2048;
export const VIEW_DEFAULT_TOTAL_BYTES = 4 * 1024 * 1024;
const VIEW_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_ATTEMPTS = 4;

interface HelperImage {
  id: string;
  ok: boolean;
  path?: string;
  mimeType?: string;
  bytes?: number;
  width?: number;
  height?: number;
  source?: "photo" | "video_poster";
  error?: string;
  errorCode?: ImageErrorCode;
}

/** Pixel size of a JPEG, read from its start-of-frame marker. Returns undefined when the buffer is not a JPEG. */
export function jpegSize(buf: Uint8Array): { width: number; height: number } | undefined {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1]!;
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const len = (buf[i + 2]! << 8) | buf[i + 3]!;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) return { height: (buf[i + 5]! << 8) | buf[i + 6]!, width: (buf[i + 7]! << 8) | buf[i + 8]! };
    if (len < 2) return undefined;
    i += 2 + len;
  }
  return undefined;
}

function clamp(n: number | undefined, def: number, lo: number, hi: number): number {
  const v = n === undefined || !Number.isFinite(n) ? def : n;
  return Math.min(hi, Math.max(lo, v));
}

export function uniqueIds(ids: readonly string[], max: number, what = "ids"): string[] {
  if (!Array.isArray(ids) || ids.length === 0) throw new InvalidInputError(`${what} must contain at least one asset id`);
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || id.length === 0 || id.length > 200) throw new InvalidInputError("each asset id must be a non-empty string of at most 200 characters");
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > max) throw new InvalidInputError(`${what}: at most ${max} distinct ids per call (got ${out.length})`);
  return out;
}

function clearDir(dir: string): void {
  for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true });
}

function fail(id: string, errorCode: ImageErrorCode, error: string): ViewedImage {
  return { id, ok: false, errorCode, error };
}

/** Read what the helper produced; every problem becomes an error for that image only. */
function load(dir: string, ids: string[], res: { images?: HelperImage[] }, meta: Map<string, PhotoAsset>): ViewedImage[] {
  const byId = new Map((res.images ?? []).map((i) => [i.id, i] as const));
  return ids.map((id) => {
    const h = byId.get(id);
    const m = meta.get(id);
    const extra = { ...(m?.creationDate ? { creationDate: m.creationDate } : {}), ...(m?.filename ? { filename: m.filename } : {}) };
    if (!h) return fail(id, "internal", "The helper returned no result for this image.");
    if (!h.ok) return { ...fail(id, h.errorCode ?? "internal", h.error ?? "The image could not be produced."), ...extra };
    if (!h.path) return { ...fail(id, "internal", "The helper returned no file."), ...extra };
    const abs = resolve(h.path);
    const rel = relative(dir, abs);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { ...fail(id, "internal", "The helper wrote outside the temporary folder; image refused."), ...extra };
    let buf: Buffer;
    try {
      if (statSync(abs).size > VIEW_MAX_TOTAL_BYTES) return { ...fail(id, "too_large", "The image file is larger than 16 MiB."), ...extra };
      buf = readFileSync(abs);
    } catch (e) {
      return { ...fail(id, "internal", `The image file could not be read: ${(e as Error).message.split("\n")[0]}`), ...extra };
    }
    const size = jpegSize(buf);
    if (!size) return { ...fail(id, "internal", "The helper did not produce a valid JPEG."), ...extra };
    return {
      id, ok: true, mimeType: "image/jpeg", bytes: buf.length, width: size.width, height: size.height,
      source: h.source ?? "photo", ...extra, data: buf.toString("base64"),
    };
  });
}

/**
 * Images for the model. Per-image byte budget = maxTotalBytes / count, which the helper enforces by recompressing then
 * shrinking; if the total is still above budget the whole batch is redone smaller (up to 3 times), then the images that
 * do not fit are refused with a clear message while the others are returned.
 */
export async function viewImages(call: HelperCall, req: ViewRequest): Promise<ViewResult> {
  const ids = uniqueIds(req.ids, VIEW_MAX_IDS);
  let maxDimension = Math.round(clamp(req.maxDimension, VIEW_DEFAULT_DIMENSION, 64, VIEW_MAX_DIMENSION));
  let quality = clamp(req.quality, 0.8, 0.3, 0.95);
  const maxTotalBytes = Math.round(clamp(req.maxTotalBytes, VIEW_DEFAULT_TOTAL_BYTES, 32 * 1024, VIEW_MAX_TOTAL_BYTES));
  const timeoutSeconds = clamp(req.timeoutSeconds, 60, 5, 180);
  const requested = { maxDimension, quality };

  const dir = mkdtempSync(join(tmpdir(), "icloud-mcp-view-"));
  try {
    chmodSync(dir, 0o700);
    // Dates and file names for the captions: best effort, never blocks the images.
    const metaPromise = call<{ assets?: PhotoAsset[] }>("photos.search", { ids, includeHidden: true, limit: ids.length, sort: "date_desc" }, 30_000)
      .then((r) => new Map((r.assets ?? []).map((a) => [a.id, a] as const)))
      .catch(() => new Map<string, PhotoAsset>());

    let images: ViewedImage[] = [];
    let total = 0;
    let attempt = 0;
    for (; attempt < MAX_ATTEMPTS; attempt++) {
      clearDir(dir);
      const res = await call<{ images?: HelperImage[] }>(
        "photos.image",
        { ids, maxDimension, quality, dir, timeoutSeconds, maxBytes: Math.floor(maxTotalBytes / ids.length), allowNetwork: req.allowNetwork ?? true },
        Math.min(600, timeoutSeconds * ids.length + 30) * 1000,
      );
      images = load(dir, ids, res, await metaPromise);
      total = images.reduce((s, i) => s + (i.bytes ?? 0), 0);
      if (total <= maxTotalBytes) break;
      if (attempt < MAX_ATTEMPTS - 1) {
        maxDimension = Math.max(256, Math.floor(maxDimension * 0.7));
        quality = Math.max(0.4, quality - 0.15);
      }
    }

    // Still above budget after the last attempt: keep images in order while they fit, refuse the others.
    if (total > maxTotalBytes) {
      let used = 0;
      images = images.map((img) => {
        if (!img.ok) return img;
        if (used + (img.bytes ?? 0) <= maxTotalBytes) { used += img.bytes ?? 0; return img; }
        return { ...fail(img.id, "too_large", `The total image budget of ${maxTotalBytes} bytes is exhausted; ask for this image on its own or lower maxDimension.`), ...(img.creationDate ? { creationDate: img.creationDate } : {}), ...(img.filename ? { filename: img.filename } : {}) };
      });
      total = used;
    }
    const reduced = maxDimension < requested.maxDimension || quality < requested.quality;
    return { images, totalBytes: total, reduced, maxDimension, quality };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
