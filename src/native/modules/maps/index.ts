// Maps module: READ-ONLY access to favorites, guides (collections) and recents from the Apple Maps sync store
// (SQLite under ~/Library/Containers/com.apple.Maps). No write path exists: Maps has no AppleScript dictionary and
// the store is a CloudKit mirror that must not be modified behind its back. See db.ts for the schema notes.
import { z } from "zod";
import type { AppConfig } from "../../config.js";
import { PermissionNeededError } from "../../lib/errors.js";
import { ok } from "../../lib/result.js";
import { statusTool } from "../status-tool.js";
import { defineTool, type AppModule, type ModuleStatus, type ToolContext } from "../types.js";
import { MapsStore, MapsUnsupportedError, resolveDbPath, type GuidePlace } from "./db.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const FDA_FIX = "Grant Full Disk Access to the terminal or app running this server: System Settings > Privacy & Security > Full Disk Access.";
const SYNC_NOTE = "Reads the local Maps store, which mirrors iCloud and can lag behind changes made on another device.";

const limitField = z.number().int().min(1).max(100).default(20).describe("Maximum number of results (1-100, default 20).");
const offsetField = z.number().int().min(0).max(100000).default(0).describe("Number of results to skip, for pagination (default 0).");

/** Open the store for one call; convert an unreadable store into a clear tool error. */
function withStore<T>(ctx: ToolContext, fn: (store: MapsStore) => T): T {
  const store = MapsStore.open(resolveDbPath(ctx.appConfig));
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function where(lat: number | null, lon: number | null): string {
  return lat === null || lon === null ? "no coordinates" : `${lat.toFixed(5)},${lon.toFixed(5)}`;
}

function placeLine(p: GuidePlace): string {
  return `- ${p.customName ?? p.name ?? "(unnamed)"}${p.address ? ` | ${p.address}` : ""} | ${where(p.latitude, p.longitude)}${p.note ? ` | note: ${p.note}` : ""}`;
}

export const module: AppModule = {
  id: "maps",
  title: "Maps",
  tools: [],
  async status(config: AppConfig): Promise<ModuleStatus> {
    const path = resolveDbPath(config.apps.maps as unknown as Record<string, unknown>);
    try {
      const store = MapsStore.open(path);
      try {
        const c = store.counts();
        return { app: "maps", available: true, permission: "granted", detail: `Maps sync store readable (read-only): ${c.favorites} favorites, ${c.guides} guides, ${c.recents} recents.` };
      } finally {
        store.close();
      }
    } catch (err) {
      if (err instanceof PermissionNeededError) return { app: "maps", available: false, permission: "denied", detail: err.message, fix: FDA_FIX };
      if (err instanceof MapsUnsupportedError) return { app: "maps", available: false, permission: "unknown", detail: err.message };
      return { app: "maps", available: false, permission: "unknown", detail: `Maps data is not readable on this macOS version: ${(err as Error).message}` };
    }
  },
};

module.tools.push(
  statusTool("maps", () => module),

  defineTool({
    name: "maps_list_favorites",
    title: "List Maps favorites",
    description:
      "List the favorite places saved in Apple Maps: name (and custom name if renamed), address, category, latitude/longitude (null when unset), raw type code, and creation/modification dates (ISO 8601 UTC). Hidden entries are excluded unless includeHidden is true. Paginated (limit default 20, max 100, offset); `total` is exact. " + SYNC_NOTE,
    inputSchema: {
      includeHidden: z.boolean().default(false).describe("Also return hidden shortcuts (default false)."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "List Maps favorites", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = withStore(ctx, (s) => s.listFavorites(args));
      return ok(
        { ...page },
        `${page.items.length} of ${page.total} favorites (offset ${page.offset})${page.hasMore ? ", more available" : ""}\n` +
          page.items.map((f) => `- ${f.customName ?? f.name ?? "(unnamed)"}${f.address ? ` | ${f.address}` : ""} | ${where(f.latitude, f.longitude)} | saved ${f.createdAt ?? "?"}`).join("\n"),
      );
    },
  }),

  defineTool({
    name: "maps_list_guides",
    title: "List Maps guides",
    description:
      "List the guides (user collections of places) in Apple Maps: id, title, description, number of places, creation/modification dates (ISO 8601 UTC). Use maps_get_guide with the id to read the places. Paginated (limit default 20, max 100, offset). " + SYNC_NOTE,
    inputSchema: { limit: limitField, offset: offsetField },
    annotations: { title: "List Maps guides", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = withStore(ctx, (s) => s.listGuides(args));
      return ok(
        { ...page },
        `${page.items.length} of ${page.total} guides (offset ${page.offset})${page.hasMore ? ", more available" : ""}\n` +
          page.items.map((g) => `- ${g.title ?? "(untitled)"} (${g.placesCount} places) id=${g.id}`).join("\n"),
      );
    },
  }),

  defineTool({
    name: "maps_get_guide",
    title: "Get a Maps guide",
    description:
      "Read one Apple Maps guide and its places (name, address, category, coordinates, personal note, position). Pass the guide id from maps_list_guides, or its exact title (case and accent insensitive; an ambiguous title is refused). Places are paginated (limit default 20, max 100, offset). " + SYNC_NOTE,
    inputSchema: {
      id: z.string().min(1).max(500).describe("Guide id (UUID) from maps_list_guides, or the exact guide title."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "Get a Maps guide", ...READ },
    write: false,
    async handler(args, ctx) {
      const { guide, places } = withStore(ctx, (s) => s.getGuide(args.id, { limit: args.limit, offset: args.offset }));
      return ok(
        { guide, places },
        `${guide.title ?? "(untitled)"} id=${guide.id}${guide.description ? `\n${guide.description}` : ""}\n${places.items.length} of ${places.total} places (offset ${places.offset})${places.hasMore ? ", more available" : ""}\n` +
          places.items.map(placeLine).join("\n"),
      );
    },
  }),

  defineTool({
    name: "maps_list_recents",
    title: "List Maps recents",
    description:
      "List recent Maps activity, newest first: searches (query text), places and directions, with kind, query, name or location label when stored in plain columns, coordinates, and dates (ISO 8601 UTC). Full details of recent places live in a binary blob that is not decoded: such entries have detailsOpaque=true and no name. Optional kind filter (as returned in `kind`, for example search, place, directions). Paginated (limit default 20, max 100, offset). " + SYNC_NOTE,
    inputSchema: {
      kind: z.string().min(1).max(60).optional().describe("Only this kind of recent item, as shown in the `kind` field (for example search)."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "List Maps recents", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = withStore(ctx, (s) => s.listRecents(args));
      return ok(
        { ...page },
        `${page.items.length} of ${page.total} recents (offset ${page.offset})${page.hasMore ? ", more available" : ""}\n` +
          page.items.map((r) => `- [${r.kind}] ${r.query ?? r.name ?? (r.detailsOpaque ? "(details not decoded)" : "(unnamed)")} | ${r.modifiedAt ?? r.createdAt ?? "?"}`).join("\n"),
      );
    },
  }),

  defineTool({
    name: "maps_search_places",
    title: "Search Maps places",
    description:
      "Search the user's own Maps data (not the public map): favorites, places inside guides and recent searches. All words of the query must appear (case and accent insensitive) in the name, address, category or note. Returns source (favorite, guide or recent), name, address, coordinates and date, paginated (limit default 20, max 100, offset). Scans at most 5000 entries per source (`scanCapped` tells when hit). " + SYNC_NOTE,
    inputSchema: {
      query: z.string().min(1).max(300).describe("Words to look for; every word must match."),
      sources: z.array(z.enum(["favorite", "guide", "recent"])).min(1).max(3).default(["favorite", "guide", "recent"]).describe("Which parts of Maps to search (default all three)."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "Search Maps places", ...READ },
    write: false,
    async handler(args, ctx) {
      const page = withStore(ctx, (s) => s.searchPlaces(args));
      return ok(
        { ...page },
        `${page.items.length} of ${page.total} matches (offset ${page.offset})${page.hasMore ? ", more available" : ""}${page.scanCapped ? ", scan capped" : ""}\n` +
          page.items.map((h) => `- [${h.source}${h.guideTitle ? `:${h.guideTitle}` : ""}] ${h.name ?? "(unnamed)"}${h.address ? ` | ${h.address}` : ""} | ${where(h.latitude, h.longitude)}`).join("\n"),
      );
    },
  }),
);
