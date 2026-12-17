// Backend interface for the Photos module. All types are plain JSON-serializable data so a backend can be
// used without the MCP server (and a future iCloud backend can implement the same interface).

export type PhotosAuthState = "authorized" | "limited" | "denied" | "restricted" | "not_determined";
export type PhotoMediaType = "photo" | "video" | "audio" | "unknown";
export type PhotoSearchMediaType = "photo" | "video" | "screenshot";

export interface PhotosAuth {
  status: PhotosAuthState;
  granted: boolean;
  limited: boolean;
  /** Implementation behind the helper: "photokit", or "fake" for the synthetic test store. */
  backend: string;
}

export interface PhotoLocation { latitude: number; longitude: number; altitude?: number }

export interface PhotoResource { type: string; filename: string; uti: string }

export interface PhotoAsset {
  /** Opaque local identifier; pass it back to photos_get_asset / photos_export. */
  id: string;
  /** ISO 8601 UTC. */
  creationDate?: string;
  width: number;
  height: number;
  mediaType: PhotoMediaType;
  screenshot: boolean;
  favorite: boolean;
  /** Seconds, videos only. */
  duration?: number;
  location?: PhotoLocation;
  /** Original file name. */
  filename?: string;
  /** true = the original is not on this Mac (iCloud only); undefined = unknown. */
  icloudOnly?: boolean;
  // Detail fields (getAsset only)
  modificationDate?: string;
  hidden?: boolean;
  /** Photos media subtypes: "selfie", "live", "portrait", "panorama", "hdr", ... (empty when none). */
  subtypes?: string[];
  /** true when the asset has an edited version (see photos_export version). */
  edited?: boolean;
  burstId?: string;
  resources?: PhotoResource[];
  bytes?: number;
  /** Set by photos_search with `text`: the fields that matched (keyword, caption, title, filename, place, scene, ocr), when known. */
  matchedIn?: string[];
}

export type PhotoTextField = "keyword" | "caption" | "title" | "filename" | "place" | "scene" | "ocr";

export interface PhotoAlbum { id: string; title: string; kind: "user" | "shared" | "smart"; assetCount: number }

export interface ListAlbumsQuery { includeSmart?: boolean; limit?: number }
export interface ListAlbumsResult { access: "authorized" | "limited"; albums: PhotoAlbum[] }

export interface SearchQuery {
  /** ISO 8601 date or date-time, inclusive. A bare date means 00:00:00 UTC. */
  from?: string;
  /** ISO 8601, exclusive. A bare date includes that whole UTC day. */
  to?: string;
  albumId?: string;
  favorite?: boolean;
  mediaType?: PhotoSearchMediaType;
  latitude?: number;
  longitude?: number;
  radiusKm?: number;
  /** Free-text place name, geocoded to latitude/longitude (network). Exclusive with latitude/longitude. */
  place?: string;
  sort?: "date_desc" | "date_asc";
  limit?: number;
  offset?: number;
  /** Restrict to these asset ids (at most 20000). */
  ids?: string[];
  /** Names of people recognized by Photos (needs the library database). */
  people?: string[];
  /** "all" (default): every named person appears; "any": at least one. */
  peopleMatch?: "all" | "any";
  /** Words matched against keywords, captions, titles, file names, places, scenes and the text Photos itself recognized (needs the library database). */
  text?: string;
  /** Fields `text` is matched against; default all that this library supports. */
  textFields?: PhotoTextField[];
  subtype?: PhotoSubtype;
  /** Assets of the albums inside this folder (first 5000). */
  folderId?: string;
  /** Assets of a memory (id from photos_list_memories). */
  memoryId?: string;
  includeHidden?: boolean;
  /** Return only `total`; no assets. */
  countOnly?: boolean;
}

export type PhotoSubtype = "selfie" | "live" | "portrait" | "panorama" | "hdr" | "slowmo" | "timelapse" | "cinematic" | "screen_recording" | "spatial" | "burst";

export interface ResolvedPlace { name: string; latitude: number; longitude: number }

export interface SearchResult {
  access: "authorized" | "limited";
  assets: PhotoAsset[];
  hasMore: boolean;
  /** true when a location filter hit the scan cap and later (older/newer) assets were not examined. */
  scanLimited: boolean;
  /** Present when `place` was geocoded. */
  place?: ResolvedPlace;
  /** Number of matches (countOnly, or when the helper reports it). */
  total?: number;
  /** true when a filter list from the library database hit the 20000-id cap: the result may be incomplete. */
  idsCapped?: boolean;
  /** For `text`: the fields that matched, per asset id. */
  matched?: Record<string, string[]>;
  /** How `place` was resolved: "photos_names" (names stored by Photos, offline) or "geocoded" (Apple geocoding, network). */
  placeSource?: "photos_names" | "geocoded";
  notes?: string[];
}

export interface PhotoExif {
  id: string;
  camera?: { make?: string; model?: string; lens?: string; software?: string };
  exposure?: { iso?: number; fNumber?: number; exposureTime?: number; focalLength?: number; focalLength35mm?: number; flash?: string | boolean | number; meteringMode?: string | number; exposureProgram?: string | number };
  dateTimeOriginal?: string;
  offsetTime?: string;
  pixelWidth?: number;
  pixelHeight?: number;
  colorSpace?: string;
  orientation?: number;
  gps?: { latitude: number; longitude: number; altitude?: number; speed?: number; direction?: number };
  fileSizeBytes?: number;
  uti?: string;
}

export interface AssetLibraryMeta {
  people: string[];
  keywords: string[];
  caption?: string;
  title?: string;
  placeNames?: string[];
  sceneLabels?: string[];
  /** Text Photos itself recognized in the image (Live Text), truncated. */
  ocrText?: string;
  ocrTextTruncated?: boolean;
}

export interface DuplicateGroup { reason: "photos_duplicate_flag" | "same_file_signature"; assets: string[] }

export interface GetAssetOptions {
  /** Read EXIF with ImageIO (default true). */
  exif?: boolean;
  /** Download the original from iCloud when needed for EXIF (default false). */
  allowNetwork?: boolean;
  /** Add people, keywords, caption, places and scenes from the library database (default true). */
  library?: boolean;
  /** Look for duplicate groups containing this asset (scans the first groups only; default false). */
  duplicates?: boolean;
}

export interface GetAssetResult {
  access: "authorized" | "limited";
  asset: PhotoAsset;
  exif?: PhotoExif;
  exifError?: string;
  library?: AssetLibraryMeta;
  libraryError?: string;
  duplicates?: DuplicateGroup[];
  /** false when the duplicate search stopped before covering every group. */
  duplicatesComplete?: boolean;
}

export interface ExportRequest {
  id: string;
  /** Plain file name (no directories, no extension needed). Written inside the export directory only. */
  fileName?: string;
  /** Longest side in pixels; implies a JPEG re-encode. */
  maxDimension?: number;
  format?: "original" | "jpeg";
  /** Refuse files larger than this. Default 50 MiB. */
  maxBytes?: number;
  /** Required to export a video's original file. */
  allowVideo?: boolean;
  /** Time allowed for an iCloud download. Default 60. */
  timeoutSeconds?: number;
  /** "original" (default), "edited" (the edited version; error if none) or "current" (what Photos shows). */
  version?: "current" | "original" | "edited";
}

export interface ExportResult {
  assetId: string;
  path: string;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  /** true when re-encoded (maxDimension or format "jpeg"). */
  converted: boolean;
  fromIcloud?: boolean;
}

/* ---------------- viewing images ---------------- */

export interface ViewRequest {
  /** 1 to 6 asset ids. */
  ids: string[];
  /** Longest side in pixels (64-2048, default 1568). */
  maxDimension?: number;
  /** JPEG quality 0.3-0.95 (default 0.8). */
  quality?: number;
  /** Budget for all images together, in bytes (default 4 MiB). Images are re-encoded smaller to fit. */
  maxTotalBytes?: number;
  timeoutSeconds?: number;
  /** Download from iCloud when the image is not on this Mac (default true). */
  allowNetwork?: boolean;
}

export type ImageErrorCode = "not_found" | "icloud_only" | "too_large" | "timeout" | "unsupported" | "internal";

export interface ViewedImage {
  id: string;
  ok: boolean;
  mimeType?: "image/jpeg";
  bytes?: number;
  width?: number;
  height?: number;
  source?: "photo" | "video_poster";
  creationDate?: string;
  filename?: string;
  /** Base64 JPEG. Present on the backend result only; the MCP tool moves it to an image block. */
  data?: string;
  error?: string;
  errorCode?: ImageErrorCode;
}

export interface ViewResult {
  images: ViewedImage[];
  totalBytes: number;
  /** true when images were re-encoded smaller than requested to fit maxTotalBytes. */
  reduced: boolean;
  maxDimension: number;
  quality: number;
}

/* ---------------- OCR ---------------- */

export interface ReadTextRequest {
  /** 1 to 10 asset ids. */
  ids: string[];
  level?: "accurate" | "fast";
  languages?: string[];
  maxDimension?: number;
  allowNetwork?: boolean;
  /** Ignore the cache and rescan. */
  refresh?: boolean;
  /** Also return the recognized lines with their confidence (bypasses the cache). */
  includeLines?: boolean;
  /** Maximum characters of text per image (default 6000). */
  maxChars?: number;
  timeoutSeconds?: number;
}

export interface TextItem {
  id: string;
  ok: boolean;
  text?: string;
  truncated?: boolean;
  language?: string;
  linesCount?: number;
  lines?: { text: string; confidence: number }[];
  /** true when the text came from the OCR cache. */
  cached?: boolean;
  error?: string;
  errorCode?: ImageErrorCode;
}

export interface ReadTextResult { results: TextItem[]; cacheEnabled: boolean }

export interface SearchTextRequest {
  /** Words that must all appear in the image text (case and accent insensitive). */
  query: string;
  from?: string;
  to?: string;
  albumId?: string;
  ids?: string[];
  /** Pre-filter with the library database (keywords, captions, titles, file names, places, scenes, Photos' own recognized text). */
  text?: string;
  /** Answer first from the text index Photos keeps itself (default true; ignored when the library database is unavailable). */
  useLibraryIndex?: boolean;
  /** New images to scan in this call (default 40, max 200). */
  maxNewScans?: number;
  /** Candidate images considered (default 2000, max 10000). */
  maxCandidates?: number;
  /** Matches returned (default 25, max 100). */
  limit?: number;
}

export interface TextMatch {
  id: string;
  /** Line of recognized text around the match. Empty for "photos_index" matches (the index holds words, not text). */
  snippet: string;
  creationDate?: string;
  filename?: string;
  cached: boolean;
  /** "photos_index": found in the text index Photos maintains (approximate, instant); "vision": read by Apple Vision (exact text). */
  source?: "photos_index" | "vision";
}

export interface SearchTextResult {
  query: string;
  access: "authorized" | "limited";
  candidates: number;
  /** true when more candidates exist than maxCandidates. */
  candidatesCapped: boolean;
  /** Images scanned by OCR during this call. */
  scanned: number;
  /** Images answered from the cache. */
  fromCache: number;
  /** Matches that came from the Photos text index (present when the index was queried). */
  fromLibraryIndex?: number;
  /** Images still to scan: call again to continue. */
  remaining: number;
  /** Images that cannot be read (iCloud only, unsupported, too large); retried after 24 hours. */
  unreadable: number;
  matches: TextMatch[];
  hasMoreMatches: boolean;
  cacheEnabled: boolean;
  complete: boolean;
  notes?: string[];
}

/* ---------------- people, collections, library ---------------- */

export interface PersonInfo { id: string; name: string; assetCount: number; faceCount?: number; kind?: string }
export interface ListPeopleQuery { name?: string; minAssets?: number; limit?: number; offset?: number }
export interface ListPeopleResult { people: PersonInfo[]; hasMore: boolean }

export interface PhotoCollection {
  id: string;
  title: string;
  kind: "folder" | "album" | "smart_album" | "memory" | "moment";
  subtype?: string;
  assetCount?: number;
  estimated?: boolean;
  parentId?: string;
  startDate?: string;
  endDate?: string;
  subtitle?: string;
  children?: PhotoCollection[];
}

export interface ListFoldersQuery {
  /** Folder id; absent = the top level. */
  parentId?: string;
  /** Levels of folders to expand (1-3, default 1). */
  depth?: number;
  limit?: number;
  offset?: number;
}
export interface ListFoldersResult { access: "authorized" | "limited"; collections: PhotoCollection[]; hasMore: boolean }

export interface MemoryInfo { id: string; title: string; subtitle?: string; startDate?: string; endDate?: string; assetCount?: number }
export interface ListMemoriesQuery { limit?: number; offset?: number }
export interface ListMemoriesResult { memories: MemoryInfo[]; hasMore: boolean; source: "library_database" | "photokit" }

export interface FindDuplicatesQuery {
  limit?: number;
  offset?: number;
  /** Add file name, date and size for the assets of each group (default true; the first 200 assets). */
  details?: boolean;
}
export interface DuplicateGroupDetailed extends DuplicateGroup { details?: PhotoAsset[] }
export interface FindDuplicatesResult { groups: DuplicateGroupDetailed[]; hasMore: boolean }

export interface LibraryStatsResult {
  access?: PhotosAuth["status"];
  library: { ok: boolean; path?: string; reason?: string; databaseBytes?: number };
  schema?: Record<string, boolean>;
  stats?: Record<string, unknown>;
  ocrCache?: { enabled: boolean; entries?: number };
  notes?: string[];
}

/* ---------------- writes ---------------- */

export interface CreateAlbumResult { id: string; title: string }
export interface AddToAlbumResult { albumId: string; added: number; alreadyThere: number; notFound: string[] }
export interface RemoveFromAlbumResult { albumId: string; removed: number; notInAlbum: number }
export interface SetFavoriteResult { updated: number; notFound: string[] }
export interface ImportResult { id: string; filename: string; mediaType: string; albumId?: string }
export interface TrashRequest { ids: string[]; /** Must be true. */ confirm: boolean }
export interface TrashResult { trashed: number; notFound: string[] }

export interface PhotosBackend {
  readonly id: string;
  /** Passive: never prompts. */
  authStatus(): Promise<PhotosAuth>;
  /** Explicit authorization request. Only for the CLI; never exposed as an MCP tool. */
  requestAccess(): Promise<PhotosAuth>;
  listAlbums(q: ListAlbumsQuery): Promise<ListAlbumsResult>;
  search(q: SearchQuery): Promise<SearchResult>;
  getAsset(id: string, options?: GetAssetOptions): Promise<GetAssetResult>;
  exportAsset(r: ExportRequest): Promise<ExportResult>;
  geocode(place: string): Promise<ResolvedPlace>;
  /** JPEG copies of 1-6 images, base64 in memory; temporary files are removed before returning. */
  viewImages(r: ViewRequest): Promise<ViewResult>;
  readText(r: ReadTextRequest): Promise<ReadTextResult>;
  searchText(r: SearchTextRequest): Promise<SearchTextResult>;
  listPeople(q: ListPeopleQuery): Promise<ListPeopleResult>;
  listFolders(q: ListFoldersQuery): Promise<ListFoldersResult>;
  listMemories(q: ListMemoriesQuery): Promise<ListMemoriesResult>;
  findDuplicates(q: FindDuplicatesQuery): Promise<FindDuplicatesResult>;
  libraryStats(): Promise<LibraryStatsResult>;
  // Writes (hidden in read-only mode).
  createAlbum(title: string, folderId?: string): Promise<CreateAlbumResult>;
  addToAlbum(albumId: string, ids: string[]): Promise<AddToAlbumResult>;
  removeFromAlbum(albumId: string, ids: string[]): Promise<RemoveFromAlbumResult>;
  setFavorite(ids: string[], favorite: boolean): Promise<SetFavoriteResult>;
  importFile(path: string, albumId?: string): Promise<ImportResult>;
  /** Moves to "Recently Deleted" (recoverable for 30 days). Needs apps.photos.allowDelete and confirm=true. */
  trash(r: TrashRequest): Promise<TrashResult>;
  /** Directory exports are written to. */
  exportDir(): string;
}
