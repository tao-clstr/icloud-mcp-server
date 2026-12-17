// Photos module: search the library (dates, places, people, text, subtypes), look at images, read text inside images (OCR),
// browse albums/folders/memories/people, find duplicates, export, and (when allowed) organize albums, favorites, import and trash.
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InvalidInputError } from "../../lib/errors.js";
import { resolveHelperPath } from "../../lib/helper.js";
import { ok, truncateText } from "../../lib/result.js";
import { defineTool, type AppModule, type ModuleStatus } from "../types.js";
import { statusTool } from "../status-tool.js";
import type { PhotoAsset, PhotoCollection, PhotosBackend } from "./backend.js";
import { createNativeBackend, PHOTOS_PERMISSION_FIX, type NativeBackendConfig } from "./native.js";

const LIMITED_NOTE = "Photos access is \"Limited\": only the photos the user selected are visible. Full Access is set in System Settings > Privacy & Security > Photos.";

/** Pick the backend from apps.photos.backend (default "native"). Only "native" exists today. */
export function createBackend(appConfig: Record<string, unknown>, overrides: Partial<NativeBackendConfig> = {}): PhotosBackend {
  const name = typeof appConfig.backend === "string" ? appConfig.backend : "native";
  const exportDir = typeof appConfig.exportDir === "string" ? appConfig.exportDir : undefined;
  const dbPath = typeof appConfig.dbPath === "string" && appConfig.dbPath.trim() !== "" ? appConfig.dbPath.trim() : undefined;
  if (name === "native") return createNativeBackend({ exportDir, ...(dbPath ? { dbPath } : {}), ocrCache: appConfig.ocrCache !== false, allowDelete: appConfig.allowDelete === true, ...overrides });
  throw new InvalidInputError(`Unknown Photos backend "${name}". Supported: native.`);
}

let testOverrides: Partial<NativeBackendConfig> | undefined;
const cache = new Map<string, PhotosBackend>();
/** Tests only: inject a fake helper, library database or cache path into the backends the tools create. */
export function configurePhotosForTests(overrides: Partial<NativeBackendConfig> | undefined): void {
  testOverrides = overrides;
  cache.clear();
}
function backendFor(appConfig: Record<string, unknown>): PhotosBackend {
  const key = JSON.stringify([appConfig.backend ?? "native", appConfig.exportDir ?? "", appConfig.dbPath ?? "", appConfig.ocrCache !== false, appConfig.allowDelete === true]);
  let b = cache.get(key);
  if (!b) cache.set(key, (b = createBackend(appConfig, testOverrides)));
  return b;
}

// No outputSchema on purpose: MCP clients validate structuredContent of error results against it, and errors carry {error,...}.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;
const limitField = z.number().int().min(1).max(200).default(25).describe("Maximum results (1-200, default 25).");
const idField = z.string().min(1).max(200);
const iso = (what: string) => z.string().max(40).optional().describe(what);

function assetLine(a: PhotoAsset): string {
  return `${a.id} | ${a.creationDate ?? "?"} | ${a.mediaType}${a.screenshot ? " (screenshot)" : ""} ${a.width}x${a.height} | ${a.filename ?? ""}${a.favorite ? " | favorite" : ""}${a.icloudOnly ? " | iCloud only" : ""}${a.subtypes?.length ? ` | ${a.subtypes.join(",")}` : ""}${a.location ? ` | ${a.location.latitude.toFixed(4)},${a.location.longitude.toFixed(4)}` : ""}`;
}

function collectionLine(c: PhotoCollection, indent = ""): string[] {
  const own = `${indent}${c.title} [${c.kind}${c.subtype ? `/${c.subtype}` : ""}${c.assetCount !== undefined ? `, ${c.assetCount}${c.estimated ? "~" : ""}` : ""}] ${c.id}`;
  return [own, ...(c.children ?? []).flatMap((k) => collectionLine(k, `${indent}  `))];
}

const tools = [
  defineTool({
    name: "photos_list_albums",
    title: "List photo albums",
    description:
      "List albums in the Photos library with id, title, kind (user, shared or smart) and asset count. Smart albums (Favorites, Recents, ...) are included only with includeSmart=true. Use an album id with photos_search or photos_add_to_album. Folders are listed by photos_list_folders. Read-only.",
    inputSchema: {
      includeSmart: z.boolean().default(false).describe("Also list smart albums such as Favorites or Screenshots."),
      limit: limitField,
    },
    annotations: { title: "List photo albums", ...READ, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).listAlbums(args);
      const lines = res.albums.map((a) => `${a.title} [${a.kind}, ${a.assetCount}] ${a.id}`);
      return ok({ ...res }, `${res.albums.length} album(s)${res.access === "limited" ? `. ${LIMITED_NOTE}` : ""}\n${lines.join("\n")}`);
    },
  }),
  defineTool({
    name: "photos_search",
    title: "Search photos",
    description:
      "Search photos and videos and return local id, creation date (ISO 8601 UTC), pixel size, GPS location, original file name, subtypes (selfie, live, portrait, ...) and iCloudOnly (true when the original is not on this Mac). Read-only. " +
      "Filters combine (AND): date range, album, folder, memory, favorites, media type, subtype, people, text, and place. " +
      "`from` is inclusive and `to` exclusive; a bare date (YYYY-MM-DD) means 00:00 UTC, and for `to` it includes that whole day. " +
      "people: names of people recognized by Photos (peopleMatch all|any). text: words matched (substring, case-insensitive) against these fields, all by default, narrowed with textFields: keyword (Photos keywords), caption, title, filename, place (place names Photos stored), scene (what Photos recognized in the picture: dog, beach...), ocr (text Photos itself recognized inside images, from its search index). Each found asset carries matchedIn, the fields that matched. The ocr field is approximate: it is the list of words Photos indexed, and some words are missing from it; photos_read_text gives the exact text Apple Vision reads in an image, and photos_search_text searches inside images (index first, then Vision). people and text read the Photos library database (needs Full Disk Access). " +
      "Place: `place` is looked up first in the place names Photos already stored (offline, fast); if none match it is geocoded by Apple's geocoding service over the network (placeSource tells which). Or give latitude+longitude with radiusKm (default 25 km). Only assets with a location match. " +
      "Hidden photos are excluded unless includeHidden=true. countOnly=true returns only `total`. " +
      "Candidate lists from the library database are capped at 20000 ids; when that happens the result says idsCapped=true and may be incomplete. " +
      "Sorted by date, newest first by default. Page with offset; hasMore tells whether more results exist.",
    inputSchema: {
      from: iso("Start, ISO 8601 date or date-time (inclusive)."),
      to: iso("End, ISO 8601 date or date-time (exclusive; a bare date includes that day)."),
      albumId: idField.optional().describe("Album id from photos_list_albums or photos_list_folders."),
      favorite: z.boolean().optional().describe("true = only favorites, false = only non-favorites."),
      mediaType: z.enum(["photo", "video", "screenshot"]).optional().describe("Restrict to photos (screenshots excluded), videos or screenshots."),
      latitude: z.number().min(-90).max(90).optional().describe("Center latitude in degrees (use with longitude)."),
      longitude: z.number().min(-180).max(180).optional().describe("Center longitude in degrees (use with latitude)."),
      place: z.string().min(1).max(200).optional().describe("Place name: Photos' stored place names first (offline), else Apple geocoding (network)."),
      radiusKm: z.number().positive().max(20000).optional().describe("Radius in kilometers around the center (default 25)."),
      sort: z.enum(["date_desc", "date_asc"]).default("date_desc").describe("Sort by creation date."),
      limit: limitField,
      offset: z.number().int().min(0).max(100000).default(0).describe("Number of matches to skip, for paging."),
      people: z.array(z.string().min(1).max(100)).min(1).max(10).optional().describe("Names of people (as in photos_list_people)."),
      peopleMatch: z.enum(["all", "any"]).default("all").describe("all = every listed person appears in the photo; any = at least one."),
      text: z.string().min(1).max(200).optional().describe("Words matched against keywords, captions, titles, file names, places, scenes and the text Photos recognized in images (textFields narrows this)."),
      textFields: z.array(z.enum(["keyword", "caption", "title", "filename", "place", "scene", "ocr"])).min(1).max(7).optional()
        .describe("Fields `text` is matched against (default: all). ocr = text Photos recognized itself: approximate, indexed words only."),
      subtype: z.enum(["selfie", "live", "portrait", "panorama", "hdr", "slowmo", "timelapse", "cinematic", "screen_recording", "spatial", "burst"]).optional().describe("Photos media subtype."),
      folderId: idField.optional().describe("Folder id from photos_list_folders: assets of the albums inside it (first 5000)."),
      memoryId: idField.optional().describe("Memory id from photos_list_memories."),
      includeHidden: z.boolean().default(false).describe("Also search the Hidden album."),
      countOnly: z.boolean().default(false).describe("Only count the matches (total), return no assets."),
    },
    // openWorldHint: true because `place` can call Apple's geocoding service.
    annotations: { title: "Search photos", ...READ, openWorldHint: true },
    write: false,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).search(args);
      const lines = res.assets.map((a) => assetLine(a) + (a.matchedIn ?? res.matched?.[a.id] ? ` | matched: ${(a.matchedIn ?? res.matched![a.id]!).join(",")}` : ""));
      const head = [
        args.countOnly ? `${res.total ?? 0} match(es)` : `${res.assets.length} asset(s)${res.hasMore ? " (more available: use offset)" : ""}`,
        res.place ? `Place resolved to "${res.place.name}" (${res.place.latitude.toFixed(4)}, ${res.place.longitude.toFixed(4)}) by geocoding.` : "",
        res.placeSource === "photos_names" ? "Place matched against the place names stored by Photos." : "",
        res.scanLimited ? "Location scan stopped at the safety cap; narrow the date range." : "",
        res.idsCapped ? "Filter list capped at 20000 ids: results may be incomplete." : "",
        ...(res.notes ?? []),
        res.access === "limited" ? LIMITED_NOTE : "",
      ].filter(Boolean).join(" ");
      return ok({ ...res }, `${head}\n${lines.join("\n")}`);
    },
  }),
  defineTool({
    name: "photos_get_asset",
    title: "Get photo metadata",
    description:
      "Return full metadata for one asset id: dates, size, location, subtypes, edited flag, resources (file names and types), size in bytes when known, iCloudOnly; plus EXIF (camera, lens, exposure, GPS, color space) read with ImageIO, and from the Photos library database the people, keywords, caption, title, place names, scene labels and Photos' own recognized text. " +
      "duplicates=true also looks for duplicate groups containing the asset (scans the first 2000 groups; duplicatesComplete says if that covered all). " +
      "Read-only. EXIF is read from the local file; with allowNetwork=true an iCloud-only original is downloaded first (network); by default it is not and exifError explains.",
    inputSchema: {
      id: idField.describe("Asset local identifier from photos_search."),
      exif: z.boolean().default(true).describe("Include EXIF."),
      allowNetwork: z.boolean().default(false).describe("Allow downloading an iCloud-only original to read its EXIF."),
      library: z.boolean().default(true).describe("Include people, keywords, caption, places and scenes from the library database."),
      duplicates: z.boolean().default(false).describe("Look for duplicate groups containing this asset."),
    },
    annotations: { title: "Get photo metadata", ...READ, openWorldHint: true },
    write: false,
    async handler(args, ctx) {
      const { id, ...options } = args;
      const res = await backendFor(ctx.appConfig).getAsset(id, options);
      return ok({ ...res }, `${JSON.stringify(res, null, 2)}${res.access === "limited" ? `\n${LIMITED_NOTE}` : ""}`);
    },
  }),
  defineTool({
    name: "photos_export",
    title: "Export a photo",
    description:
      "Export one photo to a file in the server's export folder (apps.photos.exportDir, a dedicated temp folder by default) and return its path, MIME type and size. Never writes elsewhere; fileName must be a plain name. " +
      "Originals stored only in iCloud are downloaded (network) within timeoutSeconds, otherwise an error is returned. maxDimension (longest side in pixels) re-encodes as JPEG; maxBytes refuses larger files. " +
      "Videos export only with allowVideo=true (original file, no conversion). version: original (default), edited (the edited version; not_found if the asset was never edited) or current (what Photos shows). " +
      "Does not modify or delete anything in the library.",
    inputSchema: {
      id: idField.describe("Asset local identifier from photos_search."),
      fileName: z.string().min(1).max(120).optional().describe("Optional plain file name, no directories; the extension is added automatically."),
      maxDimension: z.number().int().min(16).max(8192).optional().describe("Downscale so the longest side is at most this many pixels (JPEG output)."),
      format: z.enum(["original", "jpeg"]).default("original").describe("\"jpeg\" converts (e.g. HEIC) to JPEG; \"original\" keeps the stored file."),
      maxBytes: z.number().int().min(1).max(1_000_000_000).default(50 * 1024 * 1024).describe("Refuse files bigger than this many bytes (default 50 MiB)."),
      allowVideo: z.boolean().default(false).describe("Allow exporting the original file of a video."),
      timeoutSeconds: z.number().int().min(1).max(300).default(60).describe("Time allowed for an iCloud download."),
      version: z.enum(["current", "original", "edited"]).default("original").describe("Which version to export."),
    },
    // Creates a file (not read-only) but never deletes or overwrites user data; iCloud download reaches the network.
    annotations: { title: "Export a photo", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    write: false,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).exportAsset(args);
      return ok({ ...res }, `Exported to ${res.path} (${res.mimeType}, ${res.bytes} bytes${res.width ? `, ${res.width}x${res.height}` : ""}).`);
    },
  }),
  defineTool({
    name: "photos_view",
    title: "View photos",
    description:
      "Look at 1 to 6 photos: returns each image as a JPEG image block (preceded by a text block with its id, date, size and file name) so you can see it. Videos give their poster frame. " +
      "Images are shrunk to maxDimension (longest side, default 1568, max 2048) and re-encoded at `quality`; the total payload is limited to maxTotalBytes (default 4 MiB): over budget, images are automatically made smaller, and if they still do not fit the extra ones are refused with a message. " +
      "A failing image (iCloud only and offline, not found, too large) gets an error entry; the others are still returned. Originals stored only in iCloud are downloaded over the network unless allowNetwork=false. " +
      "Read-only: temporary files live in a private folder that is deleted before returning; nothing is written to the library or kept on disk. The structured result lists sizes only, never image bytes.",
    inputSchema: {
      ids: z.array(idField).min(1).max(6).describe("1 to 6 asset ids from photos_search."),
      maxDimension: z.number().int().min(64).max(2048).default(1568).describe("Longest side in pixels."),
      quality: z.number().min(0.3).max(0.95).default(0.8).describe("JPEG quality."),
      maxTotalBytes: z.number().int().min(32 * 1024).max(16 * 1024 * 1024).default(4 * 1024 * 1024).describe("Total byte budget for all images (default 4 MiB)."),
      allowNetwork: z.boolean().default(true).describe("Download iCloud-only originals when needed."),
      timeoutSeconds: z.number().int().min(5).max(180).default(60).describe("Time allowed per image (iCloud download included)."),
    },
    annotations: { title: "View photos", ...READ, openWorldHint: true },
    write: false,
    async handler(args, ctx): Promise<CallToolResult> {
      const res = await backendFor(ctx.appConfig).viewImages(args);
      const content: CallToolResult["content"] = [];
      let n = 0;
      for (const img of res.images) {
        n++;
        const label = [img.id, img.creationDate, img.width && img.height ? `${img.width}x${img.height}` : undefined, img.bytes !== undefined ? `${img.bytes} bytes` : undefined, img.filename, img.source === "video_poster" ? "video poster frame" : undefined]
          .filter(Boolean).join(" | ");
        if (img.ok && img.data) {
          content.push({ type: "text", text: truncateText(`Image ${n}/${res.images.length}: ${label}`) });
          content.push({ type: "image", data: img.data, mimeType: "image/jpeg" });
        } else {
          content.push({ type: "text", text: truncateText(`Image ${n}/${res.images.length}: ${img.id} could not be shown (${img.errorCode ?? "internal"}): ${img.error ?? "unknown error"}`) });
        }
      }
      const shown = res.images.filter((i) => i.ok).length;
      const summary = [
        `${shown} of ${res.images.length} image(s) shown, ${res.totalBytes} bytes in total.`,
        res.reduced ? `Images were made smaller to fit the budget (longest side ${res.maxDimension}px, quality ${res.quality.toFixed(2)}).` : "",
      ].filter(Boolean).join(" ");
      content.push({ type: "text", text: summary });
      // Structured content carries no image bytes.
      const images = res.images.map(({ data: _data, ...rest }) => rest);
      const structuredContent = { images, shown, totalBytes: res.totalBytes, reduced: res.reduced, maxDimension: res.maxDimension, quality: res.quality };
      if (shown === 0) return { isError: true, content, structuredContent: { error: "failed", message: "No image could be shown.", ...structuredContent } };
      return { content, structuredContent };
    },
  }),
  defineTool({
    name: "photos_search_text",
    title: "Search text inside photos",
    description:
      "Find photos whose pixels contain given words (receipts, signs, screenshots, documents) using on-device OCR (Apple Vision, no network, iCloud-only originals are skipped). Case and accent insensitive; every word of `query` must appear. " +
      "A scope is REQUIRED (from/to, albumId, ids, or `text` to pre-filter with Photos' keywords/places/scenes): OCR runs on demand over that scope, never over the whole library. " +
      "With useLibraryIndex=true (default, needs the Photos library database) the text index Photos keeps itself is queried first: those matches come back at once with source \"photos_index\" (no download, no scan, no snippet; the index holds approximate words and misses some), then, within maxNewScans, Vision scans the other candidates (matches with source \"vision\" and a text snippet). Images found by the index are not scanned again. Use useLibraryIndex=false for Vision only. " +
      "It works in resumable batches: at most maxNewScans (default 40, max 200) new images are read per call; results are cached on disk (~/Library/Caches/icloud-mcp-server/photos-ocr.sqlite, keyed by asset id + modification date) unless apps.photos.ocrCache=false. " +
      "The result reports scanned, fromCache and remaining: when remaining > 0, call again with the same arguments to continue. Videos are ignored. Read-only: nothing in the library changes; the cache only stores text read from your photos.",
    inputSchema: {
      query: z.string().min(1).max(200).describe("Words to find inside the images."),
      from: iso("Start, ISO 8601 date or date-time (inclusive)."),
      to: iso("End, ISO 8601 date or date-time (exclusive; a bare date includes that day)."),
      albumId: idField.optional().describe("Album id."),
      ids: z.array(idField).min(1).max(200).optional().describe("Explicit asset ids to scan."),
      text: z.string().min(1).max(200).optional().describe("Pre-filter: keywords, captions, titles, file names, places, scenes, Photos' recognized text."),
      useLibraryIndex: z.boolean().default(true).describe("Query Photos' own text index first (instant, approximate), then scan the rest with Vision."),
      maxNewScans: z.number().int().min(0).max(200).default(40).describe("New images to OCR in this call."),
      maxCandidates: z.number().int().min(1).max(10000).default(2000).describe("Candidate images considered (newest first)."),
      limit: z.number().int().min(1).max(100).default(25).describe("Matches returned."),
    },
    annotations: { title: "Search text inside photos", ...READ, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).searchText(args);
      const lines = res.matches.map((m) => `${m.id} | ${m.creationDate ?? "?"} | ${m.filename ?? ""} | ${m.source === "photos_index" ? "[photos_index]" : m.snippet}${m.source === "photos_index" || m.cached ? "" : " | new scan"}`);
      const head = `${res.matches.length} match(es)${res.hasMoreMatches ? " (more: raise limit)" : ""}. ${res.fromLibraryIndex !== undefined ? `From Photos index ${res.fromLibraryIndex}. ` : ""}Candidates ${res.candidates}, scanned ${res.scanned}, from cache ${res.fromCache}, remaining ${res.remaining}${res.remaining > 0 ? " (call again to continue)" : ""}.`;
      return ok({ ...res }, `${head}${res.notes?.length ? `\n${res.notes.join("\n")}` : ""}\n${lines.join("\n")}`);
    },
  }),
  defineTool({
    name: "photos_read_text",
    title: "Read text in photos",
    description:
      "Read the text visible in 1 to 10 specific photos with on-device OCR (Apple Vision, automatic language detection unless `languages` is given). Returns the text per image (and optionally lines with confidence). " +
      "Results of the default scan are cached on disk (apps.photos.ocrCache); refresh=true rescans. Images only (a video is refused per item). iCloud-only originals are not downloaded unless allowNetwork=true (network). Read-only.",
    inputSchema: {
      ids: z.array(idField).min(1).max(10).describe("1 to 10 asset ids."),
      level: z.enum(["accurate", "fast"]).default("accurate").describe("Vision recognition level."),
      languages: z.array(z.string().min(2).max(20)).max(8).optional().describe("Language hints such as fr-FR, en-US (default: automatic)."),
      includeLines: z.boolean().default(false).describe("Also return each recognized line with its confidence (skips the cache)."),
      maxChars: z.number().int().min(100).max(50000).default(6000).describe("Maximum characters of text per image."),
      refresh: z.boolean().default(false).describe("Ignore the cache and rescan."),
      allowNetwork: z.boolean().default(false).describe("Download iCloud-only originals when needed."),
    },
    annotations: { title: "Read text in photos", ...READ, openWorldHint: true },
    write: false,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).readText(args);
      const text = res.results
        .map((r) => (r.ok ? `--- ${r.id}${r.language ? ` [${r.language}]` : ""}${r.cached ? " (cached)" : ""}\n${r.text || "(no text found)"}${r.truncated ? "\n[text truncated: raise maxChars]" : ""}` : `--- ${r.id}\nerror (${r.errorCode}): ${r.error}`))
        .join("\n");
      return ok({ ...res }, text);
    },
  }),
  defineTool({
    name: "photos_list_people",
    title: "List recognized people",
    description:
      "List the named people Photos recognized (id, name, number of photos). Filter by name substring or minimum photo count. Use the names with photos_search `people`. Reads the Photos library database (needs Full Disk Access). Read-only.",
    inputSchema: {
      name: z.string().min(1).max(100).optional().describe("Name contains (case insensitive)."),
      minAssets: z.number().int().min(1).max(1_000_000).optional().describe("Only people with at least this many photos."),
      limit: z.number().int().min(1).max(200).default(50).describe("Maximum results (default 50)."),
      offset: z.number().int().min(0).max(100000).default(0).describe("Results to skip."),
    },
    annotations: { title: "List recognized people", ...READ, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).listPeople(args);
      return ok({ ...res }, `${res.people.length} person(s)${res.hasMore ? " (more: use offset)" : ""}\n${res.people.map((p) => `${p.name} [${p.assetCount}] ${p.id}`).join("\n")}`);
    },
  }),
  defineTool({
    name: "photos_list_folders",
    title: "List photo folders",
    description:
      "Browse the folder tree of the Photos sidebar: folders and the albums inside a folder (kind tells which), with asset counts. Without parentId it lists the top level; depth (1-3) expands sub-folders. Use an album or folder id with photos_search (albumId / folderId). Read-only.",
    inputSchema: {
      parentId: idField.optional().describe("Folder id; omit for the top level."),
      depth: z.number().int().min(1).max(3).default(1).describe("Levels of sub-folders to expand."),
      limit: z.number().int().min(1).max(200).default(50).describe("Maximum entries per level (default 50)."),
      offset: z.number().int().min(0).max(100000).default(0).describe("Entries to skip at the first level."),
    },
    annotations: { title: "List photo folders", ...READ, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).listFolders(args);
      const lines = res.collections.flatMap((c) => collectionLine(c));
      return ok({ ...res }, `${res.collections.length} entr${res.collections.length === 1 ? "y" : "ies"}${res.hasMore ? " (more: use offset)" : ""}${res.access === "limited" ? `. ${LIMITED_NOTE}` : ""}\n${lines.join("\n")}`);
    },
  }),
  defineTool({
    name: "photos_list_memories",
    title: "List photo memories",
    description: "List the Memories generated by Photos (title, subtitle, date range, photo count). Use a memory id with photos_search `memoryId`. Read-only.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).default(25).describe("Maximum results (default 25)."),
      offset: z.number().int().min(0).max(100000).default(0).describe("Results to skip."),
    },
    annotations: { title: "List photo memories", ...READ, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).listMemories(args);
      return ok({ ...res }, `${res.memories.length} memor${res.memories.length === 1 ? "y" : "ies"}${res.hasMore ? " (more: use offset)" : ""}\n${res.memories.map((m) => `${m.title}${m.startDate ? ` (${m.startDate.slice(0, 10)}${m.endDate ? ` to ${m.endDate.slice(0, 10)}` : ""})` : ""}${m.assetCount !== undefined ? ` [${m.assetCount}]` : ""} ${m.id}`).join("\n")}`);
    },
  }),
  defineTool({
    name: "photos_find_duplicates",
    title: "Find duplicate photos",
    description:
      "List groups of duplicate photos (at least 2 assets each): those Photos itself flags as duplicates, and those sharing the same file signature. Each group has a reason and asset ids, with file name, date and size when details=true. Page with offset. Reads the Photos library database (needs Full Disk Access). Read-only: it never deletes anything; use photos_trash (if enabled) on ids you choose.",
    inputSchema: {
      limit: z.number().int().min(1).max(50).default(20).describe("Groups per page (default 20)."),
      offset: z.number().int().min(0).max(100000).default(0).describe("Groups to skip."),
      details: z.boolean().default(true).describe("Add file name, date and size for the assets (first 200)."),
    },
    annotations: { title: "Find duplicate photos", ...READ, openWorldHint: false },
    write: false,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).findDuplicates(args);
      const lines = res.groups.map((g, i) => `Group ${args.offset + i + 1} (${g.reason}): ${g.assets.length} assets\n${(g.details ?? g.assets.map((id) => ({ id }) as PhotoAsset)).map((a) => `  ${a.id}${"filename" in a && a.filename ? ` | ${a.filename}` : ""}${"creationDate" in a && a.creationDate ? ` | ${a.creationDate}` : ""}${"bytes" in a && a.bytes ? ` | ${a.bytes} bytes` : ""}`).join("\n")}`);
      return ok({ ...res }, `${res.groups.length} group(s)${res.hasMore ? " (more: use offset)" : ""}\n${lines.join("\n")}`);
    },
  }),
  defineTool({
    name: "photos_library_stats",
    title: "Photos library statistics",
    description:
      "Counts for the Photos library: assets, photos, videos, favorites, hidden, recently deleted, people, albums, memories, earliest and latest date, database size, which features this macOS version's library supports, and the OCR cache size. Reads the Photos library database (Full Disk Access); never prompts. Read-only.",
    inputSchema: {},
    annotations: { title: "Photos library statistics", ...READ, openWorldHint: false },
    write: false,
    async handler(_args, ctx) {
      const res = await backendFor(ctx.appConfig).libraryStats();
      return ok({ ...res });
    },
  }),
  // ---- writes: hidden in read-only mode ----
  defineTool({
    name: "photos_create_album",
    title: "Create a photo album",
    description:
      "WRITE: creates a new empty album in the Photos library (optionally inside a folder) and returns its id. Titles are not required to be unique, so calling it twice creates two albums. Does not touch any photo.",
    inputSchema: {
      title: z.string().min(1).max(255).describe("Album title."),
      folderId: idField.optional().describe("Folder id from photos_list_folders; omit for the top level."),
    },
    annotations: { title: "Create a photo album", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).createAlbum(args.title, args.folderId);
      return ok({ ...res }, `Created album "${res.title}" (${res.id}).`);
    },
  }),
  defineTool({
    name: "photos_add_to_album",
    title: "Add photos to an album",
    description:
      "WRITE: adds up to 500 photos to a user album (not smart or shared albums). Photos already in the album are left as they are (alreadyThere); unknown ids are listed in notFound. The photos stay in the library; nothing is copied or removed elsewhere. Calling it again with the same ids changes nothing.",
    inputSchema: {
      albumId: idField.describe("User album id from photos_list_albums."),
      ids: z.array(idField).min(1).max(500).describe("Asset ids to add (1-500)."),
    },
    annotations: { title: "Add photos to an album", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).addToAlbum(args.albumId, args.ids);
      return ok({ ...res }, `Added ${res.added}, already there ${res.alreadyThere}, not found ${res.notFound.length}.`);
    },
  }),
  defineTool({
    name: "photos_remove_from_album",
    title: "Remove photos from an album",
    description:
      "WRITE: removes up to 500 photos from a user album. This only takes them out of the album: the photos stay in the library and are never deleted. Photos that are not in the album are counted in notInAlbum. Calling it again changes nothing.",
    inputSchema: {
      albumId: idField.describe("User album id."),
      ids: z.array(idField).min(1).max(500).describe("Asset ids to remove from the album (1-500)."),
    },
    annotations: { title: "Remove photos from an album", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).removeFromAlbum(args.albumId, args.ids);
      return ok({ ...res }, `Removed ${res.removed} from the album, ${res.notInAlbum} were not in it. The photos remain in the library.`);
    },
  }),
  defineTool({
    name: "photos_set_favorite",
    title: "Set photos as favorite",
    description: "WRITE: marks up to 500 photos as favorite (favorite=true) or removes the favorite mark (favorite=false). Only the favorite flag changes. Calling it again with the same arguments changes nothing.",
    inputSchema: {
      ids: z.array(idField).min(1).max(500).describe("Asset ids (1-500)."),
      favorite: z.boolean().describe("true to favorite, false to unfavorite."),
    },
    annotations: { title: "Set photos as favorite", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).setFavorite(args.ids, args.favorite);
      return ok({ ...res }, `Updated ${res.updated} asset(s), not found ${res.notFound.length}.`);
    },
  }),
  defineTool({
    name: "photos_import",
    title: "Import a file into Photos",
    description:
      "WRITE: imports one image or video file (absolute path of an existing file) into the Photos library as a new asset, optionally adding it to a user album. The source file is never moved, modified or deleted. Calling it twice imports the file twice (Photos may show a duplicate). macOS may show a system confirmation.",
    inputSchema: {
      path: z.string().min(2).max(1024).describe("Absolute path of an existing image or video file."),
      albumId: idField.optional().describe("User album id to add the new asset to."),
    },
    annotations: { title: "Import a file into Photos", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    write: true,
    async handler(args, ctx) {
      const res = await backendFor(ctx.appConfig).importFile(args.path, args.albumId);
      return ok({ ...res }, `Imported ${res.filename} as ${res.id} (${res.mediaType}).`);
    },
  }),
  defineTool({
    name: "photos_trash",
    title: "Move photos to Recently Deleted",
    description:
      "DESTRUCTIVE WRITE: moves up to 100 photos or videos to the Recently Deleted album. They stay recoverable for 30 days from the Photos app; this tool never deletes permanently. Requires confirm=true, and apps.photos.allowDelete=true in the configuration. Ask the user before calling it. macOS may show a system confirmation. Calling it again with the same ids changes nothing.",
    inputSchema: {
      ids: z.array(idField).min(1).max(100).describe("Asset ids to move to Recently Deleted (1-100)."),
      confirm: z.boolean().describe("Must be true: confirms the user agreed to move these photos to Recently Deleted."),
    },
    annotations: { title: "Move photos to Recently Deleted", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    write: true,
    enabledWhen: (config) => (config.apps.photos as { allowDelete?: boolean }).allowDelete === true,
    async handler(args, ctx) {
      if (args.confirm !== true) throw new InvalidInputError("photos_trash needs confirm=true: it moves the photos to Recently Deleted (recoverable for 30 days).");
      const res = await backendFor(ctx.appConfig).trash({ ids: args.ids, confirm: true });
      return ok({ ...res }, `Moved ${res.trashed} asset(s) to Recently Deleted (recoverable for 30 days), not found ${res.notFound.length}.`);
    },
  }),
];

export const module: AppModule = {
  id: "photos",
  title: "Photos",
  tools,
  async status(config): Promise<ModuleStatus> {
    const appConfig = config.apps.photos as unknown as Record<string, unknown>;
    if (!resolveHelperPath()) {
      return { app: "photos", available: false, permission: "unknown", detail: "Swift helper not found.", fix: "Run `npm run build:helper` (or set APPLE_MCP_HELPER)." };
    }
    try {
      const a = (await backendFor(appConfig).authStatus()) as { status?: string; limited?: boolean };
      switch (a.status) {
        case "authorized": return { app: "photos", available: true, permission: "granted", detail: "Photos access: full." };
        case "limited": return { app: "photos", available: true, permission: "granted", detail: "Photos access is Limited: only user-selected photos are visible.", fix: "For the whole library choose Full Access in System Settings > Privacy & Security > Photos." };
        case "not_determined": return { app: "photos", available: true, permission: "unknown", detail: "Photos access has not been requested yet.", fix: PHOTOS_PERMISSION_FIX };
        case "denied":
        case "restricted": return { app: "photos", available: true, permission: "denied", detail: `Photos access is ${a.status}.`, fix: PHOTOS_PERMISSION_FIX };
        default: return { app: "photos", available: true, permission: "unknown", detail: "Authorization status unavailable (dry run)." };
      }
    } catch (err) {
      return { app: "photos", available: false, permission: "unknown", detail: err instanceof Error ? err.message : String(err), fix: "Run `npm run build:helper`." };
    }
  },
};
module.tools.push(statusTool("photos", () => module));
