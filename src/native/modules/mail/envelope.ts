// Read-only access to Mail's "Envelope Index" SQLite database (the `V*` folder is private and versioned by Apple).
// Columns are detected with PRAGMA table_info so a missing optional column degrades a feature instead of failing.
import { closeSync, existsSync, openSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { InvalidInputError, PermissionNeededError } from "../../lib/errors.js";
import { openReadOnly, query, type DatabaseSync } from "../../lib/sqlite.js";
import { parseIso } from "../../lib/dates.js";
import type { MailFolder } from "./backend.js";

export const FDA_INSTRUCTION =
  "Grant Full Disk Access to the host app that runs this server (your terminal, editor or MCP client) in System Settings > Privacy & Security > Full Disk Access, then restart it. ~/Library/Mail is additionally protected by macOS, so a normal file permission is not enough.";

type Row = Record<string, unknown>;

export interface Schema {
  hasSummaries: boolean;
  hasAttachments: boolean;
  hasRecipients: boolean;
  hasComment: boolean;
  hasHeaderId: boolean;
  hasPrefix: boolean;
  hasSize: boolean;
  /** Names of required columns that are missing (empty when supported). */
  missing: string[];
}

const REQUIRED: Record<string, string[]> = {
  messages: ["ROWID", "subject", "sender", "date_received", "mailbox", "read", "flagged", "deleted"],
  subjects: ["ROWID", "subject"],
  addresses: ["ROWID", "address"],
  mailboxes: ["ROWID", "url"],
};

export interface MailboxInfo {
  id: number;
  url: string;
  scheme: string;
  /** Account directory / identifier as it appears in the URL host (upper-cased UUID for Mail accounts). */
  accountKey: string;
  segments: string[];
}

export interface MessageRow {
  id: number;
  mailboxId: number;
  subject: string;
  senderAddress: string;
  senderName: string;
  date: number;
  seen: boolean;
  flagged: boolean;
  hasAttachments: boolean;
  messageIdHeader?: string;
  preview?: string;
  size?: number;
}

export interface RecipientRow { message: number; type: number; address: string; name: string }

/** Locate the newest `~/Library/Mail/V*` Envelope Index. Throws PermissionNeededError / Error with a clear message. */
export function defaultDbPath(home = homedir()): string {
  const mailDir = join(home, "Library", "Mail");
  let names: string[];
  try {
    names = readdirSync(mailDir);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "EPERM" || code === "EACCES") throw new PermissionNeededError("Full Disk Access", FDA_INSTRUCTION, `Cannot read ${mailDir}. ${FDA_INSTRUCTION}`);
    throw new Error("Mail data folder not found. Has Mail been set up on this Mac?");
  }
  const versions = names.filter((n) => /^V\d+$/.test(n)).sort((a, b) => parseInt(b.slice(1), 10) - parseInt(a.slice(1), 10));
  for (const v of versions) {
    const p = join(mailDir, v, "MailData", "Envelope Index");
    if (existsSync(p)) return p;
  }
  throw new Error("No Envelope Index found under the Mail data folder. Open Mail once and add an account.");
}

/** Root of the versioned folder (`.../V10`) from the database path. */
export function mailRootFromDb(dbPath: string): string {
  return dirname(dirname(dbPath));
}

export function parseMailboxUrl(id: number, url: string): MailboxInfo | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/]*)\/?(.*)$/.exec(url);
  if (!m) return null;
  let host = m[2]!;
  let segs: string[];
  try {
    host = decodeURIComponent(host);
    segs = m[3]!.split("/").filter((s) => s !== "").map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  if (segs.length === 0) return null;
  const accountKey = /^[0-9a-fA-F-]{36}$/.test(host) ? host.toUpperCase() : host;
  return { id, url, scheme: m[1]!.toLowerCase(), accountKey, segments: segs };
}

function likePattern(s: string): string {
  return `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export function specialUseOf(name: string): MailFolder["specialUse"] | undefined {
  const n = name.trim().toLowerCase();
  if (n === "inbox") return "inbox";
  if (["sent", "sent messages", "sent items", "sent mail"].includes(n)) return "sent";
  if (["drafts", "draft"].includes(n)) return "drafts";
  if (["trash", "deleted messages", "deleted items", "bin"].includes(n)) return "trash";
  if (["junk", "junk e-mail", "junk email", "spam"].includes(n)) return "junk";
  if (["archive", "archives", "all mail"].includes(n)) return n === "all mail" ? "all" : "archive";
  return undefined;
}

export class EnvelopeIndex {
  readonly schema: Schema;

  private constructor(private readonly db: DatabaseSync) {
    this.schema = EnvelopeIndex.detect(db);
  }

  static open(path: string): EnvelopeIndex {
    let db: DatabaseSync;
    try {
      db = openReadOnly(path, "Mail");
    } catch (err) {
      if (err instanceof PermissionNeededError) throw new PermissionNeededError("Full Disk Access", FDA_INSTRUCTION, `Cannot read the Mail database. ${FDA_INSTRUCTION}`);
      // SQLite reports "unable to open database file" for both a missing file and a denied one: ask the filesystem.
      let code: string | undefined;
      try { closeSync(openSync(path, "r")); } catch (e) { code = (e as { code?: string }).code; }
      if (code === "EPERM" || code === "EACCES") throw new PermissionNeededError("Full Disk Access", FDA_INSTRUCTION, `Cannot read the Mail database. ${FDA_INSTRUCTION}`);
      if (code === "ENOENT" || code === "ENOTDIR") throw new Error("Mail database not found at the configured location. Has Mail been set up on this Mac?");
      throw err;
    }
    const idx = new EnvelopeIndex(db);
    if (idx.schema.missing.length > 0) {
      db.close();
      throw new Error(`Unsupported Mail database layout (missing: ${idx.schema.missing.join(", ")}). Mail's private format changes between macOS versions.`);
    }
    return idx;
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }

  private static columns(db: DatabaseSync, table: string): Set<string> {
    try {
      return new Set(query<{ name: string }>(db, `PRAGMA table_info(${table})`).map((r) => r.name));
    } catch {
      return new Set();
    }
  }

  private static detect(db: DatabaseSync): Schema {
    const missing: string[] = [];
    const cols: Record<string, Set<string>> = {};
    for (const [t, need] of Object.entries(REQUIRED)) {
      cols[t] = EnvelopeIndex.columns(db, t);
      for (const c of need) if (!cols[t]!.has(c)) missing.push(`${t}.${c}`);
    }
    const sum = EnvelopeIndex.columns(db, "summaries");
    const att = EnvelopeIndex.columns(db, "attachments");
    const rec = EnvelopeIndex.columns(db, "recipients");
    const gd = EnvelopeIndex.columns(db, "message_global_data");
    const m = cols.messages!;
    return {
      hasSummaries: sum.has("summary") && m.has("summary"),
      hasAttachments: att.has("message"),
      hasComment: cols.addresses!.has("comment"),
      hasRecipients: ["message", "address", "type"].every((c) => rec.has(c)) && cols.addresses!.has("comment"),
      hasHeaderId: gd.has("message_id_header") && m.has("global_message_id"),
      hasPrefix: m.has("subject_prefix"),
      hasSize: m.has("size"),
      missing,
    };
  }

  /** All mailboxes with live message counts. */
  mailboxes(): (MailboxInfo & { total: number; unseen: number })[] {
    const counts = new Map<number, { total: number; unseen: number }>();
    for (const r of query<Row>(this.db, "SELECT mailbox, COUNT(*) AS total, SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) AS unseen FROM messages WHERE deleted = 0 GROUP BY mailbox")) {
      counts.set(Number(r.mailbox), { total: Number(r.total), unseen: Number(r.unseen ?? 0) });
    }
    const out: (MailboxInfo & { total: number; unseen: number })[] = [];
    for (const r of query<Row>(this.db, "SELECT ROWID AS id, url FROM mailboxes")) {
      const info = parseMailboxUrl(Number(r.id), String(r.url ?? ""));
      if (!info) continue;
      const c = counts.get(info.id) ?? { total: 0, unseen: 0 };
      out.push({ ...info, ...c });
    }
    return out;
  }

  private selectBase(): string {
    const s = this.schema;
    return `SELECT m.ROWID AS id, m.mailbox AS mailbox,
      ${s.hasPrefix ? "COALESCE(m.subject_prefix, '')" : "''"} AS prefix, COALESCE(sj.subject, '') AS subject,
      COALESCE(a.address, '') AS saddr, ${s.hasComment ? "COALESCE(a.comment, '')" : "''"} AS sname,
      m.date_received AS date, m.read AS read, m.flagged AS flagged,
      ${s.hasAttachments ? "EXISTS(SELECT 1 FROM attachments t WHERE t.message = m.ROWID)" : "0"} AS att,
      ${s.hasHeaderId ? "g.message_id_header" : "NULL"} AS mid,
      ${s.hasSummaries ? "sm.summary" : "NULL"} AS preview,
      ${s.hasSize ? "m.size" : "NULL"} AS size
      FROM messages m
      LEFT JOIN subjects sj ON sj.ROWID = m.subject
      LEFT JOIN addresses a ON a.ROWID = m.sender
      ${s.hasHeaderId ? "LEFT JOIN message_global_data g ON g.ROWID = m.global_message_id" : ""}
      ${s.hasSummaries ? "LEFT JOIN summaries sm ON sm.ROWID = m.summary" : ""}`;
  }

  private static toRow(r: Row): MessageRow {
    return {
      id: Number(r.id),
      mailboxId: Number(r.mailbox),
      subject: `${String(r.prefix ?? "")}${String(r.subject ?? "")}`.trim(),
      senderAddress: String(r.saddr ?? ""),
      senderName: String(r.sname ?? ""),
      date: Number(r.date ?? 0),
      seen: Number(r.read ?? 0) !== 0,
      flagged: Number(r.flagged ?? 0) !== 0,
      hasAttachments: Number(r.att ?? 0) !== 0,
      ...(typeof r.mid === "string" && r.mid ? { messageIdHeader: r.mid } : {}),
      ...(typeof r.preview === "string" && r.preview ? { preview: r.preview } : {}),
      ...(r.size !== null && r.size !== undefined ? { size: Number(r.size) } : {}),
    };
  }

  getMessage(rowid: number): MessageRow | null {
    const rows = query<Row>(this.db, `${this.selectBase()} WHERE m.ROWID = ? AND m.deleted = 0`, [rowid]);
    return rows[0] ? EnvelopeIndex.toRow(rows[0]) : null;
  }

  /** Find a message by its Message-ID header (used to resolve replies). */
  findByMessageId(header: string): MessageRow | null {
    if (!this.schema.hasHeaderId) return null;
    const bare = header.trim().replace(/^<|>$/g, "");
    const rows = query<Row>(this.db, `${this.selectBase()} WHERE g.message_id_header IN (?, ?) AND m.deleted = 0 LIMIT 1`, [bare, `<${bare}>`]);
    return rows[0] ? EnvelopeIndex.toRow(rows[0]) : null;
  }

  search(opts: {
    mailboxIds?: number[];
    text?: string;
    from?: string;
    to?: string;
    subject?: string;
    since?: string;
    before?: string;
    unseenOnly?: boolean;
    flaggedOnly?: boolean;
    hasAttachments?: boolean;
    limit: number;
  }): MessageRow[] {
    const where: string[] = ["m.deleted = 0"];
    const params: (string | number)[] = [];
    const fromClause = this.schema.hasComment
      ? "(a.address LIKE ? ESCAPE '\\' OR a.comment LIKE ? ESCAPE '\\')"
      : "a.address LIKE ? ESCAPE '\\'";
    const fromParams = (p: string) => (this.schema.hasComment ? [p, p] : [p]);
    const toClause = this.schema.hasRecipients
      ? "EXISTS (SELECT 1 FROM recipients r JOIN addresses ra ON ra.ROWID = r.address WHERE r.message = m.ROWID AND (ra.address LIKE ? ESCAPE '\\' OR ra.comment LIKE ? ESCAPE '\\'))"
      : "0";
    const subjectExpr = `(${this.schema.hasPrefix ? "COALESCE(m.subject_prefix, '') || " : ""}COALESCE(sj.subject, ''))`;

    if (opts.mailboxIds) {
      if (opts.mailboxIds.length === 0) return [];
      where.push(`m.mailbox IN (${opts.mailboxIds.map(() => "?").join(",")})`);
      params.push(...opts.mailboxIds);
    }
    if (opts.unseenOnly) where.push("m.read = 0");
    if (opts.flaggedOnly) where.push("m.flagged = 1");
    if (opts.hasAttachments) where.push(this.schema.hasAttachments ? "EXISTS (SELECT 1 FROM attachments t WHERE t.message = m.ROWID)" : "0");
    if (opts.since) { where.push("m.date_received >= ?"); params.push(Math.floor(parseIso(opts.since).getTime() / 1000)); }
    if (opts.before) { where.push("m.date_received < ?"); params.push(Math.floor(parseIso(opts.before).getTime() / 1000)); }
    if (opts.subject) { where.push(`${subjectExpr} LIKE ? ESCAPE '\\'`); params.push(likePattern(opts.subject)); }
    if (opts.from) { where.push(fromClause); params.push(...fromParams(likePattern(opts.from))); }
    if (opts.to) {
      if (!this.schema.hasRecipients) throw new InvalidInputError("This Mail database has no recipients table; `to` cannot be searched.");
      where.push(toClause);
      const p = likePattern(opts.to);
      params.push(p, p);
    }
    if (opts.text) {
      const p = likePattern(opts.text);
      const alts = [`${subjectExpr} LIKE ? ESCAPE '\\'`, fromClause];
      params.push(p, ...fromParams(p));
      if (this.schema.hasRecipients) { alts.push(toClause); params.push(p, p); }
      if (this.schema.hasSummaries) { alts.push("sm.summary LIKE ? ESCAPE '\\'"); params.push(p); }
      where.push(`(${alts.join(" OR ")})`);
    }
    const sql = `${this.selectBase()} WHERE ${where.join(" AND ")} ORDER BY m.date_received DESC, m.ROWID DESC LIMIT ?`;
    params.push(opts.limit);
    return query<Row>(this.db, sql, params).map(EnvelopeIndex.toRow);
  }

  /**
   * Messages that have attachments, newest first. `extensions` (lower-case, no dot) and `name` filter on the attachment
   * file names the index stores (an attachment without a stored name never matches a filter). Returns `limit` rows after `offset`
   * plus the stored attachment names of each row (null names are skipped).
   */
  searchWithAttachments(opts: {
    mailboxIds?: number[];
    since?: string;
    before?: string;
    extensions?: string[];
    name?: string;
    limit: number;
    offset: number;
  }): { rows: MessageRow[]; names: Map<number, string[]>; hasMore: boolean } {
    if (!this.schema.hasAttachments) throw new InvalidInputError("This Mail database has no attachments table; attachments cannot be searched.");
    if (opts.mailboxIds && opts.mailboxIds.length === 0) return { rows: [], names: new Map(), hasMore: false };
    const where: string[] = ["m.deleted = 0"];
    const params: (string | number)[] = [];
    if (opts.mailboxIds) { where.push(`m.mailbox IN (${opts.mailboxIds.map(() => "?").join(",")})`); params.push(...opts.mailboxIds); }
    if (opts.since) { where.push("m.date_received >= ?"); params.push(Math.floor(parseIso(opts.since).getTime() / 1000)); }
    if (opts.before) { where.push("m.date_received < ?"); params.push(Math.floor(parseIso(opts.before).getTime() / 1000)); }
    const att: string[] = ["t.message = m.ROWID"];
    if (opts.extensions && opts.extensions.length > 0) {
      att.push(`(${opts.extensions.map(() => "t.name LIKE ? ESCAPE '\\'").join(" OR ")})`);
      for (const e of opts.extensions) params.push(`%.${e.replace(/[\\%_]/g, (c) => `\\${c}`)}`);
    }
    if (opts.name) { att.push("t.name LIKE ? ESCAPE '\\'"); params.push(likePattern(opts.name)); }
    where.push(`EXISTS (SELECT 1 FROM attachments t WHERE ${att.join(" AND ")})`);
    params.push(opts.limit + 1, opts.offset);
    const sql = `${this.selectBase()} WHERE ${where.join(" AND ")} ORDER BY m.date_received DESC, m.ROWID DESC LIMIT ? OFFSET ?`;
    const all = query<Row>(this.db, sql, params).map(EnvelopeIndex.toRow);
    const rows = all.slice(0, opts.limit);
    const names = new Map<number, string[]>();
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200).map((r) => r.id);
      for (const r of query<Row>(this.db, `SELECT message, name FROM attachments WHERE message IN (${chunk.map(() => "?").join(",")}) ORDER BY ROWID`, chunk)) {
        if (typeof r.name !== "string" || r.name === "") continue;
        const list = names.get(Number(r.message)) ?? [];
        list.push(r.name);
        names.set(Number(r.message), list);
      }
    }
    return { rows, names, hasMore: all.length > opts.limit };
  }

  recipients(ids: number[]): Map<number, RecipientRow[]> {
    const out = new Map<number, RecipientRow[]>();
    if (!this.schema.hasRecipients || ids.length === 0) return out;
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      const rows = query<Row>(
        this.db,
        `SELECT r.message AS message, r.type AS type, COALESCE(a.address, '') AS address, COALESCE(a.comment, '') AS name
         FROM recipients r JOIN addresses a ON a.ROWID = r.address
         WHERE r.message IN (${chunk.map(() => "?").join(",")}) ORDER BY r.message, r.position`,
        chunk,
      );
      for (const r of rows) {
        const list = out.get(Number(r.message)) ?? [];
        list.push({ message: Number(r.message), type: Number(r.type), address: String(r.address), name: String(r.name) });
        out.set(Number(r.message), list);
      }
    }
    return out;
  }
}

export function formatAddr(address: string, name: string): string {
  return name && name !== address ? `${name} <${address}>` : address;
}
