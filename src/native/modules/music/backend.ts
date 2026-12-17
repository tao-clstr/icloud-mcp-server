// Backend contract for the Music module. Handlers only talk to this interface; `native.ts` implements it
// with JXA against the local Music app. Every method may return a dry-run marker (APPLE_MCP_DRY_RUN=1).

export interface DryRun {
  dryRun: true;
  language: string;
  script: string;
  args: string[];
}

export function isDryRun(v: unknown): v is DryRun {
  return typeof v === "object" && v !== null && (v as { dryRun?: unknown }).dryRun === true;
}

export type PlayerState = "playing" | "paused" | "stopped" | "fast forwarding" | "rewinding" | "not_running";

export interface TrackInfo {
  id: string;
  title: string;
  artist: string;
  album: string;
  genre: string;
  year: number | null;
  durationSeconds: number | null;
}

export interface NowPlaying {
  state: PlayerState;
  running: boolean;
  positionSeconds: number | null;
  volume: number | null;
  shuffle: boolean | null;
  repeat: "off" | "one" | "all" | null;
  track: TrackInfo | null;
}

export type PlaybackAction = "play" | "pause" | "next" | "previous" | "set_volume" | "shuffle" | "repeat";

export interface PlaybackRequest {
  action: PlaybackAction;
  /** 0-100, for set_volume. */
  volume?: number;
  /** for shuffle. */
  enabled?: boolean;
  /** for repeat. */
  mode?: "off" | "one" | "all";
}

export type SearchField = "any" | "title" | "artist" | "album";

export interface SearchRequest {
  query: string;
  field: SearchField;
  limit: number;
  offset: number;
}

export interface TrackPage {
  total: number;
  truncated: boolean;
  tracks: TrackInfo[];
}

export interface PlaylistInfo {
  id: string;
  name: string;
  /** Folder path ("Parent/Child") of the containing folder, or null at the top level. */
  folder: string | null;
  kind: "user" | "smart" | "folder" | "system";
  /** null for folders, or when counts were not requested. */
  trackCount: number | null;
}

export interface PlaylistPage {
  total: number;
  truncated: boolean;
  playlists: PlaylistInfo[];
}

export interface ListPlaylistsRequest {
  limit: number;
  offset: number;
  includeSystem: boolean;
  includeTrackCounts: boolean;
}

export interface PlaylistTracksRequest {
  playlistId: string;
  limit: number;
  offset: number;
}

export interface PlayRequest {
  kind: "track" | "playlist";
  id: string;
}

export interface CreatePlaylistRequest {
  name: string;
  /** Existing folder path, e.g. "Workout/Running"; each level is resolved in turn. */
  folder?: string;
  description?: string;
}

export interface AddToPlaylistRequest {
  playlistId: string;
  trackIds: string[];
}

export interface AddToPlaylistResult {
  playlistId: string;
  added: string[];
  alreadyPresent: string[];
  notFound: string[];
}

export type R<T> = T | DryRun;

export interface MusicBackend {
  readonly name: string;
  nowPlaying(): Promise<R<NowPlaying>>;
  playback(req: PlaybackRequest): Promise<R<NowPlaying>>;
  searchLibrary(req: SearchRequest): Promise<R<TrackPage>>;
  listPlaylists(req: ListPlaylistsRequest): Promise<R<PlaylistPage>>;
  playlistTracks(req: PlaylistTracksRequest): Promise<R<TrackPage & { playlist: { id: string; name: string } }>>;
  play(req: PlayRequest): Promise<R<NowPlaying>>;
  createPlaylist(req: CreatePlaylistRequest): Promise<R<PlaylistInfo>>;
  addToPlaylist(req: AddToPlaylistRequest): Promise<R<AddToPlaylistResult>>;
}
