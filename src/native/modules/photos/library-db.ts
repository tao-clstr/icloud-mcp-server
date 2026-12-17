// Read-only complement to PhotoKit: what Photos.sqlite and its search index (search/psi.sqlite) know and PhotoKit does not expose
// (named people, keywords, captions, place names, scenes, memories, duplicates, a fast geographic filter, OCR tokens).
// Never writes, never copies the database. See DESIGN.md "SQLite complement" for what is read and why.
import { closeSync, existsSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../lib/errors.js";
import { isoToAppleSeconds, appleSecondsToIso } from "../../lib/dates.js";
import { openReadOnly, query, type DatabaseSync } from "../../lib/sqlite.js";
import { boundingBox, decodeReverseLocation, haversineKm } from "./library-db-geo.js";
import { discoverPhotosSchema, discoverPsiSchema, type PhotosSchemaInfo } from "./library-db-schema.js";

type Sql = string | number | bigint | null;

export interface PhotosLibraryDb {
  available(): { ok: boolean; path: string; reason?: string; schema: { hasPeople: boolean; hasKeywords: boolean; hasCaptions: boolean; hasPlaces: boolean; hasMemories: boolean; hasSearchIndex: boolean; hasDuplicates: boolean } };
  stats(): { assets: number; photos: number; videos: number; favorites: number; hidden: number; trashed: number; people: number; albums: number; memories: number; earliest?: string; latest?: string };
  people(opts: { name?: string; limit: number; offset: number; minAssets?: number }): { id: string; name: string; assetCount: number; faceCount?: number; kind?: string }[];
  assetsOfPeople(opts: { names?: string[]; personIds?: string[]; match: "all" | "any"; from?: string; to?: string; limit: number; includeHidden?: boolean }): string[];
  searchText(opts: { query: string; fields: ("keyword" | "caption" | "title" | "filename" | "place" | "scene" | "ocr")[]; from?: string; to?: string; limit: number; includeHidden?: boolean }): { id: string; matched: string[] }[];
  assetsNearPlaceName(opts: { name: string; limit: number; includeHidden?: boolean }): string[];
  assetsInRadius(opts: { latitude: number; longitude: number; radiusKm: number; from?: string; to?: string; limit: number; includeHidden?: boolean }): string[];
  assetMeta(id: string): { people: string[]; keywords: string[]; caption?: string; title?: string; placeNames?: string[]; sceneLabels?: string[]; ocrText?: string };
  memories(opts: { limit: number; offset: number }): { id: string; title: string; subtitle?: string; startDate?: string; endDate?: string; assetCount: number }[];
  assetsOfMemory(id: string, limit: number, includeHidden?: boolean): string[];
  duplicates(opts: { limit: number; offset: number }): { reason: "photos_duplicate_flag" | "same_file_signature"; assets: string[] }[];
}

/** The interface plus `close()` (the connection is opened lazily and kept; the caller closes it on shutdown). */
export interface PhotosLibraryDbHandle extends PhotosLibraryDb {
  close(): void;
}

export const DEFAULT_PHOTOS_DB_PATH = join(homedir(), "Pictures", "Photos Library.photoslibrary", "database", "Photos.sqlite");

// ---- identifiers -----------------------------------------------------------------------------------------------------

const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

/** `ZASSET.ZUUID` -> PhotoKit localIdentifier (`UUID/L0/001`). */
export function toLocalIdentifier(uuid: string): string {
  return `${uuid}/L0/001`;
}

/** PhotoKit localIdentifier (or a bare UUID) -> `ZASSET.ZUUID` (upper case, as stored). */
export function toUuid(id: string): string {
  const head = String(id).split("/")[0] ?? "";
  if (!UUID_RE.test(head)) throw new InvalidInputError(`Not a Photos asset id: expected "UUID/L0/001", got a value of ${String(id).length} characters.`);
  return head.toUpperCase();
}

// ---- psi.sqlite uuid halves (two little-endian int64) ----------------------------------------------------------------

export function uuidToPsiHalves(uuid: string): [bigint, bigint] {
  const bytes = Buffer.from(uuid.replace(/-/g, ""), "hex");
  return [bytes.readBigInt64LE(0), bytes.readBigInt64LE(8)];
}
export function psiHalvesToUuid(u0: bigint, u1: bigint): string {
  const b = Buffer.alloc(16);
  b.writeBigInt64LE(BigInt.asIntN(64, u0), 0);
  b.writeBigInt64LE(BigInt.asIntN(64, u1), 8);
  const h = b.toString("hex").toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// psi.sqlite `groups.category` values (verified against Photos.sqlite on a real library, see DESIGN.md).
const PSI_CATEGORY_SCENE = 1500;
const PSI_CATEGORY_OCR = 1203;
const PSI_PLACE_MIN = 1;
const PSI_PLACE_MAX = 14;
const PSI_CANDIDATE_CAP = 20000;

// ---- small helpers ---------------------------------------------------------------------------------------------------

const LIMIT_MAX = 5000;
function checkLimit(limit: number, what = "limit"): number {
  if (!Number.isInteger(limit) || limit < 1) throw new InvalidInputError(`${what} must be a positive integer.`);
  return Math.min(limit, LIMIT_MAX);
}
function checkOffset(offset: number): number {
  if (!Number.isInteger(offset) || offset < 0) throw new InvalidInputError("offset must be an integer >= 0.");
  return offset;
}
function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}
function normalizeQuery(q: string): string {
  const n = String(q ?? "").normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
  if (n === "") throw new InvalidInputError("query must not be empty.");
  return n.slice(0, 100);
}
function unavailable(feature: string): InvalidInputError {
  return new InvalidInputError(`${feature} is not available in this Photos library version`);
}

interface DateRange { lo?: number; hi?: number; hiExclusive: boolean }
function parseRange(from?: string, to?: string): DateRange {
  const r: DateRange = { hiExclusive: false };
  try {
    if (from) r.lo = isoToAppleSeconds(from);
    if (to) {
      // A bare date means "through the end of that day".
      if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        r.hi = isoToAppleSeconds(to) + 86400;
        r.hiExclusive = true;
      } else r.hi = isoToAppleSeconds(to);
    }
  } catch (err) {
    throw new InvalidInputError(err instanceof Error ? err.message : "Invalid date.");
  }
  return r;
}
function rangeSql(range: DateRange, params: Sql[], alias = "a"): string {
  let sql = "";
  if (range.lo !== undefined) { sql += ` AND ${alias}.ZDATECREATED >= ?`; params.push(range.lo); }
  if (range.hi !== undefined) { sql += ` AND ${alias}.ZDATECREATED ${range.hiExclusive ? "<" : "<="} ?`; params.push(range.hi); }
  return sql;
}
const visibleSql = (includeHidden: boolean | undefined, alias = "a"): string => `${alias}.ZTRASHEDSTATE = 0${includeHidden ? "" : ` AND ${alias}.ZHIDDEN = 0`}`;
const iso = (v: unknown): string | undefined => (typeof v === "number" ? appleSecondsToIso(v) ?? undefined : undefined);
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : 0);
const PERSON_NAME = "COALESCE(NULLIF(p.ZFULLNAME, ''), NULLIF(p.ZDISPLAYNAME, ''))";

interface Ctx {
  db: DatabaseSync;
  schema: PhotosSchemaInfo;
  psi?: DatabaseSync;
  psiReason?: string;
}

class LibraryDb implements PhotosLibraryDbHandle {
  private ctxCache?: Ctx;
  private readonly path: string;
  private readonly psiPath: string;

  constructor(opts: { dbPath?: string; psiPath?: string }) {
    this.path = opts.dbPath ?? DEFAULT_PHOTOS_DB_PATH;
    this.psiPath = opts.psiPath ?? join(dirname(this.path), "search", "psi.sqlite");
  }

  close(): void {
    const c = this.ctxCache;
    this.ctxCache = undefined;
    try { c?.db.close(); } catch { /* already closed */ }
    try { c?.psi?.close(); } catch { /* already closed */ }
  }

  /**
   * `openReadOnly` maps TCC / permission errors by message, but SQLite reports a denied open as the generic "unable to open
   * database file". When that happens on a file that exists, probe it with a plain read-only open to tell a permission problem
   * (Full Disk Access) from a corrupt file.
   */
  private open(path: string, label: string): DatabaseSync {
    try {
      return openReadOnly(path, label);
    } catch (err) {
      if (err instanceof PermissionNeededError) throw err;
      if (/unable to open|not permitted|denied/i.test(err instanceof Error ? err.message : "")) {
        try {
          closeSync(openSync(path, "r"));
        } catch (probe) {
          const code = (probe as { code?: string }).code;
          if (code === "EACCES" || code === "EPERM") {
            const fix = "Grant Full Disk Access to the terminal or app running this server: System Settings > Privacy & Security > Full Disk Access.";
            throw new PermissionNeededError("Full Disk Access", fix, `Cannot read the ${label} database (${code}). ${fix}`);
          }
        }
      }
      throw err;
    }
  }

  /** Opens lazily. A failure is not cached, so granting Full Disk Access later works without a restart. */
  private ctx(): Ctx {
    if (this.ctxCache) return this.ctxCache;
    if (!existsSync(this.path)) throw new InvalidInputError(`Photos library database not found at ${this.path}.`);
    const db = this.open(this.path, "Photos library");
    let schema: PhotosSchemaInfo;
    try {
      schema = discoverPhotosSchema(db);
    } catch (err) {
      db.close();
      throw err;
    }
    if (!schema.assets) {
      db.close();
      throw new InvalidInputError("This Photos library has an unrecognised schema (ZASSET lacks expected columns).");
    }
    let psi: DatabaseSync | undefined;
    let psiReason: string | undefined;
    if (!existsSync(this.psiPath)) psiReason = "Photos search index (psi.sqlite) not found.";
    else {
      try {
        const p = this.open(this.psiPath, "Photos search index");
        if (discoverPsiSchema(p).ok) psi = p;
        else { psiReason = "Photos search index has an unrecognised schema."; p.close(); }
      } catch (err) {
        psiReason = err instanceof Error ? err.message : String(err);
      }
    }
    this.ctxCache = { db, schema, psi, psiReason };
    return this.ctxCache;
  }

  private rows<T = Record<string, unknown>>(c: Ctx, sql: string, params: Sql[] = []): T[] {
    return query<T>(c.db, sql, params);
  }

  // ---- availability ----------------------------------------------------------------------------------------------------

  available(): ReturnType<PhotosLibraryDb["available"]> {
    const none = { hasPeople: false, hasKeywords: false, hasCaptions: false, hasPlaces: false, hasMemories: false, hasSearchIndex: false, hasDuplicates: false };
    let c: Ctx;
    try {
      c = this.ctx();
    } catch (err) {
      return { ok: false, path: this.path, reason: err instanceof Error ? err.message : String(err), schema: none };
    }
    const s = c.schema;
    const hasSearchIndex = c.psi !== undefined;
    return {
      ok: true,
      path: this.path,
      ...(hasSearchIndex ? {} : { reason: c.psiReason }),
      schema: {
        hasPeople: s.hasPeople,
        hasKeywords: s.hasKeywords,
        hasCaptions: s.hasCaptions || s.hasTitles,
        hasPlaces: hasSearchIndex && s.hasReverseLocation,
        hasMemories: s.hasMemories,
        hasSearchIndex,
        hasDuplicates: s.hasSignatureDuplicates || s.hasFlagDuplicates,
      },
    };
  }

  // ---- stats -----------------------------------------------------------------------------------------------------------

  stats(): ReturnType<PhotosLibraryDb["stats"]> {
    const c = this.ctx();
    const [t] = this.rows(c, `SELECT
        SUM(CASE WHEN ZTRASHEDSTATE = 0 AND ZHIDDEN = 0 THEN 1 ELSE 0 END) AS assets,
        SUM(CASE WHEN ZTRASHEDSTATE = 0 AND ZHIDDEN = 0 AND ZKIND = 0 THEN 1 ELSE 0 END) AS photos,
        SUM(CASE WHEN ZTRASHEDSTATE = 0 AND ZHIDDEN = 0 AND ZKIND = 1 THEN 1 ELSE 0 END) AS videos,
        SUM(CASE WHEN ZTRASHEDSTATE = 0 AND ZHIDDEN = 0 AND ZFAVORITE = 1 THEN 1 ELSE 0 END) AS favorites,
        SUM(CASE WHEN ZTRASHEDSTATE = 0 AND ZHIDDEN = 1 THEN 1 ELSE 0 END) AS hidden,
        SUM(CASE WHEN ZTRASHEDSTATE = 1 THEN 1 ELSE 0 END) AS trashed,
        MIN(CASE WHEN ZTRASHEDSTATE = 0 AND ZHIDDEN = 0 THEN ZDATECREATED END) AS earliest,
        MAX(CASE WHEN ZTRASHEDSTATE = 0 AND ZHIDDEN = 0 THEN ZDATECREATED END) AS latest
      FROM ZASSET`);
    let people = 0;
    if (c.schema.hasPeople) {
      people = num(this.rows(c, `SELECT COUNT(*) AS n FROM ZPERSON p WHERE p.ZMERGETARGETPERSON IS NULL AND ${PERSON_NAME} IS NOT NULL`)[0]?.n);
    }
    const albums = c.schema.hasAlbums ? num(this.rows(c, "SELECT COUNT(*) AS n FROM ZGENERICALBUM WHERE ZKIND = 2 AND ZTRASHEDSTATE = 0")[0]?.n) : 0;
    const memories = c.schema.hasMemories ? num(this.rows(c, "SELECT COUNT(*) AS n FROM ZMEMORY WHERE ZPENDINGSTATE = 0 AND ZREJECTED = 0")[0]?.n) : 0;
    const earliest = iso(t?.earliest);
    const latest = iso(t?.latest);
    return {
      assets: num(t?.assets), photos: num(t?.photos), videos: num(t?.videos), favorites: num(t?.favorites),
      hidden: num(t?.hidden), trashed: num(t?.trashed), people, albums, memories,
      ...(earliest ? { earliest } : {}), ...(latest ? { latest } : {}),
    };
  }

  // ---- people ----------------------------------------------------------------------------------------------------------

  people(opts: { name?: string; limit: number; offset: number; minAssets?: number }): ReturnType<PhotosLibraryDb["people"]> {
    const c = this.ctx();
    if (!c.schema.hasPeople) throw unavailable("People");
    const limit = checkLimit(opts.limit);
    const offset = checkOffset(opts.offset);
    const minAssets = Math.max(0, Math.floor(opts.minAssets ?? 0));
    const nameLike = opts.name && opts.name.trim() !== "" ? `%${likeEscape(opts.name.trim())}%` : "%";
    // Persons merged into another one are folded into their target; only named persons are listed.
    const rows = this.rows<{ uuid: string | null; pk: number; name: string; dt: number | null; assets: number; faces: number }>(c, `
      WITH named AS (
        SELECT p.Z_PK AS pk, p.ZPERSONUUID AS uuid, ${PERSON_NAME} AS name, p.ZDETECTIONTYPE AS dt
        FROM ZPERSON p WHERE p.ZMERGETARGETPERSON IS NULL
      ), sel AS (SELECT * FROM named WHERE name IS NOT NULL AND name LIKE ? ESCAPE '\\'),
      members AS (
        SELECT pk AS eid, pk AS pid FROM sel
        UNION ALL
        SELECT m.ZMERGETARGETPERSON, m.Z_PK FROM ZPERSON m WHERE m.ZMERGETARGETPERSON IN (SELECT pk FROM sel)
      ), agg AS (
        SELECT mb.eid AS eid, COUNT(DISTINCT f.ZASSETFORFACE) AS assets, COUNT(*) AS faces
        FROM members mb JOIN ZDETECTEDFACE f ON f.ZPERSONFORFACE = mb.pid JOIN ZASSET a ON a.Z_PK = f.ZASSETFORFACE
        WHERE a.ZTRASHEDSTATE = 0 AND a.ZHIDDEN = 0 AND f.ZISINTRASH = 0
        GROUP BY mb.eid
      )
      SELECT s.uuid, s.pk, s.name, s.dt, COALESCE(agg.assets, 0) AS assets, COALESCE(agg.faces, 0) AS faces
      FROM sel s LEFT JOIN agg ON agg.eid = s.pk
      WHERE COALESCE(agg.assets, 0) >= ?
      ORDER BY assets DESC, s.name COLLATE NOCASE ASC LIMIT ? OFFSET ?`, [nameLike, minAssets, limit, offset]);
    return rows.map((r) => ({
      id: r.uuid ?? String(r.pk),
      name: r.name,
      assetCount: num(r.assets),
      faceCount: num(r.faces),
      // Detection type 1 is a human face; other values (pets...) are not decoded by Photos in a documented way.
      kind: r.dt === 1 ? "person" : `detection_type_${r.dt ?? "unknown"}`,
    }));
  }

  /** Resolves names / ids to groups of person primary keys (one group per requested person). */
  private resolvePersonGroups(c: Ctx, opts: { names?: string[]; personIds?: string[] }): number[][] {
    const groups: number[][] = [];
    for (const raw of opts.names ?? []) {
      const name = String(raw).trim();
      if (name === "") continue;
      const base = `SELECT p.Z_PK AS pk FROM ZPERSON p WHERE p.ZMERGETARGETPERSON IS NULL AND `;
      let hit = this.rows<{ pk: number }>(c, `${base}LOWER(${PERSON_NAME}) = LOWER(?) LIMIT 50`, [name]);
      if (hit.length === 0) hit = this.rows<{ pk: number }>(c, `${base}${PERSON_NAME} LIKE ? ESCAPE '\\' LIMIT 50`, [`%${likeEscape(name)}%`]);
      groups.push(hit.map((h) => num(h.pk)));
    }
    for (const raw of opts.personIds ?? []) {
      const id = String(raw);
      let hit = this.rows<{ pk: number; target: number | null }>(c, "SELECT Z_PK AS pk, ZMERGETARGETPERSON AS target FROM ZPERSON WHERE ZPERSONUUID = ? LIMIT 1", [id]);
      if (hit.length === 0 && /^\d+$/.test(id)) hit = this.rows<{ pk: number; target: number | null }>(c, "SELECT Z_PK AS pk, ZMERGETARGETPERSON AS target FROM ZPERSON WHERE Z_PK = ? LIMIT 1", [Number(id)]);
      groups.push(hit.map((h) => num(h.target ?? h.pk)));
    }
    return groups;
  }

  assetsOfPeople(opts: { names?: string[]; personIds?: string[]; match: "all" | "any"; from?: string; to?: string; limit: number; includeHidden?: boolean }): string[] {
    const c = this.ctx();
    if (!c.schema.hasPeople) throw unavailable("People");
    const limit = checkLimit(opts.limit);
    if ((opts.names?.length ?? 0) + (opts.personIds?.length ?? 0) === 0) throw new InvalidInputError("Provide at least one name or personId.");
    const range = parseRange(opts.from, opts.to);
    const groups = this.resolvePersonGroups(c, opts);
    const live = groups.map((g, i) => ({ g, i })).filter((x) => x.g.length > 0);
    if (opts.match === "all" && live.length < groups.length) return []; // one of the requested people does not exist
    if (live.length === 0) return [];
    const spec = JSON.stringify(live.flatMap(({ g, i }) => g.map((pk) => [pk, i])));
    const need = opts.match === "all" ? live.length : 1;
    const params: Sql[] = [spec];
    const where = `${visibleSql(opts.includeHidden)} AND f.ZISINTRASH = 0${rangeSql(range, params)}`;
    const rows = this.rows<{ uuid: string }>(c, `
      WITH spec AS (SELECT json_extract(value, '$[0]') AS eid, json_extract(value, '$[1]') AS g FROM json_each(?)),
      members AS (
        SELECT eid AS pid, g FROM spec
        UNION ALL
        SELECT m.Z_PK, s.g FROM spec s JOIN ZPERSON m ON m.ZMERGETARGETPERSON = s.eid
      )
      SELECT a.ZUUID AS uuid FROM members mb
      JOIN ZDETECTEDFACE f ON f.ZPERSONFORFACE = mb.pid
      JOIN ZASSET a ON a.Z_PK = f.ZASSETFORFACE
      WHERE ${where}
      GROUP BY a.Z_PK HAVING COUNT(DISTINCT mb.g) >= ${need}
      ORDER BY a.ZDATECREATED DESC, a.Z_PK DESC LIMIT ?`, [...params, limit]);
    return rows.map((r) => toLocalIdentifier(r.uuid));
  }

  // ---- psi.sqlite candidates -------------------------------------------------------------------------------------------

  private psiUuids(c: Ctx, sql: string, params: Sql[]): string[] {
    if (!c.psi) throw unavailable("The Photos search index");
    const rows = query<{ u0: bigint; u1: bigint }>(c.psi, sql, params, { readBigInts: true });
    return rows.map((r) => psiHalvesToUuid(r.u0, r.u1));
  }

  /** Assets whose reverse-geocoded place strings (psi categories 1..14) contain `q` at the start or at a word start. */
  private placeCandidates(c: Ctx, q: string): string[] {
    const e = likeEscape(q);
    return this.psiUuids(c, `
      SELECT DISTINCT a.uuid_0 AS u0, a.uuid_1 AS u1 FROM groups g JOIN ga ON ga.groupid = g.rowid JOIN assets a ON a.rowid = ga.assetid
      WHERE g.category BETWEEN ${PSI_PLACE_MIN} AND ${PSI_PLACE_MAX} AND (g.normalized_string LIKE ? ESCAPE '\\' OR g.normalized_string LIKE ? ESCAPE '\\')
      LIMIT ${PSI_CANDIDATE_CAP + 1}`, [`${e}%`, `% ${e}%`]);
  }

  private sceneCandidates(c: Ctx, q: string): string[] {
    const e = likeEscape(q);
    return this.psiUuids(c, `
      SELECT DISTINCT a.uuid_0 AS u0, a.uuid_1 AS u1 FROM groups g JOIN ga ON ga.groupid = g.rowid JOIN assets a ON a.rowid = ga.assetid
      WHERE g.category = ${PSI_CATEGORY_SCENE} AND (g.normalized_string LIKE ? ESCAPE '\\' OR g.normalized_string LIKE ? ESCAPE '\\')
      LIMIT ${PSI_CANDIDATE_CAP + 1}`, [`${e}%`, `% ${e}%`]);
  }

  /** OCR tokens Photos already indexed: every query word must be the start of a recognised word on the same asset. */
  private ocrCandidates(c: Ctx, q: string): string[] {
    // Split on whitespace only: Photos indexes words with their punctuation attached ("e-mail" is one entry).
    const tokens = [...new Set(q.split(" ").filter((t) => t.length >= 2))].slice(0, 6);
    if (tokens.length === 0) throw new InvalidInputError("OCR search needs at least one word of 2+ characters.");
    const one = `SELECT ga.assetid FROM groups g JOIN ga ON ga.groupid = g.rowid WHERE g.category = ${PSI_CATEGORY_OCR} AND g.normalized_string >= ? AND g.normalized_string < ?`;
    const params: Sql[] = tokens.flatMap((t) => [t, `${t}\uffff`]);
    return this.psiUuids(c, `
      SELECT a.uuid_0 AS u0, a.uuid_1 AS u1 FROM assets a WHERE a.rowid IN (${tokens.map(() => one).join(" INTERSECT ")})
      LIMIT ${PSI_CANDIDATE_CAP + 1}`, params);
  }

  /** Keeps live (not trashed, not hidden unless asked) assets from a candidate list, newest first. */
  private liveOrdered(c: Ctx, uuids: string[], range: DateRange, includeHidden: boolean | undefined, limit: number): string[] {
    if (uuids.length === 0) return [];
    const params: Sql[] = [JSON.stringify(uuids.slice(0, PSI_CANDIDATE_CAP))];
    const rows = this.rows<{ uuid: string }>(c, `
      SELECT a.ZUUID AS uuid FROM ZASSET a
      WHERE a.ZUUID IN (SELECT value FROM json_each(?)) AND ${visibleSql(includeHidden)}${rangeSql(range, params)}
      ORDER BY a.ZDATECREATED DESC, a.Z_PK DESC LIMIT ?`, [...params, limit]);
    return rows.map((r) => toLocalIdentifier(r.uuid));
  }

  assetsNearPlaceName(opts: { name: string; limit: number; includeHidden?: boolean }): string[] {
    const c = this.ctx();
    if (!c.psi || !c.schema.hasReverseLocation) throw unavailable("Place names");
    const limit = checkLimit(opts.limit);
    const q = normalizeQuery(opts.name);
    return this.liveOrdered(c, this.placeCandidates(c, q), { hiExclusive: false }, opts.includeHidden, limit);
  }

  // ---- text search -----------------------------------------------------------------------------------------------------

  searchText(opts: { query: string; fields: ("keyword" | "caption" | "title" | "filename" | "place" | "scene" | "ocr")[]; from?: string; to?: string; limit: number; includeHidden?: boolean }): { id: string; matched: string[] }[] {
    const c = this.ctx();
    const s = c.schema;
    const fields = [...new Set(opts.fields)];
    if (fields.length === 0) throw new InvalidInputError("fields must list at least one of keyword, caption, title, filename, place, scene, ocr.");
    const limit = checkLimit(opts.limit);
    const range = parseRange(opts.from, opts.to);
    const raw = String(opts.query ?? "").trim();
    if (raw === "") throw new InvalidInputError("query must not be empty.");
    const like = `%${likeEscape(raw.slice(0, 200))}%`;
    const q = normalizeQuery(raw);

    const selectParts: string[] = [];
    const selectParams: Sql[] = [];
    let needsAddl = false;
    for (const f of fields) {
      switch (f) {
        case "keyword": {
          const kj = s.keywordJoin;
          if (!kj) throw unavailable("Keywords");
          needsAddl = true;
          selectParts.push(`COALESCE(x.Z_PK IN (SELECT j.${kj.attrCol} FROM ${kj.table} j WHERE j.${kj.keywordCol} IN (SELECT k.Z_PK FROM ZKEYWORD k WHERE k.ZTITLE LIKE ? ESCAPE '\\')), 0) AS f_keyword`);
          selectParams.push(like);
          break;
        }
        case "caption":
          if (!s.hasCaptions) throw unavailable("Captions");
          needsAddl = true;
          selectParts.push("COALESCE(d.ZLONGDESCRIPTION LIKE ? ESCAPE '\\', 0) AS f_caption");
          selectParams.push(like);
          break;
        case "title":
          if (!s.hasTitles) throw unavailable("Titles");
          needsAddl = true;
          selectParts.push("COALESCE(x.ZTITLE LIKE ? ESCAPE '\\', 0) AS f_title");
          selectParams.push(like);
          break;
        case "filename":
          needsAddl = needsAddl || s.hasOriginalFilename;
          selectParts.push(s.hasOriginalFilename ? "COALESCE(a.ZFILENAME LIKE ? ESCAPE '\\' OR x.ZORIGINALFILENAME LIKE ? ESCAPE '\\', 0) AS f_filename" : "COALESCE(a.ZFILENAME LIKE ? ESCAPE '\\', 0) AS f_filename");
          selectParams.push(like);
          if (s.hasOriginalFilename) selectParams.push(like);
          break;
        case "place":
          if (!c.psi || !s.hasReverseLocation) throw unavailable("Place names");
          selectParts.push("(a.ZUUID IN (SELECT value FROM json_each(?))) AS f_place");
          selectParams.push(JSON.stringify(this.placeCandidates(c, q)));
          break;
        case "scene":
          if (!c.psi) throw unavailable("Scene labels");
          selectParts.push("(a.ZUUID IN (SELECT value FROM json_each(?))) AS f_scene");
          selectParams.push(JSON.stringify(this.sceneCandidates(c, q)));
          break;
        case "ocr":
          if (!c.psi) throw unavailable("Indexed OCR text");
          selectParts.push("(a.ZUUID IN (SELECT value FROM json_each(?))) AS f_ocr");
          selectParams.push(JSON.stringify(this.ocrCandidates(c, q)));
          break;
        default:
          throw new InvalidInputError(`Unknown field "${String(f)}".`);
      }
    }
    const joins = needsAddl
      ? `LEFT JOIN ZADDITIONALASSETATTRIBUTES x ON x.Z_PK = a.ZADDITIONALATTRIBUTES${s.hasCaptions ? " LEFT JOIN ZASSETDESCRIPTION d ON d.Z_PK = x.ZASSETDESCRIPTION" : ""}`
      : "";
    const whereParams: Sql[] = [];
    const where = `${visibleSql(opts.includeHidden)}${rangeSql(range, whereParams)}`;
    const any = fields.map((f) => `f_${f}`).join(" OR ");
    const rows = this.rows<Record<string, unknown>>(c, `
      SELECT * FROM (
        SELECT a.ZUUID AS uuid, a.ZDATECREATED AS dt, a.Z_PK AS pk, ${selectParts.join(", ")}
        FROM ZASSET a ${joins} WHERE ${where}
      ) WHERE ${any} ORDER BY dt DESC, pk DESC LIMIT ?`, [...selectParams, ...whereParams, limit]);
    return rows.map((r) => ({ id: toLocalIdentifier(String(r.uuid)), matched: fields.filter((f) => num(r[`f_${f}`]) === 1) }));
  }

  // ---- geography -------------------------------------------------------------------------------------------------------

  assetsInRadius(opts: { latitude: number; longitude: number; radiusKm: number; from?: string; to?: string; limit: number; includeHidden?: boolean }): string[] {
    const c = this.ctx();
    if (!c.schema.hasGeo) throw unavailable("The geographic filter");
    const { latitude, longitude, radiusKm } = opts;
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) throw new InvalidInputError("latitude must be between -90 and 90.");
    if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) throw new InvalidInputError("longitude must be between -180 and 180.");
    if (!Number.isFinite(radiusKm) || radiusKm <= 0 || radiusKm > 20015) throw new InvalidInputError("radiusKm must be between 0 (exclusive) and 20015.");
    const limit = checkLimit(opts.limit);
    const range = parseRange(opts.from, opts.to);
    const box = boundingBox(latitude, longitude, radiusKm);
    const params: Sql[] = [box.latMin, box.latMax];
    const lonSql = box.lonRanges.map(([lo, hi]) => { params.push(lo, hi); return "(a.ZLONGITUDE BETWEEN ? AND ?)"; }).join(" OR ");
    // Photos stores -180 in both columns for "no location"; the latitude interval already excludes it.
    const rows = this.rows<{ uuid: string; lat: number; lon: number }>(c, `
      SELECT a.ZUUID AS uuid, a.ZLATITUDE AS lat, a.ZLONGITUDE AS lon FROM ZASSET a
      WHERE a.ZLATITUDE BETWEEN ? AND ? AND (${lonSql}) AND ${visibleSql(opts.includeHidden)}${rangeSql(range, params)}
      ORDER BY a.ZDATECREATED DESC, a.Z_PK DESC LIMIT ${PSI_CANDIDATE_CAP}`, params);
    const out: string[] = [];
    for (const r of rows) {
      if (haversineKm(latitude, longitude, r.lat, r.lon) <= radiusKm) {
        out.push(toLocalIdentifier(r.uuid));
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  // ---- one asset -------------------------------------------------------------------------------------------------------

  assetMeta(id: string): ReturnType<PhotosLibraryDb["assetMeta"]> {
    const c = this.ctx();
    const s = c.schema;
    const uuid = toUuid(id);
    const hasX = s.hasTitles || s.hasCaptions || s.hasReverseLocation || s.hasKeywords;
    const cols = ["a.Z_PK AS pk"];
    if (hasX) cols.push("x.Z_PK AS xpk");
    if (s.hasTitles) cols.push("x.ZTITLE AS title");
    if (s.hasReverseLocation) cols.push("x.ZREVERSELOCATIONDATA AS revloc");
    if (s.hasCaptions) cols.push("d.ZLONGDESCRIPTION AS caption");
    const joins = hasX ? `LEFT JOIN ZADDITIONALASSETATTRIBUTES x ON x.Z_PK = a.ZADDITIONALATTRIBUTES${s.hasCaptions ? " LEFT JOIN ZASSETDESCRIPTION d ON d.Z_PK = x.ZASSETDESCRIPTION" : ""}` : "";
    const head = this.rows<Record<string, unknown>>(c, `SELECT ${cols.join(", ")} FROM ZASSET a ${joins} WHERE a.ZUUID = ? LIMIT 1`, [uuid])[0];
    if (!head) throw new NotFoundError("Asset not found in the Photos library database.");
    const out: ReturnType<PhotosLibraryDb["assetMeta"]> = { people: [], keywords: [] };

    if (s.hasPeople) {
      const rows = this.rows<{ name: string | null }>(c, `
        SELECT DISTINCT ${PERSON_NAME.replace(/p\./g, "tp.")} AS name FROM ZDETECTEDFACE f
        JOIN ZPERSON p ON p.Z_PK = f.ZPERSONFORFACE JOIN ZPERSON tp ON tp.Z_PK = COALESCE(p.ZMERGETARGETPERSON, p.Z_PK)
        WHERE f.ZASSETFORFACE = ? AND f.ZISINTRASH = 0 ORDER BY name LIMIT 100`, [num(head.pk)]);
      out.people = rows.map((r) => r.name).filter((n): n is string => typeof n === "string" && n !== "");
    }
    if (s.keywordJoin && head.xpk !== undefined && head.xpk !== null) {
      const kj = s.keywordJoin;
      const rows = this.rows<{ title: string | null }>(c, `SELECT k.ZTITLE AS title FROM ${kj.table} j JOIN ZKEYWORD k ON k.Z_PK = j.${kj.keywordCol} WHERE j.${kj.attrCol} = ? ORDER BY k.ZTITLE LIMIT 200`, [num(head.xpk)]);
      out.keywords = rows.map((r) => r.title).filter((t): t is string => typeof t === "string" && t !== "");
    }
    if (typeof head.caption === "string" && head.caption !== "") out.caption = head.caption;
    if (typeof head.title === "string" && head.title !== "") out.title = head.title;
    if (head.revloc instanceof Uint8Array) {
      const names = decodeReverseLocation(head.revloc);
      if (names.length > 0) out.placeNames = names;
    }
    if (c.psi) {
      const [u0, u1] = uuidToPsiHalves(uuid);
      const psiRow = query<{ rid: bigint }>(c.psi, "SELECT rowid AS rid FROM assets WHERE uuid_0 = ? AND uuid_1 = ? LIMIT 1", [u0, u1], { readBigInts: true })[0];
      if (psiRow) {
        const labels = query<{ s: string }>(c.psi, `SELECT DISTINCT g.content_string AS s FROM ga JOIN groups g ON g.rowid = ga.groupid WHERE ga.assetid = ? AND g.category = ${PSI_CATEGORY_SCENE} LIMIT 50`, [psiRow.rid], { readBigInts: true });
        if (labels.length > 0) out.sceneLabels = labels.map((l) => l.s);
        // Photos keeps recognised text as indexed words (the full text blob is LZFSE-compressed and private): unordered, normalised.
        const words = query<{ s: string }>(c.psi, `SELECT g.content_string AS s FROM ga JOIN groups g ON g.rowid = ga.groupid WHERE ga.assetid = ? AND g.category = ${PSI_CATEGORY_OCR} ORDER BY g.rowid LIMIT 1500`, [psiRow.rid], { readBigInts: true });
        if (words.length > 0) out.ocrText = words.map((w) => w.s).join(" ").slice(0, 8000);
      }
    }
    return out;
  }

  // ---- memories --------------------------------------------------------------------------------------------------------

  private memoryUnion(c: Ctx, memoryFilterSql: string): string {
    return c.schema.memoryJoins.map((j) => `SELECT ${j.memoryCol} AS mp, ${j.assetCol} AS apk FROM ${j.table} WHERE ${j.memoryCol} ${memoryFilterSql}`).join(" UNION ALL ");
  }

  memories(opts: { limit: number; offset: number }): ReturnType<PhotosLibraryDb["memories"]> {
    const c = this.ctx();
    if (!c.schema.hasMemories) throw unavailable("Memories");
    const limit = checkLimit(opts.limit);
    const offset = checkOffset(opts.offset);
    const rows = this.rows<{ pk: number; uuid: string; title: string | null; subtitle: string | null; start: number | null; end: number | null }>(c, `
      SELECT m.Z_PK AS pk, m.ZUUID AS uuid, m.ZTITLE AS title, m.ZSUBTITLE AS subtitle, m.ZSTARTDATE AS start, m.ZENDDATE AS end
      FROM ZMEMORY m WHERE m.ZPENDINGSTATE = 0 AND m.ZREJECTED = 0
      ORDER BY m.ZSTARTDATE DESC, m.Z_PK DESC LIMIT ? OFFSET ?`, [limit, offset]);
    if (rows.length === 0) return [];
    const counts = this.rows<{ mp: number; n: number }>(c, `
      SELECT u.mp AS mp, COUNT(DISTINCT u.apk) AS n FROM (${this.memoryUnion(c, "IN (SELECT value FROM json_each(?))")}) u
      JOIN ZASSET a ON a.Z_PK = u.apk WHERE ${visibleSql(false)} GROUP BY u.mp`,
      c.schema.memoryJoins.map(() => JSON.stringify(rows.map((r) => num(r.pk)))));
    const byPk = new Map(counts.map((r) => [num(r.mp), num(r.n)]));
    return rows.map((r) => ({
      id: r.uuid,
      title: r.title ?? "",
      ...(r.subtitle ? { subtitle: r.subtitle } : {}),
      ...(iso(r.start) ? { startDate: iso(r.start) } : {}),
      ...(iso(r.end) ? { endDate: iso(r.end) } : {}),
      assetCount: byPk.get(num(r.pk)) ?? 0,
    }));
  }

  assetsOfMemory(id: string, limit: number, includeHidden?: boolean): string[] {
    const c = this.ctx();
    if (!c.schema.hasMemories) throw unavailable("Memories");
    const lim = checkLimit(limit);
    const m = this.rows<{ pk: number }>(c, "SELECT Z_PK AS pk FROM ZMEMORY WHERE ZUUID = ? LIMIT 1", [String(id)])[0];
    if (!m) return [];
    const rows = this.rows<{ uuid: string }>(c, `
      SELECT a.ZUUID AS uuid FROM ZASSET a WHERE a.Z_PK IN (SELECT apk FROM (${this.memoryUnion(c, "= ?")})) AND ${visibleSql(includeHidden)}
      ORDER BY a.ZDATECREATED DESC, a.Z_PK DESC LIMIT ?`, [...c.schema.memoryJoins.map(() => num(m.pk)), lim]);
    return rows.map((r) => toLocalIdentifier(r.uuid));
  }

  // ---- duplicates ------------------------------------------------------------------------------------------------------

  duplicates(opts: { limit: number; offset: number }): ReturnType<PhotosLibraryDb["duplicates"]> {
    const c = this.ctx();
    const s = c.schema;
    if (!s.hasSignatureDuplicates && !s.hasFlagDuplicates) throw unavailable("Duplicate detection");
    const limit = checkLimit(opts.limit);
    const offset = checkOffset(opts.offset);

    // 1. Groups Photos itself flagged (its "Duplicates" album): same group id on ZASSET.
    const flagged: { reason: "photos_duplicate_flag"; assets: string[] }[] = [];
    if (s.hasFlagDuplicates) {
      const rows = this.rows<{ gid: string; uuid: string }>(c, `
        SELECT * FROM (
          SELECT 'm' || a.ZDUPLICATEMETADATAMATCHINGALBUM AS gid, a.ZUUID AS uuid, a.ZDATECREATED AS dt FROM ZASSET a
          JOIN ZGENERICALBUM g ON g.Z_PK = a.ZDUPLICATEMETADATAMATCHINGALBUM WHERE ${visibleSql(false)} AND g.ZTRASHEDSTATE = 0
          UNION ALL
          SELECT 'p' || a.ZDUPLICATEPERCEPTUALMATCHINGALBUM, a.ZUUID, a.ZDATECREATED FROM ZASSET a
          JOIN ZGENERICALBUM g ON g.Z_PK = a.ZDUPLICATEPERCEPTUALMATCHINGALBUM WHERE ${visibleSql(false)} AND g.ZTRASHEDSTATE = 0
        ) ORDER BY dt DESC LIMIT 20000`);
      const groups = new Map<string, string[]>();
      for (const r of rows) {
        const list = groups.get(String(r.gid)) ?? [];
        list.push(toLocalIdentifier(r.uuid));
        groups.set(String(r.gid), list);
      }
      for (const list of groups.values()) if (list.length >= 2) flagged.push({ reason: "photos_duplicate_flag", assets: list });
    }

    // 2. Same original file signature (ZORIGINALSTABLEHASH, indexed), newest group first.
    const out: ReturnType<PhotosLibraryDb["duplicates"]> = flagged.slice(offset, offset + limit);
    const room = limit - out.length;
    if (room > 0 && s.hasSignatureDuplicates) {
      const sigOffset = Math.max(0, offset - flagged.length);
      const hashes = this.rows<{ h: string }>(c, `
        SELECT x.ZORIGINALSTABLEHASH AS h FROM ZADDITIONALASSETATTRIBUTES x JOIN ZASSET a ON a.Z_PK = x.ZASSET
        WHERE x.ZORIGINALSTABLEHASH IS NOT NULL AND ${visibleSql(false)}
        GROUP BY x.ZORIGINALSTABLEHASH HAVING COUNT(*) > 1 ORDER BY MAX(a.ZDATECREATED) DESC, x.ZORIGINALSTABLEHASH LIMIT ? OFFSET ?`, [room, sigOffset]);
      if (hashes.length > 0) {
        const members = this.rows<{ h: string; uuid: string }>(c, `
          SELECT x.ZORIGINALSTABLEHASH AS h, a.ZUUID AS uuid FROM ZADDITIONALASSETATTRIBUTES x JOIN ZASSET a ON a.Z_PK = x.ZASSET
          WHERE x.ZORIGINALSTABLEHASH IN (SELECT value FROM json_each(?)) AND ${visibleSql(false)} ORDER BY a.ZDATECREATED DESC, a.Z_PK DESC`, [JSON.stringify(hashes.map((h) => h.h))]);
        const byHash = new Map<string, string[]>();
        for (const m of members) {
          const list = byHash.get(m.h) ?? [];
          list.push(toLocalIdentifier(m.uuid));
          byHash.set(m.h, list);
        }
        for (const h of hashes) {
          const list = byHash.get(h.h) ?? [];
          if (list.length >= 2) out.push({ reason: "same_file_signature", assets: list });
        }
      }
    }
    return out;
  }
}

/** Never throws on a missing or locked library: `available()` reports it and each method then raises the right error. */
export function openPhotosLibraryDb(opts?: { dbPath?: string; psiPath?: string }): PhotosLibraryDbHandle {
  return new LibraryDb(opts ?? {});
}

