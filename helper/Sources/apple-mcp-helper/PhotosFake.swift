// Synthetic Photos store, deep commands (APPLE_MCP_HELPER_FAKE=1). Deterministic data, never touches a real library.
// Writes persist only when APPLE_MCP_HELPER_FAKE_STATE=<path to a JSON file> is set (albums, album membership,
// favorites, imported assets, trash); otherwise they answer as if applied and forget everything on exit.
import Foundation
import Photos
import ImageIO
import UniformTypeIdentifiers

struct PhotosFakeState: Codable, Sendable {
    struct Album: Codable, Sendable { var id: String; var title: String; var folderId: String? }
    struct Imported: Codable, Sendable { var id: String; var filename: String; var mediaType: String }
    var albums: [Album] = []
    var albumAssets: [String: [String]] = [:]     // full membership of every album touched by a write
    var favorites: [String: Bool] = [:]
    var imported: [Imported] = []
    var trashed: [String] = []

    init() {}
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        albums = try c.decodeIfPresent([Album].self, forKey: .albums) ?? []
        albumAssets = try c.decodeIfPresent([String: [String]].self, forKey: .albumAssets) ?? [:]
        favorites = try c.decodeIfPresent([String: Bool].self, forKey: .favorites) ?? [:]
        imported = try c.decodeIfPresent([Imported].self, forKey: .imported) ?? []
        trashed = try c.decodeIfPresent([String].self, forKey: .trashed) ?? []
    }
}

extension PhotosFakeStore {
    static let folders: [(id: String, title: String)] = [("fake-folder-trips", "Trips")]
    static let albumFolder: [String: String] = ["fake-album-holidays": "fake-folder-trips"]
    static let extraSmart: [(id: String, title: String, subtype: String)] = [
        ("fake-smart-favorites", "Favorites", "favorites"), ("fake-smart-selfies", "Selfies", "selfies"),
    ]
    static let memories: [(id: String, title: String, subtitle: String, start: String, end: String, assets: [String])] = [
        ("fake-memory-001", "Spring in Paris", "Paris", "2024-03-10T00:00:00Z", "2024-03-11T23:59:59Z", ["fake-asset-001", "fake-asset-002"]),
        ("fake-memory-002", "Early summer", "Lyon", "2024-06-01T00:00:00Z", "2024-06-02T23:59:59Z", ["fake-asset-003", "fake-asset-004"]),
    ]
    static let importedDate = "2026-01-01T00:00:00Z"

    // MARK: state

    func fakeState() -> PhotosFakeState {
        guard let p = ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE_STATE"], !p.isEmpty,
              let data = FileManager.default.contents(atPath: p), !data.isEmpty,
              let st = try? JSONDecoder().decode(PhotosFakeState.self, from: data) else { return PhotosFakeState() }
        return st
    }

    func saveFakeState(_ st: PhotosFakeState) throws {
        guard let p = ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE_STATE"], !p.isEmpty else { return }
        let enc = JSONEncoder(); enc.outputFormatting = [.sortedKeys]
        do { try enc.encode(st).write(to: URL(fileURLWithPath: p), options: .atomic) }
        catch { throw HelperError(code: .internal_error, message: "Cannot write the synthetic state file: \(error.localizedDescription)") }
    }

    func allAlbums() -> [(id: String, title: String, kind: String)] {
        Self.albums + fakeState().albums.map { ($0.id, $0.title, "user") }
    }

    /// Ids of the assets in an album: the overlay written by a previous call, else the built-in membership.
    private func members(_ albumId: String, _ st: PhotosFakeState) -> [String] {
        st.albumAssets[albumId] ?? Self.assets.filter { $0.albums.contains(albumId) }.map { $0.id }
    }

    /// Built-in assets plus imported ones, minus trashed, with favorites and album membership applied (hidden ones included).
    func allAssets() -> [PhotosFakeAsset] {
        let st = fakeState()
        var out = Self.assets
        for imp in st.imported {
            let video = imp.mediaType == "video"
            out.append(PhotosFakeAsset(id: imp.id, date: Self.importedDate, w: 640, h: 480, video: video, screenshot: false, favorite: false, lat: nil, lon: nil,
                                       filename: imp.filename, albums: [], icloudOnly: false, duration: video ? 1.0 : nil))
        }
        let albumIds = Self.albums.map { $0.id } + st.albums.map { $0.id }
        let trashed = Set(st.trashed)
        return out.filter { !trashed.contains($0.id) }.map { a in
            let membership = Dictionary(uniqueKeysWithValues: albumIds.map { ($0, Set(members($0, st))) })
            return PhotosFakeAsset(id: a.id, date: a.date, w: a.w, h: a.h, video: a.video, screenshot: a.screenshot,
                                   favorite: st.favorites[a.id] ?? a.favorite, lat: a.lat, lon: a.lon, filename: a.filename,
                                   albums: albumIds.filter { membership[$0]?.contains(a.id) ?? false }, icloudOnly: a.icloudOnly, duration: a.duration,
                                   subtypes: a.subtypes, edited: a.edited, hidden: a.hidden, burstId: a.burstId)
        }
    }

    private func visible(_ st: PhotosFakeState) -> [PhotosFakeAsset] { allAssets().filter { !$0.hidden } }

    private func userAlbumCheck(_ id: String) throws {
        if Self.extraSmart.contains(where: { $0.id == id }) { throw HelperError.invalid("Smart albums are computed by Photos and cannot be edited") }
        guard let al = allAlbums().first(where: { $0.id == id }) else { throw HelperError.notFound("Album not found: \(id)") }
        if al.kind == "smart" { throw HelperError.invalid("Smart albums are computed by Photos and cannot be edited") }
        if al.kind != "user" { throw HelperError.invalid("This album is read-only (shared or synced albums cannot be edited here)") }
    }

    // MARK: photos.collections / collectionAssets

    func collections(_ r: PhotosCollectionsRequest) async throws -> PhotosCollectionsResponse {
        let acc = try photosRequireAccess(authStatus())
        let limit = r.limit ?? 100, offset = r.offset ?? 0
        let st = fakeState()
        let live = visible(st)
        func count(_ ids: [String]) -> Int { let s = Set(ids); return live.filter { s.contains($0.id) }.count }
        var items: [PhotosCollectionInfo] = []
        switch r.kind {
        case "folder", "album":
            if let p = r.parentId, !Self.folders.contains(where: { $0.id == p }) { throw HelperError.notFound("Folder not found: \(p)") }
            if r.kind == "folder" && r.parentId == nil {
                for f in Self.folders { items.append(PhotosCollectionInfo(id: f.id, title: f.title, kind: "folder", subtype: "regular")) }
            }
            for al in allAlbums() where al.kind != "smart" {
                let folder = Self.albumFolder[al.id] ?? st.albums.first(where: { $0.id == al.id })?.folderId
                guard folder == r.parentId else { continue }
                items.append(PhotosCollectionInfo(id: al.id, title: al.title, kind: "album", subtype: al.kind == "shared" ? "shared" : "regular",
                                                  assetCount: count(members(al.id, st)), estimated: false, parentId: r.parentId))
            }
        case "smart_album":
            for al in allAlbums() where al.kind == "smart" {
                items.append(PhotosCollectionInfo(id: al.id, title: al.title, kind: "smart_album", subtype: "screenshots", assetCount: count(members(al.id, st)), estimated: false))
            }
            for s in Self.extraSmart {
                let ids = live.filter { s.subtype == "favorites" ? $0.favorite : $0.subtypes.contains("selfie") }.map { $0.id }
                items.append(PhotosCollectionInfo(id: s.id, title: s.title, kind: "smart_album", subtype: s.subtype, assetCount: ids.count, estimated: false))
            }
        case "memory":
            for m in Self.memories {
                items.append(PhotosCollectionInfo(id: m.id, title: m.title, kind: "memory", assetCount: count(m.assets), estimated: false,
                                                  startDate: parseISO8601(m.start), endDate: parseISO8601(m.end), subtitle: m.subtitle))
            }
        default:
            throw HelperError.invalid("Memories and moments are not exposed by PhotoKit on macOS (PHCollectionList has no memory type here); read memories from the Photos library database instead.")
        }
        return PhotosCollectionsResponse(access: acc, collections: Array(items.dropFirst(offset).prefix(limit)), hasMore: items.count > offset + limit)
    }

    func collectionAssets(_ r: PhotosCollectionAssetsRequest) async throws -> PhotosSearchResponse {
        let acc = try photosRequireAccess(authStatus())
        let st = fakeState()
        let live = visible(st)
        let ids: Set<String>
        if allAlbums().contains(where: { $0.id == r.id }) { ids = Set(members(r.id, st)) }
        else if let s = Self.extraSmart.first(where: { $0.id == r.id }) { ids = Set(live.filter { s.subtype == "favorites" ? $0.favorite : $0.subtypes.contains("selfie") }.map { $0.id }) }
        else if let m = Self.memories.first(where: { $0.id == r.id }) { ids = Set(m.assets) }
        else { throw HelperError.notFound("Collection not found: \(r.id)") }
        let asc = (r.sort ?? "date_desc") == "date_asc"
        let items = live.filter { ids.contains($0.id) }.sorted { asc ? $0.date < $1.date : $0.date > $1.date }
        let offset = r.offset ?? 0, limit = r.limit ?? 25
        let page = Array(items.dropFirst(offset).prefix(limit))
        return PhotosSearchResponse(access: acc, assets: page.map { info($0) }, hasMore: items.count > offset + limit, scanLimited: false)
    }

    // MARK: photos.image / ocr / exif

    private func fakeCGImage(_ a: PhotosFakeAsset) throws -> CGImage {
        let (w, h) = photosScaled(a.w, a.h, maxDim: 256)
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw HelperError(code: .internal_error, message: "Cannot create bitmap")
        }
        let seed = Double(a.id.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) % 997 }) / 997.0
        ctx.setFillColor(CGColor(red: 0.2 + 0.5 * seed, green: 0.5, blue: 0.9 - 0.5 * seed, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1)); ctx.fill(CGRect(x: w / 4, y: h / 4, width: w / 2, height: h / 2))
        guard let img = ctx.makeImage() else { throw HelperError(code: .internal_error, message: "Cannot render image") }
        return img
    }

    func image(_ r: PhotosImageRequest) async throws -> PhotosImageResponse {
        _ = try photosRequireAccess(authStatus())
        _ = try photosResolveTarget(dir: r.dir, stem: "probe", ext: "jpg")
        let all = allAssets()
        var out: [PhotosImageItem] = []
        for (i, id) in r.ids.enumerated() {
            guard let a = all.first(where: { $0.id == id }) else { out.append(PhotosImageItem(id: id, ok: false, error: "Asset not found: \(id)", errorCode: "not_found")); continue }
            if a.icloudOnly && !(r.allowNetwork ?? true) {
                out.append(PhotosImageItem(id: id, ok: false, error: "The full image is only in iCloud and network access is not allowed.", errorCode: "icloud_only")); continue
            }
            do {
                out.append(photosImageItem(index: i, id: id, dir: r.dir, cg: try fakeCGImage(a), source: a.video ? "video_poster" : "photo",
                                           maxDim: r.maxDimension ?? 1568, quality: r.quality ?? 0.8, maxBytes: r.maxBytes ?? 4 * 1024 * 1024))
            } catch {
                let f = photosItemFailure(error)
                out.append(PhotosImageItem(id: id, ok: false, error: f.message, errorCode: f.code))
            }
        }
        return PhotosImageResponse(images: out)
    }

    func ocr(_ r: PhotosOcrRequest) async throws -> PhotosOcrResponse {
        _ = try photosRequireAccess(authStatus())
        let all = allAssets()
        let out: [PhotosOcrItem] = r.ids.map { id in
            guard let a = all.first(where: { $0.id == id }) else { return PhotosOcrItem(id: id, ok: false, error: "Asset not found: \(id)", errorCode: "not_found") }
            if a.video { return PhotosOcrItem(id: id, ok: false, error: "OCR only reads images, not videos or audio", errorCode: "unsupported") }
            if a.icloudOnly && !(r.allowNetwork ?? false) {
                return PhotosOcrItem(id: id, ok: false, error: "The full image is only in iCloud and network access is not allowed.", errorCode: "icloud_only")
            }
            let text = "FAKE TEXT \(a.filename)"
            return PhotosOcrItem(id: id, ok: true, text: text, lines: [PhotosOcrLine(text: text, confidence: 0.9)], language: "en", modificationDate: parseISO8601(a.date))
        }
        return PhotosOcrResponse(results: out)
    }

    func exif(_ r: PhotosExifRequest) async throws -> PhotosExifResponse {
        _ = try photosRequireAccess(authStatus())
        guard let a = allAssets().first(where: { $0.id == r.id }) else { throw HelperError.notFound("Asset not found: \(r.id)") }
        if a.video { throw HelperError.invalid("EXIF is only read from photos, not videos or audio") }
        if a.icloudOnly && !(r.allowNetwork ?? true) { throw HelperError.invalid("The original is only in iCloud and allowNetwork is false.") }
        // Build a tiny JPEG carrying synthetic metadata and read it back with the real parser.
        let f = DateFormatter(); f.locale = Locale(identifier: "en_US_POSIX"); f.timeZone = TimeZone(identifier: "UTC"); f.dateFormat = "yyyy:MM:dd HH:mm:ss"
        var exif: [CFString: Any] = [
            kCGImagePropertyExifLensModel: "FakeLens 24mm", kCGImagePropertyExifISOSpeedRatings: [100], kCGImagePropertyExifFNumber: 1.8,
            kCGImagePropertyExifExposureTime: 0.008, kCGImagePropertyExifFocalLength: 6.9, kCGImagePropertyExifFocalLenIn35mmFilm: 24,
            kCGImagePropertyExifFlash: 0, kCGImagePropertyExifMeteringMode: 5, kCGImagePropertyExifExposureProgram: 2,
            kCGImagePropertyExifDateTimeOriginal: f.string(from: parseISO8601(a.date)!),
        ]
        exif["OffsetTimeOriginal" as CFString] = "+00:00"
        var props: [CFString: Any] = [
            kCGImagePropertyExifDictionary: exif,
            kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "FakeCam", kCGImagePropertyTIFFModel: "FC-1", kCGImagePropertyTIFFSoftware: "FakeOS 1.0"],
            kCGImagePropertyOrientation: 1,
        ]
        if let la = a.lat, let lo = a.lon {
            props[kCGImagePropertyGPSDictionary] = [
                kCGImagePropertyGPSLatitude: abs(la), kCGImagePropertyGPSLatitudeRef: la < 0 ? "S" : "N",
                kCGImagePropertyGPSLongitude: abs(lo), kCGImagePropertyGPSLongitudeRef: lo < 0 ? "W" : "E",
                kCGImagePropertyGPSAltitude: 35.0, kCGImagePropertyGPSAltitudeRef: 0, kCGImagePropertyGPSSpeed: 0.0, kCGImagePropertyGPSImgDirection: 90.0,
            ] as [CFString: Any]
        }
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { throw HelperError(code: .internal_error, message: "Cannot build the synthetic image") }
        CGImageDestinationAddImage(dest, try fakeCGImage(a), props as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { throw HelperError(code: .internal_error, message: "Cannot build the synthetic image") }
        var out = try photosParseExif(id: a.id, data: data as Data, fallbackSize: (a.w, a.h))
        out.pixelWidth = a.w; out.pixelHeight = a.h; out.fileSizeBytes = Int64(a.w * a.h / 4)
        return out
    }

    // MARK: writes

    func createAlbum(_ r: PhotosCreateAlbumRequest) async throws -> PhotosCreateAlbumResponse {
        _ = try photosRequireAccess(authStatus())
        if let f = r.folderId, !Self.folders.contains(where: { $0.id == f }) { throw HelperError.notFound("Folder not found: \(f)") }
        var st = fakeState()
        let title = r.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = String(format: "fake-album-new-%03d", st.albums.count + 1)
        st.albums.append(.init(id: id, title: title, folderId: r.folderId))
        st.albumAssets[id] = []
        try saveFakeState(st)
        return PhotosCreateAlbumResponse(id: id, title: title)
    }

    func addToAlbum(_ r: PhotosAlbumItemsRequest) async throws -> PhotosAddToAlbumResponse {
        _ = try photosRequireAccess(authStatus())
        try userAlbumCheck(r.albumId)
        var st = fakeState()
        let known = Set(allAssets().map { $0.id })
        var seen = Set<String>()
        let unique = r.ids.filter { seen.insert($0).inserted }
        var current = members(r.albumId, st)
        let have = Set(current)
        let found = unique.filter { known.contains($0) }
        let toAdd = found.filter { !have.contains($0) }
        current.append(contentsOf: toAdd)
        st.albumAssets[r.albumId] = current
        try saveFakeState(st)
        return PhotosAddToAlbumResponse(albumId: r.albumId, added: toAdd.count, alreadyThere: found.count - toAdd.count, notFound: unique.filter { !known.contains($0) })
    }

    func removeFromAlbum(_ r: PhotosAlbumItemsRequest) async throws -> PhotosRemoveFromAlbumResponse {
        _ = try photosRequireAccess(authStatus())
        try userAlbumCheck(r.albumId)
        var st = fakeState()
        var seen = Set<String>()
        let unique = r.ids.filter { seen.insert($0).inserted }
        let current = members(r.albumId, st)
        let have = Set(current)
        let toRemove = Set(unique.filter { have.contains($0) })
        st.albumAssets[r.albumId] = current.filter { !toRemove.contains($0) }
        try saveFakeState(st)
        return PhotosRemoveFromAlbumResponse(albumId: r.albumId, removed: toRemove.count, notInAlbum: unique.count - toRemove.count)
    }

    func setFavorite(_ r: PhotosSetFavoriteRequest) async throws -> PhotosSetFavoriteResponse {
        _ = try photosRequireAccess(authStatus())
        var st = fakeState()
        let known = Set(allAssets().map { $0.id })
        var seen = Set<String>()
        let unique = r.ids.filter { seen.insert($0).inserted }
        let found = unique.filter { known.contains($0) }
        for id in found { st.favorites[id] = r.favorite }
        try saveFakeState(st)
        return PhotosSetFavoriteResponse(updated: found.count, notFound: unique.filter { !known.contains($0) })
    }

    func importFile(_ r: PhotosImportRequest) async throws -> PhotosImportResponse {
        _ = try photosRequireAccess(authStatus())
        let f = try photosCheckImport(r)
        if let al = r.albumId { try userAlbumCheck(al) }
        var st = fakeState()
        let id = String(format: "fake-asset-imp-%03d", st.imported.count + 1)
        st.imported.append(.init(id: id, filename: f.filename, mediaType: f.mediaType))
        if let al = r.albumId { st.albumAssets[al] = members(al, st) + [id] }
        try saveFakeState(st)
        return PhotosImportResponse(id: id, filename: f.filename, mediaType: f.mediaType, albumId: r.albumId)
    }

    func trash(_ r: PhotosTrashRequest) async throws -> PhotosTrashResponse {
        _ = try photosRequireAccess(authStatus())
        var st = fakeState()
        let known = Set(allAssets().map { $0.id })
        var seen = Set<String>()
        let unique = r.ids.filter { seen.insert($0).inserted }
        let found = unique.filter { known.contains($0) }
        st.trashed.append(contentsOf: found)
        try saveFakeState(st)
        return PhotosTrashResponse(trashed: found.count, notFound: unique.filter { !known.contains($0) })
    }
}

extension PhotosFakeStore: PhotosDeepStore {}
