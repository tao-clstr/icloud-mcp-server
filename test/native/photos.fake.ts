// Shared test doubles for the Photos TypeScript layer: a fake helper (HelperCall) and a fake library database.
// Synthetic data only. Not a test file (vitest only runs *.test.ts).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InvalidInputError, NotFoundError } from "../../src/native/lib/errors.js";
import type { HelperCall } from "../../src/native/modules/photos/helper-call.js";
import type { PhotoAsset } from "../../src/native/modules/photos/backend.js";
import type { PhotosLibraryDb } from "../../src/native/modules/photos/library-db.js";

type PhotosLibrarySchema = ReturnType<PhotosLibraryDb["available"]>["schema"];

export type Handler = (payload: Record<string, unknown>) => unknown | Promise<unknown>;

export interface FakeHelper {
  call: HelperCall;
  calls: { command: string; payload: Record<string, unknown>; timeoutMs: number }[];
  /** Payloads of one command. */
  of(command: string): Record<string, unknown>[];
  handlers: Record<string, Handler>;
}

export function asset(n: number, extra: Partial<PhotoAsset> = {}): PhotoAsset {
  const id = `ID${String(n).padStart(4, "0")}/L0/001`;
  const day = String(1 + (n % 28)).padStart(2, "0");
  return { id, creationDate: `2024-03-${day}T10:00:00.000Z`, width: 4032, height: 3024, mediaType: "photo", screenshot: false, favorite: false, filename: `IMG_${n}.HEIC`, icloudOnly: false, subtypes: [], ...extra };
}

export const idOf = (n: number): string => asset(n).id;

/** A helper that implements the commands over an in-memory list of assets; `handlers` entries replace or add commands. */
export function fakeHelper(assets: PhotoAsset[], handlers: Record<string, Handler> = {}): FakeHelper {
  const calls: FakeHelper["calls"] = [];
  const base: Record<string, Handler> = {
    "photos.authStatus": () => ({ status: "authorized", granted: true, limited: false, backend: "fake" }),
    "photos.search": (p) => {
      let list = assets.filter((a) => !a.hidden || p.includeHidden === true);
      if (Array.isArray(p.ids)) { const s = new Set(p.ids as string[]); list = list.filter((a) => s.has(a.id)); }
      if (typeof p.from === "string") list = list.filter((a) => (a.creationDate ?? "") >= (p.from as string));
      if (typeof p.to === "string") list = list.filter((a) => (a.creationDate ?? "") < (p.to as string));
      if (p.mediaType === "video") list = list.filter((a) => a.mediaType === "video");
      if (p.favorite !== undefined) list = list.filter((a) => a.favorite === p.favorite);
      if (typeof p.subtype === "string") list = list.filter((a) => a.subtypes?.includes(p.subtype as string));
      list = [...list].sort((a, b) => ((a.creationDate ?? "") < (b.creationDate ?? "") ? 1 : -1) * (p.sort === "date_asc" ? -1 : 1));
      const offset = (p.offset as number | undefined) ?? 0;
      const limit = (p.limit as number | undefined) ?? 25;
      if (p.countOnly) return { access: "authorized", total: list.length, assets: [], hasMore: false, scanLimited: false };
      return { access: "authorized", total: list.length, assets: list.slice(offset, offset + limit), hasMore: offset + limit < list.length, scanLimited: false };
    },
    "photos.getAsset": (p) => {
      const a = assets.find((x) => x.id === p.id);
      if (!a) throw new NotFoundError("asset not found");
      return { access: "authorized", asset: a };
    },
  };
  const all = { ...base, ...handlers };
  const call: HelperCall = async <T>(command: string, payload: unknown, timeoutMs: number) => {
    const p = (payload ?? {}) as Record<string, unknown>;
    calls.push({ command, payload: p, timeoutMs });
    const h = all[command];
    if (!h) throw new Error(`fake helper: unhandled command ${command}`);
    return (await h(p)) as T;
  };
  return { call, calls, of: (c) => calls.filter((x) => x.command === c).map((x) => x.payload), handlers: all };
}

const ALL_SCHEMA: PhotosLibrarySchema = { hasPeople: true, hasKeywords: true, hasCaptions: true, hasPlaces: true, hasMemories: true, hasSearchIndex: true, hasDuplicates: true };

export interface FakeDb extends PhotosLibraryDb { calls: string[] }

/** A library database over plain id lists; every method records its name in `calls`. */
export function fakeDb(over: Partial<PhotosLibraryDb> & { schema?: Partial<PhotosLibrarySchema>; ok?: boolean } = {}): FakeDb {
  const calls: string[] = [];
  const rec = <K extends keyof PhotosLibraryDb>(name: K, fn: PhotosLibraryDb[K]): PhotosLibraryDb[K] =>
    ((...a: unknown[]) => { calls.push(name); return (fn as (...x: unknown[]) => unknown)(...a); }) as PhotosLibraryDb[K];
  const db: FakeDb = {
    calls,
    available: () => ({ ok: over.ok ?? true, path: "/tmp/fake-photos.sqlite", schema: { ...ALL_SCHEMA, ...over.schema }, ...(over.ok === false ? { reason: "fake: not readable" } : {}) }),
    stats: rec("stats", over.stats ?? (() => ({ assets: 10, photos: 8, videos: 2, favorites: 1, hidden: 0, trashed: 0, people: 2, albums: 1, memories: 1 }))),
    people: rec("people", over.people ?? (() => [])),
    assetsOfPeople: rec("assetsOfPeople", over.assetsOfPeople ?? (() => [])),
    searchText: rec("searchText", over.searchText ?? (() => [])),
    assetsNearPlaceName: rec("assetsNearPlaceName", over.assetsNearPlaceName ?? (() => [])),
    assetsInRadius: rec("assetsInRadius", over.assetsInRadius ?? (() => [])),
    assetMeta: rec("assetMeta", over.assetMeta ?? (() => ({ people: [], keywords: [] }))),
    memories: rec("memories", over.memories ?? (() => [])),
    assetsOfMemory: rec("assetsOfMemory", over.assetsOfMemory ?? (() => [])),
    duplicates: rec("duplicates", over.duplicates ?? (() => [])),
  };
  return db;
}

export { InvalidInputError };

/* ---------------- JPEG fixtures ---------------- */

/** A structurally valid JPEG prefix (SOI, COM padding, SOF0 with the given size, EOI) of exactly `bytes` bytes. Not decodable. */
export function fakeJpeg(width: number, height: number, bytes: number): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x01, 0x01, 0x11, 0x00]);
  const head = Buffer.from([0xff, 0xd8]);
  const eoi = Buffer.from([0xff, 0xd9]);
  const fixed = head.length + sof.length + eoi.length;
  const parts: Buffer[] = [head];
  let pad = Math.max(0, bytes - fixed);
  while (pad > 0) {
    // COM segment: marker (2) + length (2) + payload; length field counts itself and the payload.
    if (pad < 5) { parts.push(Buffer.from([0xff, 0xfe, 0x00, 0x02])); pad -= 4; if (pad > 0) parts.push(Buffer.alloc(pad)); pad = 0; break; }
    const payload = Math.min(65533, pad - 4);
    const seg = Buffer.alloc(4 + payload);
    seg[0] = 0xff; seg[1] = 0xfe; seg.writeUInt16BE(payload + 2, 2);
    parts.push(seg);
    pad -= seg.length;
  }
  parts.push(sof, eoi);
  return Buffer.concat(parts);
}

/** Writes a fake JPEG into `dir` and returns the helper's per-image result. */
export function writeFakeImage(dir: string, id: string, width: number, height: number, bytes: number): { id: string; ok: true; path: string; mimeType: "image/jpeg"; bytes: number; width: number; height: number; source: "photo" } {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id.replace(/[^A-Za-z0-9]/g, "_")}.jpg`);
  const buf = fakeJpeg(width, height, bytes);
  writeFileSync(path, buf);
  return { id, ok: true, path, mimeType: "image/jpeg", bytes: buf.length, width, height, source: "photo" };
}
