// Native macOS backend: direct read-only access to ~/Library/Messages/chat.db, names from AddressBook,
// sending through AppleScript (Messages.app) with all user data in argv.
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { appleAutoToIso, parseIso, unixMsToAppleSeconds } from "../../lib/dates.js";
import { InvalidInputError, PermissionNeededError } from "../../lib/errors.js";
import { openReadOnly, query } from "../../lib/sqlite.js";
import type {
  AttachmentInfo, AttachmentOptions, BackendStatus, ChatDetail, GroupChat, GroupChatOptions, Tapback, TapbackOptions, TappedMessage, ChatSummary, ContactCandidate, Direction, ListChatsOptions,
  MessageItem, MessagesBackend, ReadOptions, SearchOptions, SendRequest,
} from "./backend.js";
import { addressKey, ContactResolver, defaultAddressBookDir, fold } from "./contacts.js";
import { decodeAttributedBody } from "./decoder.js";
import { sendViaAppleScript } from "./send.js";

export const FDA_INSTRUCTION =
  "Open System Settings > Privacy & Security > Full Disk Access and add the application that launches this server " +
  "(Terminal, iTerm, Claude Desktop, Cursor, or the node binary itself), switch it on, then fully quit and reopen that application. " +
  "Claude Desktop may need two entries (see sweetrb/apple-notes-mcp#220).";

const MAX_SCAN = 200_000;
const SCAN_BATCH = 1000;
const MAX_HANDLES = 500;
const NOT_REACTION = "COALESCE(m.associated_message_type, 0) NOT BETWEEN 1000 AND 3999";

export function defaultDbPath(): string { return join(homedir(), "Library", "Messages", "chat.db"); }

type Row = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : 0);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function truncate(text: string, max: number): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: `${text.slice(0, max)}\u2026 [${text.length - max} more characters]`, truncated: true };
}

const REACTIONS: Record<number, string> = { 0: "love", 1: "like", 2: "dislike", 3: "laugh", 4: "emphasize", 5: "question", 6: "emoji" };
function reactionOf(type: number, guid: string | null, emoji: string | null): MessageItem["reaction"] {
  if (type < 1000 || type > 3999) return null;
  const target = guid ? guid.replace(/^(p:\d+\/|bp:)/, "") : null;
  if (type < 2000) return { kind: "sticker", removed: false, targetGuid: target };
  const removed = type >= 3000;
  const kind = REACTIONS[type % 1000] ?? "other";
  return { kind, removed, targetGuid: target, ...(emoji ? { emoji } : {}) };
}

/** "com.apple.MobileSMS.expressivesend.impact" -> "impact"; "com.apple.messages.effect.CKConfettiEffect" -> "confetti". */
export function effectName(id: string | null): string | null {
  if (!id || !id.trim()) return null;
  const last = id.trim().split(".").pop() ?? id;
  return last.replace(/^CK/, "").replace(/Effect$/, "").toLowerCase() || null;
}

export interface NativeOptions { dbPath?: string; addressBookDir?: string }

export function createNativeBackend(config: { apps: { messages: { dbPath?: string } } }, extra: { addressBookDir?: string } = {}): MessagesBackend {
  const dbPath = (config.apps.messages as { dbPath?: string }).dbPath;
  return new NativeMessagesBackend({ dbPath, addressBookDir: extra.addressBookDir });
}

export class NativeMessagesBackend implements MessagesBackend {
  readonly id = "native";
  private readonly dbPath: string;
  private readonly contacts: ContactResolver;

  constructor(opts: NativeOptions = {}) {
    this.dbPath = opts.dbPath && opts.dbPath.trim() ? opts.dbPath : defaultDbPath();
    this.contacts = new ContactResolver(opts.addressBookDir ?? defaultAddressBookDir());
  }

  // ---- connection -------------------------------------------------------------------------------

  private open(): DatabaseSync {
    try {
      accessSync(this.dbPath, constants.R_OK);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "EPERM" || code === "EACCES") throw new PermissionNeededError("Full Disk Access", FDA_INSTRUCTION, `Cannot read the Messages database. ${FDA_INSTRUCTION}`);
      throw new Error("Messages database not found. Messages must be set up on this Mac (or set apps.messages.dbPath).");
    }
    try {
      return openReadOnly(this.dbPath, "Messages");
    } catch (err) {
      if (err instanceof PermissionNeededError) throw new PermissionNeededError("Full Disk Access", FDA_INSTRUCTION, `Cannot read the Messages database. ${FDA_INSTRUCTION}`);
      const msg = err instanceof Error ? err.message : String(err);
      if (/unable to open|not permitted|authorization/i.test(msg)) throw new PermissionNeededError("Full Disk Access", FDA_INSTRUCTION, `Cannot read the Messages database. ${FDA_INSTRUCTION}`);
      throw new Error("Cannot open the Messages database (unexpected format).");
    }
  }

  private withDb<T>(fn: (db: DatabaseSync, s: Schema) => T): T {
    const db = this.open();
    try { const s = probeSchema(db); this.div = s.div; return fn(db, s); } finally { db.close(); }
  }

  async status(): Promise<BackendStatus> {
    try {
      accessSync(this.dbPath, constants.F_OK);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "EPERM" || code === "EACCES") return { available: false, permission: "denied", detail: "The Messages database exists but cannot be read.", fix: FDA_INSTRUCTION };
      return { available: false, permission: "unknown", detail: "Messages database not found (Messages not set up on this Mac, or apps.messages.dbPath is wrong)." };
    }
    try {
      const n = this.withDb((db) => num(query(db, "SELECT COUNT(*) AS n FROM chat")[0]?.n));
      return { available: true, permission: "granted", detail: `Messages database readable (${n} chats). Contacts names: ${this.contactsAvailable() ? "available" : "unavailable (raw numbers are shown)"}.` };
    } catch (err) {
      if (err instanceof PermissionNeededError) return { available: false, permission: "denied", detail: "Full Disk Access is missing for the host application.", fix: FDA_INSTRUCTION };
      return { available: false, permission: "unknown", detail: err instanceof Error ? err.message : "Unreadable database." };
    }
  }

  private contactsAvailable(): boolean { this.contacts.load(); return this.contacts.available; }

  // ---- helpers ----------------------------------------------------------------------------------

  private toApple(s: Schema, iso: string): number {
    const secs = unixMsToAppleSeconds(parseIso(iso).getTime());
    return Math.round(secs * (s.nanos ? 1e9 : 1));
  }

  private div = 1;
  private iso(v: number): string | null { return appleAutoToIso(v * this.div); }

  private name(address: string | null): string | null { return this.contacts.lookup(address); }

  private msgSelect(s: Schema): string {
    const c = (col: string) => (s.msgCols.has(col) ? `m.${col}` : "NULL");
    return `m.ROWID AS id, m.guid AS guid, ${c("text")} AS text, ${c("attributedBody")} AS body, m.date / ${s.div} AS date, m.is_from_me AS is_from_me, ` +
      `h.id AS handle, ${c("service")} AS service, ${c("associated_message_type")} AS atype, ${c("associated_message_guid")} AS aguid, ` +
      `${c("associated_message_emoji")} AS aemoji, ${c("cache_has_attachments")} AS has_att, COALESCE(${c("date_edited")} > 0, 0) AS edited, ` +
      `COALESCE(${c("date_retracted")} > 0, 0) AS retracted, ${c("is_read")} AS is_read, ` +
      `${c("thread_originator_guid")} AS thread_guid, ${c("expressive_send_style_id")} AS effect, ` +
      `CASE WHEN ${c("date_edited")} > 0 THEN ${c("date_edited")} / ${s.div} END AS edited_at, CASE WHEN ${c("date_retracted")} > 0 THEN ${c("date_retracted")} / ${s.div} END AS retracted_at`;
  }

  private toItem(r: Row, chatId: number | null, textMax: number): MessageItem {
    const fromMe = num(r.is_from_me) === 1;
    const raw = str(r.text) && str(r.text)!.trim() !== "" ? str(r.text)! : decodeAttributedBody(r.body as Uint8Array | null);
    const cleaned = raw === null ? null : raw.replace(/\uFFFC/g, "").trim();
    const t = cleaned ? truncate(cleaned, textMax) : null;
    const address = str(r.handle);
    return {
      id: num(r.id), guid: str(r.guid) ?? "", chatId,
      date: this.iso(num(r.date)),
      direction: fromMe ? "sent" : "received",
      sender: fromMe ? "me" : this.name(address) ?? address ?? "unknown",
      address,
      text: t ? t.text : null, textTruncated: t ? t.truncated : false,
      hasAttachments: num(r.has_att) === 1,
      service: str(r.service),
      reaction: reactionOf(num(r.atype), str(r.aguid), str(r.aemoji)),
      edited: num(r.edited) === 1, retracted: num(r.retracted) === 1,
      read: r.is_read === null || r.is_read === undefined ? null : num(r.is_read) === 1,
      threadOriginatorGuid: str(r.thread_guid) ? str(r.thread_guid)!.replace(/^(p:\d+\/|bp:)/, "") : null,
      effect: effectName(str(r.effect)),
      editedAt: r.edited_at === null || r.edited_at === undefined ? null : this.iso(num(r.edited_at)),
      retractedAt: r.retracted_at === null || r.retracted_at === undefined ? null : this.iso(num(r.retracted_at)),
    };
  }

  /** Handle ROWIDs matching a person given as a name, phone number or email. */
  private handlesFor(db: DatabaseSync, person: string): number[] {
    const key = addressKey(person);
    const looksLikeAddress = person.includes("@") || /^[+\d][\d\s().-]{4,}$/.test(person.trim());
    const q = fold(person);
    const ids: number[] = [];
    for (const h of query<{ ROWID: number; id: string }>(db, "SELECT ROWID, id FROM handle")) {
      if (looksLikeAddress ? addressKey(h.id) === key : fold(this.name(h.id) ?? "").includes(q) || fold(h.id) === q) ids.push(num(h.ROWID));
      if (ids.length >= MAX_HANDLES) break;
    }
    return ids;
  }

  private chatIdSubquery = "(SELECT MIN(j.chat_id) FROM chat_message_join j WHERE j.message_id = m.ROWID)";

  // ---- chats ------------------------------------------------------------------------------------

  async listChats(o: ListChatsOptions): Promise<{ chats: ChatSummary[]; contactsResolved: boolean }> {
    return this.withDb((db, s) => {
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (!o.includeArchived && s.chatCols.has("is_archived")) where.push("COALESCE(c.is_archived, 0) = 0");
      if (o.unreadOnly) where.push(`EXISTS (SELECT 1 FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID AND ${unreadCond(s)})`);
      if (o.person) {
        const ids = this.handlesFor(db, o.person);
        if (ids.length === 0) return { chats: [], contactsResolved: this.contactsAvailable() };
        where.push(`EXISTS (SELECT 1 FROM chat_handle_join ch WHERE ch.chat_id = c.ROWID AND ch.handle_id IN (${ids.map(() => "?").join(",")}))`);
        params.push(...ids);
      }
      const lastDate = s.cmjHasDate ? `SELECT chat_id, MAX(message_date) / ${s.div} AS last_date FROM chat_message_join GROUP BY chat_id`
        : `SELECT j.chat_id AS chat_id, MAX(m.date) / ${s.div} AS last_date FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id GROUP BY j.chat_id`;
      const rows = query(db,
        `SELECT c.ROWID AS id, c.guid AS guid, c.chat_identifier AS ident, c.display_name AS dname, c.style AS style, c.service_name AS service, ` +
        `${s.chatCols.has("is_archived") ? "c.is_archived" : "0"} AS archived, lc.last_date AS last_date ` +
        `FROM chat c JOIN (${lastDate}) lc ON lc.chat_id = c.ROWID ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ` +
        `ORDER BY lc.last_date DESC, c.ROWID DESC LIMIT ? OFFSET ?`, [...params, o.limit, o.offset]);
      return { chats: rows.map((r) => this.summarize(db, s, r, o.textMax)), contactsResolved: this.contactsAvailable() };
    });
  }

  private summarize(db: DatabaseSync, s: Schema, r: Row, textMax: number): ChatSummary {
    const id = num(r.id);
    const participants = query<{ id: string }>(db, "SELECT h.id AS id FROM chat_handle_join ch JOIN handle h ON h.ROWID = ch.handle_id WHERE ch.chat_id = ? ORDER BY h.ROWID", [id])
      .map((p) => ({ address: p.id, name: this.name(p.id) }));
    const isGroup = num(r.style) === 43 || participants.length > 1;
    const dname = str(r.dname);
    const name = dname && dname.trim() ? dname : participants.length ? participants.map((p) => p.name ?? p.address).slice(0, 6).join(", ") : str(r.ident) ?? `chat ${id}`;
    const order = s.cmjHasDate ? "j.message_date DESC, m.ROWID DESC" : "m.date DESC, m.ROWID DESC";
    const last = query(db, `SELECT ${this.msgSelect(s)} FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id LEFT JOIN handle h ON h.ROWID = m.handle_id ` +
      `WHERE j.chat_id = ? AND ${NOT_REACTION} AND COALESCE(${s.msgCols.has("item_type") ? "m.item_type" : "0"}, 0) = 0 ORDER BY ${order} LIMIT 1`, [id])[0];
    const lastItem = last ? this.toItem(last, id, textMax) : null;
    const unread = num(query(db, `SELECT COUNT(*) AS n FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = ? AND ${unreadCond(s)}`, [id])[0]?.n);
    return {
      id, guid: str(r.guid) ?? "", name, isGroup, service: str(r.service), archived: num(r.archived) === 1, participants,
      lastMessageDate: this.iso(num(r.last_date)),
      lastMessage: lastItem ? { text: lastItem.text, textTruncated: lastItem.textTruncated, direction: lastItem.direction, hasAttachments: lastItem.hasAttachments } : null,
      unreadCount: unread,
    };
  }

  async getChat(chatId: number): Promise<ChatDetail | null> {
    return this.withDb((db, s) => {
      const r = query(db, `SELECT c.ROWID AS id, c.guid AS guid, c.chat_identifier AS ident, c.display_name AS dname, c.style AS style, c.service_name AS service, ` +
        `${s.chatCols.has("is_archived") ? "c.is_archived" : "0"} AS archived, ` +
        `(SELECT MAX(m.date) / ${s.div} FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID) AS last_date FROM chat c WHERE c.ROWID = ?`, [chatId])[0];
      if (!r) return null;
      const agg = query(db, `SELECT COUNT(*) AS n, MIN(m.date) / ${s.div} AS first FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = ?`, [chatId])[0];
      return { ...this.summarize(db, s, r, 300), identifier: str(r.ident) ?? "", messageCount: num(agg?.n), firstMessageDate: this.iso(num(agg?.first)) };
    });
  }

  async findDirectChat(person: string): Promise<number | null> {
    return this.withDb((db, s) => {
      const ids = this.handlesFor(db, person);
      if (ids.length === 0) return null;
      const lastDate = s.cmjHasDate ? "MAX(j.message_date)" : "MAX(m.date)";
      const r = query(db, `SELECT c.ROWID AS id FROM chat c JOIN chat_message_join j ON j.chat_id = c.ROWID ${s.cmjHasDate ? "" : "JOIN message m ON m.ROWID = j.message_id"} ` +
        `WHERE c.style = 45 AND EXISTS (SELECT 1 FROM chat_handle_join ch WHERE ch.chat_id = c.ROWID AND ch.handle_id IN (${ids.map(() => "?").join(",")})) ` +
        `GROUP BY c.ROWID ORDER BY ${lastDate} DESC LIMIT 1`, ids)[0];
      return r ? num(r.id) : null;
    });
  }

  // ---- messages ---------------------------------------------------------------------------------

  async readMessages(o: ReadOptions): Promise<{ messages: MessageItem[]; nextBeforeId: number | null; contactsResolved: boolean }> {
    return this.withDb((db, s) => {
      const where = ["EXISTS (SELECT 1 FROM chat_message_join j WHERE j.message_id = m.ROWID AND j.chat_id = ?)", itemCond(s)];
      const params: (string | number)[] = [o.chatId];
      if (!o.includeReactions) where.push(NOT_REACTION);
      if (o.beforeId !== undefined) { where.push("m.ROWID < ?"); params.push(o.beforeId); }
      if (o.before) { where.push("m.date < ?"); params.push(this.toApple(s, o.before)); }
      if (o.since) { where.push("m.date >= ?"); params.push(this.toApple(s, o.since)); }
      const rows = query(db, `SELECT ${this.msgSelect(s)} FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE ${where.join(" AND ")} ORDER BY m.ROWID DESC LIMIT ?`, [...params, o.limit + 1]);
      const more = rows.length > o.limit;
      const page = rows.slice(0, o.limit);
      const items = page.map((r) => this.toItem(r, o.chatId, o.textMax));
      if (o.includeTapbacks) {
        const map = this.tapbackMap(db, s, items.filter((m) => !m.reaction).map((m) => m.guid));
        for (const m of items) if (!m.reaction) m.tapbacks = map.get(m.guid) ?? [];
      }
      return { messages: items, nextBeforeId: more && page.length ? num(page[page.length - 1]!.id) : null, contactsResolved: this.contactsAvailable() };
    });
  }

  async searchMessages(o: SearchOptions): Promise<{ messages: MessageItem[]; scanned: number; scanLimited: boolean; personMatched: boolean; contactsResolved: boolean }> {
    return this.withDb((db, s) => {
      const where = [itemCond(s), s.msgCols.has("attributedBody") ? "(m.text IS NOT NULL OR m.attributedBody IS NOT NULL)" : "m.text IS NOT NULL"];
      const params: (string | number)[] = [];
      let personMatched = true;
      if (!o.includeReactions) where.push(NOT_REACTION);
      if (o.chatId !== undefined) { where.push("EXISTS (SELECT 1 FROM chat_message_join j WHERE j.message_id = m.ROWID AND j.chat_id = ?)"); params.push(o.chatId); }
      if (o.since) { where.push("m.date >= ?"); params.push(this.toApple(s, o.since)); }
      if (o.until) { where.push("m.date < ?"); params.push(this.toApple(s, o.until)); }
      if (o.direction) where.push(`m.is_from_me = ${o.direction === "sent" ? 1 : 0}`);
      if (o.person) {
        const ids = this.handlesFor(db, o.person);
        if (ids.length === 0) personMatched = false;
        else { where.push(`m.handle_id IN (${ids.map(() => "?").join(",")})`); params.push(...ids); }
      }
      const contactsResolved = this.contactsAvailable();
      if (!personMatched) return { messages: [], scanned: 0, scanLimited: false, personMatched, contactsResolved };
      const terms = fold(o.query).split(/\s+/).filter(Boolean);
      const hits: MessageItem[] = [];
      let scanned = 0;
      let cursor: number | null = null;
      let exhausted = false;
      const sql = `SELECT ${this.msgSelect(s)}, ${this.chatIdSubquery} AS chat_id FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE ${where.join(" AND ")} `;
      while (hits.length < o.limit && scanned < MAX_SCAN) {
        const rows: Row[] = cursor === null
          ? query(db, `${sql} ORDER BY m.ROWID DESC LIMIT ?`, [...params, SCAN_BATCH])
          : query(db, `${sql} AND m.ROWID < ? ORDER BY m.ROWID DESC LIMIT ?`, [...params, cursor, SCAN_BATCH]);
        if (rows.length === 0) { exhausted = true; break; }
        for (const r of rows) {
          scanned++;
          cursor = num(r.id);
          const item = this.toItem(r, o.chatId ?? (r.chat_id === null ? null : num(r.chat_id)), 1_000_000);
          const hay = fold(item.text ?? "");
          if (terms.every((t) => hay.includes(t))) {
            const t = truncate(item.text ?? "", o.textMax);
            hits.push({ ...item, text: t.text, textTruncated: t.truncated });
            if (hits.length >= o.limit) break;
          }
        }
        if (rows.length < SCAN_BATCH) { exhausted = true; break; }
      }
      return { messages: hits, scanned, scanLimited: !exhausted && hits.length < o.limit, personMatched, contactsResolved };
    });
  }

  // ---- attachments ------------------------------------------------------------------------------

  async getAttachments(o: AttachmentOptions): Promise<AttachmentInfo[]> {
    return this.withDb((db, s) => {
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (o.messageId !== undefined) { where.push("maj.message_id = ?"); params.push(o.messageId); }
      if (o.chatId !== undefined) { where.push("EXISTS (SELECT 1 FROM chat_message_join j WHERE j.message_id = maj.message_id AND j.chat_id = ?)"); params.push(o.chatId); }
      if (o.mimeTypePrefix) { where.push("a.mime_type LIKE ? ESCAPE '\\'"); params.push(`${o.mimeTypePrefix.replace(/[\\%_]/g, "\\$&")}%`); }
      if (o.attachmentId !== undefined) { where.push("a.ROWID = ?"); params.push(o.attachmentId); }
      const rows = query(db,
        `SELECT a.ROWID AS id, maj.message_id AS message_id, a.filename AS filename, a.transfer_name AS tname, a.mime_type AS mime, a.uti AS uti, a.total_bytes AS bytes, ` +
        `a.is_sticker AS sticker, m.date / ${s.div} AS date, m.is_from_me AS is_from_me, (SELECT MIN(j.chat_id) FROM chat_message_join j WHERE j.message_id = maj.message_id) AS chat_id ` +
        `FROM message_attachment_join maj JOIN attachment a ON a.ROWID = maj.attachment_id JOIN message m ON m.ROWID = maj.message_id ` +
        `${where.length ? `WHERE ${where.join(" AND ")}` : ""} GROUP BY a.ROWID ORDER BY maj.message_id DESC, a.ROWID LIMIT ?`, [...params, o.limit]);
      return rows.map((r): AttachmentInfo => {
        const fn = str(r.filename);
        const path = fn ? (fn.startsWith("~") ? join(homedir(), fn.slice(1)) : fn) : null;
        return {
          id: num(r.id), messageId: num(r.message_id), chatId: o.chatId ?? (r.chat_id === null ? null : num(r.chat_id)), date: this.iso(num(r.date)),
          fileName: str(r.tname) ?? (path ? path.split("/").pop() ?? null : null), mimeType: str(r.mime), uti: str(r.uti),
          sizeBytes: r.bytes === null || r.bytes === undefined ? null : num(r.bytes), path, existsOnDisk: path ? existsSync(path) : false,
          isSticker: num(r.sticker) === 1, direction: (num(r.is_from_me) === 1 ? "sent" : "received") as Direction,
        };
      });
    });
  }

  // ---- tapbacks and groups ----------------------------------------------------------------------

  /** Net tapbacks per target message guid (a removal cancels the same sender+kind added before it). */
  private tapbackMap(db: DatabaseSync, s: Schema, guids: string[]): Map<string, Tapback[]> {
    const out = new Map<string, Tapback[]>();
    if (guids.length === 0 || !s.msgCols.has("associated_message_type") || !s.msgCols.has("associated_message_guid")) return out;
    const forms = (g: string) => [g, `bp:${g}`, "p:0/", "p:1/", "p:2/", "p:3/"].map((f) => (f.endsWith("/") ? f + g : f));
    for (let i = 0; i < guids.length; i += 100) {
      const chunk = guids.slice(i, i + 100);
      const all = chunk.flatMap(forms);
      const rows = query(db,
        `SELECT m.ROWID AS id, m.associated_message_guid AS aguid, m.associated_message_type AS atype, ${s.msgCols.has("associated_message_emoji") ? "m.associated_message_emoji" : "NULL"} AS aemoji, ` +
        `m.is_from_me AS is_from_me, h.id AS handle, m.date / ${s.div} AS date FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id ` +
        `WHERE m.associated_message_type BETWEEN 1000 AND 3999 AND m.associated_message_guid IN (${all.map(() => "?").join(",")}) ORDER BY m.date ASC, m.ROWID ASC`, all);
      const state = new Map<string, Map<string, Tapback>>();
      for (const r of rows) {
        const rx = reactionOf(num(r.atype), str(r.aguid), str(r.aemoji));
        if (!rx || !rx.targetGuid) continue;
        const fromMe = num(r.is_from_me) === 1;
        const address = str(r.handle);
        const who = fromMe ? "me" : address ?? "unknown";
        const key = `${who}|${rx.kind}|${rx.emoji ?? ""}`;
        let per = state.get(rx.targetGuid);
        if (!per) { per = new Map(); state.set(rx.targetGuid, per); }
        if (rx.removed) per.delete(key);
        else per.set(key, { sender: fromMe ? "me" : this.name(address) ?? address ?? "unknown", address, fromMe, kind: rx.kind, ...(rx.emoji ? { emoji: rx.emoji } : {}), date: this.iso(num(r.date)) });
      }
      for (const [g, per] of state) if (per.size) out.set(g, [...per.values()]);
    }
    return out;
  }

  async getTapbacks(o: TapbackOptions): Promise<{ items: TappedMessage[]; contactsResolved: boolean }> {
    return this.withDb((db, s) => {
      let targets: string[] = [];
      if (o.messageId !== undefined) {
        const g = query(db, "SELECT guid FROM message WHERE ROWID = ?", [o.messageId])[0];
        if (g) targets = [str(g.guid) ?? ""].filter(Boolean);
      } else if (o.chatId !== undefined && s.msgCols.has("associated_message_type") && s.msgCols.has("associated_message_guid")) {
        const rows = query(db,
          `SELECT m.associated_message_guid AS aguid FROM message m WHERE m.associated_message_type BETWEEN 2000 AND 3999 AND m.associated_message_guid IS NOT NULL ` +
          `AND EXISTS (SELECT 1 FROM chat_message_join j WHERE j.message_id = m.ROWID AND j.chat_id = ?) ORDER BY m.ROWID DESC LIMIT 2000`, [o.chatId]);
        const seen = new Set<string>();
        for (const r of rows) {
          const g = (str(r.aguid) ?? "").replace(/^(p:\d+\/|bp:)/, "");
          if (g && !seen.has(g)) seen.add(g);
        }
        targets = [...seen];
      }
      const map = this.tapbackMap(db, s, targets);
      const items: TappedMessage[] = [];
      for (const g of targets) {
        if (items.length >= o.limit) break;
        const tapbacks = map.get(g) ?? [];
        if (tapbacks.length === 0 && o.messageId === undefined) continue; // all reactions were removed
        const row = query(db, `SELECT ${this.msgSelect(s)}, ${this.chatIdSubquery} AS chat_id FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id WHERE m.guid = ? LIMIT 1`, [g])[0];
        const counts: Record<string, number> = {};
        for (const t of tapbacks) { const k = t.emoji ?? t.kind; counts[k] = (counts[k] ?? 0) + 1; }
        items.push({ message: row ? this.toItem(row, o.chatId ?? (row.chat_id === null ? null : num(row.chat_id)), o.textMax) : null, targetGuid: g, tapbacks, counts });
      }
      return { items, contactsResolved: this.contactsAvailable() };
    });
  }

  async listGroupChats(o: GroupChatOptions): Promise<{ groups: GroupChat[]; contactsResolved: boolean }> {
    return this.withDb((db, s) => {
      const where = ["(c.style = 43 OR (SELECT COUNT(*) FROM chat_handle_join ch WHERE ch.chat_id = c.ROWID) > 1)"];
      const params: (string | number)[] = [];
      if (o.chatId !== undefined) { where.push("c.ROWID = ?"); params.push(o.chatId); }
      if (!o.includeArchived && o.chatId === undefined && s.chatCols.has("is_archived")) where.push("COALESCE(c.is_archived, 0) = 0");
      const cond = `${itemCond(s)} AND ${NOT_REACTION}`;
      const rows = query(db,
        `SELECT c.ROWID AS id, c.guid AS guid, c.display_name AS dname, c.service_name AS service, ${s.chatCols.has("is_archived") ? "c.is_archived" : "0"} AS archived, ` +
        `(SELECT COUNT(*) FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID AND ${cond}) AS n, ` +
        `(SELECT MIN(m.date) / ${s.div} FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID AND ${cond}) AS first_date, ` +
        `(SELECT MAX(m.date) / ${s.div} FROM chat_message_join j JOIN message m ON m.ROWID = j.message_id WHERE j.chat_id = c.ROWID AND ${cond}) AS last_date ` +
        `FROM chat c WHERE ${where.join(" AND ")} ORDER BY last_date DESC, c.ROWID DESC LIMIT ? OFFSET ?`, [...params, o.limit, o.offset]);
      const groups = rows.map((r): GroupChat => {
        const id = num(r.id);
        const participants = query<{ id: string }>(db, "SELECT h.id AS id FROM chat_handle_join ch JOIN handle h ON h.ROWID = ch.handle_id WHERE ch.chat_id = ? ORDER BY h.ROWID", [id])
          .map((p) => ({ address: p.id, name: this.name(p.id) }));
        const dname = str(r.dname) && str(r.dname)!.trim() ? str(r.dname)!.trim() : null;
        return {
          id, guid: str(r.guid) ?? "", groupName: dname,
          name: dname ?? (participants.map((p) => p.name ?? p.address).slice(0, 6).join(", ") || `chat ${id}`),
          service: str(r.service), archived: num(r.archived) === 1, participantCount: participants.length, participants,
          firstMessageDate: r.first_date === null ? null : this.iso(num(r.first_date)), lastMessageDate: r.last_date === null ? null : this.iso(num(r.last_date)),
          messageCount: num(r.n),
        };
      });
      return { groups, contactsResolved: this.contactsAvailable() };
    });
  }

  // ---- contacts + sending -----------------------------------------------------------------------

  async findContacts(name: string): Promise<ContactCandidate[]> {
    return this.contacts.findByName(name).map((e) => ({ name: e.name, addresses: e.addresses }));
  }

  async send(req: SendRequest, opts: { smsFallback: boolean }): Promise<unknown> {
    if (!req.address && !req.chatGuid) throw new InvalidInputError("A recipient address or chat is required.");
    return sendViaAppleScript({ ...req, smsFallback: opts.smsFallback });
  }
}

// ---- schema probing -----------------------------------------------------------------------------

/** `div`: SQL divisor keeping date values below 2^53 (nanosecond dates exceed it). */
interface Schema { msgCols: Set<string>; chatCols: Set<string>; cmjHasDate: boolean; nanos: boolean; div: number }

function cols(db: DatabaseSync, table: string): Set<string> {
  return new Set(query<{ name: string }>(db, `PRAGMA table_info(${table})`).map((c) => c.name));
}

function probeSchema(db: DatabaseSync): Schema {
  const max = num(query(db, "SELECT MAX(date) / 1000 AS d FROM message")[0]?.d) * 1000;
  return { msgCols: cols(db, "message"), chatCols: cols(db, "chat"), cmjHasDate: cols(db, "chat_message_join").has("message_date"), nanos: max === 0 || Math.abs(max) > 1e11, div: max === 0 || Math.abs(max) > 1e11 ? 1000 : 1 };
}

function itemCond(s: Schema): string { return s.msgCols.has("item_type") ? "COALESCE(m.item_type, 0) = 0" : "1 = 1"; }

function unreadCond(s: Schema): string {
  return `m.is_from_me = 0 AND COALESCE(m.is_read, 0) = 0 AND ${itemCond(s)} AND ${NOT_REACTION}`;
}
