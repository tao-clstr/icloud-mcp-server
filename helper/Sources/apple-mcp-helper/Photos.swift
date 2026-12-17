// Photos handlers. Commands routed here by prefix "photos.*":
//   photos.authStatus      passive authorization status (never prompts)
//   photos.requestAccess   explicit authorization request (CLI only, never an MCP tool)
//   photos.listAlbums | photos.search | photos.getAsset | photos.export | photos.geocode
// Two stores implement `PhotosStore`: PhotoKit (real) and an in-memory synthetic one used when
// APPLE_MCP_HELPER_FAKE=1 (tests; never touches the Photos library, never prompts).
import Foundation
import Photos
@preconcurrency import CoreLocation
import ImageIO
import UniformTypeIdentifiers
import AppKit

// MARK: - Wire types

struct PhotosLocation: Encodable { let latitude: Double; let longitude: Double; var altitude: Double? }

struct PhotosAssetInfo: Encodable {
    let id: String
    let creationDate: Date?
    let width: Int
    let height: Int
    let mediaType: String            // photo | video | audio | unknown
    let screenshot: Bool
    let favorite: Bool
    var duration: Double?
    var location: PhotosLocation?
    var filename: String?
    var icloudOnly: Bool?            // nil = unknown
    // Detail fields (photos.getAsset only)
    var modificationDate: Date?
    var hidden: Bool?
    var subtypes: [String]?          // always present on search results (possibly empty)
    var resources: [PhotosResourceInfo]?
    var bytes: Int64?
    var edited: Bool?                // has an edited version (photos.getAsset only)
    var burstId: String?
}

struct PhotosResourceInfo: Encodable { let type: String; let filename: String; let uti: String }

struct PhotosAlbumInfo: Encodable { let id: String; let title: String; let kind: String; let assetCount: Int }

struct PhotosAuthInfo: Encodable { let status: String; let granted: Bool; let limited: Bool; let backend: String }

struct PhotosAlbumsResponse: Encodable { let access: String; let albums: [PhotosAlbumInfo] }
struct PhotosSearchResponse: Encodable {
    let access: String; let assets: [PhotosAssetInfo]; let hasMore: Bool; let scanLimited: Bool
    var total: Int? = nil            // only set when countOnly=true
}
struct PhotosAssetResponse: Encodable { let access: String; let asset: PhotosAssetInfo }
struct PhotosExportResponse: Encodable {
    let assetId: String; let path: String; let mimeType: String; let bytes: Int64
    var width: Int?; var height: Int?; let converted: Bool; var fromIcloud: Bool?
}
struct PhotosGeocodeResponse: Encodable { let name: String; let latitude: Double; let longitude: Double }

struct PhotosListAlbumsRequest: Decodable { var includeSmart: Bool? ; var limit: Int? }
struct PhotosSearchRequest: Decodable {
    var from: Date?; var to: Date?           // from inclusive, to exclusive
    var albumId: String?; var favorite: Bool?; var mediaType: String?   // photo | video | screenshot
    var latitude: Double?; var longitude: Double?; var radiusKm: Double?
    var sort: String?; var limit: Int?; var offset: Int?
    var ids: [String]?                       // restrict to these local identifiers (max 20000)
    var subtype: String?                     // see photosSubtypeFilters
    var includeHidden: Bool?                 // default false
    var countOnly: Bool?                     // answer {total} without building assets
}
struct PhotosGetRequest: Decodable { var id: String }
struct PhotosExportRequest: Decodable {
    var id: String; var dir: String; var stem: String?
    var maxDimension: Int?; var format: String?      // original | jpeg
    var maxBytes: Int64?; var allowVideo: Bool?; var timeoutSeconds: Double?
    var version: String?                             // current | original (default) | edited
}
struct PhotosGeocodeRequest: Decodable { var query: String }

// MARK: - Store protocol

protocol PhotosStore: Sendable {
    var backendName: String { get }
    func authStatus() -> PhotosAuthInfo
    func requestAccess() async -> PhotosAuthInfo
    func listAlbums(_ r: PhotosListAlbumsRequest) async throws -> PhotosAlbumsResponse
    func search(_ r: PhotosSearchRequest) async throws -> PhotosSearchResponse
    func getAsset(_ r: PhotosGetRequest) async throws -> PhotosAssetResponse
    func export(_ r: PhotosExportRequest) async throws -> PhotosExportResponse
    func geocode(_ r: PhotosGeocodeRequest) async throws -> PhotosGeocodeResponse
}

// MARK: - Shared helpers

func photosAuthInfo(_ status: String, backend: String) -> PhotosAuthInfo {
    PhotosAuthInfo(status: status, granted: status == "authorized" || status == "limited", limited: status == "limited", backend: backend)
}

func photosRequireAccess(_ info: PhotosAuthInfo) throws -> String {
    switch info.status {
    case "authorized", "limited": return info.status
    case "not_determined":
        throw HelperError.permission("Photos access has not been requested yet. Run the explicit request-access command from the app that hosts this server, then allow it in the system prompt.")
    case "restricted":
        throw HelperError.permission("Photos access is restricted on this Mac (parental controls or a profile).")
    default:
        throw HelperError.permission("Photos access is denied.")
    }
}

func photosHaversineKm(_ lat1: Double, _ lon1: Double, _ lat2: Double, _ lon2: Double) -> Double {
    let r = 6371.0088
    let p1 = lat1 * .pi / 180, p2 = lat2 * .pi / 180
    let dp = (lat2 - lat1) * .pi / 180, dl = (lon2 - lon1) * .pi / 180
    let a = sin(dp / 2) * sin(dp / 2) + cos(p1) * cos(p2) * sin(dl / 2) * sin(dl / 2)
    return 2 * r * asin(min(1, sqrt(a)))
}

func photosValidateSearch(_ r: PhotosSearchRequest) throws -> (limit: Int, offset: Int, asc: Bool, geo: (Double, Double, Double)?) {
    let limit = r.limit ?? 25
    guard limit >= 1 && limit <= 200 else { throw HelperError.invalid("limit must be between 1 and 200") }
    let offset = r.offset ?? 0
    guard offset >= 0 && offset <= 100000 else { throw HelperError.invalid("offset must be between 0 and 100000") }
    if let m = r.mediaType, !["photo", "video", "screenshot"].contains(m) { throw HelperError.invalid("mediaType must be photo, video or screenshot") }
    if let s = r.subtype, !photosSubtypeFilters.contains(s) { throw HelperError.invalid("subtype must be one of \(photosSubtypeFilters.joined(separator: ", "))") }
    if let ids = r.ids, ids.count > photosMaxSearchIds { throw HelperError.invalid("ids accepts at most \(photosMaxSearchIds) identifiers") }
    let asc: Bool
    switch r.sort ?? "date_desc" {
    case "date_desc": asc = false
    case "date_asc": asc = true
    default: throw HelperError.invalid("sort must be date_desc or date_asc")
    }
    var geo: (Double, Double, Double)? = nil
    if r.latitude != nil || r.longitude != nil || r.radiusKm != nil {
        guard let la = r.latitude, let lo = r.longitude else { throw HelperError.invalid("latitude and longitude are both required for a location filter") }
        guard (-90.0...90.0).contains(la), (-180.0...180.0).contains(lo) else { throw HelperError.invalid("latitude/longitude out of range") }
        let rad = r.radiusKm ?? 25
        guard rad > 0 && rad <= 20000 else { throw HelperError.invalid("radiusKm must be in (0, 20000]") }
        geo = (la, lo, rad)
    }
    return (limit, offset, asc, geo)
}

/// Keep only safe file-name characters; empty result falls back to `fallback`.
func photosSafeStem(_ s: String, fallback: String) throws -> String {
    if s.contains("/") || s.contains("\\") || s.contains("\0") || s == ".." || s.hasPrefix("..") || s.contains("..") {
        throw HelperError.invalid("File name must be a plain name without path separators or '..'")
    }
    let cleaned = String(s.unicodeScalars.map { c -> Character in
        (c.properties.isAlphabetic || (c.value >= 48 && c.value <= 57) || c == "-" || c == "_" || c == ".") ? Character(c) : "_"
    }).trimmingCharacters(in: CharacterSet(charactersIn: "."))
    let out = String(cleaned.prefix(80))
    return out.isEmpty ? fallback : out
}

func photosShortId(_ id: String) -> String {
    let s = id.unicodeScalars.filter { ($0.value >= 48 && $0.value <= 57) || ($0.value >= 65 && $0.value <= 90) || ($0.value >= 97 && $0.value <= 122) }
    return String(String.UnicodeScalarView(s).suffix(8))
}

/// Validates the export directory and the final file path stay inside it.
func photosResolveTarget(dir: String, stem: String, ext: String) throws -> URL {
    guard dir.hasPrefix("/") else { throw HelperError.invalid("Export directory must be absolute") }
    let base = URL(fileURLWithPath: dir, isDirectory: true).standardizedFileURL.resolvingSymlinksInPath()
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: base.path, isDirectory: &isDir), isDir.boolValue else { throw HelperError.invalid("Export directory does not exist") }
    let target = base.appendingPathComponent(ext.isEmpty ? stem : "\(stem).\(ext)")
    guard target.standardizedFileURL.deletingLastPathComponent().path == base.path else { throw HelperError.invalid("Resolved export path escapes the export directory") }
    return target
}

func photosWriteImage(_ image: CGImage, to url: URL, type: UTType, quality: Double = 0.85) throws -> Int64 {
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, type.identifier as CFString, 1, nil) else { throw HelperError(code: .internal_error, message: "Cannot create image file") }
    CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { throw HelperError(code: .internal_error, message: "Cannot write image file") }
    return Int64((try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)??.int64Value ?? 0)
}

func photosScaled(_ w: Int, _ h: Int, maxDim: Int?) -> (Int, Int) {
    guard let m = maxDim, max(w, h) > m else { return (w, h) }
    let f = Double(m) / Double(max(w, h))
    return (max(1, Int((Double(w) * f).rounded())), max(1, Int((Double(h) * f).rounded())))
}

func photosCheckExport(_ r: PhotosExportRequest) throws {
    if let m = r.maxDimension, m < 16 || m > 16384 { throw HelperError.invalid("maxDimension must be between 16 and 16384") }
    if let f = r.format, !["original", "jpeg"].contains(f) { throw HelperError.invalid("format must be original or jpeg") }
    if let v = r.version, !["current", "original", "edited"].contains(v) { throw HelperError.invalid("version must be current, original or edited") }
    if let b = r.maxBytes, b < 1 { throw HelperError.invalid("maxBytes must be positive") }
    if let t = r.timeoutSeconds, t < 1 || t > 900 { throw HelperError.invalid("timeoutSeconds must be between 1 and 900") }
}

/// One-shot gate so a continuation is resumed exactly once.
final class PhotosOnce: @unchecked Sendable {
    private let lock = NSLock(); private var done = false
    func first() -> Bool { lock.lock(); defer { lock.unlock() }; if done { return false }; done = true; return true }
}

final class PhotosBox<T>: @unchecked Sendable { var value: T; init(_ v: T) { value = v } }

// MARK: - Fake store (APPLE_MCP_HELPER_FAKE=1)

struct PhotosFakeAsset: Sendable {
    let id: String; let date: String; let w: Int; let h: Int; let video: Bool; let screenshot: Bool
    let favorite: Bool; let lat: Double?; let lon: Double?; let filename: String; let albums: [String]
    let icloudOnly: Bool; let duration: Double?
    var subtypes: [String] = []; var edited = false; var hidden = false; var burstId: String? = nil
}

struct PhotosFakeStore: PhotosStore {
    var backendName: String { "fake" }
    static let albums: [(id: String, title: String, kind: String)] = [
        ("fake-album-holidays", "Holidays", "user"),
        ("fake-album-shared", "Family trip", "shared"),
        ("fake-album-screens", "Screenshots", "smart"),
    ]
    static let assets: [PhotosFakeAsset] = [
        .init(id: "fake-asset-001", date: "2024-03-10T10:00:00Z", w: 4032, h: 3024, video: false, screenshot: false, favorite: true, lat: 48.8566, lon: 2.3522, filename: "IMG_0001.HEIC", albums: ["fake-album-holidays"], icloudOnly: false, duration: nil, subtypes: ["hdr", "portrait"], edited: true),
        .init(id: "fake-asset-002", date: "2024-03-11T15:30:00Z", w: 4032, h: 3024, video: false, screenshot: false, favorite: false, lat: 48.8738, lon: 2.2950, filename: "IMG_0002.JPG", albums: ["fake-album-holidays"], icloudOnly: false, duration: nil, subtypes: ["selfie"]),
        .init(id: "fake-asset-003", date: "2024-06-01T08:00:00Z", w: 1920, h: 1080, video: true, screenshot: false, favorite: false, lat: 45.7640, lon: 4.8357, filename: "MOV_0003.MOV", albums: ["fake-album-shared"], icloudOnly: false, duration: 12.5, subtypes: ["slowmo"]),
        .init(id: "fake-asset-004", date: "2024-06-02T12:00:00Z", w: 1170, h: 2532, video: false, screenshot: true, favorite: false, lat: nil, lon: nil, filename: "IMG_0004.PNG", albums: ["fake-album-screens"], icloudOnly: false, duration: nil, subtypes: ["screenshot"]),
        .init(id: "fake-asset-005", date: "2025-01-15T03:00:00Z", w: 3000, h: 2000, video: false, screenshot: false, favorite: true, lat: 35.6762, lon: 139.6503, filename: "DSC_0005.JPG", albums: [], icloudOnly: false, duration: nil, subtypes: ["panorama"]),
        .init(id: "fake-asset-006", date: "2025-02-01T09:00:00Z", w: 4000, h: 3000, video: false, screenshot: false, favorite: false, lat: nil, lon: nil, filename: "IMG_0006.HEIC", albums: ["fake-album-shared"], icloudOnly: true, duration: nil, subtypes: ["live"]),
        .init(id: "fake-asset-007", date: "2025-02-02T18:45:00Z", w: 2000, h: 3000, video: false, screenshot: false, favorite: true, lat: 45.7578, lon: 4.8320, filename: "IMG_0007.JPG", albums: [], icloudOnly: false, duration: nil, subtypes: ["burst"], burstId: "fake-burst-001"),
        .init(id: "fake-asset-008", date: "2025-03-01T07:00:00Z", w: 3024, h: 4032, video: false, screenshot: false, favorite: false, lat: nil, lon: nil, filename: "IMG_0008.JPG", albums: [], icloudOnly: false, duration: nil, hidden: true),
    ]
    static let places: [String: (String, Double, Double)] = [
        "paris": ("Paris, France", 48.8566, 2.3522), "lyon": ("Lyon, France", 45.7640, 4.8357), "tokyo": ("Tokyo, Japan", 35.6762, 139.6503),
    ]

    func authStatus() -> PhotosAuthInfo {
        let s = ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE_ACCESS"] ?? "authorized"
        return photosAuthInfo(["authorized", "limited", "denied", "restricted", "not_determined"].contains(s) ? s : "authorized", backend: backendName)
    }
    func requestAccess() async -> PhotosAuthInfo { authStatus() }   // never prompts

    func info(_ a: PhotosFakeAsset, detail: Bool = false) -> PhotosAssetInfo {
        var i = PhotosAssetInfo(id: a.id, creationDate: parseISO8601(a.date), width: a.w, height: a.h, mediaType: a.video ? "video" : "photo",
                                screenshot: a.screenshot, favorite: a.favorite, duration: a.duration,
                                location: a.lat.map { PhotosLocation(latitude: $0, longitude: a.lon ?? 0) }, filename: a.filename, icloudOnly: a.icloudOnly)
        i.subtypes = a.subtypes
        if detail {
            i.modificationDate = parseISO8601(a.date); i.hidden = a.hidden
            i.edited = a.edited; i.burstId = a.burstId
            i.resources = [PhotosResourceInfo(type: a.video ? "video" : "photo", filename: a.filename, uti: a.video ? "com.apple.quicktime-movie" : "public.jpeg")]
            i.bytes = Int64(a.w * a.h / 4)
        }
        return i
    }

    func listAlbums(_ r: PhotosListAlbumsRequest) async throws -> PhotosAlbumsResponse {
        let acc = try photosRequireAccess(authStatus())
        let live = allAssets().filter { !$0.hidden }
        let out = allAlbums().filter { ($0.kind != "smart") || (r.includeSmart ?? false) }
            .map { al in PhotosAlbumInfo(id: al.id, title: al.title, kind: al.kind, assetCount: live.filter { $0.albums.contains(al.id) }.count) }
        return PhotosAlbumsResponse(access: acc, albums: Array(out.prefix(r.limit ?? 100)))
    }

    func search(_ r: PhotosSearchRequest) async throws -> PhotosSearchResponse {
        let acc = try photosRequireAccess(authStatus())
        let v = try photosValidateSearch(r)
        if let al = r.albumId, !allAlbums().contains(where: { $0.id == al }) { throw HelperError.notFound("Album not found: \(al)") }
        let idSet = r.ids.map(Set.init)
        var items = allAssets().filter { a in
            if a.hidden && !(r.includeHidden ?? false) { return false }
            if let s = idSet, !s.contains(a.id) { return false }
            if let st = r.subtype, !a.subtypes.contains(st) { return false }
            let d = parseISO8601(a.date)!
            if let f = r.from, d < f { return false }
            if let t = r.to, d >= t { return false }
            if let al = r.albumId, !a.albums.contains(al) { return false }
            if let fav = r.favorite, a.favorite != fav { return false }
            switch r.mediaType {
            case "photo": if a.video || a.screenshot { return false }
            case "video": if !a.video { return false }
            case "screenshot": if !a.screenshot { return false }
            default: break
            }
            if let g = v.geo {
                guard let la = a.lat, let lo = a.lon else { return false }
                if photosHaversineKm(g.0, g.1, la, lo) > g.2 { return false }
            }
            return true
        }
        items.sort { v.asc ? $0.date < $1.date : $0.date > $1.date }
        if r.countOnly ?? false { return PhotosSearchResponse(access: acc, assets: [], hasMore: false, scanLimited: false, total: items.count) }
        let page = Array(items.dropFirst(v.offset).prefix(v.limit))
        return PhotosSearchResponse(access: acc, assets: page.map { info($0) }, hasMore: items.count > v.offset + v.limit, scanLimited: false)
    }

    func getAsset(_ r: PhotosGetRequest) async throws -> PhotosAssetResponse {
        let acc = try photosRequireAccess(authStatus())
        guard let a = allAssets().first(where: { $0.id == r.id }) else { throw HelperError.notFound("Asset not found: \(r.id)") }
        return PhotosAssetResponse(access: acc, asset: info(a, detail: true))
    }

    func export(_ r: PhotosExportRequest) async throws -> PhotosExportResponse {
        _ = try photosRequireAccess(authStatus())
        try photosCheckExport(r)
        guard let a = allAssets().first(where: { $0.id == r.id }) else { throw HelperError.notFound("Asset not found: \(r.id)") }
        let version = r.version ?? "original"
        if version == "edited" && !a.edited { throw HelperError.notFound("Asset \(a.id) has no edited version") }
        if a.video && !(r.allowVideo ?? false) { throw HelperError.invalid("This asset is a video. Pass allowVideo=true to export the original video file.") }
        if a.icloudOnly { throw HelperError(code: .internal_error, message: "The original is stored in iCloud and could not be downloaded within \(Int(r.timeoutSeconds ?? 60)) s (synthetic backend simulates an unreachable iCloud).") }
        let origStem = (a.filename as NSString).deletingPathExtension
        let stem = try photosSafeStem(r.stem ?? "\(origStem)_\(photosShortId(a.id))", fallback: "photo")
        if a.video {
            let url = try photosResolveTarget(dir: r.dir, stem: stem, ext: "mov")
            try Data("synthetic video bytes".utf8).write(to: url)
            let n = Int64(21)
            if let mb = r.maxBytes, n > mb { try? FileManager.default.removeItem(at: url); throw HelperError.invalid("File is \(n) bytes, above maxBytes=\(mb)") }
            return PhotosExportResponse(assetId: a.id, path: url.path, mimeType: "video/quicktime", bytes: n, width: nil, height: nil, converted: false, fromIcloud: false)
        }
        // Synthetic pictures are drawn small (max side 256) so tests stay light; dimensions reported are the written ones.
        let (w0, h0) = photosScaled(a.w, a.h, maxDim: 256)
        let (w, h) = photosScaled(w0, h0, maxDim: r.maxDimension)
        let jpeg = (r.format == "jpeg") || r.maxDimension != nil
        let ext = jpeg ? "jpg" : (a.filename.lowercased().hasSuffix(".png") ? "png" : "png")
        let url = try photosResolveTarget(dir: r.dir, stem: stem, ext: ext)
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
              let _ = Optional(ctx) else { throw HelperError(code: .internal_error, message: "Cannot create bitmap") }
        ctx.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        guard let img = ctx.makeImage() else { throw HelperError(code: .internal_error, message: "Cannot render image") }
        let n = try photosWriteImage(img, to: url, type: jpeg ? .jpeg : .png)
        if let mb = r.maxBytes, n > mb { try? FileManager.default.removeItem(at: url); throw HelperError.invalid("File is \(n) bytes, above maxBytes=\(mb)") }
        return PhotosExportResponse(assetId: a.id, path: url.path, mimeType: jpeg ? "image/jpeg" : "image/png", bytes: n, width: w, height: h, converted: jpeg, fromIcloud: false)
    }

    func geocode(_ r: PhotosGeocodeRequest) async throws -> PhotosGeocodeResponse {
        guard let p = Self.places[r.query.trimmingCharacters(in: .whitespaces).lowercased()] else { throw HelperError.notFound("No location found for \"\(r.query)\"") }
        return PhotosGeocodeResponse(name: p.0, latitude: p.1, longitude: p.2)
    }
}

// MARK: - PhotoKit store

struct PhotosKitStore: PhotosStore {
    var backendName: String { "photokit" }
    static let scanCap = 100_000

    func authStatus() -> PhotosAuthInfo {
        let s: String
        switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
        case .authorized: s = "authorized"
        case .limited: s = "limited"
        case .denied: s = "denied"
        case .restricted: s = "restricted"
        case .notDetermined: s = "not_determined"
        @unknown default: s = "denied"
        }
        return photosAuthInfo(s, backend: backendName)
    }

    func requestAccess() async -> PhotosAuthInfo {
        _ = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        return authStatus()
    }

    func resources(_ a: PHAsset) -> [PHAssetResource] { PHAssetResource.assetResources(for: a) }

    func primary(_ rs: [PHAssetResource], video: Bool) -> PHAssetResource? {
        let want: [PHAssetResourceType] = video ? [.video, .fullSizeVideo] : [.photo, .fullSizePhoto, .alternatePhoto]
        for t in want { if let r = rs.first(where: { $0.type == t }) { return r } }
        return rs.first
    }

    /// `locallyAvailable` is an undocumented but long-stable KVC key; guard with respondsToSelector and report nil when absent.
    func locallyAvailable(_ r: PHAssetResource) -> Bool? {
        guard r.responds(to: NSSelectorFromString("locallyAvailable")) else { return nil }
        return (r.value(forKey: "locallyAvailable") as? NSNumber)?.boolValue
    }
    func fileSize(_ r: PHAssetResource) -> Int64? {
        guard r.responds(to: NSSelectorFromString("fileSize")) else { return nil }
        return (r.value(forKey: "fileSize") as? NSNumber)?.int64Value
    }

    func typeName(_ t: PHAssetResourceType) -> String {
        switch t {
        case .photo: return "photo"; case .video: return "video"; case .audio: return "audio"
        case .alternatePhoto: return "alternatePhoto"; case .fullSizePhoto: return "fullSizePhoto"; case .fullSizeVideo: return "fullSizeVideo"
        case .adjustmentData: return "adjustmentData"; case .adjustmentBasePhoto: return "adjustmentBasePhoto"; case .pairedVideo: return "pairedVideo"
        default: return "other"
        }
    }

    /// `selfies` = identifiers in the Selfies smart album (PhotoKit has no per-asset selfie flag); pass `photosKitSelfieIds()`.
    func info(_ a: PHAsset, detail: Bool = false, selfies: Set<String> = []) -> PhotosAssetInfo {
        let rs = resources(a)
        let p = primary(rs, video: a.mediaType == .video)
        let mt: String
        switch a.mediaType { case .image: mt = "photo"; case .video: mt = "video"; case .audio: mt = "audio"; default: mt = "unknown" }
        var i = PhotosAssetInfo(id: a.localIdentifier, creationDate: a.creationDate, width: a.pixelWidth, height: a.pixelHeight, mediaType: mt,
                                screenshot: a.mediaSubtypes.contains(.photoScreenshot), favorite: a.isFavorite,
                                duration: a.mediaType == .video ? a.duration : nil,
                                location: a.location.map { PhotosLocation(latitude: $0.coordinate.latitude, longitude: $0.coordinate.longitude, altitude: $0.verticalAccuracy >= 0 ? $0.altitude : nil) },
                                filename: p?.originalFilename, icloudOnly: p.flatMap { locallyAvailable($0) }.map { !$0 })
        i.subtypes = photosSubtypeNames(a, selfie: selfies.contains(a.localIdentifier))
        if detail {
            i.modificationDate = a.modificationDate; i.hidden = a.isHidden
            i.resources = rs.map { PhotosResourceInfo(type: typeName($0.type), filename: $0.originalFilename, uti: $0.uniformTypeIdentifier) }
            i.bytes = p.flatMap { fileSize($0) }
            i.edited = rs.contains { $0.type == .fullSizePhoto || $0.type == .fullSizeVideo }
            i.burstId = a.burstIdentifier
        }
        return i
    }

    func listAlbums(_ r: PhotosListAlbumsRequest) async throws -> PhotosAlbumsResponse {
        let acc = try photosRequireAccess(authStatus())
        var out: [PhotosAlbumInfo] = []
        let limit = r.limit ?? 100
        func add(_ res: PHFetchResult<PHAssetCollection>, smart: Bool) {
            res.enumerateObjects { c, _, stop in
                if out.count >= limit { stop.pointee = true; return }
                let n = PHAsset.fetchAssets(in: c, options: nil).count
                if smart && n == 0 { return }
                let kind = smart ? "smart" : (c.assetCollectionSubtype == .albumCloudShared ? "shared" : "user")
                out.append(PhotosAlbumInfo(id: c.localIdentifier, title: c.localizedTitle ?? "", kind: kind, assetCount: n))
            }
        }
        add(PHAssetCollection.fetchAssetCollections(with: .album, subtype: .any, options: nil), smart: false)
        if r.includeSmart ?? false { add(PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .any, options: nil), smart: true) }
        return PhotosAlbumsResponse(access: acc, albums: out)
    }

    func search(_ r: PhotosSearchRequest) async throws -> PhotosSearchResponse { try searchKit(r) }

    func fetchOne(_ id: String) throws -> PHAsset {
        guard let a = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else { throw HelperError.notFound("Asset not found: \(id)") }
        return a
    }

    func getAsset(_ r: PhotosGetRequest) async throws -> PhotosAssetResponse {
        let acc = try photosRequireAccess(authStatus())
        let a = try fetchOne(r.id)
        return PhotosAssetResponse(access: acc, asset: info(a, detail: true, selfies: photosKitSelfieIds()))
    }

    func export(_ r: PhotosExportRequest) async throws -> PhotosExportResponse { try await exportVersioned(r) }

    func photosRequestImage(_ a: PHAsset, width: Int, height: Int, timeout: Double, version: PHImageRequestOptionsVersion = .current) async throws -> CGImage {
        let o = PHImageRequestOptions()
        o.version = version
        o.isNetworkAccessAllowed = true; o.deliveryMode = .highQualityFormat; o.resizeMode = .exact; o.isSynchronous = false
        let once = PhotosOnce()
        let reqId = PhotosBox<PHImageRequestID>(PHInvalidImageRequestID)
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<CGImage, Error>) in
            let mgr = PHImageManager.default()
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                if once.first() {
                    mgr.cancelImageRequest(reqId.value)
                    cont.resume(throwing: HelperError(code: .internal_error, message: "Timed out after \(Int(timeout)) s downloading the image from iCloud. Retry later, check the network, or let Photos download it."))
                }
            }
            reqId.value = mgr.requestImage(for: a, targetSize: CGSize(width: width, height: height), contentMode: .aspectFit, options: o) { image, info in
                if (info?[PHImageResultIsDegradedKey] as? Bool) == true { return }
                guard once.first() else { return }
                if let image, let cg = photosCGImage(from: image) { cont.resume(returning: cg) }
                else {
                    let why = (info?[PHImageErrorKey] as? NSError)?.localizedDescription ?? "no image returned"
                    cont.resume(throwing: HelperError(code: .internal_error, message: "Could not load the image (\(why)). It may be stored only in iCloud."))
                }
            }
        }
    }

    func photosDownload(_ res: PHAssetResource, to url: URL, maxBytes: Int64, timeout: Double) async throws -> Int64 {
        let part = url.appendingPathExtension("part")
        try? FileManager.default.removeItem(at: part)
        guard FileManager.default.createFile(atPath: part.path, contents: nil), let fh = try? FileHandle(forWritingTo: part) else {
            throw HelperError(code: .internal_error, message: "Cannot create export file")
        }
        let o = PHAssetResourceRequestOptions(); o.isNetworkAccessAllowed = true
        let once = PhotosOnce()
        let reqId = PhotosBox<PHAssetResourceDataRequestID>(0)
        let total = PhotosBox<Int64>(0)
        let failure = PhotosBox<HelperError?>(nil)
        let mgr = PHAssetResourceManager.default()
        do {
            _ = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Bool, Error>) in
                DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                    if once.first() {
                        mgr.cancelDataRequest(reqId.value)
                        cont.resume(throwing: HelperError(code: .internal_error, message: "Timed out after \(Int(timeout)) s downloading the original from iCloud. Retry later, check the network, or let Photos download it."))
                    }
                }
                reqId.value = mgr.requestData(for: res, options: o, dataReceivedHandler: { data in
                    if failure.value != nil { return }
                    total.value += Int64(data.count)
                    if total.value > maxBytes {
                        failure.value = HelperError.invalid("Original is larger than maxBytes=\(maxBytes)")
                        mgr.cancelDataRequest(reqId.value)
                        if once.first() { cont.resume(throwing: failure.value!) }
                        return
                    }
                    try? fh.write(contentsOf: data)
                }, completionHandler: { error in
                    guard once.first() else { return }
                    if let error { cont.resume(throwing: HelperError(code: .internal_error, message: "Could not read the original (\(error.localizedDescription)). It may be stored only in iCloud.")) }
                    else { cont.resume(returning: true) }
                })
            }
        } catch {
            try? fh.close(); try? FileManager.default.removeItem(at: part)
            throw error
        }
        try? fh.close()
        try? FileManager.default.removeItem(at: url)
        try FileManager.default.moveItem(at: part, to: url)
        return total.value
    }

    func geocode(_ r: PhotosGeocodeRequest) async throws -> PhotosGeocodeResponse {
        let q = r.query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, q.count <= 200 else { throw HelperError.invalid("place must be 1 to 200 characters") }
        let once = PhotosOnce()
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<PhotosGeocodeResponse, Error>) in
            let g = CLGeocoder()
            DispatchQueue.global().asyncAfter(deadline: .now() + 15) {
                if once.first() { g.cancelGeocode(); cont.resume(throwing: HelperError(code: .internal_error, message: "Geocoding timed out (network required)")) }
            }
            g.geocodeAddressString(q) { marks, err in
                guard once.first() else { return }
                if let m = marks?.first, let loc = m.location {
                    let parts = [m.name, m.locality, m.administrativeArea, m.country].compactMap { $0 }
                    var seen = Set<String>(); let name = parts.filter { seen.insert($0).inserted }.joined(separator: ", ")
                    cont.resume(returning: PhotosGeocodeResponse(name: name, latitude: loc.coordinate.latitude, longitude: loc.coordinate.longitude))
                } else if let e = err as? CLError, e.code == .network {
                    cont.resume(throwing: HelperError(code: .internal_error, message: "Geocoding needs network access"))
                } else {
                    cont.resume(throwing: HelperError.notFound("No location found for \"\(q)\""))
                }
            }
        }
    }
}

// MARK: - Dispatch

func photosStore() -> any PhotosStore {
    ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE"] == "1" ? PhotosFakeStore() : PhotosKitStore()
}

func handlePhotos(_ cmd: String, _ payload: Data) async throws -> any Encodable {
    let store = photosStore()
    switch cmd {
    case "photos.authStatus": return store.authStatus()
    case "photos.requestAccess": return await store.requestAccess()
    case "photos.listAlbums": return try await store.listAlbums(JSON.decode(PhotosListAlbumsRequest.self, from: payload))
    case "photos.search": return try await store.search(JSON.decode(PhotosSearchRequest.self, from: payload))
    case "photos.getAsset": return try await store.getAsset(JSON.decode(PhotosGetRequest.self, from: payload))
    case "photos.export": return try await store.export(JSON.decode(PhotosExportRequest.self, from: payload))
    case "photos.geocode": return try await store.geocode(JSON.decode(PhotosGeocodeRequest.self, from: payload))
    default:
        if let deep = try await handlePhotosDeep(cmd, payload) { return deep }
        throw HelperError.invalid("Unknown command: \(cmd)")
    }
}
