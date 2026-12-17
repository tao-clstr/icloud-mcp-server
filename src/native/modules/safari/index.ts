// Safari module: READ-ONLY access to bookmarks, Reading List, history, iCloud Tabs and tab groups.
//
// Why read-only: Bookmarks.plist, History.db and the tab databases are rewritten continuously by Safari and
// synchronised by iCloud (CloudKit). Editing them from outside while Safari runs is lost at best and corrupts
// sync at worst, and there is no supported scripting interface for history or the Reading List. So there are
// deliberately NO write tools. Cookies, saved passwords and autofill data are never read.
// Needs Full Disk Access (~/Library/Safari and the Safari container are TCC-protected); never launches Safari.
import { z } from "zod";
import type { AppConfig } from "../../config.js";
import { ok } from "../../lib/result.js";
import { statusTool } from "../status-tool.js";
import { defineTool, type AppModule, type ModuleStatus, type ToolContext } from "../types.js";
import {
  listBookmarks,
  listCloudTabs,
  listReadingList,
  listTabGroups,
  loadBookmarks,
  probe,
  resolvePaths,
  searchBookmarks,
  searchHistory,
  topSites,
  type SafariPaths,
} from "./store.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const FDA_FIX = "Grant Full Disk Access to the terminal or app running this server: System Settings > Privacy & Security > Full Disk Access.";

const pathsOf = (ctx: ToolContext): SafariPaths => resolvePaths(ctx.appConfig);

const limitField = (max: number, def: number) => z.number().int().min(1).max(max).default(def).describe(`Maximum number of results (1-${max}, default ${def}).`);
const offsetField = z.number().int().min(0).max(1_000_000).default(0).describe("Number of results to skip, for pagination (default 0).");
const isoField = (what: string) => z.string().min(4).max(40).optional().describe(`${what} as an ISO 8601 date or date-time (e.g. 2026-12-01 or 2026-12-01T09:00:00Z; without a zone it is read as UTC).`);

export const module: AppModule = {
  id: "safari",
  title: "Safari",
  tools: [],
  async status(config: AppConfig): Promise<ModuleStatus> {
    const p = resolvePaths(config.apps.safari as unknown as Record<string, unknown>);
    const states = { bookmarks: probe(p.bookmarks), history: probe(p.history), icloudTabs: probe(p.cloudTabs), tabGroups: probe(p.tabs) };
    const vals = Object.values(states);
    const denied = vals.includes("denied");
    const okCount = vals.filter((v) => v === "ok").length;
    const detail = `Read-only. bookmarks/Reading List: ${states.bookmarks}, history: ${states.history}, iCloud tabs: ${states.icloudTabs}, tab groups: ${states.tabGroups}.`;
    if (denied) return { app: "safari", available: false, permission: "denied", detail, fix: FDA_FIX };
    if (okCount === 0) return { app: "safari", available: false, permission: "unknown", detail: `${detail} No Safari data files found.` };
    return { app: "safari", available: true, permission: "granted", detail };
  },
};

module.tools.push(
  statusTool("safari", () => module),

  defineTool({
    name: "safari_list_bookmarks",
    title: "List Safari bookmarks",
    description:
      "List Safari bookmarks and folders from Bookmarks.plist, read-only (cannot add, edit or delete bookmarks). Without `folder`, returns the top-level folders (Favorites = the favorites bar, Bookmarks Menu). With `folder` (full path such as \"Favorites / News\", a folder name if unique, or a folder uuid) returns its direct children; set `recursive` to flatten the whole subtree (each item carries its parent folder path). The Reading List is separate: use safari_list_reading_list. Paginated with limit (max 200) and offset.",
    inputSchema: {
      folder: z.string().min(1).max(500).optional().describe('Folder path ("Favorites / News"), unique folder name, or folder uuid. Omit for the top-level folders.'),
      recursive: z.boolean().default(false).describe("Flatten all descendants of the folder (or of every top-level folder) instead of only the direct children."),
      limit: limitField(200, 50),
      offset: offsetField,
    },
    annotations: { title: "List Safari bookmarks", ...READ },
    write: false,
    async handler(args, ctx) {
      const tree = loadBookmarks(pathsOf(ctx).bookmarks);
      const page = listBookmarks(tree, args);
      const text = page.items.length === 0 ? "No bookmarks." : page.items.map((i) => (i.type === "folder" ? `- [folder] ${i.title} (${i.childCount} items)` : `- ${i.title} <${i.url}>${i.folder ? ` [${i.folder}]` : ""}`)).join("\n");
      return ok({ ...page }, `${text}\n(${page.items.length} of ${page.total}${page.hasMore ? `, more from offset ${page.offset + page.items.length}` : ""})`);
    },
  }),

  defineTool({
    name: "safari_search_bookmarks",
    title: "Search Safari bookmarks",
    description:
      "Search Safari bookmarks (title, URL, folder path; case-insensitive, every word must match). Optionally include the Reading List. Read-only. Paginated with limit (max 200) and offset.",
    inputSchema: {
      query: z.string().min(1).max(300).describe("Words to look for in the title, URL or folder name."),
      includeReadingList: z.boolean().default(false).describe("Also search the Reading List (results have source=readingList)."),
      limit: limitField(200, 50),
      offset: offsetField,
    },
    annotations: { title: "Search Safari bookmarks", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = searchBookmarks(loadBookmarks(pathsOf(ctx).bookmarks), args);
      const text = page.items.length === 0 ? "No match." : page.items.map((i) => `- ${i.title} <${i.url}> [${i.folder}]`).join("\n");
      return ok({ ...page }, `${text}\n(${page.items.length} of ${page.total}${page.hasMore ? `, more from offset ${page.offset + page.items.length}` : ""})`);
    },
  }),

  defineTool({
    name: "safari_list_reading_list",
    title: "List Safari Reading List",
    description:
      "List the Safari Reading List, newest first: title, URL, preview text (truncated to maxPreviewChars), date added, date last viewed and read/unread. Read-only (cannot add or remove items). Filter with unreadOnly and/or `query`. Paginated with limit (max 200) and offset.",
    inputSchema: {
      unreadOnly: z.boolean().default(false).describe("Only items never opened (no last-viewed date)."),
      query: z.string().min(1).max(300).optional().describe("Words that must appear in the title, URL or preview."),
      maxPreviewChars: z.number().int().min(0).max(2000).default(300).describe("Truncate each preview to this many characters (default 300); truncated previews are flagged."),
      limit: limitField(200, 50),
      offset: offsetField,
    },
    annotations: { title: "List Safari Reading List", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = listReadingList(loadBookmarks(pathsOf(ctx).bookmarks), args);
      const text = page.items.length === 0 ? "Reading List is empty (or nothing matches)." : page.items.map((i) => `- ${i.read ? "[read]" : "[unread]"} ${i.title} <${i.url}> added ${i.dateAdded ?? "?"}`).join("\n");
      return ok({ ...page }, `${text}\n(${page.items.length} of ${page.total}${page.hasMore ? `, more from offset ${page.offset + page.items.length}` : ""})`);
    },
  }),

  defineTool({
    name: "safari_search_history",
    title: "Search Safari history",
    description:
      "Search or list recent Safari browsing history (newest visit first). All filters are optional: `query` (words in the page title or URL), `since`/`until` (ISO dates; until is exclusive), `domain` (host and its subdomains, e.g. example.com). With no filter it returns the most recent visits. `uniqueUrls` folds repeated visits into one row per URL (latest visit, with matchingVisits). Read-only; private-browsing visits are never recorded by Safari, and cookies/passwords are never read. Bounded: limit max 200, paginate with offset; `total` is exact.",
    inputSchema: {
      query: z.string().min(1).max(300).optional().describe("Words that must appear in the page title or URL (case-insensitive, up to 10 words)."),
      since: isoField("Earliest visit time"),
      until: isoField("Latest visit time (exclusive)"),
      domain: z.string().min(1).max(253).optional().describe("Only this host and its subdomains (www. is ignored), e.g. github.com."),
      uniqueUrls: z.boolean().default(false).describe("One row per URL (its most recent matching visit) instead of one row per visit."),
      limit: limitField(200, 50),
      offset: offsetField,
    },
    annotations: { title: "Search Safari history", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = searchHistory(pathsOf(ctx).history, { text: args.query, since: args.since, until: args.until, domain: args.domain, uniqueUrls: args.uniqueUrls, limit: args.limit, offset: args.offset });
      const text = page.items.length === 0 ? "No history match." : page.items.map((i) => `- ${i.visitedAt ?? "?"} ${i.title ?? "(no title)"} <${i.url}>`).join("\n");
      return ok({ ...page }, `${text}\n(${page.items.length} of ${page.total}${page.hasMore ? `, more from offset ${page.offset + page.items.length}` : ""})`);
    },
  }),

  defineTool({
    name: "safari_top_sites",
    title: "Safari most visited domains",
    description:
      "Most visited domains in Safari history over a period (www. folded into the bare domain): visit count, distinct pages and last visit per domain. Period = the last `days` (default 30) unless `since` is given; `until` optionally ends it. Read-only. Limit max 100.",
    inputSchema: {
      days: z.number().int().min(1).max(3650).default(30).describe("Look back this many days from now (default 30). Ignored when `since` is given."),
      since: isoField("Start of the period"),
      until: isoField("End of the period (exclusive)"),
      limit: limitField(100, 20),
    },
    annotations: { title: "Safari most visited domains", ...READ },
    write: false,
    async handler(args, ctx) {
      const since = args.since ?? new Date(Date.now() - args.days * 86_400_000).toISOString();
      const res = topSites(pathsOf(ctx).history, { since, until: args.until, limit: args.limit });
      const text = res.items.length === 0 ? "No visits in that period." : res.items.map((s, n) => `${n + 1}. ${s.domain}: ${s.visits} visits, ${s.distinctPages} pages, last ${s.lastVisitedAt ?? "?"}`).join("\n");
      return ok({ ...res }, text);
    },
  }),

  defineTool({
    name: "safari_list_icloud_tabs",
    title: "List Safari iCloud Tabs",
    description:
      "List the tabs open in Safari on the user's OTHER devices (iCloud Tabs), as last synced to this Mac: devices (name, type, last update, tab count) and their tabs (title, URL, pinned, reader mode, last viewed). Read-only: it cannot open, close or send tabs. Data is only as fresh as the last iCloud sync. Filter by `device` (name substring); set includeTabs=false for the device list only. Paginated over tabs with limit (max 200) and offset.",
    inputSchema: {
      device: z.string().min(1).max(200).optional().describe("Only devices whose name contains this text (case-insensitive)."),
      includeTabs: z.boolean().default(true).describe("Include the tabs (default); false returns only the devices with their tab counts."),
      limit: limitField(200, 50),
      offset: offsetField,
    },
    annotations: { title: "List Safari iCloud Tabs", ...READ },
    write: false,
    async handler(args, ctx) {
      const res = listCloudTabs(pathsOf(ctx).cloudTabs, args);
      const text = [
        ...res.devices.map((d) => `- device ${d.name ?? "(unnamed)"} [${d.type ?? "?"}] ${d.tabCount} tabs, updated ${d.lastModified ?? "?"}`),
        ...res.tabs.map((t) => `  - ${t.deviceName ?? "?"}: ${t.title ?? "(no title)"} <${t.url}>`),
      ].join("\n");
      return ok({ ...res }, text || "No iCloud Tabs devices.");
    },
  }),

  defineTool({
    name: "safari_list_tab_groups",
    title: "List Safari tab groups",
    description:
      "List Safari tab groups and the tabs they hold, from SafariTabs.db (read-only). EXPERIMENTAL: the database layout is undocumented and was inferred from macOS 26, so only folders that directly contain tabs with a URL are reported; the live state of currently open windows is an opaque archive and is not read. Paginated over groups with limit (max 100) and offset; tabs per group are capped by maxTabsPerGroup.",
    inputSchema: {
      includeTabs: z.boolean().default(true).describe("Include each group's tabs (default); false returns only group names and tab counts."),
      maxTabsPerGroup: z.number().int().min(1).max(200).default(50).describe("Maximum tabs listed per group (default 50)."),
      limit: limitField(100, 30),
      offset: offsetField,
    },
    annotations: { title: "List Safari tab groups", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = listTabGroups(pathsOf(ctx).tabs, args);
      const text = page.items.length === 0 ? "No tab groups with tabs." : page.items.map((g) => `- ${g.title ?? "(unnamed)"} (${g.tabCount} tabs)${g.tabs.map((t) => `\n  - ${t.title ?? "(no title)"} <${t.url}>`).join("")}`).join("\n");
      return ok({ ...page }, text);
    },
  }),
);

