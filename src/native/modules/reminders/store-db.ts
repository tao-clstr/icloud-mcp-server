// Read-only access to the Reminders Core Data stores (~/Library/Group Containers/group.com.apple.reminders/Container_v1/Stores/Data-*.sqlite).
// EventKit exposes no sub-tasks, hashtags, smart lists or sections, so these extras are read straight from the database.
// Never writes: every handle comes from openReadOnly. The schema is private and changes between macOS versions, so every query
// checks that its tables and columns exist and degrades to "not available" instead of guessing.
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { InvalidInputError, PermissionNeededError } from "../../lib/errors.js";
import { openReadOnly, query, type DatabaseSync } from "../../lib/sqlite.js";

/** Seconds between 1970-01-01 and the Core Data reference date 2001-01-01. */
const CORE_DATA_EPOCH = 978307200;

export const STORES_DIR = join(homedir(), "Library", "Group Containers", "group.com.apple.reminders", "Container_v1", "Stores");

export type Priority = "none" | "low" | "medium" | "high";

export interface ExtraReminder {
  /** EventKit calendarItemIdentifier (= ZCKIDENTIFIER): pass it to reminders_get. */
  id: string;
  /** EventKit calendarItemExternalIdentifier (= ZDACALENDARITEMUNIQUEIDENTIFIER). */
  externalId?: string;
  title: string;
  listName?: string;
  completed: boolean;
  flagged: boolean;
  priority: Priority;
  /** YYYY-MM-DD for all-day, ISO 8601 UTC date-time otherwise. */
  due?: string;
  parentId?: string;
  store: string;
}

export interface StoreInfo {
  store: string;
  file: string;
  reminders: number;
}

export interface Page<T> {
  items: T[];
  total: number;
  offset: number;
  hasMore: boolean;
}

export interface SmartListInfo {
  id: string;
  store: string;
  name: string;
  /** Built-in kind, e.g. "today", "scheduled", "flagged", "all", "completed", "assigned"; absent for a custom smart list. */
  builtIn?: string;
  /** Human readable criteria. */
  criteria: string;
  /** true when reminders_get_smart_list_items can evaluate it reliably. */
  evaluable: boolean;
  /** Why it is not evaluable. */
  note?: string;
}

// ---- store discovery -------------------------------------------------------------------------------------------------------

/** Resolve the configured location: a database file, a folder holding Data-*.sqlite, or the default Stores folder. */
export function resolveStorePaths(dbPath?: string): string[] {
  const configured = dbPath || process.env.APPLE_MCP_REMINDERS_DB || "";
  const target = configured || STORES_DIR;
  if (!existsSync(target)) {
    throw new InvalidInputError(configured ? `Reminders database not found at ${target}.` : "No Reminders database folder found (is Reminders set up on this Mac?).");
  }
  let isDir: boolean;
  try {
    isDir = statSync(target).isDirectory();
  } catch (e) {
    throw new PermissionNeededError("Full Disk Access", "Grant Full Disk Access to the terminal or app running this server.", `Cannot read ${target}: ${(e as Error).message}`);
  }
  if (!isDir) return [target];
  let names: string[];
  try {
    names = readdirSync(target);
  } catch (e) {
    throw new PermissionNeededError("Full Disk Access", "Grant Full Disk Access to the terminal or app running this server: System Settings > Privacy & Security > Full Disk Access.", `Cannot list ${target}: ${(e as Error).message}`);
  }
  return names.filter((n) => /^Data-.*\.sqlite$/.test(n)).sort().map((n) => join(target, n));
}

function storeLabel(file: string): string {
  const m = /^Data-(.*)\.sqlite$/.exec(basename(file));
  const id = m?.[1] ?? basename(file);
  return id === "local" ? "local" : id.slice(0, 8).toLowerCase();
}

function tables(db: DatabaseSync): Set<string> {
  return new Set(query<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name));
}

function columns(db: DatabaseSync, table: string): Set<string> {
  // table comes from a fixed internal list, never from user input.
  return new Set(query<{ name: string }>(db, `SELECT name FROM pragma_table_info('${table}')`).map((r) => r.name));
}

interface Store {
  label: string;
  file: string;
  db: DatabaseSync;
  rem: Set<string>;
  list: Set<string>;
  hasObject: boolean;
  obj: Set<string>;
  hasTagLabel: boolean;
  tag: Set<string>;
  /** Z_ENT of REMCDHashtag / REMCDAssignment / REMCDURLAttachment etc., looked up by name (they differ between versions). */
  ent: Map<string, number>;
}

export interface Opened {
  stores: Store[];
  close(): void;
}

/** Open every store that has the reminder table. Stores without it (empty accounts, other schema) are skipped. */
export function openStores(dbPath?: string): Opened {
  const files = resolveStorePaths(dbPath);
  const stores: Store[] = [];
  const opened: DatabaseSync[] = [];
  try {
    for (const file of files) {
      const db = openReadOnly(file, "Reminders");
      opened.push(db);
      const t = tables(db);
      if (!t.has("ZREMCDREMINDER")) continue;
      const ent = new Map<string, number>();
      if (t.has("Z_PRIMARYKEY")) {
        for (const r of query<{ Z_ENT: number; Z_NAME: string }>(db, "SELECT Z_ENT, Z_NAME FROM Z_PRIMARYKEY")) ent.set(r.Z_NAME, r.Z_ENT);
      }
      stores.push({
        label: storeLabel(file),
        file,
        db,
        rem: columns(db, "ZREMCDREMINDER"),
        list: t.has("ZREMCDBASELIST") ? columns(db, "ZREMCDBASELIST") : new Set(),
        hasObject: t.has("ZREMCDOBJECT"),
        obj: t.has("ZREMCDOBJECT") ? columns(db, "ZREMCDOBJECT") : new Set(),
        hasTagLabel: t.has("ZREMCDHASHTAGLABEL"),
        tag: t.has("ZREMCDHASHTAGLABEL") ? columns(db, "ZREMCDHASHTAGLABEL") : new Set(),
        ent,
      });
    }
  } catch (e) {
    for (const d of opened) d.close();
    throw e;
  }
  return { stores, close: () => opened.forEach((d) => d.close()) };
}

// ---- helpers ---------------------------------------------------------------------------------------------------------------

const has = (cols: Set<string>, ...names: string[]) => names.every((n) => cols.has(n));

function priorityOf(v: unknown): Priority {
  const n = Number(v ?? 0);
  if (n === 0) return "none";
  if (n <= 4) return "high";
  if (n === 5) return "medium";
  return "low";
}

/** Core Data seconds to ISO. All-day values are floating dates: UTC midnight, or local midnight on older rows. */
export function dueToString(seconds: unknown, allDay: boolean): string | undefined {
  if (typeof seconds !== "number" && typeof seconds !== "bigint") return undefined;
  const unix = Number(seconds) + CORE_DATA_EPOCH;
  if (!Number.isFinite(unix)) return undefined;
  const d = new Date(unix * 1000);
  if (Number.isNaN(d.getTime())) return undefined;
  if (!allDay) return d.toISOString();
  if (unix % 86400 === 0) return d.toISOString().slice(0, 10);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

interface RawRow {
  pk: number;
  ck: string | null;
  da: string | null;
  title: string | null;
  completed: number | null;
  flagged: number | null;
  priority: number | null;
  due: number | null;
  allDay: number | null;
  parent: number | null;
  listName: string | null;
}

/** Column list for the common reminder projection, tolerant of missing columns. Alias `r` = reminder, `l` = list. */
function baseSelect(s: Store): string {
  const col = (name: string, alias: string) => (s.rem.has(name) ? `r.${name} AS ${alias}` : `NULL AS ${alias}`);
  const listName = has(s.rem, "ZLIST") && s.list.has("ZNAME") ? "l.ZNAME AS listName" : "NULL AS listName";
  const join = has(s.rem, "ZLIST") && s.list.has("ZNAME") ? "LEFT JOIN ZREMCDBASELIST l ON l.Z_PK = r.ZLIST" : "";
  return `SELECT r.Z_PK AS pk, ${col("ZCKIDENTIFIER", "ck")}, ${col("ZDACALENDARITEMUNIQUEIDENTIFIER", "da")}, ${col("ZTITLE", "title")}, ${col("ZCOMPLETED", "completed")}, ${col("ZFLAGGED", "flagged")}, ${col("ZPRIORITY", "priority")}, ${col("ZDUEDATE", "due")}, ${col("ZALLDAY", "allDay")}, ${col("ZPARENTREMINDER", "parent")}, ${listName} FROM ZREMCDREMINDER r ${join}`;
}

const notDeleted = (s: Store) => (s.rem.has("ZMARKEDFORDELETION") ? "COALESCE(r.ZMARKEDFORDELETION,0) = 0" : "1=1");

function mapRow(s: Store, r: RawRow, parentIds?: Map<number, string>): ExtraReminder {
  const id = r.ck ?? r.da ?? `${s.label}:${r.pk}`;
  const parentId = r.parent != null ? parentIds?.get(r.parent) : undefined;
  return {
    id,
    ...(r.da && r.da !== id ? { externalId: r.da } : {}),
    title: r.title ?? "",
    ...(r.listName ? { listName: r.listName } : {}),
    completed: r.completed === 1,
    flagged: r.flagged === 1,
    priority: priorityOf(r.priority),
    ...(dueToString(r.due, r.allDay === 1) ? { due: dueToString(r.due, r.allDay === 1) } : {}),
    ...(parentId ? { parentId } : {}),
    store: s.label,
  };
}

function statusClause(status: "open" | "completed" | "all", s: Store): string {
  if (status === "all" || !s.rem.has("ZCOMPLETED")) return "1=1";
  return status === "open" ? "COALESCE(r.ZCOMPLETED,0) = 0" : "r.ZCOMPLETED = 1";
}

/** Sort: due date ascending (undated last), then title. Done in memory after the per-store merge. */
function byDue(a: ExtraReminder, b: ExtraReminder): number {
  if (a.due && b.due) return a.due < b.due ? -1 : a.due > b.due ? 1 : a.title.localeCompare(b.title);
  if (a.due) return -1;
  if (b.due) return 1;
  return a.title.localeCompare(b.title);
}

function page(all: ExtraReminder[], limit: number, offset: number): Page<ExtraReminder> {
  const sorted = [...all].sort(byDue);
  return { items: sorted.slice(offset, offset + limit), total: sorted.length, offset, hasMore: offset + limit < sorted.length };
}

/** Parent identifiers for a set of Z_PK values in one store. */
function parentIdMap(s: Store, pks: number[]): Map<number, string> {
  const out = new Map<number, string>();
  const uniq = [...new Set(pks)];
  for (let i = 0; i < uniq.length; i += 400) {
    const chunk = uniq.slice(i, i + 400);
    const rows = query<{ pk: number; ck: string | null; da: string | null }>(
      s.db,
      `SELECT Z_PK AS pk, ${s.rem.has("ZCKIDENTIFIER") ? "ZCKIDENTIFIER" : "NULL"} AS ck, ${s.rem.has("ZDACALENDARITEMUNIQUEIDENTIFIER") ? "ZDACALENDARITEMUNIQUEIDENTIFIER" : "NULL"} AS da FROM ZREMCDREMINDER WHERE Z_PK IN (${chunk.map(() => "?").join(",")})`,
      chunk,
    );
    for (const r of rows) out.set(r.pk, r.ck ?? r.da ?? `${s.label}:${r.pk}`);
  }
  return out;
}

function fetch(s: Store, where: string, params: (string | number)[] = []): ExtraReminder[] {
  const rows = query<RawRow>(s.db, `${baseSelect(s)} WHERE ${notDeleted(s)} AND ${where}`, params);
  const parents = parentIdMap(s, rows.filter((r) => r.parent != null).map((r) => r.parent as number));
  return rows.map((r) => mapRow(s, r, parents));
}

// ---- public queries --------------------------------------------------------------------------------------------------------

export function describeStores(o: Opened): StoreInfo[] {
  return o.stores.map((s) => ({
    store: s.label,
    file: basename(s.file),
    reminders: query<{ n: number }>(s.db, `SELECT count(*) AS n FROM ZREMCDREMINDER r WHERE ${notDeleted(s)}`)[0]?.n ?? 0,
  }));
}

export interface SubtasksResult {
  found: boolean;
  parent?: ExtraReminder;
  subtasks: ExtraReminder[];
  note?: string;
}

/** Children of the reminder whose EventKit id (or externalId) is `id`. */
export function listSubtasks(o: Opened, id: string, includeCompleted: boolean): SubtasksResult {
  for (const s of o.stores) {
    if (!s.rem.has("ZPARENTREMINDER")) continue;
    const keys = ["ZCKIDENTIFIER", "ZDACALENDARITEMUNIQUEIDENTIFIER"].filter((c) => s.rem.has(c));
    if (keys.length === 0) continue;
    const row = query<RawRow>(s.db, `${baseSelect(s)} WHERE ${notDeleted(s)} AND (${keys.map((k) => `r.${k} = ?`).join(" OR ")}) LIMIT 1`, keys.map(() => id))[0];
    if (!row) continue;
    const children = query<RawRow>(
      s.db,
      `${baseSelect(s)} WHERE ${notDeleted(s)} AND r.ZPARENTREMINDER = ? ${includeCompleted ? "" : "AND COALESCE(r.ZCOMPLETED,0) = 0"} ORDER BY r.Z_PK`,
      [row.pk],
    );
    const parentId = row.ck ?? row.da ?? `${s.label}:${row.pk}`;
    return {
      found: true,
      parent: mapRow(s, row, row.parent != null ? parentIdMap(s, [row.parent]) : undefined),
      subtasks: children.map((c) => mapRow(s, c, new Map([[row.pk, parentId]]))),
    };
  }
  return { found: false, subtasks: [], note: "No reminder with this id in the Reminders database." };
}

export interface TagInfo {
  name: string;
  /** Reminders carrying the tag (completed included). */
  reminders: number;
  open: number;
}

export interface TagsResult {
  available: boolean;
  tags: TagInfo[];
  note?: string;
}

interface TagLink {
  s: Store;
  /** SQL fragment: FROM clause linking reminders (r) to labels (t) through hashtag objects (h). */
  from: string;
}

/** Hashtag objects live in ZREMCDOBJECT (entity REMCDHashtag): ZREMINDER3 -> reminder, ZHASHTAGLABEL -> ZREMCDHASHTAGLABEL. */
function tagLink(s: Store): TagLink | undefined {
  const entId = s.ent.get("REMCDHashtag");
  if (!s.hasObject || !s.hasTagLabel || entId === undefined) return undefined;
  if (!has(s.obj, "ZHASHTAGLABEL", "ZREMINDER3") || !s.tag.has("ZNAME")) return undefined;
  const live = s.obj.has("ZMARKEDFORDELETION") ? "AND COALESCE(h.ZMARKEDFORDELETION,0) = 0" : "";
  return {
    s,
    from: `FROM ZREMCDOBJECT h JOIN ZREMCDREMINDER r ON r.Z_PK = h.ZREMINDER3 JOIN ZREMCDHASHTAGLABEL t ON t.Z_PK = h.ZHASHTAGLABEL WHERE h.Z_ENT = ${entId} ${live} AND ${notDeleted(s)}`,
  };
}

export function listTags(o: Opened): TagsResult {
  const counts = new Map<string, TagInfo>();
  let linked = 0;
  for (const s of o.stores) {
    const link = tagLink(s);
    if (!link) continue;
    linked++;
    const canon = s.tag.has("ZCANONICALNAME") ? "t.ZCANONICALNAME" : "lower(t.ZNAME)";
    const completed = s.rem.has("ZCOMPLETED") ? "r.ZCOMPLETED" : "0";
    const rows = query<{ name: string; canon: string; n: number; open: number }>(
      s.db,
      `SELECT t.ZNAME AS name, ${canon} AS canon, count(DISTINCT r.Z_PK) AS n, count(DISTINCT CASE WHEN COALESCE(${completed},0)=0 THEN r.Z_PK END) AS open ${link.from} GROUP BY ${canon}, t.ZNAME`,
    );
    for (const r of rows) {
      const key = (r.canon ?? r.name ?? "").toLowerCase();
      const cur = counts.get(key);
      if (cur) {
        cur.reminders += r.n;
        cur.open += r.open;
      } else counts.set(key, { name: r.name ?? key, reminders: r.n, open: r.open });
    }
  }
  const tags = [...counts.values()].sort((a, b) => b.reminders - a.reminders || a.name.localeCompare(b.name));
  if (linked === 0) {
    return { available: false, tags: [], note: "Hashtag tables not found in this Reminders database (macOS version without tags, or unknown schema)." };
  }
  return { available: true, tags };
}

export function listByTag(o: Opened, tag: string, status: "open" | "completed" | "all", limit: number, offset: number): Page<ExtraReminder> & { available: boolean } {
  const wanted = tag.replace(/^#/, "").trim().toLowerCase();
  const all: ExtraReminder[] = [];
  let linked = 0;
  for (const s of o.stores) {
    const link = tagLink(s);
    if (!link) continue;
    linked++;
    const canon = s.tag.has("ZCANONICALNAME") ? "lower(t.ZCANONICALNAME)" : "lower(t.ZNAME)";
    const ids = query<{ pk: number }>(s.db, `SELECT DISTINCT r.Z_PK AS pk ${link.from} AND (${canon} = ? OR lower(t.ZNAME) = ?) AND ${statusClause(status, s)}`, [wanted, wanted]);
    if (ids.length === 0) continue;
    all.push(...fetch(s, `r.Z_PK IN (${ids.map((i) => i.pk).join(",")})`));
  }
  return { ...page(all, limit, offset), available: linked > 0 };
}

export function listFlagged(o: Opened, status: "open" | "completed" | "all", limit: number, offset: number): Page<ExtraReminder> & { available: boolean } {
  const all: ExtraReminder[] = [];
  let ok = 0;
  for (const s of o.stores) {
    if (!s.rem.has("ZFLAGGED")) continue;
    ok++;
    all.push(...fetch(s, `r.ZFLAGGED = 1 AND ${statusClause(status, s)}`));
  }
  return { ...page(all, limit, offset), available: ok > 0 };
}

// ---- smart lists -----------------------------------------------------------------------------------------------------------

const BUILTIN: Record<string, { name: string; criteria: string; evaluable: boolean; note?: string }> = {
  today: { name: "Today", criteria: "Open reminders due today or earlier (overdue included).", evaluable: true },
  scheduled: { name: "Scheduled", criteria: "Open reminders that have a due date.", evaluable: true },
  flagged: { name: "Flagged", criteria: "Open reminders marked with a flag.", evaluable: true },
  all: { name: "All", criteria: "All open reminders.", evaluable: true },
  completed: { name: "Completed", criteria: "Completed reminders.", evaluable: true },
  assigned: { name: "Assigned to me", criteria: "Reminders assigned to the user in a shared list.", evaluable: false, note: "Assignments are not decoded reliably." },
};

function humanize(type: string): string {
  const kind = type.replace(/^.*smartlist\./, "");
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

/** Best-effort readable form of a custom smart list filter blob. Only JSON payloads can be shown; others are reported opaque. */
export function describeFilter(blob: unknown): { criteria: string; decoded: boolean } {
  if (blob == null) return { criteria: "No filter stored.", decoded: false };
  const bytes = blob instanceof Uint8Array ? blob : typeof blob === "string" ? new TextEncoder().encode(blob) : undefined;
  if (!bytes) return { criteria: "Unreadable filter.", decoded: false };
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes).trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const json = JSON.parse(text) as unknown;
      return { criteria: `Stored filter (JSON): ${JSON.stringify(json).slice(0, 2000)}`, decoded: true };
    } catch {
      /* fall through */
    }
  }
  return { criteria: `Filter stored in an undocumented binary format (${bytes.length} bytes); criteria cannot be shown.`, decoded: false };
}

/** ZIDENTIFIER is a 16-byte UUID blob on lists: render it as a UUID string. */
function identText(v: Uint8Array | string | null): string | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return v || undefined;
  if (v.length === 16) {
    const h = Buffer.from(v).toString("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`.toUpperCase();
  }
  return Buffer.from(v).toString("hex");
}

export function listSmartLists(o: Opened): { available: boolean; smartLists: SmartListInfo[]; note?: string } {
  const out: SmartListInfo[] = [];
  let seen = 0;
  for (const s of o.stores) {
    const smartEnt = s.ent.get("REMCDSmartList");
    if (smartEnt === undefined || !s.list.has("Z_ENT")) continue;
    seen++;
    const c = (n: string, alias: string) => (s.list.has(n) ? `${n} AS ${alias}` : `NULL AS ${alias}`);
    const rows = query<{ pk: number; name: string | null; type: string | null; filter: Uint8Array | string | null; ident: Uint8Array | string | null; ck: string | null }>(
      s.db,
      `SELECT Z_PK AS pk, ${c("ZNAME", "name")}, ${c("ZSMARTLISTTYPE", "type")}, ${c("ZFILTERDATA", "filter")}, ${c("ZIDENTIFIER", "ident")}, ${c("ZCKIDENTIFIER", "ck")} FROM ZREMCDBASELIST WHERE Z_ENT = ? ${s.list.has("ZMARKEDFORDELETION") ? "AND COALESCE(ZMARKEDFORDELETION,0) = 0" : ""} ORDER BY Z_PK`,
      [smartEnt],
    );
    for (const r of rows) {
      const id = identText(r.ident) ?? r.ck ?? `${s.label}:${r.pk}`;
      const kind = r.type ? r.type.replace(/^.*smartlist\./, "") : undefined;
      const b = kind ? BUILTIN[kind] : undefined;
      if (b) {
        out.push({ id, store: s.label, name: r.name || b.name, builtIn: kind, criteria: b.criteria, evaluable: b.evaluable, ...(b.note ? { note: b.note } : {}) });
      } else if (kind) {
        out.push({ id, store: s.label, name: r.name || humanize(r.type!), builtIn: kind, criteria: "Built-in smart list of an unknown kind.", evaluable: false, note: "Unknown built-in kind: not evaluated rather than guessed." });
      } else {
        const f = describeFilter(r.filter);
        out.push({
          id,
          store: s.label,
          name: r.name ?? "(unnamed smart list)",
          criteria: f.criteria,
          evaluable: false,
          note: "Custom smart list filters (tags, dates, priority, flag, lists) use a private format; they are shown when readable but never re-evaluated, because a wrong guess would give wrong results.",
        });
      }
    }
  }
  if (seen === 0) return { available: false, smartLists: [], note: "No smart list entity found in this Reminders database." };
  return { available: true, smartLists: out };
}

export function smartListItems(o: Opened, key: string, limit: number, offset: number): { list?: SmartListInfo; page?: Page<ExtraReminder>; note?: string } {
  const lists = listSmartLists(o).smartLists;
  const k = key.trim().toLowerCase();
  const list = lists.find((l) => l.id.toLowerCase() === k) ?? lists.find((l) => l.name.toLowerCase() === k) ?? lists.find((l) => l.builtIn?.toLowerCase() === k);
  if (!list) return { note: "No smart list with this id or name. Use reminders_list_smart_lists." };
  if (!list.evaluable || !list.builtIn) return { list, note: list.note ?? "This smart list cannot be evaluated reliably." };
  const endOfToday = (() => {
    const d = new Date();
    d.setHours(24, 0, 0, 0);
    return d.getTime() / 1000 - CORE_DATA_EPOCH;
  })();
  const kind = list.builtIn;
  // Built-in smart lists span every account, so evaluate them over all stores.
  const all: ExtraReminder[] = [];
  for (const s of o.stores) {
    const open = statusClause("open", s);
    const where: Record<string, string> = {
      today: `${open} AND r.ZDUEDATE IS NOT NULL AND r.ZDUEDATE < ${endOfToday}`,
      scheduled: `${open} AND r.ZDUEDATE IS NOT NULL`,
      flagged: `${open} AND r.ZFLAGGED = 1`,
      all: open,
      completed: statusClause("completed", s),
    };
    const w = where[kind];
    if (!w) return { list, note: "No evaluation rule for this smart list." };
    if (kind === "completed" && !s.rem.has("ZCOMPLETED")) continue;
    all.push(...fetch(s, w));
  }
  return { list, page: page(all, limit, offset) };
}

// ---- attachments, shared, assigned -----------------------------------------------------------------------------------------

export interface AttachmentInfo {
  kind: "url" | "file" | "image" | "audio";
  url?: string;
  fileName?: string;
}

export interface ReminderWithAttachments extends ExtraReminder {
  attachments: AttachmentInfo[];
}

const ATTACHMENT_ENTS: Record<string, AttachmentInfo["kind"]> = {
  REMCDURLAttachment: "url",
  REMCDFileAttachment: "file",
  REMCDImageAttachment: "image",
  REMCDAudioAttachment: "audio",
};

/** Attachment rows are ZREMCDOBJECT rows whose owner is in ZREMINDER2. URL attachments carry ZURL, file ones ZFILENAME. */
export function listWithAttachments(o: Opened, limit: number, offset: number): Page<ReminderWithAttachments> & { available: boolean } {
  const all: ReminderWithAttachments[] = [];
  let ok = 0;
  for (const s of o.stores) {
    if (!s.hasObject || !s.obj.has("ZREMINDER2")) continue;
    const ents = Object.keys(ATTACHMENT_ENTS).filter((n) => s.ent.has(n));
    if (ents.length === 0) continue;
    ok++;
    const kindOf = new Map(ents.map((n) => [s.ent.get(n)!, ATTACHMENT_ENTS[n]!]));
    const live = s.obj.has("ZMARKEDFORDELETION") ? "AND COALESCE(a.ZMARKEDFORDELETION,0) = 0" : "";
    const rows = query<{ owner: number; ent: number; url: string | null; fileName: string | null }>(
      s.db,
      `SELECT a.ZREMINDER2 AS owner, a.Z_ENT AS ent, ${s.obj.has("ZURL") ? "a.ZURL" : "NULL"} AS url, ${s.obj.has("ZFILENAME") ? "a.ZFILENAME" : "NULL"} AS fileName FROM ZREMCDOBJECT a WHERE a.ZREMINDER2 IS NOT NULL AND a.Z_ENT IN (${[...kindOf.keys()].join(",")}) ${live}`,
    );
    const byOwner = new Map<number, AttachmentInfo[]>();
    for (const r of rows) {
      const list = byOwner.get(r.owner) ?? [];
      list.push({ kind: kindOf.get(r.ent)!, ...(r.url ? { url: r.url } : {}), ...(r.fileName ? { fileName: r.fileName } : {}) });
      byOwner.set(r.owner, list);
    }
    if (byOwner.size === 0) continue;
    for (const r of fetch(s, `r.Z_PK IN (${[...byOwner.keys()].join(",")})`)) {
      all.push({ ...r, attachments: byOwner.get(pkOf(s, r.id)) ?? [] });
    }
  }
  const sorted = all.sort(byDue);
  return { items: sorted.slice(offset, offset + limit), total: sorted.length, offset, hasMore: offset + limit < sorted.length, available: ok > 0 };
}

function pkOf(s: Store, id: string): number {
  const col = s.rem.has("ZCKIDENTIFIER") ? "ZCKIDENTIFIER" : "ZDACALENDARITEMUNIQUEIDENTIFIER";
  const fromId = query<{ pk: number }>(s.db, `SELECT Z_PK AS pk FROM ZREMCDREMINDER WHERE ${col} = ? LIMIT 1`, [id])[0];
  if (fromId) return fromId.pk;
  const m = /^[^:]+:(\d+)$/.exec(id);
  return m ? Number(m[1]) : -1;
}

export interface SharedList {
  name: string;
  ownerName?: string;
  store: string;
}

export interface AssignedReminder extends ExtraReminder {
  assignee?: string;
}

/** Shared lists (ZSHARINGSTATUS > 0) and reminders with an assignment row (ZREMINDER1 -> reminder, ZASSIGNEE -> sharee). */
export function listShared(o: Opened, limit: number, offset: number): { lists: SharedList[]; assigned: Page<AssignedReminder>; notes: string[] } {
  const lists: SharedList[] = [];
  const assigned: AssignedReminder[] = [];
  const notes: string[] = [];
  for (const s of o.stores) {
    if (has(s.list, "ZSHARINGSTATUS", "ZNAME")) {
      const rows = query<{ name: string; owner: string | null }>(
        s.db,
        `SELECT ZNAME AS name, ${s.list.has("ZSHAREDOWNERNAME") ? "ZSHAREDOWNERNAME" : "NULL"} AS owner FROM ZREMCDBASELIST WHERE ZSHARINGSTATUS > 0 ${s.list.has("ZMARKEDFORDELETION") ? "AND COALESCE(ZMARKEDFORDELETION,0) = 0" : ""} ORDER BY Z_PK`,
      );
      for (const r of rows) lists.push({ name: r.name ?? "", ...(r.owner ? { ownerName: r.owner } : {}), store: s.label });
    }
    const entId = s.ent.get("REMCDAssignment");
    if (entId !== undefined && s.hasObject && s.obj.has("ZREMINDER1")) {
      const sharee = s.ent.get("REMCDSharee");
      const nameExpr = sharee !== undefined && s.obj.has("ZASSIGNEE") && s.obj.has("ZDISPLAYNAME") ? "(SELECT p.ZDISPLAYNAME FROM ZREMCDOBJECT p WHERE p.Z_PK = a.ZASSIGNEE)" : "NULL";
      const rows = query<{ owner: number; assignee: string | null }>(
        s.db,
        `SELECT a.ZREMINDER1 AS owner, ${nameExpr} AS assignee FROM ZREMCDOBJECT a WHERE a.Z_ENT = ? AND a.ZREMINDER1 IS NOT NULL ${s.obj.has("ZMARKEDFORDELETION") ? "AND COALESCE(a.ZMARKEDFORDELETION,0) = 0" : ""}`,
        [entId],
      );
      const byOwner = new Map(rows.map((r) => [r.owner, r.assignee]));
      if (byOwner.size > 0) {
        for (const r of fetch(s, `r.Z_PK IN (${[...byOwner.keys()].join(",")})`)) {
          const assignee = byOwner.get(pkOf(s, r.id));
          assigned.push({ ...r, ...(assignee ? { assignee } : {}) });
        }
      }
    }
  }
  notes.push("Assignment columns could not be checked against real data on the machine used to write this tool (no assignments there): treat an empty `assigned` list as 'none found', not as proof.");
  const sorted = assigned.sort(byDue);
  return { lists, assigned: { items: sorted.slice(offset, offset + limit), total: sorted.length, offset, hasMore: offset + limit < sorted.length }, notes };
}

export interface SectionInfo {
  name: string;
  /** Name of the list (or smart list) that holds the section. */
  listName?: string;
  store: string;
}

/** Sections of lists. Which reminder sits in which section is stored in an opaque blob on the list and is not decoded. */
export function listSections(o: Opened): { available: boolean; sections: SectionInfo[] } {
  const out: SectionInfo[] = [];
  let ok = 0;
  for (const s of o.stores) {
    const cols = (() => {
      try {
        return columns(s.db, "ZREMCDBASESECTION");
      } catch {
        return new Set<string>();
      }
    })();
    if (!cols.has("ZDISPLAYNAME")) continue;
    ok++;
    const join = cols.has("ZLIST") && s.list.has("ZNAME") ? "LEFT JOIN ZREMCDBASELIST l ON l.Z_PK = x.ZLIST" : "";
    const rows = query<{ name: string | null; listName: string | null }>(
      s.db,
      `SELECT x.ZDISPLAYNAME AS name, ${join ? "l.ZNAME" : "NULL"} AS listName FROM ZREMCDBASESECTION x ${join} ${cols.has("ZMARKEDFORDELETION") ? "WHERE COALESCE(x.ZMARKEDFORDELETION,0) = 0" : ""} ORDER BY x.Z_PK`,
    );
    for (const r of rows) out.push({ name: r.name ?? "", ...(r.listName ? { listName: r.listName } : {}), store: s.label });
  }
  return { available: ok > 0, sections: out };
}
