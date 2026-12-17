// Native macOS Mail backend. Usable without the MCP server: `createNativeBackend(config)`.
//  - Reads: Mail's Envelope Index (SQLite, read-only) + the `.emlx` files on disk. Mail does not need to run.
//  - Writes: AppleScript through `runAppleScript` (arguments in argv), serialised in one queue.
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AppConfig } from "../../config.js";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../lib/errors.js";
import { isDryRun, runAppleScript } from "../../lib/osascript.js";
import { query } from "../../lib/sqlite.js";
import {
  DEFAULT_LIMIT, DEFAULT_MAX_CHARS, MAX_LIMIT,
  type AttachmentSearchQuery, type MailAttachmentDetail, type MailExtrasBackend,
  type DraftResult, type MailAttachment, type MailBackend, type MailFolder, type MailMessage, type MailSearchQuery, type MailSummary, type OutgoingMail, type SendResult,
} from "./backend.js";
import { EmlxLocator, MAX_EMLX_BYTES, extractEmlxMessage, readCapped } from "./emlx.js";
import { EnvelopeIndex, FDA_INSTRUCTION, defaultDbPath, formatAddr, mailRootFromDb, specialUseOf, type MailboxInfo, type MessageRow } from "./envelope.js";
import { decodeAttachmentBody, parseMime, parseMimeWithParts, type ParsedMime } from "./mime.js";
import { listRules, listVips } from "./settings.js";
import { recordTrace, writeQueue } from "./queue.js";
import { DRAFT_SCRIPT, MOVE_SCRIPT, SEND_SCRIPT, SET_SEEN_SCRIPT, composeArgs, moveArgs, setSeenArgs } from "./scripts.js";

/** recipients.type values. 0 is verified on a real database (all rows); 1 and 2 follow Mail's header order and are unverified. */
const TYPE_CC = 1;
const TYPE_BCC = 2;

const AUTOMATION_INSTRUCTION =
  "Allow the host app that runs this server to control Mail: System Settings > Privacy & Security > Automation > (host app) > Mail. macOS shows the prompt the first time a write tool runs.";

export interface NativeOptions {
  /** Pause between two consecutive writes, in ms (default 300, 0 in dry-run). */
  writeGapMs?: number;
}

interface FolderEntry {
  path: string;
  info: MailboxInfo;
  account: string;
  accountId: string;
  total: number;
  unseen: number;
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

function isoOrEmpty(sec: number): string {
  return sec > 0 ? new Date(sec * 1000).toISOString() : "";
}

function clampLimit(n: number | undefined): number {
  if (n === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(n) || n < 1) throw new InvalidInputError("limit must be a positive integer");
  return Math.min(n, MAX_LIMIT);
}

export function validateAddresses(label: string, list: string[] | undefined): string[] {
  const out: string[] = [];
  for (const a of list ?? []) {
    const t = a.trim();
    // Reject control characters (header injection) and anything that is not a plain mailbox address.
    // eslint-disable-next-line no-control-regex
    if (!/^[^\s<>,;"@\x00-\x1f]+@[^\s<>,;"@\x00-\x1f]+$/.test(t)) throw new InvalidInputError(`${label}: "${a.slice(0, 60)}" is not a valid email address`);
    out.push(t);
  }
  return out;
}

export function createNativeBackend(config: AppConfig, options: NativeOptions = {}): MailBackend & MailExtrasBackend {
  return new NativeMailBackend(config, options);
}

class NativeMailBackend implements MailBackend, MailExtrasBackend {
  private accountNames: { at: number; map: Map<string, string> } | null = null;
  private locator: EmlxLocator | null = null;
  private locatorRoot = "";

  constructor(private readonly config: AppConfig, private readonly options: NativeOptions) {}

  /* ---------------- plumbing ---------------- */

  private dbPath(): string {
    const configured = this.config.apps.mail.dbPath;
    return configured && configured.trim() !== "" ? expandHome(configured.trim()) : defaultDbPath();
  }

  private open(): { idx: EnvelopeIndex; root: string; locator: EmlxLocator } {
    const path = this.dbPath();
    const idx = EnvelopeIndex.open(path);
    const root = mailRootFromDb(path);
    if (!this.locator || this.locatorRoot !== root) {
      this.locator = new EmlxLocator(root);
      this.locatorRoot = root;
    }
    return { idx, root, locator: this.locator };
  }

  /** Account display names from the system accounts database; falls back to a short id. Never fatal. */
  private names(root: string): Map<string, string> {
    if (this.accountNames && Date.now() - this.accountNames.at < 60_000) return this.accountNames.map;
    const map = new Map<string, string>();
    try {
      const db = new DatabaseSync(join(root, "..", "..", "Accounts", "Accounts4.sqlite"), { readOnly: true });
      try {
        for (const r of query<{ i: string | null; d: string | null; u: string | null }>(db, "SELECT ZIDENTIFIER AS i, ZACCOUNTDESCRIPTION AS d, ZUSERNAME AS u FROM ZACCOUNT")) {
          const label = (r.d ?? "").trim() || (r.u ?? "").trim();
          if (r.i && label) map.set(r.i.toUpperCase(), label);
        }
      } finally {
        db.close();
      }
    } catch {
      // Accounts database unreadable or absent: ids will be shown instead.
    }
    this.accountNames = { at: Date.now(), map };
    return map;
  }

  private folderTable(idx: EnvelopeIndex, root: string): FolderEntry[] {
    const names = this.names(root);
    const raw = idx.mailboxes();
    const label = (m: MailboxInfo): string => {
      if (m.scheme === "local") return "On My Mac";
      return (names.get(m.accountKey) ?? `Account ${m.accountKey.slice(0, 8)}`).replace(/\//g, "-");
    };
    // Two accounts with the same display name get their id appended so paths stay unique.
    const byName = new Map<string, Set<string>>();
    for (const m of raw) {
      const l = label(m);
      byName.set(l, (byName.get(l) ?? new Set()).add(m.accountKey));
    }
    return raw
      .map((m) => {
        const base = label(m);
        const account = (byName.get(base)?.size ?? 1) > 1 ? `${base} (${m.accountKey.slice(0, 8)})` : base;
        return { path: `${account}/${m.segments.join("/")}`, info: m, account, accountId: m.accountKey, total: m.total, unseen: m.unseen };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  private resolveFolder(table: FolderEntry[], folder: string): FolderEntry {
    const wanted = folder.trim().replace(/\/+$/, "").toLowerCase();
    if (!wanted) throw new InvalidInputError("folder is empty");
    const exact = table.find((f) => f.path.toLowerCase() === wanted);
    if (exact) return exact;
    const bySuffix = table.filter((f) => f.info.segments.join("/").toLowerCase() === wanted);
    if (bySuffix.length === 1) return bySuffix[0]!;
    if (bySuffix.length > 1) throw new InvalidInputError(`Folder "${folder}" exists in several accounts; use the full path: ${bySuffix.map((f) => f.path).join(" | ")}`);
    throw new NotFoundError(`Folder "${folder}" not found. Use mail_list_folders to see valid paths.`);
  }

  private toSummary(row: MessageRow, byId: Map<number, FolderEntry>, rcpt: Map<number, import("./envelope.js").RecipientRow[]>): MailSummary {
    const f = byId.get(row.mailboxId);
    const rs = rcpt.get(row.id) ?? [];
    return {
      folder: f?.path ?? "",
      uid: row.id,
      subject: row.subject,
      from: formatAddr(row.senderAddress, row.senderName),
      to: rs.filter((r) => r.type !== TYPE_CC && r.type !== TYPE_BCC).map((r) => formatAddr(r.address, r.name)),
      date: isoOrEmpty(row.date),
      seen: row.seen,
      flagged: row.flagged,
      hasAttachments: row.hasAttachments,
      account: f?.account ?? "",
      accountId: f?.accountId ?? "",
    };
  }

  private rewrapPermission<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "EPERM" || code === "EACCES") throw new PermissionNeededError("Full Disk Access", FDA_INSTRUCTION, `Cannot read Mail files. ${FDA_INSTRUCTION}`);
      throw err;
    }
  }

  private parseFile(locator: EmlxLocator, entry: FolderEntry, rowid: number): { parsed: ParsedMime; partial: boolean; bytes: number } | null {
    const file = locator.find(entry.info.accountKey, entry.info.segments, rowid);
    if (!file) return null;
    const { data } = this.rewrapPermission(() => readCapped(file.path, MAX_EMLX_BYTES));
    return { parsed: parseMime(extractEmlxMessage(data)), partial: file.partial, bytes: data.length };
  }

  /* ---------------- reads ---------------- */

  async listFolders(): Promise<MailFolder[]> {
    const { idx, root } = this.open();
    try {
      return this.folderTable(idx, root).map((f) => {
        const name = f.info.segments[f.info.segments.length - 1]!;
        const use = specialUseOf(name);
        return {
          path: f.path,
          name,
          ...(use ? { specialUse: use } : {}),
          messages: f.total,
          unseen: f.unseen,
          account: f.account,
          accountId: f.accountId,
        };
      });
    } finally {
      idx.close();
    }
  }

  async search(q: MailSearchQuery): Promise<MailSummary[]> {
    const limit = clampLimit(q.limit);
    const { idx, root, locator } = this.open();
    try {
      const table = this.folderTable(idx, root);
      const byId = new Map(table.map((f) => [f.info.id, f]));
      const mailboxIds = q.folder ? [this.resolveFolder(table, q.folder).info.id] : undefined;
      const bodyScan = Boolean(q.searchBody && q.text);
      const base = { ...(mailboxIds ? { mailboxIds } : {}), ...(q.since ? { since: q.since } : {}), ...(q.before ? { before: q.before } : {}), ...(q.from ? { from: q.from } : {}), ...(q.to ? { to: q.to } : {}), ...(q.subject ? { subject: q.subject } : {}), ...(q.unseenOnly ? { unseenOnly: true } : {}), ...(q.flaggedOnly ? { flaggedOnly: true } : {}), ...(q.hasAttachments ? { hasAttachments: true } : {}) };
      let rows: MessageRow[];
      if (bodyScan) {
        // Header/preview matches first, then the most recent downloaded bodies (bounded scan).
        const headerHits = idx.search({ ...base, text: q.text!, limit });
        const seen = new Set(headerHits.map((r) => r.id));
        const needle = q.text!.toLowerCase();
        const extra: MessageRow[] = [];
        for (const r of idx.search({ ...base, limit: 300 })) {
          if (seen.has(r.id) || headerHits.length + extra.length >= limit) continue;
          const entry = byId.get(r.mailboxId);
          if (!entry) continue;
          const f = this.parseFile(locator, entry, r.id);
          if (f?.parsed.text.toLowerCase().includes(needle)) extra.push(r);
        }
        rows = [...headerHits, ...extra].sort((a, b) => b.date - a.date).slice(0, limit);
      } else {
        rows = idx.search({ ...base, ...(q.text ? { text: q.text } : {}), limit });
      }
      const rcpt = idx.recipients(rows.map((r) => r.id));
      return rows.map((r) => this.toSummary(r, byId, rcpt));
    } finally {
      idx.close();
    }
  }

  async read(folder: string, uid: number, maxChars = DEFAULT_MAX_CHARS): Promise<MailMessage> {
    if (!Number.isInteger(uid) || uid < 1) throw new InvalidInputError("uid must be a positive integer (the uid returned by mail_search)");
    if (!Number.isInteger(maxChars) || maxChars < 1) throw new InvalidInputError("maxChars must be a positive integer");
    const { idx, root, locator } = this.open();
    try {
      const table = this.folderTable(idx, root);
      const entry = this.resolveFolder(table, folder);
      const row = idx.getMessage(uid);
      if (!row || row.mailboxId !== entry.info.id) throw new NotFoundError(`No message with uid ${uid} in "${entry.path}". uid values come from mail_search and change if the message is moved.`);
      const byId = new Map(table.map((f) => [f.info.id, f]));
      const rcpt = idx.recipients([row.id]);
      const summary = this.toSummary(row, byId, rcpt);
      const file = this.parseFile(locator, entry, uid);
      const parsed = file?.parsed;
      const rs = rcpt.get(row.id) ?? [];
      const attachments: MailAttachment[] = parsed?.attachments ?? [];
      const full = parsed?.hasBody ? parsed.text : "";
      const truncated = full.length > maxChars;
      const messageId = row.messageIdHeader ?? parsed?.messageId;
      return {
        ...summary,
        subject: summary.subject || parsed?.subject || "",
        from: summary.from || parsed?.from || "",
        to: parsed && parsed.to.length > 0 ? parsed.to : summary.to,
        cc: parsed && (parsed.cc.length > 0 || parsed.to.length > 0) ? parsed.cc : rs.filter((r) => r.type === TYPE_CC).map((r) => formatAddr(r.address, r.name)),
        ...(messageId ? { messageId: /^<.*>$/.test(messageId) ? messageId : `<${messageId}>` } : {}),
        text: truncated ? full.slice(0, maxChars) : full,
        truncated,
        attachments,
        hasAttachments: summary.hasAttachments || attachments.length > 0,
        bodyAvailable: Boolean(parsed?.hasBody),
        partial: file?.partial ?? false,
        ...(row.preview ? { preview: row.preview } : {}),
        ...(row.size !== undefined ? { sizeBytes: row.size } : {}),
      };
    } finally {
      idx.close();
    }
  }

  /* ---------------- attachments, rules, VIPs (read-only) ---------------- */

  private messageFile(folder: string, uid: number): { summary: MailSummary; data: Buffer | null; capped: boolean; partial: boolean } {
    if (!Number.isInteger(uid) || uid < 1) throw new InvalidInputError("uid must be a positive integer (the uid returned by mail_search)");
    const { idx, root, locator } = this.open();
    try {
      const table = this.folderTable(idx, root);
      const entry = this.resolveFolder(table, folder);
      const row = idx.getMessage(uid);
      if (!row || row.mailboxId !== entry.info.id) throw new NotFoundError(`No message with uid ${uid} in "${entry.path}". uid values come from mail_search and change if the message is moved.`);
      const summary = this.toSummary(row, new Map(table.map((f) => [f.info.id, f])), idx.recipients([row.id]));
      const file = locator.find(entry.info.accountKey, entry.info.segments, uid);
      if (!file) return { summary, data: null, capped: false, partial: false };
      const { data, capped } = this.rewrapPermission(() => readCapped(file.path, MAX_EMLX_BYTES));
      return { summary, data: extractEmlxMessage(data), capped, partial: file.partial };
    } finally {
      idx.close();
    }
  }

  async listMessageAttachments(folder: string, uid: number): Promise<{ message: MailSummary; attachments: MailAttachmentDetail[]; fileOnDisk: boolean; partial: boolean }> {
    const f = this.messageFile(folder, uid);
    const attachments = f.data ? parseMime(f.data).attachments.map((a, index) => ({ index, ...a })) : [];
    return { message: f.summary, attachments, fileOnDisk: f.data !== null, partial: f.partial };
  }

  async searchAttachments(q: AttachmentSearchQuery): Promise<{ messages: import("./backend.js").AttachmentHit[]; hasMore: boolean; offset: number }> {
    const limit = clampLimit(q.limit);
    const offset = q.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0) throw new InvalidInputError("offset must be a non-negative integer");
    const { idx, root } = this.open();
    try {
      const table = this.folderTable(idx, root);
      const byId = new Map(table.map((f) => [f.info.id, f]));
      const mailboxIds = q.folder ? [this.resolveFolder(table, q.folder).info.id] : undefined;
      const { rows, names, hasMore } = idx.searchWithAttachments({
        ...(mailboxIds ? { mailboxIds } : {}), ...(q.since ? { since: q.since } : {}), ...(q.before ? { before: q.before } : {}),
        ...(q.extensions?.length ? { extensions: q.extensions.map((e) => e.toLowerCase().replace(/^\./, "")) } : {}), ...(q.name ? { name: q.name } : {}), limit, offset,
      });
      const rcpt = idx.recipients(rows.map((r) => r.id));
      return { messages: rows.map((r) => ({ ...this.toSummary(r, byId, rcpt), attachmentNames: names.get(r.id) ?? [] })), hasMore, offset };
    } finally {
      idx.close();
    }
  }

  async getAttachmentBytes(folder: string, uid: number, index: number, maxBytes: number): Promise<{ message: MailSummary; attachment: MailAttachmentDetail; data: Buffer }> {
    if (!Number.isInteger(index) || index < 0) throw new InvalidInputError("index must be a non-negative integer (see mail_list_attachments)");
    const f = this.messageFile(folder, uid);
    if (!f.data) throw new NotFoundError("Mail has no copy of this message on disk (not downloaded yet), so its attachments are unavailable.");
    const { parsed, parts } = parseMimeWithParts(f.data);
    const meta = parsed.attachments[index];
    const part = parts[index];
    if (!meta || !part) throw new NotFoundError(`The message has ${parsed.attachments.length} attachment(s); index ${index} does not exist.`);
    if (f.capped) throw new InvalidInputError(`The message file is larger than ${MAX_EMLX_BYTES} bytes; this server reads at most that much of a message, so the attachment could be cut. Open it in Mail instead.`);
    if (f.partial && part.body.length === 0) throw new NotFoundError("Mail has not downloaded this attachment yet (partial message). Open the message in Mail to download it.");
    if (meta.size > maxBytes) throw new InvalidInputError(`The attachment is ${meta.size} bytes, above the limit of ${maxBytes} bytes (maxBytes).`);
    const data = decodeAttachmentBody(part);
    if (data.length > maxBytes) throw new InvalidInputError(`The attachment is ${data.length} bytes, above the limit of ${maxBytes} bytes (maxBytes).`);
    return { message: f.summary, attachment: { index, ...meta }, data };
  }

  async listRules(): Promise<import("./settings.js").RulesResult> {
    return this.rewrapPermission(() => listRules(this.dbPath()));
  }

  async listVips(): Promise<import("./settings.js").VipsResult> {
    return this.rewrapPermission(() => listVips(this.dbPath()));
  }

  /* ---------------- writes ---------------- */

  /** Run one script through the serial queue with a single retry on Mail's concurrency/connection errors. */
  private async script(script: string, args: string[]): Promise<void> {
    const gap = isDryRun() ? 0 : (this.options.writeGapMs ?? 300);
    await writeQueue.run(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await runAppleScript(script, args, { timeoutMs: 90_000 });
          recordTrace({ language: "AppleScript", script, args, dryRun: Boolean((res as { dryRun?: boolean } | null)?.dryRun) });
          return;
        } catch (err) {
          if (err instanceof PermissionNeededError) throw new PermissionNeededError("Automation", AUTOMATION_INSTRUCTION, `Mail refused the request. ${AUTOMATION_INSTRUCTION}`);
          const msg = err instanceof Error ? err.message : String(err);
          if (/-1728|Message not found/i.test(msg)) throw new NotFoundError("Mail could not find that message (it may have been moved, deleted, or not synced yet).");
          if (/-1719|Can.t get mailbox|Can.t get account/i.test(msg)) throw new NotFoundError("Mail could not find that account or mailbox.");
          if (attempt === 0 && /-10000|-609|-600\b/.test(msg)) { await new Promise((r) => setTimeout(r, 1500)); continue; }
          throw err;
        }
      }
    }, gap);
  }

  private locateForWrite(folder: string, uid: number): { entry: FolderEntry; messageId: string; table: FolderEntry[]; root: string } {
    if (!Number.isInteger(uid) || uid < 1) throw new InvalidInputError("uid must be a positive integer (the uid returned by mail_search)");
    const { idx, root, locator } = this.open();
    try {
      const table = this.folderTable(idx, root);
      const entry = this.resolveFolder(table, folder);
      const row = idx.getMessage(uid);
      if (!row || row.mailboxId !== entry.info.id) throw new NotFoundError(`No message with uid ${uid} in "${entry.path}".`);
      let messageId = row.messageIdHeader;
      if (!messageId) messageId = this.parseFile(locator, entry, uid)?.parsed.messageId;
      if (!messageId) throw new NotFoundError("This message has no Message-ID header, so Mail cannot be told which message to change.");
      return { entry, messageId, table, root };
    } finally {
      idx.close();
    }
  }

  async setSeen(folder: string, uid: number, seen: boolean): Promise<void> {
    const { entry, messageId } = this.locateForWrite(folder, uid);
    await this.script(SET_SEEN_SCRIPT, setSeenArgs(acctArg(entry), messageId, seen, entry.info.segments));
  }

  async move(folder: string, uid: number, destination: string): Promise<{ folder: string; uid?: number }> {
    const { entry, messageId, table } = this.locateForWrite(folder, uid);
    const dest = this.resolveFolder(table, destination);
    if (dest.info.id === entry.info.id) throw new InvalidInputError("The destination is the folder the message is already in.");
    await this.script(MOVE_SCRIPT, moveArgs(acctArg(entry), messageId, entry.info.segments, acctArg(dest), dest.info.segments));
    // The message gets a new row id once Mail has re-indexed it; it cannot be known here.
    return { folder: dest.path };
  }

  private resolveAccount(spec: string | undefined): { id: string; name: string; table: FolderEntry[] } | null {
    const { idx, root } = this.open();
    try {
      const table = this.folderTable(idx, root);
      if (!spec || spec.trim() === "") return { id: "", name: "", table };
      const w = spec.trim().toLowerCase();
      const hit = table.find((f) => f.info.scheme !== "local" && (f.account.toLowerCase() === w || f.accountId.toLowerCase() === w));
      if (!hit) {
        const known = [...new Set(table.filter((f) => f.info.scheme !== "local").map((f) => f.account))];
        throw new InvalidInputError(`Unknown account "${spec.slice(0, 80)}". Known accounts: ${known.join(", ") || "none"}`);
      }
      return { id: hit.accountId, name: hit.account, table };
    } finally {
      idx.close();
    }
  }

  private prepareCompose(m: OutgoingMail, requireTo: boolean): { args: string[]; account: ReturnType<NativeMailBackend["resolveAccount"]>; warnings: string[]; recipients: string[] } {
    const to = validateAddresses("to", m.to);
    const cc = validateAddresses("cc", m.cc);
    const bcc = validateAddresses("bcc", m.bcc);
    if (requireTo && to.length + cc.length + bcc.length === 0) throw new InvalidInputError("At least one recipient is required.");
    if (to.length + cc.length + bcc.length > 100) throw new InvalidInputError("Too many recipients (max 100).");
    // A line break in a subject would be a header-injection vector; collapse it. The body is passed untouched.
    const subject = m.subject.replace(/[\r\n]+/g, " ").trim();
    const account = this.resolveAccount(m.account);
    const warnings: string[] = [];
    if (m.html) warnings.push("html was ignored: Mail's scripting interface only accepts plain text, so the plain `text` is used.");
    if (m.inReplyTo) warnings.push("inReplyTo was ignored: Mail's scripting interface cannot set threading headers, so the message is not linked to the original.");
    return { args: composeArgs(account?.id ?? "", subject, m.text, to, cc, bcc), account, warnings, recipients: [...to, ...cc, ...bcc] };
  }

  async createDraft(m: OutgoingMail): Promise<DraftResult> {
    const p = this.prepareCompose(m, false);
    await this.script(DRAFT_SCRIPT, p.args);
    // Without an explicit account Mail picks its own default, which scripts cannot read: report the generic name.
    const drafts = p.account?.id ? p.account.table.filter((f) => specialUseOf(f.info.segments[f.info.segments.length - 1]!) === "drafts" && f.accountId === p.account!.id) : [];
    const folder = drafts.length === 1 ? drafts[0]!.path : "Drafts";
    return { folder, ...(p.warnings.length ? { warnings: p.warnings } : {}) };
  }

  async send(m: OutgoingMail): Promise<SendResult> {
    const p = this.prepareCompose(m, true);
    await this.script(SEND_SCRIPT, p.args);
    return { messageId: "", accepted: p.recipients, ...(p.warnings.length ? { warnings: p.warnings } : {}) };
  }
}

function acctArg(f: FolderEntry): string {
  return f.info.scheme === "local" ? "" : f.accountId;
}
