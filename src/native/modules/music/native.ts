// Native backend: JXA against the local Music app. Usable without the MCP server:
//   const backend = createNativeBackend(); await backend.searchLibrary({ query: "x", field: "any", limit: 25, offset: 0 });
import { runJXA, type ScriptOptions } from "../../lib/osascript.js";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../lib/errors.js";
import type {
  AddToPlaylistRequest, AddToPlaylistResult, CreatePlaylistRequest, ListPlaylistsRequest, MusicBackend, NowPlaying,
  PlaybackRequest, PlayRequest, PlaylistInfo, PlaylistPage, PlaylistTracksRequest, R, SearchRequest, TrackPage,
} from "./backend.js";
import { isDryRun } from "./backend.js";
import * as S from "./scripts.js";

export type ScriptRunner = (script: string, args: string[], opts?: ScriptOptions) => Promise<unknown>;

export interface NativeBackendConfig {
  /** Script runner; defaults to `runJXA` (honours APPLE_MCP_DRY_RUN). Tests inject a fake. */
  run?: ScriptRunner;
  /** Called after a real call succeeded (used to report permission "granted"). */
  onSuccess?: () => void;
  /** Process timeout in ms for library reads (default 60000). Other calls use 30000. */
  readTimeoutMs?: number;
}

export const AUTOMATION_FIX = "Allow the terminal or app running this server to control Music: System Settings > Privacy & Security > Automation > Music.";

/** Map osascript failures to the shared error types. */
export function mapError(err: unknown): Error {
  if (err instanceof PermissionNeededError) return new PermissionNeededError("Music", AUTOMATION_FIX);
  const msg = err instanceof Error ? err.message : String(err);
  if (/-1743|not authorized|not allowed/i.test(msg)) return new PermissionNeededError("Music", AUTOMATION_FIX);
  const m = /\b(NOT_FOUND|INVALID): ([^\n]*)/.exec(msg);
  if (m) return m[1] === "NOT_FOUND" ? new NotFoundError(`Music ${m[2]!.trim()} not found`) : new InvalidInputError(m[2]!.trim());
  if (/timed out/i.test(msg)) return new Error("Music did not answer in time (large library or the app is busy). Retry with a smaller limit or open Music once.");
  if (/-600|isn.t running|application isn.t running/i.test(msg)) return new Error("The Music app is not running and could not be started. Open Music and retry.");
  if (/-1728|can.t get/i.test(msg)) return new NotFoundError("Music item not found");
  return new Error(`Music script failed: ${msg.slice(0, 300)}`);
}

export function createNativeBackend(config: NativeBackendConfig = {}): MusicBackend {
  const run: ScriptRunner = config.run ?? runJXA;
  const readOpts: ScriptOptions = { timeoutMs: config.readTimeoutMs ?? 60000 };

  async function call<T>(script: string, payload: object | null, opts: ScriptOptions = {}): Promise<R<T>> {
    let out: unknown;
    try {
      out = await run(script, payload === null ? [] : [JSON.stringify(payload)], opts);
    } catch (err) {
      throw mapError(err);
    }
    if (isDryRunValue(out)) return out;
    if (typeof out === "string") {
      try { out = JSON.parse(out); } catch { throw new Error("Music returned an unreadable answer"); }
    }
    if (out === null || typeof out !== "object") throw new Error("Music returned an empty answer");
    config.onSuccess?.();
    return out as T;
  }

  return {
    name: "native",
    nowPlaying: () => call<NowPlaying>(S.NOW_PLAYING, null),
    playback: (r: PlaybackRequest) => call<NowPlaying>(S.PLAYBACK, r),
    searchLibrary: (r: SearchRequest) => call<TrackPage>(S.SEARCH_LIBRARY, r, readOpts),
    listPlaylists: (r: ListPlaylistsRequest) => call<PlaylistPage>(S.LIST_PLAYLISTS, r, readOpts),
    playlistTracks: (r: PlaylistTracksRequest) => call(S.PLAYLIST_TRACKS, r, readOpts),
    play: (r: PlayRequest) => call<NowPlaying>(S.PLAY, r),
    createPlaylist: (r: CreatePlaylistRequest) => call<PlaylistInfo>(S.CREATE_PLAYLIST, r),
    addToPlaylist: (r: AddToPlaylistRequest) => call<AddToPlaylistResult>(S.ADD_TO_PLAYLIST, r, readOpts),
  } as MusicBackend;
}

function isDryRunValue(v: unknown): v is import("./backend.js").DryRun {
  return typeof v === "object" && v !== null && (v as { dryRun?: unknown }).dryRun === true;
}

export { isDryRun };
