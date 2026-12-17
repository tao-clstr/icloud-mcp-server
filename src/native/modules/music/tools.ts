import { z } from "zod";
import { ok } from "../../lib/result.js";
import { InvalidInputError } from "../../lib/errors.js";
import { defineTool, type ToolDef } from "../types.js";
import { isDryRun, type MusicBackend, type NowPlaying, type TrackInfo } from "./backend.js";

const LAUNCH = "This may launch the Music app in the background. Only the local library is covered: the online Apple Music catalog is out of scope (it needs a paid developer token). Items are identified by persistent ID (hex string), never by title.";
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const limit = z.number().int().min(1).max(200).default(25).describe("Maximum rows to return (1-200, default 25).");
const offset = z.number().int().min(0).max(100000).default(0).describe("Rows to skip, for paging.");
const persistentId = (what: string) => z.string().regex(/^[0-9A-Fa-f]{8,32}$/, "persistent ID must be a hex string").describe(`Persistent ID of ${what} (hex string, from music_search_library / music_list_playlists / music_playlist_tracks).`);

function fmtTrack(t: TrackInfo): string {
  return `${t.title} - ${t.artist} (${t.album}) [${t.id}]`;
}
function fmtNow(n: NowPlaying): string {
  if (n.state === "not_running") return "Music is not running.";
  return `${n.state}${n.track ? `: ${fmtTrack(n.track)}` : ", no current track"}${n.volume !== null ? `; volume ${n.volume}` : ""}`;
}

export function buildTools(getBackend: (appConfig: Record<string, unknown>) => MusicBackend): ToolDef[] {
  const tools: ToolDef[] = [];

  tools.push(defineTool({
    name: "music_now_playing", title: "Now playing",
    description: `Return the player state (playing/paused/stopped/not_running), current track (id, title, artist, album, genre, year, duration in seconds), position in seconds, volume 0-100, shuffle and repeat. If Music is not running it reports not_running without launching it. ${LAUNCH}`,
    inputSchema: {}, annotations: { title: "Now playing", ...READ }, write: false,
    async handler(_a, ctx) {
      const r = await getBackend(ctx.appConfig).nowPlaying();
      return isDryRun(r) ? ok({ ...r }) : ok({ ...r }, fmtNow(r));
    },
  }));

  tools.push(defineTool({
    name: "music_playback", title: "Control playback",
    description: `Control the player. action: play (resume; idempotent), pause (idempotent), next, previous (not idempotent), set_volume (needs volume 0-100; idempotent), shuffle (needs enabled; idempotent), repeat (needs mode off|one|all; idempotent). Returns the resulting state. ${LAUNCH} It can make sound.`,
    inputSchema: {
      action: z.enum(["play", "pause", "next", "previous", "set_volume", "shuffle", "repeat"]).describe("What to do."),
      volume: z.number().int().min(0).max(100).optional().describe("Volume 0-100, for set_volume."),
      enabled: z.boolean().optional().describe("Shuffle on/off, for shuffle."),
      mode: z.enum(["off", "one", "all"]).optional().describe("Repeat mode, for repeat."),
    },
    annotations: { title: "Control playback", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, write: true,
    async handler(a, ctx) {
      if (a.action === "set_volume" && a.volume === undefined) throw new InvalidInputError("volume is required for set_volume");
      if (a.action === "shuffle" && a.enabled === undefined) throw new InvalidInputError("enabled is required for shuffle");
      if (a.action === "repeat" && a.mode === undefined) throw new InvalidInputError("mode is required for repeat");
      const r = await getBackend(ctx.appConfig).playback({ action: a.action, volume: a.volume, enabled: a.enabled, mode: a.mode });
      return isDryRun(r) ? ok({ ...r }) : ok({ ...r }, fmtNow(r));
    },
  }));

  tools.push(defineTool({
    name: "music_search_library", title: "Search library",
    description: `Search the local Music library by substring (case-insensitive) in title, artist, album, or any of them. Returns tracks with persistent id, plus total, offset and truncated (true when more matches exist than were returned: page with offset). ${LAUNCH}`,
    inputSchema: {
      query: z.string().min(1).max(200).describe("Text to look for."),
      field: z.enum(["any", "title", "artist", "album"]).default("any").describe("Restrict the match to one field."),
      limit, offset,
    },
    annotations: { title: "Search library", ...READ }, write: false,
    async handler(a, ctx) {
      const r = await getBackend(ctx.appConfig).searchLibrary({ query: a.query, field: a.field, limit: a.limit, offset: a.offset });
      if (isDryRun(r)) return ok({ ...r });
      return ok({ ...r, offset: a.offset }, `${r.tracks.length} of ${r.total} tracks${r.truncated ? " (truncated, use offset)" : ""}\n${r.tracks.map(fmtTrack).join("\n")}`);
    },
  }));

  tools.push(defineTool({
    name: "music_list_playlists", title: "List playlists",
    description: `List playlists including folders. Each has persistent id, name, folder (path like "Parent/Child" of its container, null at top level; names containing "/" are ambiguous), kind (user, smart, folder, system) and trackCount (null for folders). System playlists (Library, Music...) are hidden unless include_system. Returns total and truncated. ${LAUNCH}`,
    inputSchema: {
      limit, offset,
      include_system: z.boolean().default(false).describe("Also list built-in playlists."),
      include_track_counts: z.boolean().default(true).describe("Compute trackCount (slower on many playlists)."),
    },
    annotations: { title: "List playlists", ...READ }, write: false,
    async handler(a, ctx) {
      const r = await getBackend(ctx.appConfig).listPlaylists({ limit: a.limit, offset: a.offset, includeSystem: a.include_system, includeTrackCounts: a.include_track_counts });
      if (isDryRun(r)) return ok({ ...r });
      return ok({ ...r, offset: a.offset }, `${r.playlists.length} of ${r.total} playlists${r.truncated ? " (truncated, use offset)" : ""}\n${r.playlists.map((p) => `${p.folder ? `${p.folder}/` : ""}${p.name} [${p.kind}, ${p.trackCount ?? "-"} tracks] [${p.id}]`).join("\n")}`);
    },
  }));

  tools.push(defineTool({
    name: "music_playlist_tracks", title: "Playlist tracks",
    description: `List the tracks of a playlist, in order, by playlist persistent id. Returns total and truncated. ${LAUNCH}`,
    inputSchema: { playlist_id: persistentId("the playlist"), limit, offset },
    annotations: { title: "Playlist tracks", ...READ }, write: false,
    async handler(a, ctx) {
      const r = await getBackend(ctx.appConfig).playlistTracks({ playlistId: a.playlist_id, limit: a.limit, offset: a.offset });
      if (isDryRun(r)) return ok({ ...r });
      return ok({ ...r, offset: a.offset }, `${r.playlist.name}: ${r.tracks.length} of ${r.total} tracks${r.truncated ? " (truncated, use offset)" : ""}\n${r.tracks.map(fmtTrack).join("\n")}`);
    },
  }));

  tools.push(defineTool({
    name: "music_play", title: "Play from library",
    description: `Start playing a library track or a playlist by persistent id (kind "track" or "playlist"). Playing a whole album is not supported: play the playlist or add the tracks to one. Replaces what is playing and makes sound. ${LAUNCH}`,
    inputSchema: { kind: z.enum(["track", "playlist"]).describe("What the id refers to."), id: persistentId("the track or playlist") },
    annotations: { title: "Play from library", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, write: true,
    async handler(a, ctx) {
      const r = await getBackend(ctx.appConfig).play({ kind: a.kind, id: a.id });
      return isDryRun(r) ? ok({ ...r }) : ok({ ...r }, fmtNow(r));
    },
  }));

  tools.push(defineTool({
    name: "music_create_playlist", title: "Create playlist",
    description: `Create an empty user playlist, optionally inside an existing folder path such as "Workout/Running" (each level must exist; folders are not created). Creating twice makes two playlists with the same name. Never deletes anything. ${LAUNCH}`,
    inputSchema: {
      name: z.string().min(1).max(200).describe("Playlist name."),
      folder: z.string().min(1).max(500).optional().describe('Existing folder path separated by "/", e.g. "Parent/Child".'),
      description: z.string().max(1000).optional().describe("Playlist description."),
    },
    annotations: { title: "Create playlist", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }, write: true,
    async handler(a, ctx) {
      const r = await getBackend(ctx.appConfig).createPlaylist({ name: a.name, folder: a.folder, description: a.description });
      return isDryRun(r) ? ok({ ...r }) : ok({ ...r }, `Created playlist ${r.name} [${r.id}]`);
    },
  }));

  tools.push(defineTool({
    name: "music_add_to_playlist", title: "Add tracks to playlist",
    description: `Add library tracks (by persistent id, max 100) to a regular user playlist. Idempotent: tracks already in the playlist are skipped and reported in alreadyPresent; unknown ids come back in notFound. Cannot edit smart playlists. Never removes tracks. ${LAUNCH}`,
    inputSchema: { playlist_id: persistentId("the playlist"), track_ids: z.array(persistentId("a track")).min(1).max(100).describe("Track persistent IDs to add.") },
    annotations: { title: "Add tracks to playlist", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, write: true,
    async handler(a, ctx) {
      const r = await getBackend(ctx.appConfig).addToPlaylist({ playlistId: a.playlist_id, trackIds: [...new Set(a.track_ids)] });
      return isDryRun(r) ? ok({ ...r }) : ok({ ...r }, `Added ${r.added.length}, already present ${r.alreadyPresent.length}, not found ${r.notFound.length}`);
    },
  }));

  return tools;
}
