# Photos module design

## Decision: PhotoKit first, SQLite as a read-only complement

Assets, albums, export, images, EXIF, OCR on demand and every write go through PhotoKit in the Swift helper (`photos.*` commands). `Photos.sqlite` is NOT used for any of that. It was first ruled out entirely; the reasons below still hold for those jobs, but PhotoKit exposes no named people, keywords, captions, place names, scenes, memories, duplicates or fast geographic filter, so a read-only complement was added (see "SQLite complement" at the end).

Why not SQLite as the main path, checked on a current macOS (read-only open, aggregate queries only):

- The place information Photos computed is stored as one binary NSKeyedArchiver plist per asset (`ZADDITIONALASSETATTRIBUTES.ZREVERSELOCATIONDATA`); there is no place-name table. Using it means decoding an undocumented archive that changes between macOS versions.
- Only a fraction of assets carry it, and only assets with GPS can be placed anyway, so it adds nothing to a radius filter.
- Known failure modes of that route in other projects: stale data because the WAL is ignored when the file is copied, copies refused under TCC, and writes through AppleScript without an Automation prompt. PhotoKit has none of these and handles iCloud (`PHAssetResourceManager`, `isNetworkAccessAllowed`).
- Reading it needs Full Disk Access on top of Photos access.

So: PhotoKit stays the source of truth for assets and the only writer; the SQLite complement below only answers questions PhotoKit cannot.

## Places

`latitude` + `longitude` + `radiusKm` filter by great-circle distance in memory (PhotoKit has no geographic predicate). `place` is geocoded with `CLGeocoder` (Apple's service, network); this is why `photos_search` has `openWorldHint: true`. A scan cap protects huge libraries (`scanLimited` in the result).

## Authorization

- `photos.authStatus`: passive (`PHPhotoLibrary.authorizationStatus`), used by `photos_status`. It never prompts.
- `photos.requestAccess`: explicit prompt. Not an MCP tool. Run it once from the app that hosts the server: `apple-mcp grant photos` (or send `{}` to `apple-mcp-helper photos.requestAccess`).
- Tools raise `permission_denied` with the System Settings > Privacy & Security > Photos instruction. "Limited" access works but only exposes the photos the user picked; results carry `access: "limited"` and say so.

## Export

Written only inside `apps.photos.exportDir` (default: a dedicated folder under the system temp directory, mode 0700). The caller can only pass a plain `fileName`: any `/`, `\`, `..` or absolute path is refused in TypeScript, and the helper re-checks that the resolved file sits directly in the directory. `maxBytes` (default 50 MiB) is enforced while streaming; `maxDimension` re-encodes to JPEG; videos need `allowVideo`. iCloud originals are downloaded with a timeout and cancelled on expiry with a clear error. The library is never modified.

## Backends

`PhotosBackend` (`backend.ts`) is plain JSON-serializable types. `native.ts` implements it with the helper and `createNativeBackend(config)` works without the MCP server. `index.ts` picks the backend from `apps.photos.backend` (default `native`); an iCloud backend can implement the same interface.

## Tests

`APPLE_MCP_HELPER_FAKE=1` makes the helper use an in-memory synthetic library (fixed dates, places, albums, an iCloud-only asset) and draw small synthetic PNG/JPEG files. `APPLE_MCP_HELPER_FAKE_ACCESS=denied|limited|not_determined|restricted` simulates authorization states. Tests skip when no helper binary supports it.

## Known limits

- `icloudOnly` and the byte size use the long-standing but undocumented `locallyAvailable` / `fileSize` keys of `PHAssetResource`; they are `undefined` if absent.
- The PhotoKit store is covered by compilation and the passive status check only; it was not exercised against a real library in automated tests.

## Deep tools (TypeScript layer)

- Search planning (`native.ts`): predicates answered by the read-only library database (`library-db.ts`: people, text, place names, radius, memories) return id lists capped at 20000 (`idsCapped`); they are intersected smallest first and the result is passed to the helper as `ids`, which applies the remaining PhotoKit filters, sorting and paging. An empty intersection never calls the helper. Folder and memory fallbacks go through PhotoKit with a 5000-asset budget. With `APPLE_MCP_HELPER_FAKE=1` the real database is never opened.
- `photos_view` (`view.ts`): the helper writes JPEGs into a private `mkdtemp` folder (0700) that is removed in a `finally`; images are returned as MCP `image` blocks, never in `structuredContent`. Per-image budget = `maxTotalBytes / count`; if the total is still over, the batch is redone smaller (3 times), then the later images are refused. `snake.ts` and `truncateText` leave non-text blocks untouched.
- OCR (`ocr.ts`, `ocr-cache.ts`): Vision runs in the helper; results are cached in `~/Library/Caches/icloud-mcp-server/photos-ocr.sqlite` (folder 0700), key id + modificationDate, accent and case insensitive word search. `photos_search_text` requires a scope and scans at most `maxNewScans` images per call (`scanned` / `fromCache` / `remaining`). `search` results carry no `modificationDate`, so a cache hit is validated by it only when the helper provides it; otherwise the id alone is trusted (use `photos_read_text` with `refresh`).
- Writes are `write: true` (hidden in read-only mode); `photos_trash` also needs `apps.photos.allowDelete`, `confirm=true`, and only moves to Recently Deleted.

## SQLite complement (`library-db.ts`, read-only)

Why: PhotoKit exposes no named people, keywords, captions, the place names Photos already resolved, scene classification, memories' content, Photos' own duplicate detection, or a geographic predicate. The helper can only scan every asset in memory. `library-db.ts` implements `PhotosLibraryDb` (identifiers: `ZASSET.ZUUID` <-> `UUID/L0/001`) and returns PhotoKit local identifiers, which the TS layer intersects and passes to the helper as `ids`.

How it opens: `openReadOnly` from `lib/sqlite.ts` (read-only, `query_only`, WAL read in place; nothing is copied, nothing written) on `~/Pictures/Photos Library.photoslibrary/database/Photos.sqlite`, plus `database/search/psi.sqlite` (Photos' own search index). Full Disk Access is needed; a denied open becomes `PermissionNeededError` (SQLite reports it only as "unable to open database file", so a plain `open(2)` probe separates EACCES/EPERM from a corrupt file). A missing library raises `InvalidInputError`; `available()` never throws and reports why. Handles are opened lazily and a failed open is not cached, so granting access later works.

Every method checks the tables and columns it needs (`library-db-schema.ts`). Core Data entity numbers in join-table names (`Z_1KEYWORDS`/`Z_1ASSETATTRIBUTES`/`Z_52KEYWORDS`, `Z_3MEMORIESBEING...ASSETS`/`Z_56MEMORIESBEING...`) change between macOS versions, so they are discovered from `sqlite_master` and validated as identifiers, never hard coded. A missing piece sets the matching `available().schema.<flag>` to false and the method throws `InvalidInputError("<feature> is not available in this Photos library version")`. `assetMeta` is the exception: it returns the parts it can and omits the rest.

Rules for all queries: parameterised, `LIMIT`ed (max 5000), indexes that exist, no Node-side scans of the library. Trashed assets are always excluded, hidden ones too unless `includeHidden: true` (optional extra on the asset-returning methods). Results are newest first (`ZDATECREATED`). Core Data seconds since 2001-01-01 are converted to ISO 8601 UTC; a bare `YYYY-MM-DD` as `to` means "through the end of that day".

What is read, per method (verified on library schema version 5001, macOS 26):

| Method | Source | Notes |
|---|---|---|
| `available` | table/column introspection of both files | flags: people, keywords, captions(+titles), places (needs psi + reverse-location column), memories, search index, duplicates |
| `stats` | `ZASSET` (kind, favorite, hidden, trashed, date), `ZPERSON`, `ZGENERICALBUM` (`ZKIND=2`, user albums), `ZMEMORY` | `assets/photos/videos/favorites/earliest/latest` count live assets only; `hidden` and `trashed` are separate |
| `people` | `ZPERSON` + `ZDETECTEDFACE` + `ZASSET` | only persons with a name (`ZFULLNAME`, else `ZDISPLAYNAME`); persons merged into another (`ZMERGETARGETPERSON`) are folded into it; faces in the trash ignored. `kind` is `person` for detection type 1, otherwise `detection_type_<n>` (other types are not documented, not guessed) |
| `assetsOfPeople` | same, via `ZDETECTEDFACE(ZPERSONFORFACE, ZASSETFORFACE)` index | names: exact (case-insensitive) match first, else substring; `match: all` = one group of persons per requested name/id, every group present on the asset |
| `searchText` keyword | `ZKEYWORD` + the discovered keyword join table | substring, case-insensitive for ASCII |
| `searchText` caption / title / filename | `ZASSETDESCRIPTION.ZLONGDESCRIPTION`, `ZADDITIONALASSETATTRIBUTES.ZTITLE`, `ZASSET.ZFILENAME` and `ZORIGINALFILENAME` | substring; `%` and `_` are literal |
| `searchText` place, `assetsNearPlaceName` | `psi.sqlite`: `groups` categories 1..14 (reverse-geocoded place strings: neighbourhood, city, state, country...) joined through `ga` and `assets` | matches at the start of the string or of a word; accents folded; no network |
| `searchText` scene | `psi.sqlite` category 1500 | the label is Photos' own, in the system language. `ZSCENECLASSIFICATION` only holds opaque 64-bit ids, the label table is not in the database |
| `searchText` ocr | `psi.sqlite` category 1203 (indexed words of the text Photos recognised) | every query word must prefix-match a word of the same asset (query split on spaces only: Photos indexes "e-mail" as one word) |
| `assetsInRadius` | `ZASSET.ZLATITUDE/ZLONGITUDE`: bounding box in SQL (antimeridian and poles handled), then exact haversine | Photos stores -180 for "no location": excluded. Photos also has an R-tree (`Z_RT_Asset_boundedByRect`); not needed, a plain box over 25k rows takes ~5 ms |
| `assetMeta` | people from faces, keywords, caption, title, `ZREVERSELOCATIONDATA` (decoded), psi scene labels and OCR words | place names come from the per-asset NSKeyedArchiver (`PLRevGeoLocationInfo`: postal address + place infos), decoded with the notes `bplist` reader; unknown shape returns no names instead of guessing |
| `memories`, `assetsOfMemory` | `ZMEMORY` (not rejected, `ZPENDINGSTATE = 0`) + curated and extended-curated (and user-curated if present) join tables | `assetCount` counts live assets; id is `ZMEMORY.ZUUID` |
| `duplicates` | (1) `photos_duplicate_flag`: `ZASSET.ZDUPLICATE{METADATA,PERCEPTUAL}MATCHINGALBUM` -> `ZGENERICALBUM` groups Photos itself built; (2) `same_file_signature`: identical `ZADDITIONALASSETATTRIBUTES.ZORIGINALSTABLEHASH` (indexed) | groups of >= 2 live assets, flagged ones first, signature groups newest first; the two kinds can overlap |

Not provided (limits, on purpose):
- Full OCR text. Photos keeps it in `ZCHARACTERRECOGNITIONATTRIBUTES.ZCHARACTERRECOGNITIONDATA`: a bplist whose payload is LZFSE-compressed (`bvx2`) in a private Vision/CoreRecognition format. Node cannot decompress LZFSE and the layout is undocumented, so it is not decoded. Only the indexed words are used (`ocr` field and `assetMeta.ocrText`, which is those words joined by spaces: normalised, unordered, capped). The on-demand Vision OCR of the helper remains the way to get real text and positions.
- `psi.sqlite` is rebuilt by Photos in the background: assets added recently may be missing from place / scene / OCR results until Photos indexes them. `ZMEMORY` states other than `ZPENDINGSTATE = 0` are treated as not yet shown.
- Names are never cached or logged; nothing here is written to disk.

Tests: `test/native/photos.librarydb.test.ts` builds a synthetic library (same table and column names, written with `node:sqlite` in the temp directory, including a hand-built reverse-location archive) and checks every method, the schema-variant errors, a permission failure and a 40 000-asset timing bound. The real library is never copied or committed.
