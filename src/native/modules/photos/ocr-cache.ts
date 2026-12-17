// On-disk cache of OCR results (text found in photos), so a text search over many images does not redo the Vision work.
// Location: ~/Library/Caches/icloud-mcp-server/photos-ocr.sqlite (folder 0700, file 0600). It holds text read from the
// user's photos: it is a cache, safe to delete at any time. Key: asset id + modificationDate (an edited photo is rescanned).
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface OcrCacheEntry {
  id: string;
  /** modificationDate of the asset when it was scanned (null when unknown). */
  modificationDate: string | null;
  /** Language detected by Vision, or "!<errorCode>" for a remembered failure (icloud_only, unsupported, ...). */
  language: string | null;
  text: string;
  linesCount: number;
  /** ISO 8601 UTC. */
  scannedAt: string;
}

export interface OcrCache {
  readonly path: string;
  /** Entries for these ids (any modificationDate). Chunked internally: the list may be long. */
  get(ids: readonly string[]): Map<string, OcrCacheEntry>;
  put(entries: readonly (Omit<OcrCacheEntry, "scannedAt"> & { scannedAt?: string })[]): void;
  /** Ids (among `ids`, or the whole cache when omitted) whose text contains every word of `query` (case and accent insensitive). */
  search(query: string, ids?: readonly string[], limit?: number): string[];
  count(): number;
  close(): void;
}

export function defaultOcrCachePath(): string {
  return join(homedir(), "Library", "Caches", "icloud-mcp-server", "photos-ocr.sqlite");
}

/** Lower case, accents and diacritics removed, whitespace collapsed. */
export function normalizeForSearch(s: string): string {
  return s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Words of a query after normalization (empty words dropped). */
export function queryWords(query: string): string[] {
  return normalizeForSearch(query).split(" ").filter((w) => w.length > 0);
}

/** True when `normalizedText` contains every word (substring match). */
export function matchesWords(normalizedText: string, words: readonly string[]): boolean {
  return words.length > 0 && words.every((w) => normalizedText.includes(w));
}

const CHUNK = 400;
const SCHEMA_VERSION = 1;

interface Row { id: string; modificationDate: string | null; language: string | null; text: string; lines_count: number; scannedAt: string }

export function openOcrCache(path: string = defaultOcrCachePath()): OcrCache {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try { chmodSync(path, 0o600); } catch { /* best effort */ }
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
  db.exec(
    `CREATE TABLE IF NOT EXISTS ocr (
       id TEXT PRIMARY KEY,
       modificationDate TEXT,
       language TEXT,
       text TEXT NOT NULL,
       norm TEXT NOT NULL,
       lines_count INTEGER NOT NULL DEFAULT 0,
       scannedAt TEXT NOT NULL
     );`,
  );
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);

  const upsert = db.prepare(
    "INSERT INTO ocr (id, modificationDate, language, text, norm, lines_count, scannedAt) VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET modificationDate = excluded.modificationDate, language = excluded.language, text = excluded.text, norm = excluded.norm, lines_count = excluded.lines_count, scannedAt = excluded.scannedAt",
  );
  const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

  return {
    path,
    get(ids) {
      const out = new Map<string, OcrCacheEntry>();
      for (let i = 0; i < ids.length; i += CHUNK) {
        const part = ids.slice(i, i + CHUNK);
        const rows = db.prepare(`SELECT id, modificationDate, language, text, lines_count, scannedAt FROM ocr WHERE id IN (${placeholders(part.length)})`).all(...part) as unknown as Row[];
        for (const r of rows) out.set(r.id, { id: r.id, modificationDate: r.modificationDate, language: r.language, text: r.text, linesCount: r.lines_count, scannedAt: r.scannedAt });
      }
      return out;
    },
    put(entries) {
      db.exec("BEGIN");
      try {
        for (const e of entries) upsert.run(e.id, e.modificationDate, e.language, e.text, normalizeForSearch(e.text), e.linesCount, e.scannedAt ?? new Date().toISOString());
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    search(query, ids, limit = 1000) {
      const words = queryWords(query);
      if (words.length === 0) return [];
      // Failure markers ("!<code>") carry no text and never match.
      const cond = words.map(() => "instr(norm, ?) > 0").join(" AND ");
      const base = `(language IS NULL OR language NOT LIKE '!%') AND ${cond}`;
      if (!ids) return (db.prepare(`SELECT id FROM ocr WHERE ${base} LIMIT ?`).all(...words, limit) as unknown as { id: string }[]).map((r) => r.id);
      const found = new Set<string>();
      for (let i = 0; i < ids.length && found.size < limit; i += CHUNK) {
        const part = ids.slice(i, i + CHUNK);
        const rows = db.prepare(`SELECT id FROM ocr WHERE id IN (${placeholders(part.length)}) AND ${base}`).all(...part, ...words) as unknown as { id: string }[];
        for (const r of rows) found.add(r.id);
      }
      // Keep the caller's order (newest first).
      return ids.filter((id) => found.has(id)).slice(0, limit);
    },
    count() {
      return (db.prepare("SELECT COUNT(*) AS n FROM ocr").get() as { n: number }).n;
    },
    close() {
      try { db.close(); } catch { /* already closed */ }
    },
  };
}
