// Read-only data access for Safari: Bookmarks.plist (bookmarks + Reading List), History.db, CloudTabs.db, SafariTabs.db.
// NOTHING here writes. Safari/iCloud rewrite these files constantly; editing them by hand would be lost or corrupt sync.
import { existsSync, readFileSync, statSync, accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../lib/errors.js";
import { appleSecondsToIso, isoToAppleSeconds } from "../../lib/dates.js";
import { openReadOnly, query, type DatabaseSync } from "../../lib/sqlite.js";
import { isBinaryPlist, parseBinaryPlist, type PlistDict, type PlistValue } from "./bplist.js";

const FDA_FIX = "Grant Full Disk Access to the terminal or app running this server: System Settings > Privacy & Security > Full Disk Access.";
const MAX_PLIST_BYTES = 64 * 1024 * 1024;

// ---- paths -------------------------------------------------------------------------------------------------------------

export interface SafariPaths {
  bookmarks: string;
  history: string;
  cloudTabs: string;
  tabs: string;
}

/**
 * Locations on macOS 26 (checked on a real Mac): Bookmarks.plist and History.db live in ~/Library/Safari;
 * CloudTabs.db and SafariTabs.db live in the sandbox container (older macOS kept CloudTabs.db in ~/Library/Safari).
 * Overrides: appConfig.dbPath (History.db), appConfig.bookmarksPath / cloudTabsPath / tabsPath, or env
 * APPLE_MCP_SAFARI_HISTORY_DB / _BOOKMARKS / _CLOUDTABS_DB / _TABS_DB.
 */
export function resolvePaths(appConfig: Record<string, unknown> = {}, home = homedir()): SafariPaths {
  const str = (k: string, env: string): string | undefined => {
    const v = appConfig[k];
    return (typeof v === "string" && v) || process.env[env] || undefined;
  };
  const lib = join(home, "Library", "Safari");
  const container = join(home, "Library", "Containers", "com.apple.Safari", "Data", "Library", "Safari");
  const firstExisting = (...c: string[]): string => c.find((p) => existsSync(p)) ?? c[0]!;
  return {
    bookmarks: str("bookmarksPath", "APPLE_MCP_SAFARI_BOOKMARKS") ?? firstExisting(join(lib, "Bookmarks.plist"), join(container, "Bookmarks.plist")),
    history: str("dbPath", "APPLE_MCP_SAFARI_HISTORY_DB") ?? firstExisting(join(lib, "History.db"), join(container, "History.db")),
    cloudTabs: str("cloudTabsPath", "APPLE_MCP_SAFARI_CLOUDTABS_DB") ?? firstExisting(join(container, "CloudTabs.db"), join(lib, "CloudTabs.db")),
    tabs: str("tabsPath", "APPLE_MCP_SAFARI_TABS_DB") ?? firstExisting(join(container, "SafariTabs.db"), join(lib, "SafariTabs.db")),
  };
}

/** Passive readability probe (no app launch, no prompt): "ok", "missing" or "denied". */
export function probe(path: string): "ok" | "missing" | "denied" {
  try {
    accessSync(path, constants.R_OK);
    return "ok";
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return "denied";
  }
}

function requireFile(path: string, what: string): void {
  const p = probe(path);
  if (p === "missing") throw new NotFoundError(`${what} not found at ${path}. Safari may never have been used on this Mac, or the file lives elsewhere on this macOS version (override with the Safari dbPath/bookmarksPath/cloudTabsPath/tabsPath config).`);
  if (p === "denied") throw new PermissionNeededError("Full Disk Access", FDA_FIX, `Cannot read ${what} (${path}): permission denied. ${FDA_FIX}`);
}

function openDb(path: string, what: string): DatabaseSync {
  requireFile(path, what);
  return openReadOnly(path, what);
}

// ---- bookmarks and Reading List ------------------------------------------------------------------------------------------

export interface BookmarkItem {
  type: "folder" | "bookmark";
  title: string;
  url?: string;
  uuid: string;
  /** Path of the parent folder, e.g. "Favorites / News". Empty for top-level folders. */
  folder: string;
  childCount?: number;
}

export interface ReadingListItem {
  title: string;
  url: string;
  uuid: string;
  preview: string | null;
  dateAdded: string | null;
  dateLastViewed: string | null;
  read: boolean;
}

interface FolderNode {
  title: string;
  rawTitle: string;
  uuid: string;
  path: string;
  children: Node[];
}
interface LeafNode {
  title: string;
  url: string;
  uuid: string;
  folder: string;
}
type Node = ({ kind: "folder" } & FolderNode) | ({ kind: "bookmark" } & LeafNode);

export interface BookmarkTree {
  roots: FolderNode[];
  readingList: ReadingListItem[];
}

const DISPLAY: Record<string, string> = { BookmarksBar: "Favorites", BookmarksMenu: "Bookmarks Menu" };
const READING_LIST_ID = "com.apple.ReadingList";

const isDict = (v: PlistValue | undefined): v is PlistDict => typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Uint8Array);
const asStr = (v: PlistValue | undefined): string | undefined => (typeof v === "string" ? v : undefined);
const asIso = (v: PlistValue | undefined): string | null => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString() : null);

export function parseBookmarks(root: PlistValue): BookmarkTree {
  if (!isDict(root) || !Array.isArray(root.Children)) throw new InvalidInputError("Bookmarks.plist has an unexpected structure (no Children array); this macOS version may use another format.");
  const roots: FolderNode[] = [];
  const readingList: ReadingListItem[] = [];

  const build = (list: PlistValue[], parentPath: string): Node[] => {
    const out: Node[] = [];
    for (const raw of list) {
      if (!isDict(raw)) continue;
      const type = asStr(raw.WebBookmarkType);
      const uuid = asStr(raw.WebBookmarkUUID) ?? "";
      if (type === "WebBookmarkTypeList") {
        const rawTitle = asStr(raw.Title) ?? "";
        const title = (parentPath === "" && DISPLAY[rawTitle]) || rawTitle || "(untitled folder)";
        const path = parentPath ? `${parentPath} / ${title}` : title;
        out.push({ kind: "folder", title, rawTitle, uuid, path, children: Array.isArray(raw.Children) ? build(raw.Children, path) : [] });
      } else if (type === "WebBookmarkTypeLeaf") {
        const url = asStr(raw.URLString);
        if (!url) continue;
        const uri = isDict(raw.URIDictionary) ? asStr(raw.URIDictionary.title) : undefined;
        out.push({ kind: "bookmark", title: uri || url, url, uuid, folder: parentPath });
      }
      // WebBookmarkTypeProxy (the History entry) and unknown types are ignored.
    }
    return out;
  };

  for (const raw of root.Children) {
    if (!isDict(raw)) continue;
    if (raw.WebBookmarkType !== "WebBookmarkTypeList") continue;
    if (raw.Title === READING_LIST_ID) {
      for (const leaf of Array.isArray(raw.Children) ? raw.Children : []) {
        if (!isDict(leaf)) continue;
        const url = asStr(leaf.URLString);
        if (!url) continue;
        const rl = isDict(leaf.ReadingList) ? leaf.ReadingList : {};
        const uri = isDict(leaf.URIDictionary) ? asStr(leaf.URIDictionary.title) : undefined;
        const viewed = asIso(rl.DateLastViewed);
        readingList.push({
          title: uri || url,
          url,
          uuid: asStr(leaf.WebBookmarkUUID) ?? "",
          preview: asStr(rl.PreviewText) || null,
          dateAdded: asIso(rl.DateAdded),
          dateLastViewed: viewed,
          read: viewed !== null,
        });
      }
      continue;
    }
    const folders = build([raw], "");
    for (const f of folders) if (f.kind === "folder") roots.push(f);
  }
  readingList.sort((a, b) => (b.dateAdded ?? "").localeCompare(a.dateAdded ?? ""));
  return { roots, readingList };
}

export function loadBookmarks(path: string): BookmarkTree {
  requireFile(path, "Safari Bookmarks.plist");
  let buf: Buffer;
  try {
    if (statSync(path).size > MAX_PLIST_BYTES) throw new InvalidInputError("Bookmarks.plist is larger than 64 MB; refusing to load it.");
    buf = readFileSync(path);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "EACCES" || code === "EPERM") throw new PermissionNeededError("Full Disk Access", FDA_FIX, `Cannot read Safari Bookmarks.plist: permission denied. ${FDA_FIX}`);
    throw err;
  }
  if (!isBinaryPlist(buf)) throw new InvalidInputError("Bookmarks.plist is not a binary property list; this macOS version may use another format.");
  return parseBookmarks(parseBinaryPlist(buf));
}

function walkFolders(nodes: Node[], visit: (f: FolderNode) => void): void {
  for (const n of nodes) {
    if (n.kind === "folder") {
      visit(n);
      walkFolders(n.children, visit);
    }
  }
}

function toItem(n: Node): BookmarkItem {
  if (n.kind === "folder") {
    const idx = n.path.lastIndexOf(" / ");
    return { type: "folder", title: n.title, uuid: n.uuid, folder: idx < 0 ? "" : n.path.slice(0, idx), childCount: n.children.length };
  }
  return { type: "bookmark", title: n.title, url: n.url, uuid: n.uuid, folder: n.folder };
}

function flatten(nodes: Node[], out: Node[] = []): Node[] {
  for (const n of nodes) {
    out.push(n);
    if (n.kind === "folder") flatten(n.children, out);
  }
  return out;
}

const norm = (s: string) => s.trim().toLowerCase();

/** Resolve a folder reference: uuid, full path ("Favorites / News"), raw id (BookmarksBar) or an unambiguous title. */
export function findFolder(tree: BookmarkTree, ref: string): FolderNode {
  const all: FolderNode[] = [];
  walkFolders(tree.roots.map((r) => ({ kind: "folder" as const, ...r })), (f) => all.push(f));
  const want = norm(ref);
  const wantPath = ref.split("/").map((p) => p.trim().toLowerCase()).join(" / ");
  const hit = all.find((f) => f.uuid === ref) ?? all.find((f) => norm(f.path) === wantPath) ?? all.find((f) => norm(f.rawTitle) === want && f.path === f.title);
  if (hit) return hit;
  const byTitle = all.filter((f) => norm(f.title) === want);
  if (byTitle.length === 1) return byTitle[0]!;
  if (byTitle.length > 1) throw new InvalidInputError(`Folder name "${ref}" is ambiguous (${byTitle.length} folders). Use the full path, e.g. "${byTitle[0]!.path}", or the folder uuid.`);
  throw new NotFoundError(`No bookmarks folder matches "${ref}". Call safari_list_bookmarks without a folder to see the top-level folders.`);
}

export interface Page<T> {
  items: T[];
  total: number;
  hasMore: boolean;
  offset: number;
}

function paginate<T>(all: T[], limit: number, offset: number): Page<T> {
  const items = all.slice(offset, offset + limit);
  return { items, total: all.length, hasMore: offset + items.length < all.length, offset };
}

export function listBookmarks(tree: BookmarkTree, opts: { folder?: string; recursive: boolean; limit: number; offset: number }): Page<BookmarkItem> & { folder: string } {
  let nodes: Node[];
  let folderPath = "";
  if (opts.folder) {
    const f = findFolder(tree, opts.folder);
    nodes = f.children;
    folderPath = f.path;
  } else {
    nodes = tree.roots.map((r) => ({ kind: "folder" as const, ...r }));
  }
  const selected = opts.recursive ? flatten(nodes) : nodes;
  return { ...paginate(selected.map(toItem), opts.limit, opts.offset), folder: folderPath };
}

export function searchBookmarks(tree: BookmarkTree, opts: { query: string; includeReadingList: boolean; limit: number; offset: number }): Page<BookmarkItem & { source: "bookmarks" | "readingList" }> {
  const terms = opts.query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (hay: string) => terms.every((t) => hay.toLowerCase().includes(t));
  const found: (BookmarkItem & { source: "bookmarks" | "readingList" })[] = [];
  for (const n of flatten(tree.roots.map((r) => ({ kind: "folder" as const, ...r })))) {
    if (n.kind === "bookmark" && matches(`${n.title}\n${n.url}\n${n.folder}`)) found.push({ ...toItem(n), source: "bookmarks" });
  }
  if (opts.includeReadingList) {
    for (const r of tree.readingList) {
      if (matches(`${r.title}\n${r.url}`)) found.push({ type: "bookmark", title: r.title, url: r.url, uuid: r.uuid, folder: "Reading List", source: "readingList" });
    }
  }
  return paginate(found, opts.limit, opts.offset);
}

export function listReadingList(tree: BookmarkTree, opts: { unreadOnly: boolean; query?: string; maxPreviewChars: number; limit: number; offset: number }): Page<ReadingListItem & { previewTruncated?: boolean }> {
  const terms = (opts.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const rows = tree.readingList.filter((r) => (!opts.unreadOnly || !r.read) && terms.every((t) => `${r.title}\n${r.url}\n${r.preview ?? ""}`.toLowerCase().includes(t)));
  const page = paginate(rows, opts.limit, opts.offset);
  return {
    ...page,
    items: page.items.map((r) => {
      if (r.preview && r.preview.length > opts.maxPreviewChars) return { ...r, preview: r.preview.slice(0, opts.maxPreviewChars), previewTruncated: true };
      return r;
    }),
  };
}

// ---- history -----------------------------------------------------------------------------------------------------------

export interface HistoryVisit {
  visitedAt: string | null;
  title: string | null;
  url: string;
  domain: string | null;
  /** Total visits Safari recorded for this URL (all time), not only those in the filtered range. */
  totalVisitCount: number;
  loadSuccessful: boolean;
  /** Only with uniqueUrls: number of matching visits folded into this row. */
  matchingVisits?: number;
}

const REST = "substr(i.url, instr(i.url, '://') + 3)";
const AUTH = `substr(${REST}, 1, instr(${REST} || '/', '/') - 1)`;
const HOST = `lower(substr(${AUTH}, 1, instr(${AUTH} || ':', ':') - 1))`;
const HOST_NO_WWW = `CASE WHEN ${HOST} LIKE 'www.%' THEN substr(${HOST}, 5) ELSE ${HOST} END`;

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export function hostOf(url: string): string | null {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h || null;
  } catch {
    return null;
  }
}

function normDomain(d: string): string {
  const v = d.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
  if (!v) throw new InvalidInputError("domain must not be empty.");
  return v;
}

function whereFor(opts: { text?: string; since?: string; until?: string; domain?: string }): { where: string; params: (string | number)[] } {
  const conds: string[] = [];
  const params: (string | number)[] = [];
  const terms = (opts.text ?? "").split(/\s+/).filter(Boolean).slice(0, 10);
  for (const t of terms) {
    conds.push("(lower(coalesce(v.title, '')) LIKE ? ESCAPE '\\' OR lower(i.url) LIKE ? ESCAPE '\\')");
    const p = `%${likeEscape(t.toLowerCase())}%`;
    params.push(p, p);
  }
  if (opts.since) {
    conds.push("v.visit_time >= ?");
    params.push(isoToAppleSeconds(opts.since));
  }
  if (opts.until) {
    conds.push("v.visit_time < ?");
    params.push(isoToAppleSeconds(opts.until));
  }
  if (opts.domain) {
    const d = normDomain(opts.domain);
    conds.push(`(${HOST_NO_WWW} = ? OR ${HOST_NO_WWW} LIKE ? ESCAPE '\\')`);
    params.push(d, `%.${likeEscape(d)}`);
  }
  return { where: conds.length ? `WHERE ${conds.join(" AND ")}` : "", params };
}

export function searchHistory(
  dbPath: string,
  opts: { text?: string; since?: string; until?: string; domain?: string; uniqueUrls: boolean; limit: number; offset: number },
): Page<HistoryVisit> {
  const db = openDb(dbPath, "Safari history");
  try {
    const { where, params } = whereFor(opts);
    const from = `FROM history_visits v JOIN history_items i ON i.id = v.history_item ${where}`;
    const total = opts.uniqueUrls
      ? Number(query<{ n: number }>(db, `SELECT COUNT(*) AS n FROM (SELECT 1 ${from} GROUP BY i.id)`, params)[0]?.n ?? 0)
      : Number(query<{ n: number }>(db, `SELECT COUNT(*) AS n ${from}`, params)[0]?.n ?? 0);
    // With uniqueUrls, MAX(v.visit_time) makes SQLite take the other bare columns (title, load_successful) from that same latest row.
    const sql = opts.uniqueUrls
      ? `SELECT MAX(v.visit_time) AS visit_time, v.title AS title, v.load_successful AS ok, i.url AS url, i.visit_count AS visit_count, COUNT(*) AS matching ${from} GROUP BY i.id ORDER BY visit_time DESC, i.id DESC LIMIT ? OFFSET ?`
      : `SELECT v.visit_time AS visit_time, v.title AS title, v.load_successful AS ok, i.url AS url, i.visit_count AS visit_count, 1 AS matching ${from} ORDER BY v.visit_time DESC, v.id DESC LIMIT ? OFFSET ?`;
    const rows = query<{ visit_time: number; title: string | null; ok: number; url: string; visit_count: number; matching: number }>(db, sql, [...params, opts.limit, opts.offset]);
    const items = rows.map((r): HistoryVisit => ({
      visitedAt: appleSecondsToIso(r.visit_time),
      title: r.title || null,
      url: r.url,
      domain: hostOf(r.url),
      totalVisitCount: Number(r.visit_count),
      loadSuccessful: Boolean(r.ok),
      ...(opts.uniqueUrls ? { matchingVisits: Number(r.matching) } : {}),
    }));
    return { items, total, hasMore: opts.offset + items.length < total, offset: opts.offset };
  } finally {
    db.close();
  }
}

export interface TopSite {
  domain: string;
  visits: number;
  distinctPages: number;
  lastVisitedAt: string | null;
}

export function topSites(dbPath: string, opts: { since: string; until?: string; limit: number }): { items: TopSite[]; since: string; until: string | null } {
  const db = openDb(dbPath, "Safari history");
  try {
    const { where, params } = whereFor({ since: opts.since, until: opts.until });
    const rows = query<{ host: string; visits: number; pages: number; last: number }>(
      db,
      `SELECT ${HOST_NO_WWW} AS host, COUNT(*) AS visits, COUNT(DISTINCT i.id) AS pages, MAX(v.visit_time) AS last FROM history_visits v JOIN history_items i ON i.id = v.history_item ${where} GROUP BY host HAVING host <> '' ORDER BY visits DESC, last DESC LIMIT ?`,
      [...params, opts.limit],
    );
    return {
      items: rows.map((r) => ({ domain: r.host, visits: Number(r.visits), distinctPages: Number(r.pages), lastVisitedAt: appleSecondsToIso(r.last) })),
      since: opts.since,
      until: opts.until ?? null,
    };
  } finally {
    db.close();
  }
}

// ---- iCloud tabs (other devices) -------------------------------------------------------------------------------------------

export interface CloudDevice {
  id: string;
  name: string | null;
  type: string | null;
  ephemeral: boolean;
  lastModified: string | null;
  tabCount: number;
}
export interface CloudTab {
  deviceId: string;
  deviceName: string | null;
  title: string | null;
  url: string;
  pinned: boolean;
  readerMode: boolean;
  lastViewedAt: string | null;
}

export function listCloudTabs(dbPath: string, opts: { device?: string; includeTabs: boolean; limit: number; offset: number }): { devices: CloudDevice[]; tabs: CloudTab[]; totalTabs: number; hasMore: boolean; offset: number } {
  const db = openDb(dbPath, "Safari iCloud Tabs");
  try {
    const want = opts.device ? `%${likeEscape(opts.device.toLowerCase())}%` : "%";
    const devRows = query<{ id: string; name: string | null; type: string | null; eph: number; modified: number; n: number }>(
      db,
      `SELECT d.device_uuid AS id, d.device_name AS name, d.device_type_identifier AS type, d.is_ephemeral_device AS eph, d.last_modified AS modified,
              (SELECT COUNT(*) FROM cloud_tabs t WHERE t.device_uuid = d.device_uuid) AS n
         FROM cloud_tab_devices d WHERE lower(coalesce(d.device_name, '')) LIKE ? ESCAPE '\\' ORDER BY d.last_modified DESC, d.device_uuid`,
      [want],
    );
    const devices = devRows.map((d): CloudDevice => ({ id: d.id, name: d.name, type: d.type, ephemeral: Boolean(d.eph), lastModified: appleSecondsToIso(d.modified), tabCount: Number(d.n) }));
    const totalTabs = devices.reduce((s, d) => s + d.tabCount, 0);
    let tabs: CloudTab[] = [];
    if (opts.includeTabs) {
      // The tab `position` column is an opaque ordering blob; order by recency instead.
      const rows = query<{ dev: string; dname: string | null; title: string | null; url: string; pinned: number; reader: number; viewed: number | null }>(
        db,
        `SELECT t.device_uuid AS dev, d.device_name AS dname, t.title AS title, t.url AS url, t.is_pinned AS pinned, t.is_showing_reader AS reader, t.last_viewed_time AS viewed
           FROM cloud_tabs t JOIN cloud_tab_devices d ON d.device_uuid = t.device_uuid
          WHERE lower(coalesce(d.device_name, '')) LIKE ? ESCAPE '\\'
          ORDER BY d.last_modified DESC, d.device_uuid, t.last_viewed_time DESC, t.tab_uuid LIMIT ? OFFSET ?`,
        [want, opts.limit, opts.offset],
      );
      tabs = rows.map((r): CloudTab => ({
        deviceId: r.dev,
        deviceName: r.dname,
        title: r.title || null,
        url: r.url,
        pinned: Boolean(r.pinned),
        readerMode: Boolean(r.reader),
        lastViewedAt: r.viewed ? appleSecondsToIso(r.viewed) : null,
      }));
    }
    return { devices, tabs, totalTabs, hasMore: opts.includeTabs && opts.offset + tabs.length < totalTabs, offset: opts.offset };
  } finally {
    db.close();
  }
}

// ---- tab groups (SafariTabs.db) ----------------------------------------------------------------------------------------------

export interface TabGroup {
  id: number;
  title: string | null;
  /** Raw SafariTabs.db subtype (1 = named tab group as observed; other values are not documented by Apple). */
  subtype: number;
  parentTitle: string | null;
  tabCount: number;
  tabs: { title: string | null; url: string }[];
}

/**
 * Tab groups come from SafariTabs.db (table `bookmarks`: type 1 = folder, type 0 = tab). The layout is undocumented
 * and was inferred from a real database; the live window/session state (`windows`, `session_state`) is an opaque
 * archive and is NOT read. A folder is reported when it directly holds at least one tab with a URL.
 */
export function listTabGroups(dbPath: string, opts: { includeTabs: boolean; maxTabsPerGroup: number; limit: number; offset: number }): Page<TabGroup> {
  const db = openDb(dbPath, "Safari tab groups (SafariTabs.db)");
  try {
    const cols = query<{ name: string }>(db, "PRAGMA table_info(bookmarks)").map((c) => c.name);
    for (const need of ["id", "parent", "type", "title", "url", "deleted", "hidden", "subtype", "order_index"]) {
      if (!cols.includes(need)) throw new InvalidInputError(`SafariTabs.db has an unexpected schema (missing bookmarks.${need}); this macOS version is not supported.`);
    }
    const folders = query<{ id: number; title: string | null; subtype: number; ptitle: string | null; n: number }>(
      db,
      `SELECT f.id AS id, f.title AS title, f.subtype AS subtype, p.title AS ptitle,
              (SELECT COUNT(*) FROM bookmarks t WHERE t.parent = f.id AND t.type = 0 AND t.deleted = 0 AND coalesce(t.url, '') <> '') AS n
         FROM bookmarks f LEFT JOIN bookmarks p ON p.id = f.parent
        WHERE f.type = 1 AND f.deleted = 0 AND f.id <> 0 AND f.hidden = 0
          AND (SELECT COUNT(*) FROM bookmarks t WHERE t.parent = f.id AND t.type = 0 AND t.deleted = 0 AND coalesce(t.url, '') <> '') > 0
        ORDER BY f.order_index, f.id LIMIT ? OFFSET ?`,
      [opts.limit, opts.offset],
    );
    const total = Number(
      query<{ n: number }>(
        db,
        `SELECT COUNT(*) AS n FROM bookmarks f WHERE f.type = 1 AND f.deleted = 0 AND f.id <> 0 AND f.hidden = 0
            AND EXISTS (SELECT 1 FROM bookmarks t WHERE t.parent = f.id AND t.type = 0 AND t.deleted = 0 AND coalesce(t.url, '') <> '')`,
      )[0]?.n ?? 0,
    );
    const items = folders.map((f): TabGroup => {
      const tabs = opts.includeTabs
        ? query<{ title: string | null; url: string }>(db, "SELECT title, url FROM bookmarks WHERE parent = ? AND type = 0 AND deleted = 0 AND coalesce(url, '') <> '' ORDER BY order_index, id LIMIT ?", [f.id, opts.maxTabsPerGroup]).map((t) => ({ title: t.title || null, url: t.url }))
        : [];
      return { id: Number(f.id), title: f.title || null, subtype: Number(f.subtype), parentTitle: f.ptitle || null, tabCount: Number(f.n), tabs };
    });
    return { items, total, hasMore: opts.offset + items.length < total, offset: opts.offset };
  } finally {
    db.close();
  }
}
