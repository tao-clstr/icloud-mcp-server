// Native macOS backend for Notes.
//  - READ: direct read-only access to NoteStore.sqlite (fast; AppleScript times out on hundreds of notes).
//  - WRITE: AppleScript through runAppleScript, user data only in argv.
// Usable without the MCP server: `createNativeBackend({ dbPath? })`.
import { closeSync, existsSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { appleSecondsToIso } from "../../lib/dates.js";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../lib/errors.js";
import { runAppleScript } from "../../lib/osascript.js";
import { openReadOnly, query } from "../../lib/sqlite.js";
import type {
  AppendInput, AttachmentList, AttachmentRef, BackendStatus, CreateInput, ExportAttachmentQuery, ExportedAttachment, FolderInfo, ListQuery, MoveInput,
  NoteAttachment, NoteDetail, NoteSummary, NoteTable, NotesBackend, Page, PinnedQuery, ReadTablesQuery, SearchHit, SearchPage, SearchQuery, SharedItem,
  SharedQuery, SharingInfo, TagInfo, TagPage, TagQuery, TablesResult, UpdateInput, ViewAttachmentQuery, ViewedAttachment, WriteOutcome,
} from "./backend.js";
import { copyToExportDir, INLINE_PREFIX, isImageFile, locateMediaFile, notFoundFile, parseShare, substituteInline, viewImageFile } from "./extras.js";
import { decodeNoteData, type DecodedNote } from "./protobuf.js";
import { decodeTable, tableToMarkdown } from "./table.js";
import { escapeHtml, textToHtml, toMarkdown, toPlainText } from "./render.js";
import { APPEND_SCRIPT, CREATE_SCRIPT, MOVE_SCRIPT, SCRIPT_TIMEOUT_SECONDS, UPDATE_SCRIPT } from "./scripts.js";

export interface NativeBackendOptions {
  /** Path of NoteStore.sqlite. Defaults to the standard Group Containers location. */
  dbPath?: string;
  /** Folder for exported attachments (apps.notes.exportDir). Defaults to a dedicated 0700 folder in the temp directory. */
  exportDir?: string;
}

export const FDA_INSTRUCTION =
  "Grant Full Disk Access to the app that launches this server (System Settings > Privacy & Security > Full Disk Access): your terminal, or the MCP host app (for example Claude Desktop). Some hosts start the server through a second binary (such as the node executable or a helper); if access is still denied, add that binary as well, then restart the host app.";
export const AUTOMATION_INSTRUCTION =
  "Allow the app that launches this server to control Notes: System Settings > Privacy & Security > Automation > enable Notes under that app. The first write may show a macOS prompt.";

export function defaultDbPath(): string {
  return join(homedir(), "Library", "Group Containers", "group.com.apple.notes", "NoteStore.sqlite");
}

const MAX_SCAN = 5000;

interface Schema {
  noteEnt: number;
  folderEnt: number;
  accountEnt: number | null;
  attachmentEnt: number | null;
  inlineEnt: number | null;
  cols: Set<string>;
  storeUuid: string | null;
}

const REQUIRED_OBJECT_COLUMNS = ["Z_PK", "Z_ENT", "ZTITLE1", "ZTITLE2", "ZFOLDER", "ZIDENTIFIER", "ZMODIFICATIONDATE1", "ZCREATIONDATE1"];

/** Detect the schema with PRAGMA table_info (column names vary across macOS versions). */
export function detectSchema(db: DatabaseSync): Schema {
  const cols = new Set(query<{ name: string }>(db, "PRAGMA table_info(ZICCLOUDSYNCINGOBJECT)").map((r) => r.name));
  const dataCols = new Set(query<{ name: string }>(db, "PRAGMA table_info(ZICNOTEDATA)").map((r) => r.name));
  if (cols.size === 0 || dataCols.size === 0) {
    throw new Error("Unrecognised Notes database schema: tables ZICCLOUDSYNCINGOBJECT / ZICNOTEDATA not found. This file does not look like NoteStore.sqlite.");
  }
  const missing = REQUIRED_OBJECT_COLUMNS.filter((c) => !cols.has(c)).concat(["ZNOTE", "ZDATA"].filter((c) => !dataCols.has(c)).map((c) => `ZICNOTEDATA.${c}`));
  if (missing.length > 0) {
    throw new Error(`Unrecognised Notes database schema (this macOS version is not supported yet): missing columns ${missing.join(", ")}.`);
  }
  let ents: { Z_NAME: string; Z_ENT: number }[] = [];
  try {
    ents = query(db, "SELECT Z_NAME, Z_ENT FROM Z_PRIMARYKEY");
  } catch {
    throw new Error("Unrecognised Notes database schema: table Z_PRIMARYKEY not found.");
  }
  const ent = (n: string): number | null => ents.find((e) => e.Z_NAME === n)?.Z_ENT ?? null;
  const noteEnt = ent("ICNote");
  const folderEnt = ent("ICFolder");
  if (noteEnt === null || folderEnt === null) throw new Error("Unrecognised Notes database schema: entities ICNote / ICFolder not found.");
  let storeUuid: string | null = null;
  try {
    storeUuid = query<{ Z_UUID: string }>(db, "SELECT Z_UUID FROM Z_METADATA LIMIT 1")[0]?.Z_UUID ?? null;
  } catch {
    storeUuid = null;
  }
  return { noteEnt, folderEnt, accountEnt: ent("ICAccount"), attachmentEnt: ent("ICAttachment"), inlineEnt: ent("ICInlineAttachment"), cols, storeUuid };
}

interface NoteRow {
  pk: number;
  id: string;
  title: string | null;
  snippet: string | null;
  created: number | null;
  modified: number | null;
  locked: number | null;
  pinned: number | null;
  fid: string | null;
  folder: string | null;
  account: string | null;
}

function toSummary(r: NoteRow): NoteSummary {
  const locked = !!r.locked;
  return {
    id: r.id,
    title: r.title ?? "",
    snippet: locked ? null : r.snippet ?? "",
    folder: r.folder ?? "",
    folderId: r.fid ?? "",
    account: r.account ?? "",
    createdAt: appleSecondsToIso(r.created),
    modifiedAt: appleSecondsToIso(r.modified),
    locked,
    pinned: !!r.pinned,
  };
}

/** Lower-case and strip diacritics so "cafe" matches "Café". */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();
}

class NativeNotesBackend implements NotesBackend {
  readonly id = "native";
  constructor(private readonly dbPath: string, private readonly exportDir?: string) {}

  private open(): DatabaseSync {
    if (!existsSync(this.dbPath)) {
      throw new Error(`Notes database not found at ${this.dbPath}. Is Notes set up on this Mac, or is apps.notes.dbPath wrong?`);
    }
    try {
      // A plain open() surfaces EACCES/EPERM (Full Disk Access) reliably; SQLite may only say "unable to open database file".
      closeSync(openSync(this.dbPath, "r"));
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "EACCES" || code === "EPERM") throw new PermissionNeededError("Notes", FDA_INSTRUCTION, `Cannot read the Notes database. ${FDA_INSTRUCTION}`);
      throw err;
    }
    try {
      return openReadOnly(this.dbPath, "Notes");
    } catch (err) {
      if (err instanceof PermissionNeededError) throw new PermissionNeededError("Notes", FDA_INSTRUCTION, `Cannot read the Notes database. ${FDA_INSTRUCTION}`);
      throw err;
    }
  }

  private withDb<T>(fn: (db: DatabaseSync, s: Schema) => T): T {
    const db = this.open();
    try {
      return fn(db, detectSchema(db));
    } finally {
      db.close();
    }
  }

  async status(): Promise<BackendStatus> {
    if (!existsSync(this.dbPath)) {
      return { available: false, permission: "unknown", detail: `Notes database not found at ${this.dbPath}.` };
    }
    try {
      return this.withDb((db, s) => {
        const n = query<{ c: number }>(db, "SELECT count(*) AS c FROM ZICCLOUDSYNCINGOBJECT WHERE Z_ENT = ?", [s.noteEnt])[0]?.c ?? 0;
        return { available: true, permission: "granted" as const, detail: `NoteStore readable (${n} note rows). Reads use SQLite; writes use AppleScript and need Automation permission for Notes (granted on first write).` };
      });
    } catch (err) {
      if (err instanceof PermissionNeededError) return { available: false, permission: "denied", detail: "Full Disk Access is missing.", fix: FDA_INSTRUCTION };
      return { available: false, permission: "unknown", detail: (err as Error).message };
    }
  }

  // ---- shared SQL pieces -------------------------------------------------------------------------------------------

  private selectNotes(s: Schema, extraWhere: string): string {
    const c = s.cols;
    const sel = [
      "n.Z_PK AS pk", "n.ZIDENTIFIER AS id", "n.ZTITLE1 AS title",
      c.has("ZSNIPPET") ? "n.ZSNIPPET AS snippet" : "NULL AS snippet",
      "n.ZCREATIONDATE1 AS created", "n.ZMODIFICATIONDATE1 AS modified",
      c.has("ZISPASSWORDPROTECTED") ? "n.ZISPASSWORDPROTECTED AS locked" : "0 AS locked",
      c.has("ZISPINNED") ? "n.ZISPINNED AS pinned" : "0 AS pinned",
      "f.ZIDENTIFIER AS fid", "f.ZTITLE2 AS folder",
      s.accountEnt !== null && c.has("ZOWNER") && c.has("ZNAME") ? "a.ZNAME AS account" : "NULL AS account",
    ];
    const accountJoin = s.accountEnt !== null && c.has("ZOWNER") && c.has("ZNAME")
      ? `LEFT JOIN ZICCLOUDSYNCINGOBJECT a ON a.Z_PK = f.ZOWNER AND a.Z_ENT = ${Number(s.accountEnt)}`
      : "";
    const del = c.has("ZMARKEDFORDELETION") ? "AND COALESCE(n.ZMARKEDFORDELETION, 0) = 0 AND COALESCE(f.ZMARKEDFORDELETION, 0) = 0" : "";
    // Folder type 1 = "Recently Deleted".
    const trash = c.has("ZFOLDERTYPE") ? "AND COALESCE(f.ZFOLDERTYPE, 0) <> 1" : "";
    return `SELECT ${sel.join(", ")} FROM ZICCLOUDSYNCINGOBJECT n
      JOIN ZICCLOUDSYNCINGOBJECT f ON f.Z_PK = n.ZFOLDER AND f.Z_ENT = ${Number(s.folderEnt)}
      ${accountJoin}
      WHERE n.Z_ENT = ${Number(s.noteEnt)} ${del} ${trash} ${extraWhere}`;
  }

  private filters(s: Schema, folder?: string, account?: string): { sql: string; params: string[] } {
    const parts: string[] = [];
    const params: string[] = [];
    if (folder) {
      parts.push("AND (LOWER(f.ZTITLE2) = LOWER(?) OR UPPER(f.ZIDENTIFIER) = UPPER(?))");
      params.push(folder, folder);
    }
    if (account) {
      if (s.accountEnt === null || !s.cols.has("ZOWNER") || !s.cols.has("ZNAME")) throw new InvalidInputError("Account filtering is not supported by this Notes database version.");
      parts.push("AND LOWER(a.ZNAME) = LOWER(?)");
      params.push(account);
    }
    return { sql: parts.join(" "), params };
  }

  // ---- reads -------------------------------------------------------------------------------------------------------

  async listFolders(): Promise<FolderInfo[]> {
    return this.withDb((db, s) => {
      const c = s.cols;
      const hasAcc = s.accountEnt !== null && c.has("ZOWNER") && c.has("ZNAME");
      const rows = query<{ pk: number; id: string; name: string | null; parent: number | null; account: string | null; type: number | null }>(db,
        `SELECT f.Z_PK AS pk, f.ZIDENTIFIER AS id, f.ZTITLE2 AS name, ${c.has("ZPARENT") ? "f.ZPARENT" : "NULL"} AS parent,
                ${hasAcc ? "a.ZNAME" : "NULL"} AS account, ${c.has("ZFOLDERTYPE") ? "f.ZFOLDERTYPE" : "0"} AS type
         FROM ZICCLOUDSYNCINGOBJECT f
         ${hasAcc ? `LEFT JOIN ZICCLOUDSYNCINGOBJECT a ON a.Z_PK = f.ZOWNER AND a.Z_ENT = ${Number(s.accountEnt)}` : ""}
         WHERE f.Z_ENT = ? ${c.has("ZMARKEDFORDELETION") ? "AND COALESCE(f.ZMARKEDFORDELETION, 0) = 0" : ""}`, [s.folderEnt]);
      const byPk = new Map(rows.map((r) => [r.pk, r]));
      const counts = new Map(query<{ f: number; c: number }>(db, this.countSql(s)).map((r) => [r.f, r.c]));
      const pathOf = (r: { name: string | null; parent: number | null }): string => {
        const names: string[] = [];
        let cur: typeof r | undefined = r;
        for (let i = 0; cur && i < 10; i++) {
          names.unshift(cur.name ?? "");
          cur = cur.parent !== null ? byPk.get(cur.parent) : undefined;
        }
        return names.join("/");
      };
      return rows
        .filter((r) => r.type !== 1 && r.type !== 3 && r.name !== null)
        .map((r) => ({ id: r.id, name: r.name ?? "", path: pathOf(r), account: r.account ?? "", noteCount: counts.get(r.pk) ?? 0 }))
        .sort((a, b) => a.account.localeCompare(b.account) || a.path.localeCompare(b.path));
    });
  }

  private countSql(s: Schema): string {
    const del = s.cols.has("ZMARKEDFORDELETION") ? "AND COALESCE(n.ZMARKEDFORDELETION, 0) = 0" : "";
    return `SELECT n.ZFOLDER AS f, count(*) AS c FROM ZICCLOUDSYNCINGOBJECT n WHERE n.Z_ENT = ${Number(s.noteEnt)} ${del} GROUP BY n.ZFOLDER`;
  }

  async listNotes(q: ListQuery): Promise<Page<NoteSummary>> {
    return this.withDb((db, s) => {
      const f = this.filters(s, q.folder, q.account);
      const base = this.selectNotes(s, f.sql);
      const total = query<{ c: number }>(db, `SELECT count(*) AS c FROM (${base})`, f.params)[0]?.c ?? 0;
      const order = q.sort === "created" ? "created" : "modified";
      const rows = query<NoteRow>(db, `${base} ORDER BY n.Z${order === "created" ? "CREATIONDATE1" : "MODIFICATIONDATE1"} DESC, n.Z_PK DESC LIMIT ? OFFSET ?`, [...f.params, q.limit, q.offset]);
      return { items: rows.map(toSummary), offset: q.offset, limit: q.limit, total, hasMore: q.offset + rows.length < total };
    });
  }

  private decodeBody(db: DatabaseSync, pk: number): DecodedNote {
    const row = query<{ ZDATA: Uint8Array | null }>(db, "SELECT ZDATA FROM ZICNOTEDATA WHERE ZNOTE = ? LIMIT 1", [pk])[0];
    if (!row || !row.ZDATA) throw new Error("note has no body data");
    return decodeNoteData(row.ZDATA);
  }

  async searchNotes(q: SearchQuery): Promise<SearchPage> {
    const terms = fold(q.query).split(/\s+/).filter(Boolean);
    if (terms.length === 0) throw new InvalidInputError("query must not be empty");
    return this.withDb((db, s) => {
      const f = this.filters(s, q.folder, q.account);
      const rows = query<NoteRow>(db, `${this.selectNotes(s, f.sql)} ORDER BY n.ZMODIFICATIONDATE1 DESC, n.Z_PK DESC LIMIT ${MAX_SCAN}`, f.params);
      const wanted = q.offset + q.limit + 1;
      const hits: SearchHit[] = [];
      let scanned = 0;
      for (const r of rows) {
        scanned++;
        const title = fold(r.title ?? "");
        let hit: SearchHit | null = null;
        if (terms.every((t) => title.includes(t))) {
          hit = { ...toSummary(r), matchedIn: "title", excerpt: null };
        } else if (!r.locked) {
          try {
            const text = toPlainText(this.decodeBody(db, r.pk));
            const folded = fold(text);
            // fold() can change string length for exotic characters; only slice when lengths agree.
            if (terms.every((t) => folded.includes(t) || title.includes(t))) {
              hit = { ...toSummary(r), matchedIn: "body", excerpt: folded.length === text.length ? excerptAround(text, folded.indexOf(terms[0]!), terms[0]!.length) : null };
            }
          } catch {
            // undecodable body: fall back to the stored snippet
            if (terms.every((t) => fold(r.snippet ?? "").includes(t) || title.includes(t))) hit = { ...toSummary(r), matchedIn: "body", excerpt: null };
          }
        }
        if (hit) hits.push(hit);
        if (hits.length >= wanted) break;
      }
      const page = hits.slice(q.offset, q.offset + q.limit);
      return { items: page, offset: q.offset, limit: q.limit, hasMore: hits.length > q.offset + q.limit, scanned, scanCapped: rows.length >= MAX_SCAN && scanned >= rows.length };
    });
  }

  /** Resolve a UUID (ZIDENTIFIER) or an AppleScript `x-coredata://.../ICNote/pN` id to a live note row. */
  private resolve(db: DatabaseSync, s: Schema, ref: string): NoteRow {
    const m = /\/ICNote\/p(\d+)$/.exec(ref.trim());
    const where = m ? "AND n.Z_PK = ?" : "AND UPPER(n.ZIDENTIFIER) = UPPER(?)";
    const row = query<NoteRow>(db, `${this.selectNotes(s, where)} LIMIT 1`, [m ? Number(m[1]) : ref.trim()])[0];
    if (!row) throw new NotFoundError(`No note with id "${ref}" (it may be in Recently Deleted, or the database has not caught up with a very recent change).`);
    return row;
  }

  private attachmentsOf(db: DatabaseSync, s: Schema, pk: number): NoteAttachment[] {
    if (s.attachmentEnt === null || !s.cols.has("ZNOTE")) return [];
    const c = s.cols;
    const del = c.has("ZMARKEDFORDELETION") ? "AND COALESCE(a.ZMARKEDFORDELETION, 0) = 0" : "";
    const join = c.has("ZMEDIA") ? "LEFT JOIN ZICCLOUDSYNCINGOBJECT m ON m.Z_PK = a.ZMEDIA" : "";
    const name = [c.has("ZMEDIA") && c.has("ZFILENAME") ? "m.ZFILENAME" : null, c.has("ZFILENAME") ? "a.ZFILENAME" : null, c.has("ZTITLE") ? "a.ZTITLE" : null].filter(Boolean);
    const size = [c.has("ZMEDIA") && c.has("ZFILESIZE") ? "NULLIF(m.ZFILESIZE, 0)" : null, c.has("ZFILESIZE") ? "NULLIF(a.ZFILESIZE, 0)" : null].filter(Boolean);
    const rows = query<{ name: string | null; type: string | null; size: number | null }>(db,
      `SELECT ${name.length ? `COALESCE(${name.join(", ")})` : "NULL"} AS name, ${c.has("ZTYPEUTI") ? "a.ZTYPEUTI" : "NULL"} AS type,
              ${size.length ? `COALESCE(${size.join(", ")})` : "NULL"} AS size
       FROM ZICCLOUDSYNCINGOBJECT a ${join} WHERE a.Z_ENT = ? AND a.ZNOTE = ? ${del} ORDER BY a.Z_PK`, [s.attachmentEnt, pk]);
    return rows.map((r) => ({ name: r.name, type: r.type, size: r.size === null ? null : Number(r.size) }));
  }

  async readNote(id: string, maxChars: number): Promise<NoteDetail> {
    return this.withDb((db, s) => {
      const row = this.resolve(db, s, id);
      const base = toSummary(row);
      const attachments = this.attachmentsOf(db, s, row.pk);
      if (base.locked) {
        return { ...base, text: null, markdown: null, truncated: false, textLength: null, attachments: [] };
      }
      try {
        const note = substituteInline(this.decodeBody(db, row.pk), this.inlineAlt(db, s, row.pk));
        const text = toPlainText(note);
        const markdown = toMarkdown(note);
        const truncated = text.length > maxChars || markdown.length > maxChars;
        return {
          ...base, text: text.slice(0, maxChars), markdown: markdown.slice(0, maxChars), truncated, textLength: text.length, attachments,
        };
      } catch (err) {
        return { ...base, text: null, markdown: null, truncated: false, textLength: null, attachments, bodyError: `Body could not be decoded: ${(err as Error).message}` };
      }
    });
  }

  // ---- writes ------------------------------------------------------------------------------------------------------

  /** Look up a note for writing and compute its AppleScript id. Rejects locked notes. */
  private target(ref: string): { uuid: string; nativeId: string; title: string; attachmentCount: number } {
    return this.withDb((db, s) => {
      const row = this.resolve(db, s, ref);
      if (row.locked) throw new InvalidInputError("This note is password protected and cannot be modified.");
      if (!s.storeUuid) throw new Error("Cannot determine the Notes store identifier needed to address the note in AppleScript.");
      return {
        uuid: row.id,
        nativeId: `x-coredata://${s.storeUuid}/ICNote/p${row.pk}`,
        title: row.title ?? "",
        attachmentCount: this.attachmentsOf(db, s, row.pk).length,
      };
    });
  }

  private async script(script: string, args: string[]): Promise<{ dryRun: boolean; out: unknown; script: string; args: string[] }> {
    try {
      const out = await runAppleScript(script, args, { timeoutMs: (SCRIPT_TIMEOUT_SECONDS + 15) * 1000 });
      const dryRun = typeof out === "object" && out !== null && (out as { dryRun?: boolean }).dryRun === true;
      return { dryRun, out, script, args };
    } catch (err) {
      if (err instanceof PermissionNeededError) throw new PermissionNeededError("Notes", AUTOMATION_INSTRUCTION, `Notes automation was denied. ${AUTOMATION_INSTRUCTION}`);
      const msg = err instanceof Error ? err.message : String(err);
      if (/-1728|can.t get (folder|account|note)/i.test(msg)) throw new NotFoundError(`Notes could not find the requested note, folder or account (${msg.slice(0, 200)}).`);
      throw err;
    }
  }

  private outcome(r: { dryRun: boolean; out: unknown; script: string; args: string[] }, uuid: string | null, title: string | null): WriteOutcome {
    if (r.dryRun) return { dryRun: true, id: uuid, nativeId: null, title, script: r.script, args: r.args };
    const o = (typeof r.out === "object" && r.out !== null ? r.out : {}) as { id?: string; name?: string };
    const nativeId = o.id ?? null;
    let id = uuid;
    if (!id && nativeId) {
      try {
        id = this.withDb((db, s) => this.resolve(db, s, nativeId).id);
      } catch {
        id = null; // the database may not have caught up yet
      }
    }
    return { dryRun: false, id, nativeId, title: o.name ?? title };
  }

  async createNote(i: CreateInput): Promise<WriteOutcome> {
    const html = `<div><h1>${escapeHtml(i.title.replace(/\s*\n\s*/g, " "))}</h1></div>${i.body === "" ? "" : textToHtml(i.body)}`;
    const r = await this.script(CREATE_SCRIPT, [html, i.folder ?? "", i.account ?? ""]);
    return this.outcome(r, null, i.title);
  }

  async updateNote(i: UpdateInput): Promise<WriteOutcome> {
    const t = this.target(i.id);
    if (t.attachmentCount > 0 && !i.dropAttachments) {
      throw new InvalidInputError(`This note has ${t.attachmentCount} attachment(s) that replacing the body would remove. Use notes_append, or pass dropAttachments: true to confirm.`);
    }
    const titleHtml = i.title === undefined ? "" : escapeHtml(i.title.replace(/\s*\n\s*/g, " "));
    const r = await this.script(UPDATE_SCRIPT, [t.nativeId, titleHtml, textToHtml(i.body)]);
    return this.outcome(r, t.uuid, i.title ?? t.title);
  }

  async appendToNote(i: AppendInput): Promise<WriteOutcome> {
    const t = this.target(i.id);
    if (t.attachmentCount > 0) {
      // Appending rewrites the whole HTML body, which would duplicate embedded attachments.
      throw new InvalidInputError(`This note has ${t.attachmentCount} attachment(s); appending would rewrite its body and duplicate them. Create a new note or edit it in the Notes app.`);
    }
    const r = await this.script(APPEND_SCRIPT, [t.nativeId, textToHtml(i.text)]);
    return this.outcome(r, t.uuid, t.title);
  }

  async moveNote(i: MoveInput): Promise<WriteOutcome> {
    const t = this.target(i.id);
    const r = await this.script(MOVE_SCRIPT, [t.nativeId, i.folder, i.account ?? ""]);
    return this.outcome(r, t.uuid, t.title);
  }

  // ---- read-only extras: inline attachments, sharing, attachment files, tables, tags, pinned ----------------------------

  /** Text of inline attachments (hashtags, mentions, calculation results) of a note, keyed by attachment identifier. */
  private inlineAlt(db: DatabaseSync, s: Schema, notePk: number): Map<string, string> {
    const m = new Map<string, string>();
    if (s.inlineEnt === null || !s.cols.has("ZNOTE1") || !s.cols.has("ZALTTEXT") || !s.cols.has("ZTYPEUTI1")) return m;
    const rows = query<{ id: string | null; alt: string | null }>(db,
      "SELECT ZIDENTIFIER AS id, ZALTTEXT AS alt FROM ZICCLOUDSYNCINGOBJECT WHERE Z_ENT = ? AND ZNOTE1 = ? AND ZALTTEXT IS NOT NULL AND ZTYPEUTI1 LIKE ?",
      [s.inlineEnt, notePk, `${INLINE_PREFIX}%`]);
    for (const r of rows) if (r.id && r.alt) m.set(r.id, r.alt);
    return m;
  }

  private requireCols(s: Schema, cols: string[], what: string): void {
    const missing = cols.filter((c) => !s.cols.has(c));
    if (missing.length > 0) throw new Error(`${what} is not supported by this Notes database version (missing columns ${missing.join(", ")}).`);
  }

  async listShared(q: SharedQuery): Promise<Page<SharedItem>> {
    return this.withDb((db, s) => {
      this.requireCols(s, ["ZSERVERSHAREDATA"], "Sharing information");
      const c = s.cols;
      const hasAcc = s.accountEnt !== null && c.has("ZOWNER") && c.has("ZNAME");
      const ents = q.kind === "notes" ? [s.noteEnt] : q.kind === "folders" ? [s.folderEnt] : [s.noteEnt, s.folderEnt];
      const del = c.has("ZMARKEDFORDELETION") ? "AND COALESCE(o.ZMARKEDFORDELETION, 0) = 0 AND COALESCE(f.ZMARKEDFORDELETION, 0) = 0" : "";
      const trash = c.has("ZFOLDERTYPE") ? "AND COALESCE(f.ZFOLDERTYPE, 0) <> 1" : "";
      const from = `FROM ZICCLOUDSYNCINGOBJECT o
        JOIN ZICCLOUDSYNCINGOBJECT f ON f.Z_ENT = ${Number(s.folderEnt)} AND f.Z_PK = CASE WHEN o.Z_ENT = ${Number(s.folderEnt)} THEN o.Z_PK ELSE o.ZFOLDER END
        ${hasAcc ? `LEFT JOIN ZICCLOUDSYNCINGOBJECT a ON a.Z_PK = f.ZOWNER AND a.Z_ENT = ${Number(s.accountEnt)}` : ""}
        WHERE o.Z_ENT IN (${ents.map(Number).join(",")}) AND (o.ZSERVERSHAREDATA IS NOT NULL OR f.ZSERVERSHAREDATA IS NOT NULL) ${del} ${trash}`;
      const total = query<{ c: number }>(db, `SELECT count(*) AS c ${from}`)[0]?.c ?? 0;
      const rows = query<{ ent: number; id: string; title: string | null; modified: number | null; locked: number | null; own: Uint8Array | null; fshare: Uint8Array | null; folder: string | null; fid: string | null; account: string | null }>(db,
        `SELECT o.Z_ENT AS ent, o.ZIDENTIFIER AS id, COALESCE(o.ZTITLE1, o.ZTITLE2) AS title, o.ZMODIFICATIONDATE1 AS modified,
                ${c.has("ZISPASSWORDPROTECTED") ? "o.ZISPASSWORDPROTECTED" : "0"} AS locked, o.ZSERVERSHAREDATA AS own, f.ZSERVERSHAREDATA AS fshare,
                f.ZTITLE2 AS folder, f.ZIDENTIFIER AS fid, ${hasAcc ? "a.ZNAME" : "NULL"} AS account
         ${from} ORDER BY (o.Z_ENT = ${Number(s.folderEnt)}) DESC, o.ZMODIFICATIONDATE1 DESC, o.Z_PK DESC LIMIT ? OFFSET ?`, [q.limit, q.offset]);
      const items: SharedItem[] = rows.map((r) => {
        const isFolder = r.ent === s.folderEnt;
        const blob = r.own ?? r.fshare;
        let sharing: SharingInfo | null = null;
        let sharingError: string | undefined;
        try {
          if (!blob) throw new Error("no share data");
          sharing = parseShare(blob);
        } catch (err) {
          sharingError = `Share data could not be decoded: ${(err as Error).message}`;
        }
        return {
          kind: isFolder ? "folder" : "note", id: r.id, title: r.title ?? "", folder: r.folder ?? "", folderId: r.fid ?? "", account: r.account ?? "",
          modifiedAt: appleSecondsToIso(r.modified), locked: !!r.locked, viaFolder: !isFolder && !r.own, sharing, ...(sharingError ? { sharingError } : {}),
        };
      });
      return { items, offset: q.offset, limit: q.limit, total, hasMore: q.offset + rows.length < total };
    });
  }

  private attachmentRows(db: DatabaseSync, s: Schema, notePk: number): (NoteAttachment & { id: string; media: { id: string | null; generation: string | null; fileName: string | null } | null; pk: number })[] {
    if (s.attachmentEnt === null || !s.cols.has("ZNOTE")) return [];
    const c = s.cols;
    const del = c.has("ZMARKEDFORDELETION") ? "AND COALESCE(a.ZMARKEDFORDELETION, 0) = 0" : "";
    const hasMedia = c.has("ZMEDIA");
    const name = [hasMedia && c.has("ZFILENAME") ? "m.ZFILENAME" : null, c.has("ZFILENAME") ? "a.ZFILENAME" : null, c.has("ZTITLE") ? "a.ZTITLE" : null].filter(Boolean);
    const size = [hasMedia && c.has("ZFILESIZE") ? "NULLIF(m.ZFILESIZE, 0)" : null, c.has("ZFILESIZE") ? "NULLIF(a.ZFILESIZE, 0)" : null].filter(Boolean);
    const rows = query<{ pk: number; id: string | null; name: string | null; type: string | null; size: number | null; mid: string | null; gen: string | null; mname: string | null; hasm: number | null }>(db,
      `SELECT a.Z_PK AS pk, a.ZIDENTIFIER AS id, ${name.length ? `COALESCE(${name.join(", ")})` : "NULL"} AS name, ${c.has("ZTYPEUTI") ? "a.ZTYPEUTI" : "NULL"} AS type,
              ${size.length ? `COALESCE(${size.join(", ")})` : "NULL"} AS size,
              ${hasMedia ? "m.ZIDENTIFIER" : "NULL"} AS mid, ${hasMedia && c.has("ZGENERATION1") ? "m.ZGENERATION1" : "NULL"} AS gen,
              ${hasMedia && c.has("ZFILENAME") ? "m.ZFILENAME" : "NULL"} AS mname, ${hasMedia ? "a.ZMEDIA IS NOT NULL" : "0"} AS hasm
       FROM ZICCLOUDSYNCINGOBJECT a ${hasMedia ? "LEFT JOIN ZICCLOUDSYNCINGOBJECT m ON m.Z_PK = a.ZMEDIA" : ""}
       WHERE a.Z_ENT = ? AND a.ZNOTE = ? ${del} ORDER BY a.Z_PK`, [s.attachmentEnt, notePk]);
    return rows.map((r) => ({
      pk: r.pk, id: r.id ?? String(r.pk), name: r.name, type: r.type, size: r.size === null ? null : Number(r.size),
      media: r.hasm ? { id: r.mid, generation: r.gen, fileName: r.mname } : null,
    }));
  }

  private kindOf(type: string | null): AttachmentRef["kind"] {
    const t = (type ?? "").toLowerCase();
    if (t === "com.apple.notes.table") return "table";
    if (/^public\.(jpeg|png|heic|heif|tiff|gif|image)/.test(t) || t.includes("image")) return "image";
    if (t === "com.adobe.pdf") return "pdf";
    if (/audio|m4a|mp3/.test(t)) return "audio";
    if (/movie|video|mpeg-4|quicktime/.test(t)) return "video";
    return "other";
  }

  private pickAttachment<T extends { id: string }>(rows: T[], sel: string): T & { index: number } {
    const ref = sel.trim();
    let i = rows.findIndex((r) => r.id.toUpperCase() === ref.toUpperCase());
    if (i < 0 && /^\d{1,4}$/.test(ref)) i = Number(ref) - 1;
    const hit = rows[i];
    if (i < 0 || !hit) throw new NotFoundError(`No attachment "${ref}" in this note. Use notes_list_attachments to see the attachment ids and positions.`);
    return { ...hit, index: i + 1 };
  }

  async listAttachments(noteId: string): Promise<AttachmentList> {
    return this.withDb((db, s) => {
      const row = this.resolve(db, s, noteId);
      if (row.locked) return { noteId: row.id, title: row.title ?? "", locked: true, attachments: [] };
      const attachments = this.attachmentRows(db, s, row.pk).map((a, i): AttachmentRef => ({
        index: i + 1, id: a.id, name: a.name, type: a.type, size: a.size, kind: this.kindOf(a.type),
        hasFile: a.media !== null && locateMediaFile(this.dbPath, a.media) !== null,
      }));
      return { noteId: row.id, title: row.title ?? "", locked: false, attachments };
    });
  }

  /** Resolve a (note, attachment) pair to a validated file inside the Notes container. Locked notes are refused. */
  private attachmentFile(noteId: string, sel: string): { file: string; id: string; name: string | null; type: string | null } {
    return this.withDb((db, s) => {
      const row = this.resolve(db, s, noteId);
      if (row.locked) throw new InvalidInputError("This note is password protected; its attachments are not available (this server never unlocks notes).");
      const a = this.pickAttachment(this.attachmentRows(db, s, row.pk), sel);
      if (!a.media) throw new NotFoundError("This attachment has no separate file (tables, drawings and scans are stored inside the database; use notes_read_table for tables).");
      const file = locateMediaFile(this.dbPath, a.media);
      if (!file) throw notFoundFile();
      return { file, id: a.id, name: a.name ?? a.media.fileName, type: a.type };
    });
  }

  async exportAttachment(q: ExportAttachmentQuery): Promise<ExportedAttachment> {
    const a = this.attachmentFile(q.id, q.attachment);
    const out = copyToExportDir(a.file, { exportDir: q.exportDir ?? this.exportDir, fileName: q.fileName, defaultName: `${a.id}-${a.name ?? "attachment"}`, maxBytes: q.maxBytes });
    return { ...out, attachmentId: a.id };
  }

  async viewAttachment(q: ViewAttachmentQuery): Promise<ViewedAttachment> {
    const a = this.attachmentFile(q.id, q.attachment);
    if (!isImageFile(a.file, a.type)) throw new InvalidInputError(`Not an image (${a.type ?? "unknown type"}). Use notes_export_attachment to copy other files.`);
    const v = await viewImageFile(a.file, { maxBytes: q.maxBytes, maxDimension: q.maxDimension });
    return { attachmentId: a.id, ...v };
  }

  async readTables(q: ReadTablesQuery): Promise<TablesResult> {
    return this.withDb((db, s) => {
      const row = this.resolve(db, s, q.id);
      if (row.locked) return { noteId: row.id, title: row.title ?? "", locked: true, tables: [] };
      this.requireCols(s, ["ZMERGEABLEDATA1"], "Table decoding");
      const all = this.attachmentRows(db, s, row.pk).map((a, i) => ({ ...a, index: i + 1 }));
      const wanted = q.attachment !== undefined ? [this.pickAttachment(all, q.attachment)] : all;
      const tables: NoteTable[] = [];
      for (const a of wanted.filter((x) => (x.type ?? "") === "com.apple.notes.table")) {
        const blob = query<{ d: Uint8Array | null }>(db, "SELECT ZMERGEABLEDATA1 AS d FROM ZICCLOUDSYNCINGOBJECT WHERE Z_PK = ?", [a.pk])[0]?.d;
        try {
          if (!blob) throw new Error("no table data");
          const t = decodeTable(blob);
          const keep = Math.max(1, Math.floor(q.maxCells / t.columnCount));
          const shown = { ...t, cells: t.cells.slice(0, keep) };
          tables.push({ attachmentId: a.id, index: a.index, rows: t.rowCount, columns: t.columnCount, cells: shown.cells, markdown: tableToMarkdown(shown), truncated: keep < t.rowCount });
        } catch (err) {
          tables.push({ attachmentId: a.id, index: a.index, rows: 0, columns: 0, cells: [], markdown: "", truncated: false, error: `Table could not be decoded: ${(err as Error).message}` });
        }
      }
      if (q.attachment !== undefined && wanted.length > 0 && tables.length === 0) throw new InvalidInputError("That attachment is not a table.");
      return { noteId: row.id, title: row.title ?? "", locked: false, tables };
    });
  }

  /** Hashtag rows: inline attachments of type ...inlinetextattachment.hashtag, linked to their note through ZNOTE1. */
  private tagRows(db: DatabaseSync, s: Schema): { notePk: number; key: string; label: string }[] {
    if (s.inlineEnt === null) return [];
    this.requireCols(s, ["ZNOTE1", "ZALTTEXT", "ZTYPEUTI1"], "Tags");
    const del = s.cols.has("ZMARKEDFORDELETION") ? "AND COALESCE(n.ZMARKEDFORDELETION, 0) = 0 AND COALESCE(i.ZMARKEDFORDELETION, 0) = 0" : "";
    const rows = query<{ pk: number; tok: string | null; alt: string | null }>(db,
      `SELECT n.Z_PK AS pk, ${s.cols.has("ZTOKENCONTENTIDENTIFIER") ? "i.ZTOKENCONTENTIDENTIFIER" : "NULL"} AS tok, i.ZALTTEXT AS alt
       FROM ZICCLOUDSYNCINGOBJECT i JOIN ZICCLOUDSYNCINGOBJECT n ON n.Z_PK = i.ZNOTE1 AND n.Z_ENT = ${Number(s.noteEnt)}
       WHERE i.Z_ENT = ? AND i.ZTYPEUTI1 = ? ${del}`, [s.inlineEnt, `${INLINE_PREFIX}hashtag`]);
    return rows.flatMap((r) => {
      const label = (r.alt ?? r.tok ?? "").replace(/^#/, "").trim();
      return label ? [{ notePk: r.pk, key: label.toLowerCase(), label }] : [];
    });
  }

  async listTags(q: TagQuery): Promise<TagPage> {
    return this.withDb((db, s) => {
      const rows = this.tagRows(db, s);
      if (q.tag !== undefined) {
        const key = q.tag.replace(/^#/, "").trim().toLowerCase();
        const pks = [...new Set(rows.filter((r) => r.key === key).map((r) => r.notePk))];
        const label = rows.find((r) => r.key === key)?.label ?? q.tag.replace(/^#/, "");
        const base = this.selectNotes(s, pks.length ? `AND n.Z_PK IN (${pks.map(Number).join(",")})` : "AND 0");
        const total = query<{ c: number }>(db, `SELECT count(*) AS c FROM (${base})`)[0]?.c ?? 0;
        const items = query<NoteRow>(db, `${base} ORDER BY n.ZMODIFICATIONDATE1 DESC, n.Z_PK DESC LIMIT ? OFFSET ?`, [q.limit, q.offset]).map(toSummary);
        const notes: Page<NoteSummary> = { items, offset: q.offset, limit: q.limit, total, hasMore: q.offset + items.length < total };
        return { tags: total > 0 ? [{ tag: label, noteCount: total }] : [], notes, offset: q.offset, limit: q.limit, hasMore: notes.hasMore };
      }
      const by = new Map<string, { label: string; notes: Set<number> }>();
      for (const r of rows) {
        const e = by.get(r.key) ?? { label: r.label, notes: new Set<number>() };
        e.notes.add(r.notePk);
        by.set(r.key, e);
      }
      const tags: TagInfo[] = [...by.values()].map((e) => ({ tag: e.label, noteCount: e.notes.size })).sort((a, b) => b.noteCount - a.noteCount || a.tag.localeCompare(b.tag));
      const page = tags.slice(q.offset, q.offset + q.limit);
      return { tags: page, offset: q.offset, limit: q.limit, hasMore: q.offset + page.length < tags.length };
    });
  }

  async listPinned(q: PinnedQuery): Promise<Page<NoteSummary>> {
    return this.withDb((db, s) => {
      this.requireCols(s, ["ZISPINNED"], "Pinned notes");
      const f = this.filters(s, undefined, q.account);
      const base = this.selectNotes(s, `AND n.ZISPINNED = 1 ${f.sql}`);
      const total = query<{ c: number }>(db, `SELECT count(*) AS c FROM (${base})`, f.params)[0]?.c ?? 0;
      const rows = query<NoteRow>(db, `${base} ORDER BY n.ZMODIFICATIONDATE1 DESC, n.Z_PK DESC LIMIT ? OFFSET ?`, [...f.params, q.limit, q.offset]);
      return { items: rows.map(toSummary), offset: q.offset, limit: q.limit, total, hasMore: q.offset + rows.length < total };
    });
  }
}

function excerptAround(text: string, at: number, len: number): string | null {
  if (at < 0) return null;
  const start = Math.max(0, at - 60);
  const end = Math.min(text.length, at + len + 60);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ")}${end < text.length ? "…" : ""}`;
}

/** Create the native macOS backend. Works without the MCP server. */
export function createNativeBackend(options: NativeBackendOptions = {}): NotesBackend {
  return new NativeNotesBackend(options.dbPath ?? defaultDbPath(), options.exportDir);
}
