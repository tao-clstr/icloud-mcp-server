// Voice Memos store: read-only SQLite (CloudRecordings.db) + the recording files next to it.
// Nothing here modifies, renames or deletes a memo. The only write is exportMemo(), which copies one audio file.
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../lib/errors.js";
import { appleSecondsToIso, isoToAppleSeconds } from "../../lib/dates.js";
import { openReadOnly, query } from "../../lib/sqlite.js";
import { readTranscript, segmentsToText, segmentsToTimedText, type TranscriptSegment } from "./mp4.js";

export const VOICEMEMOS_FDA_FIX = "Grant Full Disk Access to the terminal or app running this server: System Settings > Privacy & Security > Full Disk Access.";
const DEFAULT_RECORDINGS = join(homedir(), "Library/Group Containers/group.com.apple.VoiceMemos.shared/Recordings");
const DB_NAME = "CloudRecordings.db";

export interface VoiceMemosPaths {
  dbPath: string;
  /** Directory holding the audio files (the database's directory). */
  dir: string;
  exportDir: string;
  /** True when exportDir is the dedicated temporary default (created 0700). */
  exportIsDefault: boolean;
}

function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** apps.voicememos.dbPath may be the .db file or the Recordings directory. */
export function resolvePaths(appConfig: Record<string, unknown> = {}): VoiceMemosPaths {
  const rawDb = typeof appConfig.dbPath === "string" && appConfig.dbPath.trim() !== "" ? resolve(expandHome(appConfig.dbPath.trim())) : join(DEFAULT_RECORDINGS, DB_NAME);
  let dbPath = rawDb;
  try {
    if (statSync(rawDb).isDirectory()) dbPath = join(rawDb, DB_NAME);
  } catch {
    /* missing: reported later */
  }
  const rawExport = typeof appConfig.exportDir === "string" && appConfig.exportDir.trim() !== "" ? appConfig.exportDir.trim() : "";
  return {
    dbPath,
    dir: dirname(dbPath),
    exportDir: rawExport ? resolve(expandHome(rawExport)) : join(tmpdir(), "apple-mcp-voicememos-export"),
    exportIsDefault: rawExport === "",
  };
}

function wrapFs<T>(fn: () => T, what: string): T {
  try {
    return fn();
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "EACCES" || code === "EPERM") {
      throw new PermissionNeededError("Full Disk Access", VOICEMEMOS_FDA_FIX, `Cannot read ${what}: ${(err as Error).message}. ${VOICEMEMOS_FDA_FIX}`);
    }
    throw err;
  }
}

export interface MemoRow {
  id: string;
  title: string;
  /** ISO date, or null. */
  date: string | null;
  durationSeconds: number | null;
  folder: string | null;
  /** File name inside the Recordings directory, or null when the memo has no local file. */
  fileName: string | null;
  /** True when the audio file is on disk (false when evicted to iCloud only). */
  fileAvailable: boolean;
}

function titleFromRow(label: unknown, path: unknown): string {
  if (typeof label === "string" && label.trim() !== "") return label;
  if (typeof path === "string" && path !== "") return basename(path, extname(path));
  return "(untitled)";
}

function loadRows(paths: VoiceMemosPaths): MemoRow[] {
  const db = wrapFs(() => openReadOnly(paths.dbPath, "Voice Memos"), paths.dbPath);
  try {
    const rows = query<{ id: unknown; label: unknown; d: unknown; dur: unknown; path: unknown; folder: unknown; evicted: unknown }>(
      db,
      `SELECT r.ZUNIQUEID AS id, r.ZCUSTOMLABEL AS label, r.ZDATE AS d, COALESCE(r.ZDURATION, r.ZLOCALDURATION) AS dur,
              r.ZPATH AS path, f.ZENCRYPTEDNAME AS folder, r.ZEVICTIONDATE AS evicted
         FROM ZCLOUDRECORDING r LEFT JOIN ZFOLDER f ON f.Z_PK = r.ZFOLDER
        ORDER BY r.ZDATE DESC, r.Z_PK DESC`,
    );
    return rows.map((r, i) => {
      const rel = typeof r.path === "string" && r.path !== "" ? basename(r.path) : null;
      const onDisk = rel !== null && r.evicted == null && existsSync(join(paths.dir, rel));
      return {
        id: typeof r.id === "string" && r.id !== "" ? r.id : `row-${i}`,
        title: titleFromRow(r.label, r.path),
        date: typeof r.d === "number" ? appleSecondsToIso(r.d) : null,
        durationSeconds: typeof r.dur === "number" ? Math.round(r.dur * 10) / 10 : null,
        folder: typeof r.folder === "string" && r.folder !== "" ? r.folder : null,
        fileName: rel,
        fileAvailable: onDisk,
      };
    });
  } finally {
    db.close();
  }
}

// ---- transcripts (cached by file name + mtime + size) -----------------------------------------------------

export type TranscriptState =
  | { hasTranscript: true; segments: TranscriptSegment[]; locale?: string }
  | { hasTranscript: false; reason: string };

const transcriptCache = new Map<string, { sig: string; value: TranscriptState }>();

export function transcriptFor(paths: VoiceMemosPaths, memo: MemoRow): TranscriptState {
  if (!memo.fileName) return { hasTranscript: false, reason: "memo has no audio file" };
  if (!memo.fileAvailable) return { hasTranscript: false, reason: "audio file is not on this Mac (evicted to iCloud); its embedded transcript cannot be read" };
  const file = join(paths.dir, memo.fileName);
  return wrapFs(() => {
    const st = statSync(file);
    const sig = `${st.mtimeMs}:${st.size}`;
    const hit = transcriptCache.get(file);
    if (hit && hit.sig === sig) return hit.value;
    const r = readTranscript(file);
    let value: TranscriptState;
    if (r.status === "found") {
      value = segmentsToText(r.segments) === "" ? { hasTranscript: false, reason: "transcript is empty" } : { hasTranscript: true, segments: r.segments, locale: r.locale };
    } else if (r.status === "absent") {
      value = { hasTranscript: false, reason: "macOS did not store a transcript in this recording (no tsrp atom); none is generated here" };
    } else value = { hasTranscript: false, reason: r.reason };
    transcriptCache.set(file, { sig, value });
    return value;
  }, file);
}

// ---- text folding ------------------------------------------------------------------------------------------

/** Lowercase and strip accents, keeping a map from folded index to original index (for snippets). */
export function fold(text: string): { folded: string; map: number[] } {
  let folded = "";
  const map: number[] = [];
  let i = 0;
  for (const ch of text) {
    const f = ch.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    for (let k = 0; k < f.length; k++) map.push(i);
    folded += f;
    i += ch.length;
  }
  return { folded, map };
}

export function foldPlain(text: string): string {
  return fold(text).folded;
}

// ---- public operations -------------------------------------------------------------------------------------

export interface ListedMemo extends MemoRow {
  sizeBytes: number | null;
  hasTranscript: boolean;
}

export interface Page<T> {
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: T[];
}

function paginate<T>(all: T[], offset: number, limit: number): Page<T> {
  const items = all.slice(offset, offset + limit);
  return { total: all.length, offset, limit, hasMore: offset + items.length < all.length, items };
}

function dateBounds(since?: string, until?: string): { from: number | null; to: number | null } {
  const norm = (s: string, end: boolean): number => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const base = new Date(`${s}T00:00:00.000Z`).getTime();
      if (Number.isNaN(base)) throw new InvalidInputError(`Invalid date: "${s}"`);
      return isoToAppleSeconds(new Date(base + (end ? 86_400_000 : 0)).toISOString());
    }
    try {
      return isoToAppleSeconds(s);
    } catch {
      throw new InvalidInputError(`Invalid date: "${s}". Use ISO 8601.`);
    }
  };
  return { from: since ? norm(since, false) : null, to: until ? norm(until, true) : null };
}

function inRange(m: MemoRow, b: { from: number | null; to: number | null }): boolean {
  if (b.from === null && b.to === null) return true;
  if (!m.date) return false;
  const apple = isoToAppleSeconds(m.date);
  return (b.from === null || apple >= b.from) && (b.to === null || apple < b.to);
}

function sizeOf(paths: VoiceMemosPaths, m: MemoRow): number | null {
  if (!m.fileName || !m.fileAvailable) return null;
  try {
    return statSync(join(paths.dir, m.fileName)).size;
  } catch {
    return null;
  }
}

export function listMemos(paths: VoiceMemosPaths, q: { since?: string; until?: string; limit: number; offset: number }): Page<ListedMemo> {
  const bounds = dateBounds(q.since, q.until);
  const all = loadRows(paths).filter((m) => inRange(m, bounds));
  const page = paginate(all, q.offset, q.limit);
  return { ...page, items: page.items.map((m) => ({ ...m, sizeBytes: sizeOf(paths, m), hasTranscript: transcriptFor(paths, m).hasTranscript })) };
}

export interface SearchHit extends ListedMemo {
  matchedIn: Array<"title" | "transcript">;
  snippet?: string;
}

export function searchMemos(
  paths: VoiceMemosPaths,
  q: { query: string; scope: "all" | "title" | "transcript"; since?: string; until?: string; limit: number; offset: number },
): Page<SearchHit> & { transcriptsScanned: number } {
  const words = foldPlain(q.query).split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new InvalidInputError("query must contain at least one word");
  const bounds = dateBounds(q.since, q.until);
  const rows = loadRows(paths).filter((m) => inRange(m, bounds));
  const hits: SearchHit[] = [];
  let scanned = 0;
  for (const m of rows) {
    const title = foldPlain(m.title);
    const titleHasAll = q.scope !== "transcript" && words.every((w) => title.includes(w));
    let text: { folded: string; map: number[]; original: string } | null = null;
    let has = false;
    if (q.scope !== "title" && m.fileAvailable) {
      const t = transcriptFor(paths, m);
      scanned++;
      if (t.hasTranscript) {
        has = true;
        const original = segmentsToText(t.segments);
        text = { ...fold(original), original };
      }
    }
    // Words may be split between title and transcript: require every word in title OR transcript, in either.
    const inTitle = q.scope !== "transcript" ? words.filter((w) => title.includes(w)) : [];
    const inText = text ? words.filter((w) => text!.folded.includes(w)) : [];
    const textHasAll = text !== null && words.every((w) => inText.includes(w));
    if (!titleHasAll && !textHasAll && !words.every((w) => inTitle.includes(w) || inText.includes(w))) continue;
    const matchedIn: Array<"title" | "transcript"> = [];
    if (inTitle.length) matchedIn.push("title");
    if (inText.length) matchedIn.push("transcript");
    let snippet: string | undefined;
    if (text && inText.length) {
      const at = text.folded.indexOf(inText[0]!);
      const from = text.map[Math.max(0, at - 60)] ?? 0;
      const to = text.map[Math.min(text.map.length - 1, at + inText[0]!.length + 100)] ?? text.original.length;
      snippet = `${from > 0 ? "..." : ""}${text.original.slice(from, to).trim()}${to < text.original.length ? "..." : ""}`;
    }
    hits.push({ ...m, sizeBytes: sizeOf(paths, m), hasTranscript: has, matchedIn, snippet });
  }
  const page = paginate(hits, q.offset, q.limit);
  return { ...page, transcriptsScanned: scanned };
}

export function findMemo(paths: VoiceMemosPaths, id: string): MemoRow {
  const m = loadRows(paths).find((r) => r.id === id);
  if (!m) throw new NotFoundError(`No voice memo with id "${id}". Use voicememos_list to get ids.`);
  return m;
}

export interface TranscriptOut {
  memo: MemoRow;
  hasTranscript: boolean;
  reason?: string;
  locale?: string;
  text?: string;
  totalChars?: number;
  truncated?: boolean;
  segmentCount?: number;
}

export function getTranscript(paths: VoiceMemosPaths, id: string, opts: { withTimestamps: boolean; maxChars: number }): TranscriptOut {
  const memo = findMemo(paths, id);
  const t = transcriptFor(paths, memo);
  if (!t.hasTranscript) return { memo, hasTranscript: false, reason: t.reason };
  const full = opts.withTimestamps ? segmentsToTimedText(t.segments) : segmentsToText(t.segments);
  const truncated = full.length > opts.maxChars;
  return { memo, hasTranscript: true, locale: t.locale, text: truncated ? full.slice(0, opts.maxChars) : full, totalChars: full.length, truncated, segmentCount: t.segments.length };
}

// ---- export ------------------------------------------------------------------------------------------------

/** A plain file name: no separators, no leading dot, no NUL; the extension is dropped (the source's is re-added). */
export function sanitizeExportName(name: string): string {
  if (name === "" || /[\\/\0]/.test(name) || name.startsWith(".") || name.startsWith("~") || name.includes("..")) {
    throw new InvalidInputError(`Invalid fileName "${name}": use a plain file name without path separators.`);
  }
  const stem = name.replace(/\.(m4a|qta|mp4|mov)$/i, "").trim();
  if (stem === "") throw new InvalidInputError("fileName is empty");
  return stem.slice(0, 120);
}

function defaultStem(m: MemoRow): string {
  const t = m.title.replace(/[^\p{L}\p{N} ._-]+/gu, "_").replace(/^[._\s]+/, "").trim().slice(0, 80) || "memo";
  const d = m.date ? m.date.slice(0, 16).replace(/[-:]/g, "").replace("T", "-") : "undated";
  return `${t}-${d}`;
}

function ensureExportDir(paths: VoiceMemosPaths): void {
  if (paths.exportIsDefault) {
    mkdirSync(paths.exportDir, { recursive: true, mode: 0o700 });
    const st = lstatSync(paths.exportDir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new InvalidInputError(`${paths.exportDir} is not a plain directory; refusing to export there.`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new InvalidInputError(`${paths.exportDir} is owned by another user; refusing to export there.`);
    chmodSync(paths.exportDir, 0o700);
  } else mkdirSync(paths.exportDir, { recursive: true, mode: 0o700 });
}

export function exportMemo(paths: VoiceMemosPaths, id: string, fileName?: string): { memo: MemoRow; path: string; sizeBytes: number } {
  const memo = findMemo(paths, id);
  if (!memo.fileName) throw new NotFoundError("This memo has no audio file.");
  if (!memo.fileAvailable) throw new NotFoundError("The audio is not on this Mac (evicted to iCloud). Open Voice Memos to download it first.");
  const src = join(paths.dir, memo.fileName);
  // The source must really live inside the Recordings directory (no symlink or ".." escape).
  const realDir = wrapFs(() => realpathSync(paths.dir), paths.dir);
  const realSrc = wrapFs(() => realpathSync(src), src);
  if (!realSrc.startsWith(realDir + sep)) throw new InvalidInputError("Refusing to export a file outside the Recordings directory.");
  const stem = fileName !== undefined ? sanitizeExportName(fileName) : defaultStem(memo);
  const ext = extname(memo.fileName) || ".m4a";
  ensureExportDir(paths);
  for (let n = 1; n < 1000; n++) {
    const dest = join(paths.exportDir, `${stem}${n === 1 ? "" : `-${n}`}${ext}`);
    try {
      copyFileSync(realSrc, dest, constants.COPYFILE_EXCL); // never overwrites
      return { memo, path: dest, sizeBytes: statSync(dest).size };
    } catch (err) {
      if ((err as { code?: string }).code === "EEXIST") continue;
      throw err;
    }
  }
  throw new InvalidInputError("Too many exports with the same name; choose another fileName.");
}

// ---- status ------------------------------------------------------------------------------------------------

export interface StatusInfo {
  state: "ok" | "missing" | "denied";
  detail: string;
}

export function probe(paths: VoiceMemosPaths): StatusInfo {
  try {
    statSync(paths.dbPath);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "EACCES" || code === "EPERM") return { state: "denied", detail: `Cannot access ${paths.dbPath}.` };
    return { state: "missing", detail: `Voice Memos database not found at ${paths.dbPath}.` };
  }
  try {
    const db = openReadOnly(paths.dbPath, "Voice Memos");
    try {
      const n = query<{ n: number }>(db, "SELECT COUNT(*) AS n FROM ZCLOUDRECORDING")[0]?.n ?? 0;
      return { state: "ok", detail: `Voice Memos database readable (${n} memo(s)).` };
    } finally {
      db.close();
    }
  } catch (err) {
    if (err instanceof PermissionNeededError) return { state: "denied", detail: err.message };
    return { state: "missing", detail: `Voice Memos database unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }
}
