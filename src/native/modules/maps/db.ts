// Read-only reader for the Apple Maps sync store (Core Data + CloudKit mirror).
//
// Location: ~/Library/Containers/com.apple.Maps/Data/Maps/MapsSync_0.0.1 (SQLite, WAL). The sibling
// MapsSync_0.0.1_deviceLocalCache.db is a device-local cache with the same tables, not the user's data: never used.
// Tables used (names verified against a real macOS 26 store):
//   ZFAVORITEITEM   favorites and shortcuts (ZCUSTOMNAME, ZMAPITEMNAME, ZMAPITEMADDRESS, ZLATITUDE/ZLONGITUDE...)
//   ZCOLLECTION     guides (ZTITLE, ZCOLLECTIONDESCRIPTION, ZPLACESCOUNT...)
//   ZCOLLECTIONITEM places inside a guide, linked by the Core Data join table Z_<n>PLACES (n depends on entity numbering)
//   ZHISTORYITEM    recent searches / places / directions; sub-entities share the table, Z_ENT tells which (Z_PRIMARYKEY)
// All dates are Core Data seconds since 2001-01-01. Coordinates are plain REAL columns.
// NOT decoded: the ZMAPITEMSTORAGE protobuf blobs (full place details). Recent place items whose name only lives in
// that blob are returned without a name and flagged `detailsOpaque`; nothing is guessed.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { appleSecondsToIso } from "../../lib/dates.js";
import { InvalidInputError, NotFoundError } from "../../lib/errors.js";
import { openReadOnly, query, type DatabaseSync } from "../../lib/sqlite.js";

export const DEFAULT_DB = join(homedir(), "Library", "Containers", "com.apple.Maps", "Data", "Maps", "MapsSync_0.0.1");

export class MapsUnsupportedError extends Error {
  constructor(reason: string) {
    super(`Maps data is not readable on this macOS version: ${reason}`);
    this.name = "MapsUnsupportedError";
  }
}

export function resolveDbPath(appConfig: Record<string, unknown>): string {
  return (typeof appConfig.dbPath === "string" && appConfig.dbPath) || process.env.APPLE_MCP_MAPS_DB || DEFAULT_DB;
}

export interface Page<T> {
  items: T[];
  total: number;
  offset: number;
  hasMore: boolean;
}

export interface FavoritePlace {
  id: string;
  name: string | null;
  customName: string | null;
  address: string | null;
  category: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Raw ZTYPE code (1 = regular favorite on current macOS; other values are shortcuts such as home/work). Meaning not documented by Apple. */
  type: number | null;
  hidden: boolean;
  createdAt: string | null;
  modifiedAt: string | null;
}

export interface Guide {
  id: string;
  title: string | null;
  description: string | null;
  placesCount: number;
  createdAt: string | null;
  modifiedAt: string | null;
}

export interface GuidePlace {
  id: string;
  name: string | null;
  customName: string | null;
  address: string | null;
  category: string | null;
  note: string | null;
  latitude: number | null;
  longitude: number | null;
  position: number | null;
  createdAt: string | null;
}

export interface RecentItem {
  id: string;
  kind: string;
  query: string | null;
  name: string | null;
  latitude: number | null;
  longitude: number | null;
  createdAt: string | null;
  modifiedAt: string | null;
  /** True when the place details (name, address) only exist in the undecoded protobuf blob. */
  detailsOpaque: boolean;
}

export interface PlaceHit {
  source: "favorite" | "guide" | "recent";
  guideId?: string;
  guideTitle?: string | null;
  name: string | null;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  date: string | null;
}

type Row = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "bigint" ? Number(v) : null);

/** 16-byte identifier blob -> canonical UUID string; anything else -> hex (or the row key as a last resort). */
export function idFromBlob(v: unknown, fallback: string): string {
  if (v instanceof Uint8Array && v.length > 0) {
    const hex = Buffer.from(v).toString("hex").toUpperCase();
    return v.length === 16 ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : hex;
  }
  return fallback;
}

/** Lowercase + strip accents, for case/accent-insensitive matching. */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

function coord(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : n;
}

/** A (0,0) coordinate means "unset" in this store. */
function latLon(lat: unknown, lon: unknown): { latitude: number | null; longitude: number | null } {
  const la = coord(lat);
  const lo = coord(lon);
  if (la === null || lo === null || (la === 0 && lo === 0)) return { latitude: null, longitude: null };
  return { latitude: la, longitude: lo };
}

function columnsOf(db: DatabaseSync, table: string): Set<string> {
  return new Set(query<{ name: string }>(db, `SELECT name FROM pragma_table_info(?)`, [table]).map((r) => r.name));
}

const REQUIRED: Record<string, string[]> = {
  ZFAVORITEITEM: ["Z_PK", "ZCUSTOMNAME", "ZMAPITEMNAME", "ZMAPITEMADDRESS", "ZLATITUDE", "ZLONGITUDE", "ZCREATETIME", "ZHIDDEN", "ZIDENTIFIER"],
  ZCOLLECTION: ["Z_PK", "ZTITLE", "ZCOLLECTIONDESCRIPTION", "ZPLACESCOUNT", "ZIDENTIFIER"],
  ZCOLLECTIONITEM: ["Z_PK", "ZMAPITEMNAME", "ZMAPITEMADDRESS", "ZLATITUDE", "ZLONGITUDE", "ZPOSITIONINDEX"],
  ZHISTORYITEM: ["Z_PK", "Z_ENT", "ZQUERY", "ZCUSTOMNAME", "ZLOCATIONDISPLAY", "ZMODIFICATIONTIME", "ZCREATETIME"],
};

export class MapsStore {
  private joinTable: { table: string; collectionCol: string; placeCol: string } | null | undefined;
  private entityNames: Map<number, string> | undefined;

  constructor(private readonly db: DatabaseSync) {
    for (const [table, cols] of Object.entries(REQUIRED)) {
      const have = columnsOf(db, table);
      if (have.size === 0) throw new MapsUnsupportedError(`table ${table} is missing (schema changed)`);
      const missing = cols.filter((c) => !have.has(c));
      if (missing.length) throw new MapsUnsupportedError(`table ${table} lacks column(s) ${missing.join(", ")} (schema changed)`);
    }
  }

  static open(path: string): MapsStore {
    if (!existsSync(path)) throw new MapsUnsupportedError(`no Maps sync database at ${path} (Maps never used or iCloud sync off)`);
    const db = openReadOnly(path, "Maps");
    try {
      return new MapsStore(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  private count(sql: string, params: (string | number)[] = []): number {
    return Number(query<{ n: number }>(this.db, sql, params, { safeIntegers: true })[0]?.n ?? 0);
  }

  counts(): { favorites: number; guides: number; recents: number } {
    return {
      favorites: this.count("SELECT count(*) AS n FROM ZFAVORITEITEM WHERE COALESCE(ZHIDDEN,0) = 0"),
      guides: this.count("SELECT count(*) AS n FROM ZCOLLECTION"),
      recents: this.count("SELECT count(*) AS n FROM ZHISTORYITEM"),
    };
  }

  private favoriteFrom(r: Row): FavoritePlace {
    const pk = String(r.Z_PK);
    return {
      id: idFromBlob(r.ZIDENTIFIER, pk),
      name: str(r.ZMAPITEMNAME),
      customName: str(r.ZCUSTOMNAME),
      address: str(r.ZMAPITEMADDRESS),
      category: str(r.ZMAPITEMCATEGORY),
      ...latLon(r.ZLATITUDE, r.ZLONGITUDE),
      type: num(r.ZTYPE),
      hidden: num(r.ZHIDDEN) === 1,
      createdAt: appleSecondsToIso(num(r.ZCREATETIME)),
      modifiedAt: appleSecondsToIso(num(r.ZMODIFICATIONTIME)),
    };
  }

  private favoriteRows(includeHidden: boolean): Row[] {
    const where = includeHidden ? "" : "WHERE COALESCE(ZHIDDEN,0) = 0";
    return query(
      this.db,
      `SELECT Z_PK, ZIDENTIFIER, ZMAPITEMNAME, ZCUSTOMNAME, ZMAPITEMADDRESS, ZMAPITEMCATEGORY, ZLATITUDE, ZLONGITUDE, ZTYPE, ZHIDDEN, ZCREATETIME, ZMODIFICATIONTIME
       FROM ZFAVORITEITEM ${where} ORDER BY COALESCE(ZPOSITIONINDEX,0) ASC, ZCREATETIME DESC, Z_PK ASC`,
      [],
      { safeIntegers: true },
    );
  }

  listFavorites(opts: { limit: number; offset: number; includeHidden?: boolean }): Page<FavoritePlace> {
    const all = this.favoriteRows(opts.includeHidden === true);
    const items = all.slice(opts.offset, opts.offset + opts.limit).map((r) => this.favoriteFrom(r));
    return { items, total: all.length, offset: opts.offset, hasMore: opts.offset + items.length < all.length };
  }

  private guideFrom(r: Row): Guide {
    return {
      id: idFromBlob(r.ZIDENTIFIER, String(r.Z_PK)),
      title: str(r.ZTITLE),
      description: str(r.ZCOLLECTIONDESCRIPTION),
      placesCount: num(r.ZPLACESCOUNT) ?? 0,
      createdAt: appleSecondsToIso(num(r.ZCREATETIME)),
      modifiedAt: appleSecondsToIso(num(r.ZMODIFICATIONTIME)),
    };
  }

  private guideRows(): Row[] {
    return query(
      this.db,
      `SELECT Z_PK, ZIDENTIFIER, ZTITLE, ZCOLLECTIONDESCRIPTION, ZPLACESCOUNT, ZCREATETIME, ZMODIFICATIONTIME
       FROM ZCOLLECTION ORDER BY COALESCE(ZPOSITIONINDEX,0) ASC, ZCREATETIME DESC, Z_PK ASC`,
      [],
      { safeIntegers: true },
    );
  }

  listGuides(opts: { limit: number; offset: number }): Page<Guide> {
    const all = this.guideRows();
    const items = all.slice(opts.offset, opts.offset + opts.limit).map((r) => this.guideFrom(r));
    return { items, total: all.length, offset: opts.offset, hasMore: opts.offset + items.length < all.length };
  }

  /** The Core Data many-to-many table between collections and their places: Z_<n>PLACES(Z_<a>COLLECTIONS, Z_<b>PLACES). */
  private findJoin(): { table: string; collectionCol: string; placeCol: string } {
    if (this.joinTable === undefined) {
      this.joinTable = null;
      const tables = query<{ name: string }>(this.db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'Z_[0-9]*PLACES'");
      for (const t of tables) {
        const cols = [...columnsOf(this.db, t.name)];
        const collectionCol = cols.find((c) => /^Z_\d+COLLECTIONS$/.test(c));
        const placeCol = cols.find((c) => /^Z_\d+PLACES$/.test(c));
        if (collectionCol && placeCol) {
          this.joinTable = { table: t.name, collectionCol, placeCol };
          break;
        }
      }
    }
    if (!this.joinTable) throw new MapsUnsupportedError("the guide-to-places join table was not found (schema changed)");
    return this.joinTable;
  }

  private findGuideRow(idOrTitle: string): Row {
    const rows = this.guideRows();
    const wanted = idOrTitle.trim();
    const byId = rows.find((r) => idFromBlob(r.ZIDENTIFIER, String(r.Z_PK)).toLowerCase() === wanted.toLowerCase());
    if (byId) return byId;
    const f = fold(wanted);
    const byTitle = rows.filter((r) => typeof r.ZTITLE === "string" && fold(r.ZTITLE) === f);
    if (byTitle.length === 1) return byTitle[0]!;
    if (byTitle.length > 1) throw new InvalidInputError(`Several guides are titled "${idOrTitle}"; use the guide id from maps_list_guides.`);
    throw new NotFoundError(`No guide with id or exact title "${idOrTitle}". Use maps_list_guides.`);
  }

  private guidePlaceRows(guidePk: unknown): Row[] {
    const j = this.findJoin();
    return query(
      this.db,
      `SELECT i.Z_PK, i.ZIDENTIFIER, i.ZMAPITEMNAME, i.ZCUSTOMNAME, i.ZMAPITEMADDRESS, i.ZMAPITEMCATEGORY, i.ZPLACEITEMNOTE, i.ZLATITUDE, i.ZLONGITUDE, i.ZPOSITIONINDEX, i.ZCREATETIME
       FROM ${j.table} j JOIN ZCOLLECTIONITEM i ON i.Z_PK = j.${j.placeCol}
       WHERE j.${j.collectionCol} = ? ORDER BY COALESCE(i.ZPOSITIONINDEX,0) ASC, i.Z_PK ASC`,
      [guidePk as number],
      { safeIntegers: true },
    );
  }

  private guidePlaceFrom(r: Row): GuidePlace {
    return {
      id: idFromBlob(r.ZIDENTIFIER, String(r.Z_PK)),
      name: str(r.ZMAPITEMNAME),
      customName: str(r.ZCUSTOMNAME),
      address: str(r.ZMAPITEMADDRESS),
      category: str(r.ZMAPITEMCATEGORY),
      note: str(r.ZPLACEITEMNOTE),
      ...latLon(r.ZLATITUDE, r.ZLONGITUDE),
      position: num(r.ZPOSITIONINDEX),
      createdAt: appleSecondsToIso(num(r.ZCREATETIME)),
    };
  }

  getGuide(idOrTitle: string, opts: { limit: number; offset: number }): { guide: Guide; places: Page<GuidePlace> } {
    const row = this.findGuideRow(idOrTitle);
    const all = this.guidePlaceRows(row.Z_PK);
    const items = all.slice(opts.offset, opts.offset + opts.limit).map((r) => this.guidePlaceFrom(r));
    return { guide: this.guideFrom(row), places: { items, total: all.length, offset: opts.offset, hasMore: opts.offset + items.length < all.length } };
  }

  private entities(): Map<number, string> {
    if (!this.entityNames) {
      this.entityNames = new Map();
      try {
        for (const r of query<{ Z_ENT: number; Z_NAME: string }>(this.db, "SELECT Z_ENT, Z_NAME FROM Z_PRIMARYKEY")) this.entityNames.set(Number(r.Z_ENT), String(r.Z_NAME));
      } catch {
        // Z_PRIMARYKEY missing: kinds fall back to "unknown".
      }
    }
    return this.entityNames;
  }

  private recentKind(ent: number | null): string {
    const name = ent === null ? undefined : this.entities().get(ent);
    if (!name) return "unknown";
    const m = /^History(.*?)(Item)?$/.exec(name);
    const kind = (m?.[1] ?? name).replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    return kind || "unknown";
  }

  private recentRows(): Row[] {
    const have = columnsOf(this.db, "ZHISTORYITEM");
    const lat = have.has("ZLATITUDE") ? "ZLATITUDE" : "NULL";
    const lon = have.has("ZLONGITUDE") ? "ZLONGITUDE" : "NULL";
    const storage = have.has("ZMAPITEMSTORAGE") ? "(ZMAPITEMSTORAGE IS NOT NULL AND length(ZMAPITEMSTORAGE) > 0)" : "0";
    return query(
      this.db,
      `SELECT Z_PK, Z_ENT, ZIDENTIFIER, ZQUERY, ZCUSTOMNAME, ZLOCATIONDISPLAY, ${lat} AS LAT, ${lon} AS LON, ZCREATETIME, ZMODIFICATIONTIME, ${storage} AS HAS_STORAGE
       FROM ZHISTORYITEM ORDER BY COALESCE(ZMODIFICATIONTIME, ZCREATETIME, 0) DESC, Z_PK DESC`,
      [],
      { safeIntegers: true },
    );
  }

  private recentFrom(r: Row): RecentItem {
    const name = str(r.ZCUSTOMNAME) ?? str(r.ZLOCATIONDISPLAY);
    const kind = this.recentKind(num(r.Z_ENT));
    return {
      id: idFromBlob(r.ZIDENTIFIER, String(r.Z_PK)),
      kind,
      query: str(r.ZQUERY),
      name,
      ...latLon(r.LAT, r.LON),
      createdAt: appleSecondsToIso(num(r.ZCREATETIME)),
      modifiedAt: appleSecondsToIso(num(r.ZMODIFICATIONTIME)),
      detailsOpaque: name === null && str(r.ZQUERY) === null && num(r.HAS_STORAGE) === 1,
    };
  }

  listRecents(opts: { limit: number; offset: number; kind?: string }): Page<RecentItem> {
    let all = this.recentRows().map((r) => this.recentFrom(r));
    if (opts.kind) all = all.filter((r) => r.kind === opts.kind);
    const items = all.slice(opts.offset, opts.offset + opts.limit);
    return { items, total: all.length, offset: opts.offset, hasMore: opts.offset + items.length < all.length };
  }

  /** Case/accent-insensitive search; every word must appear in the haystack of one entry. Returns at most `scanCap` candidates scanned per source. */
  searchPlaces(opts: { query: string; sources: Array<"favorite" | "guide" | "recent">; limit: number; offset: number }): Page<PlaceHit> & { scanCapped: boolean } {
    const words = fold(opts.query).split(/\s+/).filter(Boolean);
    if (words.length === 0) throw new InvalidInputError("query must contain at least one word");
    const matches = (...parts: Array<string | null>): boolean => {
      const hay = fold(parts.filter((p): p is string => !!p).join(" \n "));
      return words.every((w) => hay.includes(w));
    };
    const SCAN_CAP = 5000;
    let scanCapped = false;
    const hits: PlaceHit[] = [];
    if (opts.sources.includes("favorite")) {
      for (const f of this.favoriteRows(false).map((r) => this.favoriteFrom(r))) {
        if (matches(f.name, f.customName, f.address, f.category)) hits.push({ source: "favorite", name: f.customName ?? f.name, address: f.address, latitude: f.latitude, longitude: f.longitude, date: f.createdAt });
      }
    }
    if (opts.sources.includes("guide")) {
      const guides = this.guideRows();
      let scanned = 0;
      outer: for (const g of guides) {
        const guide = this.guideFrom(g);
        for (const p of this.guidePlaceRows(g.Z_PK).map((r) => this.guidePlaceFrom(r))) {
          if (++scanned > SCAN_CAP) {
            scanCapped = true;
            break outer;
          }
          if (matches(p.name, p.customName, p.address, p.category, p.note)) hits.push({ source: "guide", guideId: guide.id, guideTitle: guide.title, name: p.customName ?? p.name, address: p.address, latitude: p.latitude, longitude: p.longitude, date: p.createdAt });
        }
      }
    }
    if (opts.sources.includes("recent")) {
      const rows = this.recentRows();
      if (rows.length > SCAN_CAP) scanCapped = true;
      for (const r of rows.slice(0, SCAN_CAP).map((x) => this.recentFrom(x))) {
        if (matches(r.query, r.name)) hits.push({ source: "recent", name: r.name ?? r.query, address: null, latitude: r.latitude, longitude: r.longitude, date: r.modifiedAt ?? r.createdAt });
      }
    }
    const items = hits.slice(opts.offset, opts.offset + opts.limit);
    return { items, total: hits.length, offset: opts.offset, hasMore: opts.offset + items.length < hits.length, scanCapped };
  }
}
