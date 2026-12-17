// Schema discovery for Photos.sqlite and search/psi.sqlite. Core Data numbers its entities (Z_1KEYWORDS, Z_3MEMORIESBEING...)
// and those numbers change between macOS versions, so join tables and their columns are discovered, never hard coded.
import type { DatabaseSync } from "../../lib/sqlite.js";
import { query } from "../../lib/sqlite.js";

export interface KeywordJoin { table: string; attrCol: string; keywordCol: string }
export interface MemoryJoin { table: string; assetCol: string; memoryCol: string; kind: "curated" | "extended" | "user" }

export interface PhotosSchemaInfo {
  /** ZASSET has every column the module relies on (identity, dates, trash/hidden flags, kind, location). */
  assets: boolean;
  hasPeople: boolean;
  hasKeywords: boolean;
  hasCaptions: boolean;
  hasTitles: boolean;
  hasFilenames: boolean;
  hasOriginalFilename: boolean;
  hasMemories: boolean;
  hasSignatureDuplicates: boolean;
  hasFlagDuplicates: boolean;
  hasReverseLocation: boolean;
  hasAlbums: boolean;
  hasGeo: boolean;
  keywordJoin?: KeywordJoin;
  memoryJoins: MemoryJoin[];
}

export interface PsiSchemaInfo { ok: boolean }

const IDENT = /^[A-Za-z0-9_]+$/;
/** Identifiers that come from sqlite_master are still validated before being placed in SQL text. */
export function safeIdent(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Unsafe identifier from schema: ${name}`);
  return name;
}

export function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = query<{ name: string }>(db, "SELECT name FROM pragma_table_info(?)", [table]);
  return new Set(rows.map((r) => r.name));
}

export function tableNames(db: DatabaseSync): string[] {
  return query<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type IN ('table','view')").map((r) => r.name);
}

const hasAll = (cols: Set<string>, needed: string[]): boolean => needed.every((c) => cols.has(c));

export function discoverPhotosSchema(db: DatabaseSync): PhotosSchemaInfo {
  const tables = new Set(tableNames(db));
  const cols = (t: string): Set<string> => (tables.has(t) ? tableColumns(db, t) : new Set());

  const asset = cols("ZASSET");
  const addl = cols("ZADDITIONALASSETATTRIBUTES");
  const person = cols("ZPERSON");
  const face = cols("ZDETECTEDFACE");
  const keyword = cols("ZKEYWORD");
  const desc = cols("ZASSETDESCRIPTION");
  const memory = cols("ZMEMORY");
  const album = cols("ZGENERICALBUM");

  const assets = hasAll(asset, ["Z_PK", "ZUUID", "ZDATECREATED", "ZTRASHEDSTATE", "ZHIDDEN", "ZKIND", "ZFAVORITE", "ZFILENAME", "ZADDITIONALATTRIBUTES"]);
  const hasGeo = asset.has("ZLATITUDE") && asset.has("ZLONGITUDE");

  const hasPeople = assets && hasAll(person, ["Z_PK", "ZFULLNAME", "ZDISPLAYNAME", "ZPERSONUUID", "ZMERGETARGETPERSON", "ZDETECTIONTYPE"]) &&
    hasAll(face, ["Z_PK", "ZPERSONFORFACE", "ZASSETFORFACE", "ZISINTRASH"]);

  let keywordJoin: KeywordJoin | undefined;
  if (assets && hasAll(keyword, ["Z_PK", "ZTITLE"]) && addl.has("Z_PK")) {
    for (const t of tables) {
      if (!/^Z_\d+KEYWORDS$/.test(t)) continue;
      const c = [...cols(t)];
      const attrCol = c.find((x) => /^Z_\d+ASSETATTRIBUTES$/.test(x));
      const keywordCol = c.find((x) => /^Z_\d+KEYWORDS$/.test(x));
      if (attrCol && keywordCol) keywordJoin = { table: safeIdent(t), attrCol: safeIdent(attrCol), keywordCol: safeIdent(keywordCol) };
    }
  }

  const hasCaptions = assets && hasAll(desc, ["Z_PK", "ZLONGDESCRIPTION"]) && addl.has("ZASSETDESCRIPTION") && addl.has("ZASSET");
  const hasTitles = assets && addl.has("ZTITLE") && addl.has("ZASSET");
  const hasFilenames = assets;
  const hasOriginalFilename = assets && addl.has("ZORIGINALFILENAME") && addl.has("ZASSET");

  const memoryJoins: MemoryJoin[] = [];
  if (assets && hasAll(memory, ["Z_PK", "ZUUID", "ZTITLE", "ZSUBTITLE", "ZSTARTDATE", "ZENDDATE", "ZPENDINGSTATE", "ZREJECTED"])) {
    for (const t of tables) {
      const m = /^Z_\d+MEMORIESBEING(EXTENDEDCURATED|CURATED|USERCURATED)ASSETS$/.exec(t);
      if (!m) continue;
      const c = [...cols(t)];
      const memoryCol = c.find((x) => x.includes("MEMORIESBEING"));
      const assetCol = c.find((x) => !x.includes("MEMORIESBEING") && /^Z_\d+[A-Z]+ASSETS$/.test(x));
      if (!memoryCol || !assetCol) continue;
      const kind = m[1] === "EXTENDEDCURATED" ? "extended" : m[1] === "CURATED" ? "curated" : "user";
      memoryJoins.push({ table: safeIdent(t), assetCol: safeIdent(assetCol), memoryCol: safeIdent(memoryCol), kind });
    }
  }

  return {
    assets,
    hasPeople,
    hasKeywords: keywordJoin !== undefined,
    hasCaptions,
    hasTitles,
    hasFilenames,
    hasOriginalFilename,
    hasMemories: memoryJoins.length > 0,
    hasSignatureDuplicates: assets && addl.has("ZORIGINALSTABLEHASH") && addl.has("ZASSET"),
    hasFlagDuplicates: assets && asset.has("ZDUPLICATEMETADATAMATCHINGALBUM") && asset.has("ZDUPLICATEPERCEPTUALMATCHINGALBUM") && hasAll(album, ["Z_PK", "ZTRASHEDSTATE"]),
    hasReverseLocation: assets && addl.has("ZREVERSELOCATIONDATA") && addl.has("ZASSET"),
    hasAlbums: hasAll(album, ["Z_PK", "ZKIND", "ZTRASHEDSTATE"]),
    hasGeo: assets && hasGeo,
    keywordJoin,
    memoryJoins,
  };
}

/** psi.sqlite: `groups` (category, strings), `ga` (group -> asset) and `assets` (uuid halves). */
export function discoverPsiSchema(db: DatabaseSync): PsiSchemaInfo {
  const tables = new Set(tableNames(db));
  if (!tables.has("groups") || !tables.has("ga") || !tables.has("assets")) return { ok: false };
  const g = tableColumns(db, "groups");
  const ga = tableColumns(db, "ga");
  const a = tableColumns(db, "assets");
  return { ok: hasAll(g, ["category", "content_string", "normalized_string"]) && hasAll(ga, ["groupid", "assetid"]) && hasAll(a, ["uuid_0", "uuid_1"]) };
}
