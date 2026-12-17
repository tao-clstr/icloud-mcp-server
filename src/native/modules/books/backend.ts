// Apple Books backend: read-only SQLite access to the BKLibrary and AEAnnotation Core Data stores.
//
// Reliability notes (verified against the schema on macOS 26, not guessed):
//  - Library: BKLibrary/BKLibrary-*.sqlite, tables ZBKLIBRARYASSET, ZBKCOLLECTION, ZBKCOLLECTIONMEMBER.
//  - Annotations: AEAnnotation/AEAnnotation_*_local.sqlite, table ZAEANNOTATION, joined to a book by
//    ZANNOTATIONASSETID = ZBKLIBRARYASSET.ZASSETID.
//  - Core Data dates are seconds since 2001-01-01 UTC.
//  - Colour codes (ZANNOTATIONSTYLE) are NOT documented by Apple; the mapping below is a best effort from community
//    reverse engineering and the raw number is always returned next to it.
//  - Writing is deliberately not supported: both stores are synchronised through iCloud (CloudKit) and rewritten by
//    Books itself; editing them behind its back would corrupt the sync state.
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../lib/errors.js";
import { appleSecondsToIso } from "../../lib/dates.js";
import { openReadOnly, query, type DatabaseSync } from "../../lib/sqlite.js";

export const BOOKS_CONTAINER_DOCS = join(homedir(), "Library", "Containers", "com.apple.iBooksX", "Data", "Documents");

export interface BooksPaths {
  library: string | null;
  annotations: string | null;
}

export interface BooksPathOptions {
  /** Directory that holds BKLibrary/ and AEAnnotation/ (default: the Books container). */
  docsDir?: string;
  /** Explicit library database file (overrides the glob). */
  libraryPath?: string;
  /** Explicit annotation database file (overrides the glob). */
  annotationPath?: string;
}

/** Newest file in `dir` whose name matches `re` (excluding -wal/-shm companions, which the regex must not match). */
function newestMatch(dir: string, re: RegExp): string | null {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  let best: { path: string; mtime: number; local: boolean } | null = null;
  for (const n of names) {
    if (!re.test(n)) continue;
    const p = join(dir, n);
    try {
      const mtime = statSync(p).mtimeMs;
      const local = /local/i.test(n);
      if (!best || (local && !best.local) || (local === best.local && mtime > best.mtime)) best = { path: p, mtime, local };
    } catch {
      /* unreadable entry: skip */
    }
  }
  return best?.path ?? null;
}

/** Tolerant path resolution: file names carry a schema/version stamp that varies between macOS releases. */
export function resolveBooksPaths(opts: BooksPathOptions = {}): BooksPaths {
  const docs = opts.docsDir || process.env.APPLE_MCP_BOOKS_DIR || BOOKS_CONTAINER_DOCS;
  const lib = opts.libraryPath || process.env.APPLE_MCP_BOOKS_LIBRARY_DB || newestMatch(join(docs, "BKLibrary"), /^BKLibrary-.*\.sqlite$/);
  const ann = opts.annotationPath || process.env.APPLE_MCP_BOOKS_ANNOTATION_DB || newestMatch(join(docs, "AEAnnotation"), /^AEAnnotation.*\.sqlite$/);
  return { library: lib && existsSync(lib) ? lib : null, annotations: ann && existsSync(ann) ? ann : null };
}

// ---- helpers -------------------------------------------------------------------------------------------

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(query<{ name: string }>(db, `SELECT name FROM pragma_table_info('${table.replace(/[^A-Za-z0-9_]/g, "")}')`).map((r) => r.name));
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return query(db, "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?", [table]).length > 0;
}

/** `alias.COL` when the column exists in this macOS version, else NULL. Column names are internal constants. */
function colExpr(cols: Set<string>, alias: string, name: string): string {
  return cols.has(name) ? `${alias}.${name}` : "NULL";
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "bigint" ? Number(v) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** Best-effort colour names for ZANNOTATIONSTYLE (unofficial). */
export const STYLE_COLORS: Record<number, string> = { 0: "underline", 1: "green", 2: "blue", 3: "yellow", 4: "pink", 5: "purple" };

function dateOrNull(v: unknown): string | null {
  const n = num(v);
  return n === null || n === 0 ? null : appleSecondsToIso(n);
}

// ---- types ---------------------------------------------------------------------------------------------

export interface Book {
  id: string;
  title: string | null;
  author: string | null;
  genre: string | null;
  year: string | null;
  language: string | null;
  /** 0-100, from ZREADINGPROGRESS (0-1). */
  progressPercent: number | null;
  finished: boolean;
  finishedAt: string | null;
  lastOpenedAt: string | null;
  addedAt: string | null;
  purchasedAt: string | null;
  pageCount: number | null;
  /** File extension of the downloaded asset (epub, pdf, m4b...), null when the book is not downloaded. */
  format: string | null;
  isAudiobook: boolean;
  isSample: boolean;
  isHidden: boolean;
  rating: number | null;
  collections?: string[];
  description?: string | null;
}

export interface Collection {
  id: string;
  title: string;
  hidden: boolean;
  bookCount: number;
  /** Members that point to items not present in the local library (cloud-only or removed). */
  unresolvedCount: number;
}

export interface Annotation {
  id: string;
  bookId: string;
  text: string | null;
  note: string | null;
  color: string | null;
  style: number | null;
  underline: boolean;
  createdAt: string | null;
  modifiedAt: string | null;
  /** ePub CFI or Books' location string, opaque. */
  location: string | null;
  type: number | null;
  bookTitle?: string | null;
}

export type SortKey = "title" | "author" | "lastOpened" | "progress" | "added";

export interface ListLibraryArgs {
  collection?: string;
  search?: string;
  status?: "all" | "unread" | "reading" | "finished";
  sort: SortKey;
  descending?: boolean;
  includeHidden?: boolean;
  includeSamples?: boolean;
  limit: number;
  offset: number;
}

export interface BooksStatus {
  available: boolean;
  permission: "granted" | "denied" | "unknown";
  detail: string;
  fix?: string;
}

export interface BooksBackend {
  status(): BooksStatus;
  listLibrary(args: ListLibraryArgs): { books: Book[]; total: number; hasMore: boolean };
  getBook(ref: string): Book;
  listCollections(includeHidden: boolean): Collection[];
  getHighlights(args: { book: string; includeEmpty: boolean; limit: number; offset: number }): { book: Book; annotations: Annotation[]; total: number; hasMore: boolean };
  searchHighlights(args: { query: string; includeEmpty?: boolean; limit: number; offset: number }): { annotations: Annotation[]; total: number; hasMore: boolean };
}

const FDA_FIX = "Grant Full Disk Access to the terminal or app running this server: System Settings > Privacy & Security > Full Disk Access.";

// ---- backend -------------------------------------------------------------------------------------------

export function createBooksBackend(opts: BooksPathOptions = {}): BooksBackend {
  const paths = (): BooksPaths => resolveBooksPaths(opts);

  function openLibrary(): DatabaseSync {
    const p = paths().library;
    if (!p) throw new NotFoundError("Apple Books library database not found (BKLibrary-*.sqlite). Books may never have been opened on this Mac, or the layout changed in this macOS version.");
    const db = openReadOnly(p, "Apple Books library");
    if (!hasTable(db, "ZBKLIBRARYASSET")) {
      db.close();
      throw new Error("Unexpected Apple Books library schema: table ZBKLIBRARYASSET is missing (format changed in this macOS version).");
    }
    return db;
  }

  function openAnnotations(): DatabaseSync {
    const p = paths().annotations;
    if (!p) throw new NotFoundError("Apple Books annotation database not found (AEAnnotation_*.sqlite). No highlights or notes exist locally.");
    const db = openReadOnly(p, "Apple Books annotations");
    if (!hasTable(db, "ZAEANNOTATION")) {
      db.close();
      throw new Error("Unexpected Apple Books annotation schema: table ZAEANNOTATION is missing (format changed in this macOS version).");
    }
    return db;
  }

  function bookSelect(db: DatabaseSync): string {
    const c = tableColumns(db, "ZBKLIBRARYASSET");
    const e = (n: string) => colExpr(c, "a", n);
    return `SELECT a.Z_PK AS pk, ${e("ZASSETID")} AS id, ${e("ZTITLE")} AS title, ${e("ZAUTHOR")} AS author, ${e("ZGENRE")} AS genre,
      ${e("ZYEAR")} AS year, ${e("ZLANGUAGE")} AS language, ${e("ZREADINGPROGRESS")} AS progress, ${e("ZISFINISHED")} AS isFinished,
      ${e("ZDATEFINISHED")} AS dateFinished, ${e("ZLASTOPENDATE")} AS lastOpen, ${e("ZCREATIONDATE")} AS created,
      ${e("ZPURCHASEDATE")} AS purchased, ${e("ZPAGECOUNT")} AS pageCount, ${e("ZPATH")} AS path, ${e("ZISSTOREAUDIOBOOK")} AS audiobook,
      ${e("ZISSAMPLE")} AS sample, ${e("ZISHIDDEN")} AS hidden, ${e("ZRATING")} AS rating, ${e("ZBOOKDESCRIPTION")} AS description
      FROM ZBKLIBRARYASSET a`;
  }

  function toBook(r: Record<string, unknown>, withDescription = false): Book {
    const progress = num(r.progress);
    const path = str(r.path);
    const ext = path ? extname(path).replace(/^\./, "").toLowerCase() || null : null;
    const finishedAt = dateOrNull(r.dateFinished);
    const b: Book = {
      id: String(r.id ?? ""),
      title: str(r.title),
      author: str(r.author),
      genre: str(r.genre),
      year: str(r.year),
      language: str(r.language),
      progressPercent: progress === null ? null : Math.round(Math.min(Math.max(progress, 0), 1) * 1000) / 10,
      finished: num(r.isFinished) === 1 || finishedAt !== null,
      finishedAt,
      lastOpenedAt: dateOrNull(r.lastOpen),
      addedAt: dateOrNull(r.created),
      purchasedAt: dateOrNull(r.purchased),
      pageCount: num(r.pageCount) || null,
      format: ext,
      isAudiobook: num(r.audiobook) === 1 || ext === "m4b",
      isSample: num(r.sample) === 1,
      isHidden: num(r.hidden) === 1,
      rating: num(r.rating) || null,
    };
    if (withDescription) b.description = str(r.description);
    return b;
  }

  function collectionTitlesFor(db: DatabaseSync, pk: number, assetId: string): string[] {
    if (!hasTable(db, "ZBKCOLLECTIONMEMBER") || !hasTable(db, "ZBKCOLLECTION")) return [];
    return query<{ t: string | null }>(
      db,
      `SELECT DISTINCT c.ZTITLE AS t FROM ZBKCOLLECTIONMEMBER m JOIN ZBKCOLLECTION c ON c.Z_PK = m.ZCOLLECTION
       WHERE (m.ZASSET = ? OR m.ZASSETID = ?) AND COALESCE(c.ZDELETEDFLAG, 0) = 0 ORDER BY c.ZTITLE`,
      [pk, assetId],
    )
      .map((r) => r.t)
      .filter((t): t is string => !!t);
  }

  /** Resolve a book by exact asset id, else by (case-insensitive) title substring. Ambiguity is an error with candidates. */
  function resolveBook(db: DatabaseSync, ref: string): Record<string, unknown> {
    const trimmed = ref.trim();
    if (!trimmed) throw new InvalidInputError("book must not be empty.");
    const base = bookSelect(db);
    const byId = query(db, `${base} WHERE a.ZASSETID = ? LIMIT 1`, [trimmed]);
    if (byId[0]) return byId[0];
    const like = `%${escapeLike(trimmed)}%`;
    const rows = query(db, `${base} WHERE a.ZTITLE LIKE ? ESCAPE '\\' ORDER BY a.ZTITLE LIMIT 6`, [like]);
    if (rows.length === 0) throw new NotFoundError(`No book matches "${trimmed}" by id or title. Use books_list_library to find the id.`);
    const exact = rows.filter((r) => String(r.title ?? "").toLowerCase() === trimmed.toLowerCase());
    if (exact.length === 1) return exact[0]!;
    if (rows.length > 1) {
      throw new InvalidInputError(`"${trimmed}" matches several books: ${rows.slice(0, 5).map((r) => `${String(r.title)} (id ${String(r.id)})`).join("; ")}. Pass the exact id.`);
    }
    return rows[0]!;
  }

  function annotationRows(adb: DatabaseSync): { select: string; cols: Set<string> } {
    const c = tableColumns(adb, "ZAEANNOTATION");
    const e = (n: string) => colExpr(c, "n", n);
    return {
      cols: c,
      select: `SELECT n.Z_PK AS pk, ${e("ZANNOTATIONUUID")} AS uuid, ${e("ZANNOTATIONASSETID")} AS assetId, ${e("ZANNOTATIONSELECTEDTEXT")} AS text,
        ${e("ZANNOTATIONNOTE")} AS note, ${e("ZANNOTATIONSTYLE")} AS style, ${e("ZANNOTATIONISUNDERLINE")} AS underline,
        ${e("ZANNOTATIONCREATIONDATE")} AS created, ${e("ZANNOTATIONMODIFICATIONDATE")} AS modified, ${e("ZANNOTATIONLOCATION")} AS location,
        ${e("ZANNOTATIONTYPE")} AS type FROM ZAEANNOTATION n`,
    };
  }

  function nonDeleted(cols: Set<string>): string {
    return cols.has("ZANNOTATIONDELETED") ? "COALESCE(n.ZANNOTATIONDELETED, 0) = 0" : "1=1";
  }

  function toAnnotation(r: Record<string, unknown>): Annotation {
    const style = num(r.style);
    const underline = num(r.underline) === 1 || style === 0;
    return {
      id: str(r.uuid) ?? String(r.pk),
      bookId: String(r.assetId ?? ""),
      text: str(r.text),
      note: str(r.note),
      color: style === null ? null : STYLE_COLORS[style] ?? null,
      style,
      underline,
      createdAt: dateOrNull(r.created),
      modifiedAt: dateOrNull(r.modified),
      location: str(r.location),
      type: num(r.type),
    };
  }

  /** Tolerant table checks for the content-only filter when columns are absent. */
  function contentFilter(cols: Set<string>): string {
    if (!cols.has("ZANNOTATIONSELECTEDTEXT") && !cols.has("ZANNOTATIONNOTE")) return "1=1";
    const parts: string[] = [];
    if (cols.has("ZANNOTATIONSELECTEDTEXT")) parts.push("(n.ZANNOTATIONSELECTEDTEXT IS NOT NULL AND n.ZANNOTATIONSELECTEDTEXT != '')");
    if (cols.has("ZANNOTATIONNOTE")) parts.push("(n.ZANNOTATIONNOTE IS NOT NULL AND n.ZANNOTATIONNOTE != '')");
    return `(${parts.join(" OR ")})`;
  }

  return {
    status(): BooksStatus {
      const p = paths();
      if (!p.library) return { available: false, permission: "unknown", detail: "Apple Books library database not found (no BKLibrary-*.sqlite in the Books container). Books has probably never been opened." };
      let db: DatabaseSync | undefined;
      try {
        db = openReadOnly(p.library, "Apple Books library");
        const n = query<{ n: number }>(db, "SELECT COUNT(*) AS n FROM ZBKLIBRARYASSET WHERE ZTITLE IS NOT NULL")[0]?.n ?? 0;
        return { available: true, permission: "granted", detail: `Library readable (${n} books). Annotation database ${p.annotations ? "present" : "absent"}. Read-only: Books data is iCloud-synchronised and cannot be written reliably.` };
      } catch (err) {
        if (err instanceof PermissionNeededError) return { available: false, permission: "denied", detail: err.message, fix: err.instruction };
        return { available: false, permission: "unknown", detail: `Cannot read the Books library: ${(err as Error).message}`, fix: FDA_FIX };
      } finally {
        db?.close();
      }
    },

    listLibrary(args) {
      const db = openLibrary();
      try {
        const where: string[] = ["a.ZTITLE IS NOT NULL"];
        const params: (string | number)[] = [];
        const cols = tableColumns(db, "ZBKLIBRARYASSET");
        if (!args.includeHidden && cols.has("ZISHIDDEN")) where.push("COALESCE(a.ZISHIDDEN, 0) = 0");
        if (!args.includeSamples && cols.has("ZISSAMPLE")) where.push("COALESCE(a.ZISSAMPLE, 0) = 0");
        if (args.search) {
          const like = `%${escapeLike(args.search)}%`;
          where.push("(a.ZTITLE LIKE ? ESCAPE '\\' OR a.ZAUTHOR LIKE ? ESCAPE '\\')");
          params.push(like, like);
        }
        if (args.status === "finished") where.push("(COALESCE(a.ZISFINISHED, 0) = 1 OR a.ZDATEFINISHED IS NOT NULL)");
        else if (args.status === "unread") where.push("COALESCE(a.ZREADINGPROGRESS, 0) = 0 AND COALESCE(a.ZISFINISHED, 0) = 0 AND a.ZDATEFINISHED IS NULL");
        else if (args.status === "reading") where.push("COALESCE(a.ZREADINGPROGRESS, 0) > 0 AND COALESCE(a.ZISFINISHED, 0) = 0 AND a.ZDATEFINISHED IS NULL");
        if (args.collection) {
          if (!hasTable(db, "ZBKCOLLECTION") || !hasTable(db, "ZBKCOLLECTIONMEMBER")) throw new Error("Collection tables not found in this Books library (format changed).");
          const cs = query<{ pk: number }>(db, "SELECT Z_PK AS pk FROM ZBKCOLLECTION WHERE COALESCE(ZDELETEDFLAG, 0) = 0 AND (ZCOLLECTIONID = ? OR LOWER(ZTITLE) = LOWER(?))", [args.collection, args.collection]);
          if (cs.length === 0) throw new NotFoundError(`No collection "${args.collection}". Use books_list_collections.`);
          where.push(`(a.Z_PK IN (SELECT ZASSET FROM ZBKCOLLECTIONMEMBER WHERE ZCOLLECTION IN (${cs.map(() => "?").join(",")}) AND ZASSET IS NOT NULL)
            OR a.ZASSETID IN (SELECT ZASSETID FROM ZBKCOLLECTIONMEMBER WHERE ZCOLLECTION IN (${cs.map(() => "?").join(",")}) AND ZASSETID IS NOT NULL))`);
          for (let i = 0; i < 2; i++) for (const c of cs) params.push(c.pk);
        }
        const dir = args.descending === undefined ? (args.sort === "title" || args.sort === "author" ? "ASC" : "DESC") : args.descending ? "DESC" : "ASC";
        const order: Record<SortKey, string> = {
          title: "LOWER(COALESCE(a.ZSORTTITLE, a.ZTITLE))",
          author: "LOWER(COALESCE(a.ZSORTAUTHOR, a.ZAUTHOR, ''))",
          lastOpened: "COALESCE(a.ZLASTOPENDATE, 0)",
          progress: "COALESCE(a.ZREADINGPROGRESS, 0)",
          added: "COALESCE(a.ZCREATIONDATE, 0)",
        };
        const orderSql = order[args.sort] ?? order.title;
        const w = where.join(" AND ");
        const total = query<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ZBKLIBRARYASSET a WHERE ${w}`, params)[0]?.n ?? 0;
        const rows = query(db, `${bookSelect(db)} WHERE ${w} ORDER BY ${orderSql} ${dir}, a.Z_PK LIMIT ? OFFSET ?`, [...params, args.limit, args.offset]);
        const books = rows.map((r) => {
          const b = toBook(r);
          b.collections = collectionTitlesFor(db, Number(r.pk), b.id);
          return b;
        });
        return { books, total, hasMore: args.offset + books.length < total };
      } finally {
        db.close();
      }
    },

    getBook(ref) {
      const db = openLibrary();
      try {
        const r = resolveBook(db, ref);
        const b = toBook(r, true);
        b.collections = collectionTitlesFor(db, Number(r.pk), b.id);
        return b;
      } finally {
        db.close();
      }
    },

    listCollections(includeHidden) {
      const db = openLibrary();
      try {
        if (!hasTable(db, "ZBKCOLLECTION") || !hasTable(db, "ZBKCOLLECTIONMEMBER")) throw new Error("Collection tables not found in this Books library (format changed).");
        const cc = tableColumns(db, "ZBKCOLLECTION");
        const rows = query<Record<string, unknown>>(
          db,
          `SELECT c.Z_PK AS pk, c.ZCOLLECTIONID AS id, c.ZTITLE AS title, ${cc.has("ZHIDDEN") ? "c.ZHIDDEN" : "NULL"} AS hidden,
             (SELECT COUNT(*) FROM ZBKCOLLECTIONMEMBER m JOIN ZBKLIBRARYASSET a ON (m.ZASSET = a.Z_PK OR (m.ZASSETID IS NOT NULL AND m.ZASSETID = a.ZASSETID))
               WHERE m.ZCOLLECTION = c.Z_PK AND a.ZTITLE IS NOT NULL) AS resolved,
             (SELECT COUNT(*) FROM ZBKCOLLECTIONMEMBER m WHERE m.ZCOLLECTION = c.Z_PK) AS members
           FROM ZBKCOLLECTION c WHERE ${cc.has("ZDELETEDFLAG") ? "COALESCE(c.ZDELETEDFLAG, 0) = 0" : "1=1"} ORDER BY LOWER(c.ZTITLE)`,
        );
        return rows
          .map((r) => ({
            id: String(r.id ?? r.pk),
            title: str(r.title) ?? "",
            hidden: num(r.hidden) === 1,
            bookCount: num(r.resolved) ?? 0,
            unresolvedCount: Math.max(0, (num(r.members) ?? 0) - (num(r.resolved) ?? 0)),
          }))
          .filter((c) => includeHidden || !c.hidden);
      } finally {
        db.close();
      }
    },

    getHighlights({ book, includeEmpty, limit, offset }) {
      const ldb = openLibrary();
      let b: Book;
      try {
        b = toBook(resolveBook(ldb, book));
      } finally {
        ldb.close();
      }
      const adb = openAnnotations();
      try {
        const { select, cols } = annotationRows(adb);
        const where = [nonDeleted(cols), "n.ZANNOTATIONASSETID = ?", includeEmpty ? "1=1" : contentFilter(cols)].join(" AND ");
        const total = query<{ n: number }>(adb, `SELECT COUNT(*) AS n FROM ZAEANNOTATION n WHERE ${where}`, [b.id])[0]?.n ?? 0;
        const rows = query(adb, `${select} WHERE ${where} ORDER BY COALESCE(n.ZANNOTATIONCREATIONDATE, 0), n.Z_PK LIMIT ? OFFSET ?`, [b.id, limit, offset]);
        const annotations = rows.map(toAnnotation);
        return { book: b, annotations, total, hasMore: offset + annotations.length < total };
      } finally {
        adb.close();
      }
    },

    searchHighlights({ query: q, includeEmpty, limit, offset }) {
      const adb = openAnnotations();
      try {
        const { select, cols } = annotationRows(adb);
        const like = `%${escapeLike(q)}%`;
        const fields = ["ZANNOTATIONSELECTEDTEXT", "ZANNOTATIONNOTE", "ZANNOTATIONREPRESENTATIVETEXT"].filter((f) => cols.has(f));
        if (fields.length === 0) throw new Error("No searchable text columns in ZAEANNOTATION (format changed in this macOS version).");
        const match = `(${fields.map((f) => `n.${f} LIKE ? ESCAPE '\\'`).join(" OR ")})`;
        const where = [nonDeleted(cols), match, includeEmpty ? "1=1" : contentFilter(cols)].join(" AND ");
        const params = fields.map(() => like);
        const total = query<{ n: number }>(adb, `SELECT COUNT(*) AS n FROM ZAEANNOTATION n WHERE ${where}`, params)[0]?.n ?? 0;
        const rows = query(adb, `${select} WHERE ${where} ORDER BY COALESCE(n.ZANNOTATIONCREATIONDATE, 0) DESC, n.Z_PK LIMIT ? OFFSET ?`, [...params, limit, offset]);
        const annotations = rows.map(toAnnotation);
        // Attach book titles from the library when it is readable (separate database, so no SQL join).
        if (annotations.length > 0 && paths().library) {
          const ldb = openLibrary();
          try {
            const ids = [...new Set(annotations.map((a) => a.bookId))];
            const titles = new Map<string, string | null>();
            for (const r of query<{ id: string; t: string | null }>(ldb, `SELECT ZASSETID AS id, ZTITLE AS t FROM ZBKLIBRARYASSET WHERE ZASSETID IN (${ids.map(() => "?").join(",")})`, ids)) titles.set(r.id, r.t);
            for (const a of annotations) a.bookTitle = titles.get(a.bookId) ?? null;
          } finally {
            ldb.close();
          }
        }
        return { annotations, total, hasMore: offset + annotations.length < total };
      } finally {
        adb.close();
      }
    },
  };
}
