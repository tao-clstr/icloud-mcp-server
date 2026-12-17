// Native backend: PhotoKit through the Swift helper. Usable without the MCP server.
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isAbsolute } from "node:path";
import { InvalidInputError, PermissionNeededError } from "../../lib/errors.js";
import { runHelper } from "../../lib/helper.js";
import { parseIso } from "../../lib/dates.js";
import type {
  PhotoTextField,
  AddToAlbumResult, AssetLibraryMeta, CreateAlbumResult, DuplicateGroup, ExportRequest, ExportResult, FindDuplicatesQuery, FindDuplicatesResult,
  GetAssetOptions, GetAssetResult, ImportResult, LibraryStatsResult, ListAlbumsQuery, ListAlbumsResult, ListFoldersQuery, ListFoldersResult,
  ListMemoriesQuery, ListMemoriesResult, ListPeopleQuery, ListPeopleResult, PhotoAsset, PhotoCollection, PhotoExif, PhotosAuth, PhotosBackend,
  ReadTextRequest, RemoveFromAlbumResult, ResolvedPlace, SearchQuery, SearchResult, SearchTextRequest, SetFavoriteResult, TrashRequest, TrashResult,
  ViewRequest,
} from "./backend.js";
import type { HelperCall } from "./helper-call.js";
import { readText, searchText } from "./ocr.js";
import { openOcrCache, type OcrCache } from "./ocr-cache.js";
import { openPhotosLibraryDb, type PhotosLibraryDb } from "./library-db.js";

type LibraryTextField = PhotoTextField;
const ALL_TEXT_FIELDS: PhotoTextField[] = ["title", "filename", "keyword", "caption", "place", "scene", "ocr"];
import { uniqueIds, viewImages } from "./view.js";

export const PHOTOS_PERMISSION_FIX =
  "Open System Settings > Privacy & Security > Photos and enable the app that runs this server (your terminal or MCP client). " +
  "If it is not listed yet, run `icloud-mcp-server grant photos` once from that app. " +
  "With \"Limited\" access only the photos you selected are visible; choose \"Full Access\" to search the whole library.";

export interface NativeBackendConfig {
  /** Export directory. Defaults to a dedicated folder under the system temp directory. */
  exportDir?: string;
  /** Read-only reader of the Photos library database. Default: `openPhotosLibraryDb` from ./library-db.js, loaded on first use. */
  libraryDb?: PhotosLibraryDb | (() => PhotosLibraryDb | Promise<PhotosLibraryDb>);
  /** Photos.sqlite to read (apps.photos.dbPath). Default: the system library. Ignored when `libraryDb` is given. */
  dbPath?: string;
  /** Remember OCR results on disk (apps.photos.ocrCache). Default true. */
  ocrCache?: boolean;
  /** Location of the OCR cache file (tests). Default ~/Library/Caches/icloud-mcp-server/photos-ocr.sqlite. */
  ocrCachePath?: string;
  /** Replaces the Swift helper (tests). */
  helper?: HelperCall;
  /** apps.photos.allowDelete: without it `trash` is refused. */
  allowDelete?: boolean;
}

/** Longest id list taken from the library database and sent to the helper. */
export const MAX_IDS = 20_000;
/** Assets collected from folders / memories through PhotoKit (slower than the database). */
const COLLECTION_ID_BUDGET = 5000;
const DEFAULT_DB_LOADER = async (dbPath?: string): Promise<PhotosLibraryDb> => {
  // The helper's synthetic store (APPLE_MCP_HELPER_FAKE=1) must never be mixed with the real library: no database then.
  if (process.env.APPLE_MCP_HELPER_FAKE === "1") throw new InvalidInputError("the synthetic Photos store is active: the library database is not used");
  return openPhotosLibraryDb(dbPath ? { dbPath } : undefined);
};

/** Intersects id lists, smallest first (the order of the smallest list is kept). */
export function intersectIds(lists: readonly (readonly string[])[]): string[] {
  if (lists.length === 0) return [];
  const sorted = [...lists].sort((a, b) => a.length - b.length);
  let acc = [...new Set(sorted[0]!)];
  for (const l of sorted.slice(1)) {
    if (acc.length === 0) break;
    const set = new Set(l);
    acc = acc.filter((id) => set.has(id));
  }
  return acc;
}

const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Validate a user-supplied file name: a plain name, never a path. Exported for tests. */
export function sanitizeFileName(name: string): string {
  if (name.length === 0 || name.length > 120) throw new InvalidInputError("fileName must be 1 to 120 characters");
  if (name.startsWith("/") || name.startsWith("~") || /^[A-Za-z]:/.test(name)) throw new InvalidInputError("fileName must not be an absolute path");
  if (/[\\/\0]/.test(name)) throw new InvalidInputError("fileName must be a plain name without directories");
  if (name.includes("..")) throw new InvalidInputError("fileName must not contain '..'");
  const stem = name.replace(/\.(jpe?g|png|heic|heif|gif|tiff?|webp|mov|mp4|m4v)$/i, "");
  if (stem.length === 0 || stem.startsWith(".")) throw new InvalidInputError("fileName must not be empty or hidden");
  return stem;
}

/** Normalize the [from, to) window to ISO instants. Exported for tests. */
export function normalizeRange(from?: string, to?: string): { from?: string; to?: string } {
  const out: { from?: string; to?: string } = {};
  if (from !== undefined) out.from = parseIso(from).toISOString();
  if (to !== undefined) {
    const d = parseIso(to);
    out.to = new Date(DATE_ONLY.test(to) ? d.getTime() + DAY_MS : d.getTime()).toISOString();
  }
  if (out.from && out.to && out.from >= out.to) throw new InvalidInputError("`from` must be earlier than `to`");
  return out;
}

export function resolveExportDir(configured?: string): string {
  const raw = configured && configured.trim() !== "" ? configured.trim() : join(tmpdir(), "apple-mcp-photos-export");
  const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  return resolve(expanded);
}

function clampLimit(n: number | undefined, def: number): number {
  return Math.min(200, Math.max(1, Math.trunc(n ?? def)));
}


const DB_FIX = "Reading the Photos library database needs Full Disk Access for the terminal or app that runs this server (System Settings > Privacy & Security > Full Disk Access).";

function expectAbsoluteFile(path: string): string {
  if (!isAbsolute(path)) throw new InvalidInputError("path must be absolute");
  let real: string;
  try {
    real = realpathSync(path);
    if (!statSync(real).isFile()) throw new InvalidInputError("path must be a file");
  } catch (e) {
    if (e instanceof InvalidInputError) throw e;
    throw new InvalidInputError("path must be the absolute path of an existing file");
  }
  return real;
}

export function createNativeBackend(config: NativeBackendConfig = {}): PhotosBackend {
  const dir = resolveExportDir(config.exportDir);
  const opts = { app: "Photos", permissionFix: PHOTOS_PERMISSION_FIX };
  const call: HelperCall = config.helper ?? ((command, payload, timeoutMs) => runHelper(command, payload, { ...opts, timeoutMs }));

  // ---- lazily opened dependencies ----
  let db: PhotosLibraryDb | undefined;
  let dbReason = "";
  async function tryDb(): Promise<PhotosLibraryDb | undefined> {
    if (db) return db;
    try {
      const src = config.libraryDb;
      const candidate = typeof src === "function" ? await src() : src ?? (await DEFAULT_DB_LOADER(config.dbPath));
      const a = candidate.available();
      if (!a.ok) { dbReason = a.reason ?? "the Photos library database is not available"; return undefined; }
      db = candidate;
      return db;
    } catch (e) {
      if (e instanceof PermissionNeededError) { dbReason = e.message; return undefined; }
      dbReason = e instanceof Error ? e.message.split("\n")[0]! : String(e);
      return undefined;
    }
  }
  async function needDb(feature: string): Promise<PhotosLibraryDb> {
    const d = await tryDb();
    if (!d) throw new InvalidInputError(`${feature} needs the Photos library database, which is not available: ${dbReason}. ${DB_FIX}`);
    return d;
  }

  let cache: OcrCache | undefined;
  let cacheTried = false;
  function getCache(): OcrCache | undefined {
    if (config.ocrCache === false) return undefined;
    if (!cacheTried) {
      cacheTried = true;
      try { cache = openOcrCache(config.ocrCachePath); } catch { cache = undefined; }
    }
    return cache;
  }

  // ---- collections through PhotoKit ----
  interface CollectionsPage { access?: string; collections: PhotoCollection[] }
  const collections = (kind: string, parentId: string | undefined, limit: number, offset: number) =>
    call<CollectionsPage>("photos.collections", { kind, ...(parentId ? { parentId } : {}), limit, offset }, 60_000);

  async function collectionAssetIds(id: string, budget: number): Promise<{ ids: string[]; capped: boolean }> {
    const ids: string[] = [];
    let offset = 0;
    for (;;) {
      const page = await call<SearchResult>("photos.collectionAssets", { id, limit: 200, offset, sort: "date_desc" }, 120_000);
      for (const a of page.assets) ids.push(a.id);
      offset += page.assets.length;
      if (!page.hasMore || page.assets.length === 0) return { ids, capped: false };
      if (ids.length >= budget) return { ids: ids.slice(0, budget), capped: true };
    }
  }

  /** Assets of the albums found under a folder (or of the album itself when the id has no children), within a budget. */
  async function folderAssetIds(folderId: string): Promise<{ ids: string[]; capped: boolean }> {
    const albums: string[] = [];
    const walk = async (id: string, depth: number): Promise<void> => {
      const page = await collections("folder", id, 200, 0);
      for (const c of page.collections) {
        if (c.kind === "album" || c.kind === "smart_album") albums.push(c.id);
        else if (c.kind === "folder" && depth < 3) await walk(c.id, depth + 1);
        if (albums.length >= 100) return;
      }
    };
    await walk(folderId, 1);
    if (albums.length === 0) albums.push(folderId);
    const ids = new Set<string>();
    let capped = false;
    for (const a of albums) {
      const left = COLLECTION_ID_BUDGET - ids.size;
      if (left <= 0) { capped = true; break; }
      const r = await collectionAssetIds(a, left);
      r.ids.forEach((i) => ids.add(i));
      if (r.capped) capped = true;
    }
    return { ids: [...ids], capped };
  }

  const backend: PhotosBackend = {
    id: "native",
    exportDir: () => dir,
    authStatus: () => call<PhotosAuth>("photos.authStatus", {}, 10_000),
    requestAccess: () => runHelper<PhotosAuth>("photos.requestAccess", {}, { ...opts, timeoutMs: 300_000 }),
    geocode: (place) => call<ResolvedPlace>("photos.geocode", { query: place }, 30_000),
    listAlbums: (q: ListAlbumsQuery) =>
      call<ListAlbumsResult>("photos.listAlbums", { includeSmart: q.includeSmart ?? false, limit: clampLimit(q.limit, 25) }, 60_000),
    async getAsset(id: string, o: GetAssetOptions = {}): Promise<GetAssetResult> {
      if (!id) throw new InvalidInputError("id is required");
      const base = await call<GetAssetResult>("photos.getAsset", { id }, 30_000);
      const out: GetAssetResult = { ...base };
      if (o.exif !== false) {
        try {
          out.exif = await call<PhotoExif>("photos.exif", { id, allowNetwork: o.allowNetwork ?? false }, ((o.allowNetwork ? 90 : 30)) * 1000);
        } catch (e) {
          out.exifError = e instanceof Error ? e.message.split("\n")[0] : String(e);
        }
      }
      if (o.library !== false) {
        const d = await tryDb();
        if (!d) out.libraryError = `Library database not available: ${dbReason}`;
        else {
          try {
            const m = d.assetMeta(id);
            const meta: AssetLibraryMeta = { people: m.people, keywords: m.keywords };
            if (m.caption) meta.caption = m.caption;
            if (m.title) meta.title = m.title;
            if (m.placeNames?.length) meta.placeNames = m.placeNames;
            if (m.sceneLabels?.length) meta.sceneLabels = m.sceneLabels;
            if (m.ocrText) {
              meta.ocrText = m.ocrText.slice(0, 2000);
              if (m.ocrText.length > 2000) meta.ocrTextTruncated = true;
            }
            out.library = meta;
          } catch (e) {
            out.libraryError = e instanceof Error ? e.message.split("\n")[0] : String(e);
          }
          if (o.duplicates) {
            const found: DuplicateGroup[] = [];
            let complete = false;
            try {
              for (let page = 0; page < 10; page++) {
                const groups = d.duplicates({ limit: 200, offset: page * 200 });
                for (const g of groups) if (g.assets.includes(id)) found.push(g);
                if (groups.length < 200) { complete = true; break; }
              }
            } catch (e) {
              out.libraryError = [out.libraryError, e instanceof Error ? e.message.split("\n")[0] : String(e)].filter(Boolean).join("; ");
            }
            out.duplicates = found;
            out.duplicatesComplete = complete;
          }
        }
      }
      return out;
    },
    async search(q: SearchQuery): Promise<SearchResult> {
      const hasCoord = q.latitude !== undefined || q.longitude !== undefined;
      if (q.place !== undefined && hasCoord) throw new InvalidInputError("Use either `place` or latitude/longitude, not both");
      if (hasCoord && (q.latitude === undefined || q.longitude === undefined)) throw new InvalidInputError("latitude and longitude must be given together");
      if (q.radiusKm !== undefined && q.place === undefined && !hasCoord) throw new InvalidInputError("radiusKm needs `place` or latitude/longitude");
      if (q.ids && q.ids.length > MAX_IDS) throw new InvalidInputError(`ids: at most ${MAX_IDS}`);
      const range = normalizeRange(q.from, q.to);

      const sources: string[][] = [];
      const notes: string[] = [];
      let idsCapped = false;
      let matched: Record<string, string[]> | undefined;
      let place: ResolvedPlace | undefined;
      let placeSource: SearchResult["placeSource"];
      let helperGeo: { latitude: number; longitude: number; radiusKm: number } | undefined;
      const addSource = (ids: string[], capped = ids.length >= MAX_IDS) => { sources.push(ids); if (capped) idsCapped = true; };

      if (q.ids) addSource(q.ids, false);

      if (q.people && q.people.length > 0) {
        const d = await needDb("Searching by people");
        addSource(d.assetsOfPeople({ names: q.people, match: q.peopleMatch ?? "all", from: range.from, to: range.to, limit: MAX_IDS, includeHidden: q.includeHidden }));
      }

      if (q.text && q.text.trim() !== "") {
        const d = await needDb("Searching by text");
        const sch = d.available().schema;
        const supported: Record<LibraryTextField, boolean> = {
          title: true, filename: true, keyword: sch.hasKeywords, caption: sch.hasCaptions, place: sch.hasPlaces, scene: sch.hasSearchIndex, ocr: sch.hasSearchIndex,
        };
        const wanted = q.textFields && q.textFields.length > 0 ? q.textFields : ALL_TEXT_FIELDS;
        const fields = ALL_TEXT_FIELDS.filter((f) => wanted.includes(f) && supported[f]);
        if (fields.length === 0) throw new InvalidInputError(`None of the requested textFields (${wanted.join(", ")}) is available in this Photos library version.`);
        const hits = d.searchText({ query: q.text, fields, from: range.from, to: range.to, limit: MAX_IDS, includeHidden: q.includeHidden });
        matched = Object.fromEntries(hits.map((h) => [h.id, h.matched]));
        addSource(hits.map((h) => h.id));
      }

      if (q.memoryId) {
        const d = await tryDb();
        if (d && d.available().schema.hasMemories) addSource(d.assetsOfMemory(q.memoryId, MAX_IDS, q.includeHidden));
        else {
          const r = await collectionAssetIds(q.memoryId, COLLECTION_ID_BUDGET);
          addSource(r.ids, r.capped);
        }
      }

      if (q.folderId) {
        const r = await folderAssetIds(q.folderId);
        addSource(r.ids, r.capped);
        if (r.capped) notes.push(`folderId: only the first ${COLLECTION_ID_BUDGET} assets of the folder's albums were considered.`);
      }

      let lat = q.latitude;
      let lon = q.longitude;
      let usedNames = false;
      if (q.place !== undefined) {
        const d = await tryDb();
        if (d) {
          try {
            const ids = d.assetsNearPlaceName({ name: q.place, limit: MAX_IDS, includeHidden: q.includeHidden });
            if (ids.length > 0) { addSource(ids); usedNames = true; placeSource = "photos_names"; }
          } catch { /* places not readable in this library: geocode instead */ }
        }
        if (!usedNames) {
          place = await backend.geocode(q.place);
          lat = place.latitude;
          lon = place.longitude;
          placeSource = "geocoded";
        }
      }
      if (!usedNames && lat !== undefined && lon !== undefined) {
        const radiusKm = q.radiusKm ?? 25;
        const d = await tryDb();
        let byDb = false;
        if (d) {
          try { addSource(d.assetsInRadius({ latitude: lat, longitude: lon, radiusKm, from: range.from, to: range.to, limit: MAX_IDS, includeHidden: q.includeHidden })); byDb = true; } catch { /* scan in the helper */ }
        }
        if (!byDb) helperGeo = { latitude: lat, longitude: lon, radiusKm };
      }

      let ids: string[] | undefined;
      if (sources.length > 0) {
        ids = intersectIds(sources);
        if (ids.length === 0) {
          const auth = await backend.authStatus();
          if (!auth.granted) throw new PermissionNeededError("Photos", PHOTOS_PERMISSION_FIX, `Photos access is ${auth.status}. ${PHOTOS_PERMISSION_FIX}`);
          return {
            access: auth.limited ? "limited" : "authorized", assets: [], hasMore: false, scanLimited: false, total: 0,
            ...(idsCapped ? { idsCapped } : {}), ...(place ? { place } : {}), ...(placeSource ? { placeSource } : {}), ...(notes.length ? { notes } : {}),
          };
        }
      }

      const payload = {
        ...range,
        albumId: q.albumId,
        favorite: q.favorite,
        mediaType: q.mediaType,
        subtype: q.subtype,
        ...(q.includeHidden ? { includeHidden: true } : {}),
        ...(q.countOnly ? { countOnly: true } : {}),
        ...(ids ? { ids } : {}),
        ...(helperGeo ?? {}),
        sort: q.sort ?? "date_desc",
        limit: clampLimit(q.limit, 25),
        offset: q.offset ?? 0,
      };
      const res = await call<SearchResult>("photos.search", payload, 120_000);
      const out: SearchResult = { ...res };
      if (place) out.place = place;
      if (placeSource) out.placeSource = placeSource;
      if (idsCapped) {
        out.idsCapped = true;
        notes.push(`A filter list from the library database reached the ${MAX_IDS}-id cap: results may be incomplete. Narrow the dates or add filters.`);
      }
      if (matched) {
        out.matched = Object.fromEntries(res.assets.filter((a) => matched![a.id]).map((a) => [a.id, matched![a.id]!]));
        out.assets = res.assets.map((a) => (matched![a.id] ? { ...a, matchedIn: matched![a.id]! } : a));
      }
      if (notes.length) out.notes = notes;
      return out;
    },
    async exportAsset(r: ExportRequest) {
      if (!r.id) throw new InvalidInputError("id is required");
      const stem = r.fileName !== undefined ? sanitizeFileName(r.fileName) : undefined;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const timeoutSeconds = r.timeoutSeconds ?? 60;
      return call<ExportResult>(
        "photos.export",
        {
          id: r.id, dir, stem, maxDimension: r.maxDimension, format: r.format ?? "original",
          maxBytes: r.maxBytes ?? DEFAULT_MAX_BYTES, allowVideo: r.allowVideo ?? false, timeoutSeconds,
          ...(r.version && r.version !== "original" ? { version: r.version } : {}),
        },
        (timeoutSeconds + 30) * 1000,
      );
    },
    viewImages: (r: ViewRequest) => viewImages(call, r),
    readText: (r: ReadTextRequest) => readText({ call, cache: getCache(), search: (q) => backend.search(q) }, r),
    searchText: (r: SearchTextRequest) => searchText({
      call, cache: getCache(), search: (q) => backend.search(q),
      libraryIndex: async (q) => {
        const d = await tryDb();
        if (!d || !d.available().schema.hasSearchIndex) return undefined;
        const range = normalizeRange(q.from, q.to);
        return d.searchText({ query: q.query, fields: ["ocr"], from: range.from, to: range.to, limit: MAX_IDS }).map((h) => h.id);
      },
    }, r),
    async listPeople(q: ListPeopleQuery): Promise<ListPeopleResult> {
      const d = await needDb("Listing people");
      const limit = clampLimit(q.limit, 50);
      const rows = d.people({ ...(q.name ? { name: q.name } : {}), ...(q.minAssets ? { minAssets: q.minAssets } : {}), limit: limit + 1, offset: q.offset ?? 0 });
      return { people: rows.slice(0, limit), hasMore: rows.length > limit };
    },
    async listFolders(q: ListFoldersQuery): Promise<ListFoldersResult> {
      const limit = clampLimit(q.limit, 50);
      const depth = Math.min(3, Math.max(1, Math.trunc(q.depth ?? 1)));
      const page = await collections("folder", q.parentId, limit + 1, q.offset ?? 0);
      const top = page.collections.slice(0, limit);
      let budget = 300;
      const expand = async (nodes: PhotoCollection[], level: number): Promise<void> => {
        if (level >= depth) return;
        for (const n of nodes) {
          if (n.kind !== "folder" || budget <= 0) continue;
          const kids = await collections("folder", n.id, 100, 0);
          budget -= kids.collections.length;
          n.children = kids.collections;
          await expand(n.children, level + 1);
        }
      };
      await expand(top, 1);
      return { access: (page.access === "limited" ? "limited" : "authorized"), collections: top, hasMore: page.collections.length > limit };
    },
    async listMemories(q: ListMemoriesQuery): Promise<ListMemoriesResult> {
      const limit = clampLimit(q.limit, 25);
      const offset = q.offset ?? 0;
      const d = await tryDb();
      if (d && d.available().schema.hasMemories) {
        const rows = d.memories({ limit: limit + 1, offset });
        return { memories: rows.slice(0, limit), hasMore: rows.length > limit, source: "library_database" };
      }
      const page = await collections("memory", undefined, limit + 1, offset);
      return {
        memories: page.collections.slice(0, limit).map((c) => ({
          id: c.id, title: c.title, ...(c.subtitle ? { subtitle: c.subtitle } : {}), ...(c.startDate ? { startDate: c.startDate } : {}),
          ...(c.endDate ? { endDate: c.endDate } : {}), ...(c.assetCount !== undefined ? { assetCount: c.assetCount } : {}),
        })),
        hasMore: page.collections.length > limit,
        source: "photokit",
      };
    },
    async findDuplicates(q: FindDuplicatesQuery): Promise<FindDuplicatesResult> {
      const d = await needDb("Finding duplicates");
      const limit = Math.min(50, Math.max(1, Math.trunc(q.limit ?? 20)));
      const rows = d.duplicates({ limit: limit + 1, offset: q.offset ?? 0 });
      const groups = rows.slice(0, limit).map((g) => ({ ...g }));
      if (q.details !== false) {
        const ids = [...new Set(groups.flatMap((g) => g.assets))].slice(0, 200);
        if (ids.length > 0) {
          try {
            const res = await call<SearchResult>("photos.search", { ids, includeHidden: true, limit: 200, sort: "date_desc" }, 60_000);
            const byId = new Map(res.assets.map((a) => [a.id, a] as const));
            for (const g of groups) (g as { details?: PhotoAsset[] }).details = g.assets.map((id) => byId.get(id)).filter((a): a is PhotoAsset => a !== undefined);
          } catch { /* details are optional */ }
        }
      }
      return { groups, hasMore: rows.length > limit };
    },
    async libraryStats(): Promise<LibraryStatsResult> {
      const notes: string[] = [];
      let access: LibraryStatsResult["access"];
      try { access = (await backend.authStatus()).status; } catch { /* reported by the other fields */ }
      const d = await tryDb();
      const out: LibraryStatsResult = { ...(access ? { access } : {}), library: { ok: false, reason: dbReason || undefined }, ocrCache: { enabled: config.ocrCache !== false } };
      if (d) {
        const a = d.available();
        out.library = { ok: true, path: a.path };
        out.schema = { ...a.schema };
        try { out.library.databaseBytes = statSync(a.path).size; } catch { /* size is optional */ }
        try { out.stats = { ...d.stats() }; } catch (e) { notes.push(`Statistics failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`); }
      } else notes.push(`The library database is not available (${dbReason}); ${DB_FIX}`);
      const c = getCache();
      if (c && out.ocrCache) out.ocrCache.entries = c.count();
      if (notes.length) out.notes = notes;
      return out;
    },
    async createAlbum(title: string, folderId?: string): Promise<CreateAlbumResult> {
      const t = title.trim();
      if (t.length === 0 || t.length > 255) throw new InvalidInputError("title must be 1 to 255 characters");
      return call<CreateAlbumResult>("photos.createAlbum", { title: t, ...(folderId ? { folderId } : {}) }, 60_000);
    },
    async addToAlbum(albumId: string, ids: string[]): Promise<AddToAlbumResult> {
      if (!albumId) throw new InvalidInputError("albumId is required");
      return call<AddToAlbumResult>("photos.addToAlbum", { albumId, ids: uniqueIds(ids, 500) }, 120_000);
    },
    async removeFromAlbum(albumId: string, ids: string[]): Promise<RemoveFromAlbumResult> {
      if (!albumId) throw new InvalidInputError("albumId is required");
      return call<RemoveFromAlbumResult>("photos.removeFromAlbum", { albumId, ids: uniqueIds(ids, 500) }, 120_000);
    },
    async setFavorite(ids: string[], favorite: boolean): Promise<SetFavoriteResult> {
      return call<SetFavoriteResult>("photos.setFavorite", { ids: uniqueIds(ids, 500), favorite: favorite === true }, 120_000);
    },
    async importFile(path: string, albumId?: string): Promise<ImportResult> {
      const real = expectAbsoluteFile(path);
      return call<ImportResult>("photos.importFile", { path: real, ...(albumId ? { albumId } : {}), deleteSource: false }, 300_000);
    },
    async trash(r: TrashRequest): Promise<TrashResult> {
      if (config.allowDelete !== true) throw new InvalidInputError("Moving photos to Recently Deleted is disabled. Set apps.photos.allowDelete to true to enable it.");
      if (r.confirm !== true) throw new InvalidInputError("trash needs confirm=true: it moves the photos to Recently Deleted (recoverable for 30 days).");
      return call<TrashResult>("photos.trash", { ids: uniqueIds(r.ids, 100) }, 120_000);
    },
  };
  return backend;
}
