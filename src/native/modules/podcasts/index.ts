// Podcasts module: read-only access to subscriptions, episodes, Up Next and saved episodes by reading the
// Apple Podcasts SQLite store. Nothing is played, launched or written; adding a subscription is not supported
// (Podcasts exposes no reliable non-UI way to do it, and the store must never be written).
import { existsSync } from "node:fs";
import { z } from "zod";
import { PermissionNeededError } from "../../lib/errors.js";
import { ok } from "../../lib/result.js";
import { openReadOnly } from "../../lib/sqlite.js";
import { statusTool } from "../status-tool.js";
import { defineTool, type AppModule, type ModuleStatus, type ToolContext } from "../types.js";
import { PODCASTS_FDA_FIX, PodcastsLibrary, resolveDbPath, type Episode, type Show } from "./library.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const limitField = z.number().int().min(1).max(200).default(25).describe("Maximum results (1-200, default 25).");
const offsetField = z.number().int().min(0).max(100000).default(0).describe("Number of results to skip, for paging.");
const maxCharsField = z.number().int().min(100).max(20000).default(2000).describe("Maximum description characters (100-20000, default 2000).");

/** Open the store for one call, run fn, always close. */
function withLibrary<T>(ctx: ToolContext, fn: (lib: PodcastsLibrary) => T): T {
  const lib = PodcastsLibrary.open(resolveDbPath(ctx.appConfig));
  try {
    return fn(lib);
  } finally {
    lib.close();
  }
}

const fmtDur = (s: number | null) => (s === null ? "?" : `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`);
const epLine = (e: Episode) =>
  `${e.id} | ${e.published?.slice(0, 10) ?? "?"} | ${e.showTitle ?? "?"} | ${e.title ?? "(untitled)"} | ${fmtDur(e.durationSeconds)} | ${e.played ? "played" : e.inProgress ? `in progress ${Math.round((e.progress ?? 0) * 100)}%` : "unplayed"}${e.downloaded ? " | downloaded" : ""}${e.saved ? " | saved" : ""}`;
const showLine = (s: Show) => `${s.id} | ${s.title ?? "(untitled)"} | ${s.author ?? "?"} | ${s.subscribed ? "followed" : "not followed"} | ${s.episodeCount} episodes, ${s.unplayedCount} unplayed, ${s.downloadedCount} downloaded`;

const tools = [
  defineTool({
    name: "podcasts_list_shows",
    title: "List podcast shows",
    description:
      "List the podcasts the user follows in Apple Podcasts with id, title, author, feed URL, episode count, unplayed count, downloaded count and latest publication date. Use a show id with podcasts_list_episodes. " +
      "Unfollowed shows that remain in the library are included only with includeUnfollowed=true. Read-only; does not open the Podcasts app.",
    inputSchema: {
      includeUnfollowed: z.boolean().default(false).describe("Also list shows that are in the library but not followed."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "List podcast shows", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = withLibrary(ctx, (lib) => lib.listShows(args));
      return ok({ ...r, count: r.shows.length }, `${r.shows.length} show(s)${r.hasMore ? " (more available: use offset)" : ""}\n${r.shows.map(showLine).join("\n")}`);
    },
  }),
  defineTool({
    name: "podcasts_list_episodes",
    title: "List podcast episodes",
    description:
      "List episodes with title, show, publication date (ISO 8601 UTC), duration, played state, playback progress (0-1), downloaded (audio file on this Mac) and saved flags. " +
      "Filter by show (id from podcasts_list_shows), unplayedOnly, downloadedOnly or savedOnly (episodes saved to the library). Without showId, only followed shows are covered. " +
      "Newest first by default; page with offset (hasMore says if more exist). Read-only.",
    inputSchema: {
      showId: z.string().min(1).max(200).optional().describe("Show id from podcasts_list_shows."),
      unplayedOnly: z.boolean().default(false).describe("Only episodes not yet played."),
      downloadedOnly: z.boolean().default(false).describe("Only episodes downloaded on this Mac."),
      savedOnly: z.boolean().default(false).describe("Only episodes saved to the library."),
      sort: z.enum(["date_desc", "date_asc"]).default("date_desc").describe("Sort by publication date."),
      includeDescription: z.boolean().default(false).describe("Include the (truncated) description of each episode."),
      maxChars: maxCharsField,
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "List podcast episodes", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = withLibrary(ctx, (lib) => lib.listEpisodes(args, args.includeDescription, args.maxChars));
      return ok({ ...r, count: r.episodes.length }, `${r.episodes.length} episode(s)${r.hasMore ? " (more available: use offset)" : ""}\n${r.episodes.map(epLine).join("\n")}`);
    },
  }),
  defineTool({
    name: "podcasts_search",
    title: "Search podcasts",
    description:
      "Search the Apple Podcasts library by text: shows (title, author) and episodes (title, description). Case-insensitive substring match; searches followed shows unless includeUnfollowed=true. Read-only, local only (no Apple Podcasts catalog search).",
    inputSchema: {
      text: z.string().min(1).max(200).describe("Text to find."),
      scope: z.enum(["all", "shows", "episodes"]).default("all").describe("What to search."),
      includeUnfollowed: z.boolean().default(false).describe("Also search shows that are not followed."),
      limit: limitField,
      offset: offsetField,
    },
    annotations: { title: "Search podcasts", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = withLibrary(ctx, (lib) => {
        const shows = args.scope === "episodes" ? [] : lib.listShows({ includeUnfollowed: args.includeUnfollowed, text: args.text, limit: args.limit, offset: args.offset }).shows;
        const eps = args.scope === "shows" ? { episodes: [] as Episode[], hasMore: false } : lib.listEpisodes({ text: args.text, includeUnfollowed: args.includeUnfollowed, limit: args.limit, offset: args.offset }, false, 0);
        return { shows, episodes: eps.episodes, hasMore: eps.hasMore };
      });
      return ok({ ...r }, `${r.shows.length} show(s), ${r.episodes.length} episode(s)${r.hasMore ? " (more episodes: use offset)" : ""}\n${r.shows.map(showLine).join("\n")}\n${r.episodes.map(epLine).join("\n")}`);
    },
  }),
  defineTool({
    name: "podcasts_get_queue",
    title: "Get Up Next queue",
    description:
      "Return the Apple Podcasts \"Up Next\" queue: episodes the user queued, with show, date, duration, played state and progress. Order follows Podcasts' Up Next score and may not match the on-screen order exactly. Read-only; never starts playback.",
    inputSchema: { limit: limitField, offset: offsetField },
    annotations: { title: "Get Up Next queue", ...READ },
    write: false,
    async handler(args, ctx) {
      const r = withLibrary(ctx, (lib) => lib.getQueue(args.limit, args.offset));
      return ok({ ...r, count: r.episodes.length }, `${r.episodes.length} queued episode(s)${r.hasMore ? " (more available: use offset)" : ""}\n${r.episodes.map(epLine).join("\n")}`);
    },
  }),
  defineTool({
    name: "podcasts_get_episode",
    title: "Get podcast episode",
    description: "Get one episode by id (from the other podcasts_* tools) with description (truncated to maxChars), duration, progress, played, downloaded and saved state, episode/season number and web page. Read-only.",
    inputSchema: { id: z.string().min(1).max(200).describe("Episode id."), maxChars: maxCharsField },
    annotations: { title: "Get podcast episode", ...READ },
    write: false,
    async handler(args, ctx) {
      const e = withLibrary(ctx, (lib) => lib.getEpisode(args.id, args.maxChars));
      return ok({ episode: e }, `${epLine(e)}${e.descriptionTruncated ? "\n[description truncated]" : ""}\n${e.description ?? ""}`);
    },
  }),
];

export const module: AppModule = {
  id: "podcasts",
  title: "Podcasts",
  tools,
  async status(config): Promise<ModuleStatus> {
    const path = resolveDbPath((config.apps.podcasts ?? {}) as Record<string, unknown>);
    if (!existsSync(path)) {
      return { app: "podcasts", available: false, permission: "unknown", detail: "Podcasts database not found (Podcasts never opened, or not Full Disk Access).", fix: PODCASTS_FDA_FIX };
    }
    try {
      openReadOnly(path, "Podcasts").close();
      return { app: "podcasts", available: true, permission: "granted", detail: "Podcasts database readable (read-only). Playback, subscribing and queue editing are not supported." };
    } catch (err) {
      if (err instanceof PermissionNeededError) return { app: "podcasts", available: false, permission: "denied", detail: err.message, fix: err.instruction };
      return { app: "podcasts", available: false, permission: "unknown", detail: err instanceof Error ? err.message : String(err) };
    }
  },
};
module.tools.push(statusTool("podcasts", () => module));
