// Photos "deep" commands (read side), routed from handlePhotos():
//   photos.image | photos.ocr | photos.exif | photos.collections | photos.collectionAssets
// plus the extended PhotoKit search (ids, subtype, includeHidden, countOnly) and the versioned export.
// Write commands (createAlbum, addToAlbum, ...) live in PhotosWrite.swift; the synthetic store in PhotosFake.swift.
import Foundation
import Photos
import AppKit
@preconcurrency import AVFoundation
import ImageIO
import UniformTypeIdentifiers
import Vision
import NaturalLanguage

// MARK: - Constants

let photosMaxSearchIds = 20_000
let photosSubtypeFilters = ["selfie", "live", "portrait", "panorama", "hdr", "slowmo", "timelapse", "cinematic", "screen_recording", "spatial", "burst"]
let photosFetchBatch = 1000

// MARK: - Wire types

struct PhotosImageRequest: Decodable {
    var ids: [String]; var maxDimension: Int?; var quality: Double?; var dir: String
    var timeoutSeconds: Double?; var maxBytes: Int64?; var allowNetwork: Bool?
}
struct PhotosImageItem: Encodable, Sendable {
    let id: String; let ok: Bool
    var path: String?; var mimeType: String?; var bytes: Int64?; var width: Int?; var height: Int?
    var source: String?; var error: String?; var errorCode: String?
}
struct PhotosImageResponse: Encodable { let images: [PhotosImageItem] }

struct PhotosOcrRequest: Decodable {
    var ids: [String]; var level: String?; var languages: [String]?; var maxDimension: Int?
    var timeoutSeconds: Double?; var allowNetwork: Bool?
}
struct PhotosOcrLine: Encodable, Sendable { let text: String; let confidence: Double }
struct PhotosOcrItem: Encodable, Sendable {
    let id: String; let ok: Bool
    var text: String?; var lines: [PhotosOcrLine]?; var language: String?; var modificationDate: Date?
    var error: String?; var errorCode: String?
}
struct PhotosOcrResponse: Encodable { let results: [PhotosOcrItem] }

struct PhotosExifRequest: Decodable { var id: String; var allowNetwork: Bool? }
struct PhotosExifCamera: Encodable { var make: String?; var model: String?; var lens: String?; var software: String? }
struct PhotosExifExposure: Encodable {
    var iso: Int?; var fNumber: Double?; var exposureTime: Double?; var focalLength: Double?; var focalLength35mm: Double?
    var flash: Bool?; var meteringMode: String?; var exposureProgram: String?
}
struct PhotosExifGps: Encodable { var latitude: Double; var longitude: Double; var altitude: Double?; var speed: Double?; var direction: Double? }
struct PhotosExifResponse: Encodable {
    let id: String
    var camera: PhotosExifCamera?; var exposure: PhotosExifExposure?
    var dateTimeOriginal: String?; var offsetTime: String?
    var pixelWidth: Int; var pixelHeight: Int
    var colorSpace: String?; var orientation: Int?; var gps: PhotosExifGps?
    var fileSizeBytes: Int64?; var uti: String?
}

struct PhotosCollectionsRequest: Decodable { var kind: String; var parentId: String?; var limit: Int?; var offset: Int? }
struct PhotosCollectionInfo: Encodable {
    let id: String; let title: String; let kind: String
    var subtype: String?; var assetCount: Int?; var estimated: Bool?; var parentId: String?
    var startDate: Date?; var endDate: Date?; var subtitle: String?
}
struct PhotosCollectionsResponse: Encodable { let access: String; let collections: [PhotosCollectionInfo]; let hasMore: Bool }
struct PhotosCollectionAssetsRequest: Decodable { var id: String; var limit: Int?; var offset: Int?; var sort: String? }

// MARK: - Deep store protocol and dispatch

protocol PhotosDeepStore: Sendable {
    func image(_ r: PhotosImageRequest) async throws -> PhotosImageResponse
    func ocr(_ r: PhotosOcrRequest) async throws -> PhotosOcrResponse
    func exif(_ r: PhotosExifRequest) async throws -> PhotosExifResponse
    func collections(_ r: PhotosCollectionsRequest) async throws -> PhotosCollectionsResponse
    func collectionAssets(_ r: PhotosCollectionAssetsRequest) async throws -> PhotosSearchResponse
    func createAlbum(_ r: PhotosCreateAlbumRequest) async throws -> PhotosCreateAlbumResponse
    func addToAlbum(_ r: PhotosAlbumItemsRequest) async throws -> PhotosAddToAlbumResponse
    func removeFromAlbum(_ r: PhotosAlbumItemsRequest) async throws -> PhotosRemoveFromAlbumResponse
    func setFavorite(_ r: PhotosSetFavoriteRequest) async throws -> PhotosSetFavoriteResponse
    func importFile(_ r: PhotosImportRequest) async throws -> PhotosImportResponse
    func trash(_ r: PhotosTrashRequest) async throws -> PhotosTrashResponse
}

func photosDeepStore() -> any PhotosDeepStore {
    ProcessInfo.processInfo.environment["APPLE_MCP_HELPER_FAKE"] == "1" ? PhotosFakeStore() : PhotosKitStore()
}

/// Returns nil when `cmd` is not a deep command (the caller reports "Unknown command").
func handlePhotosDeep(_ cmd: String, _ payload: Data) async throws -> (any Encodable)? {
    switch cmd {
    case "photos.image":
        let r = try JSON.decode(PhotosImageRequest.self, from: payload); try photosCheckImage(r)
        return try await photosDeepStore().image(r)
    case "photos.ocr":
        let r = try JSON.decode(PhotosOcrRequest.self, from: payload); try photosCheckOcr(r)
        return try await photosDeepStore().ocr(r)
    case "photos.exif":
        return try await photosDeepStore().exif(JSON.decode(PhotosExifRequest.self, from: payload))
    case "photos.collections":
        let r = try JSON.decode(PhotosCollectionsRequest.self, from: payload); try photosCheckCollections(r)
        return try await photosDeepStore().collections(r)
    case "photos.collectionAssets":
        let r = try JSON.decode(PhotosCollectionAssetsRequest.self, from: payload); try photosCheckCollectionAssets(r)
        return try await photosDeepStore().collectionAssets(r)
    case "photos.createAlbum":
        let r = try JSON.decode(PhotosCreateAlbumRequest.self, from: payload); try photosCheckCreateAlbum(r)
        return try await photosDeepStore().createAlbum(r)
    case "photos.addToAlbum":
        let r = try JSON.decode(PhotosAlbumItemsRequest.self, from: payload); try photosCheckAlbumItems(r, max: 500)
        return try await photosDeepStore().addToAlbum(r)
    case "photos.removeFromAlbum":
        let r = try JSON.decode(PhotosAlbumItemsRequest.self, from: payload); try photosCheckAlbumItems(r, max: 500)
        return try await photosDeepStore().removeFromAlbum(r)
    case "photos.setFavorite":
        let r = try JSON.decode(PhotosSetFavoriteRequest.self, from: payload); try photosCheckIds(r.ids, max: 500)
        return try await photosDeepStore().setFavorite(r)
    case "photos.importFile":
        let r = try JSON.decode(PhotosImportRequest.self, from: payload)
        return try await photosDeepStore().importFile(r)
    case "photos.trash":
        let r = try JSON.decode(PhotosTrashRequest.self, from: payload); try photosCheckIds(r.ids, max: 100)
        return try await photosDeepStore().trash(r)
    default: return nil
    }
}

// MARK: - Validation (shared by the real and synthetic stores)

func photosCheckIds(_ ids: [String], max: Int) throws {
    guard !ids.isEmpty else { throw HelperError.invalid("ids must contain at least one identifier") }
    guard ids.count <= max else { throw HelperError.invalid("ids accepts at most \(max) identifiers") }
    if ids.contains(where: { $0.isEmpty || $0.count > 200 }) { throw HelperError.invalid("ids must be non-empty identifiers") }
}

func photosCheckImage(_ r: PhotosImageRequest) throws {
    try photosCheckIds(r.ids, max: 8)
    if let m = r.maxDimension, m < 64 || m > 8192 { throw HelperError.invalid("maxDimension must be between 64 and 8192") }
    if let q = r.quality, !(q >= 0.05 && q <= 1.0) { throw HelperError.invalid("quality must be between 0.05 and 1") }
    if let t = r.timeoutSeconds, t < 1 || t > 900 { throw HelperError.invalid("timeoutSeconds must be between 1 and 900") }
    if let b = r.maxBytes, b < 1024 { throw HelperError.invalid("maxBytes must be at least 1024") }
    guard r.dir.hasPrefix("/") else { throw HelperError.invalid("dir must be an absolute path") }
}

func photosCheckOcr(_ r: PhotosOcrRequest) throws {
    try photosCheckIds(r.ids, max: 20)
    if let l = r.level, !["accurate", "fast"].contains(l) { throw HelperError.invalid("level must be accurate or fast") }
    if let m = r.maxDimension, m < 256 || m > 8192 { throw HelperError.invalid("maxDimension must be between 256 and 8192") }
    if let t = r.timeoutSeconds, t < 1 || t > 900 { throw HelperError.invalid("timeoutSeconds must be between 1 and 900") }
    if let l = r.languages, l.count > 10 || l.contains(where: { $0.isEmpty || $0.count > 20 }) { throw HelperError.invalid("languages must be up to 10 language codes such as en-US or fr-FR") }
}

func photosCheckCollections(_ r: PhotosCollectionsRequest) throws {
    guard ["folder", "album", "smart_album", "memory", "moment"].contains(r.kind) else { throw HelperError.invalid("kind must be folder, album, smart_album, memory or moment") }
    if let l = r.limit, l < 1 || l > 500 { throw HelperError.invalid("limit must be between 1 and 500") }
    if let o = r.offset, o < 0 || o > 100000 { throw HelperError.invalid("offset must be between 0 and 100000") }
    if r.parentId != nil && !["folder", "album"].contains(r.kind) { throw HelperError.invalid("parentId only applies to kind folder or album") }
}

func photosCheckCollectionAssets(_ r: PhotosCollectionAssetsRequest) throws {
    guard !r.id.isEmpty else { throw HelperError.invalid("id is required") }
    if let l = r.limit, l < 1 || l > 200 { throw HelperError.invalid("limit must be between 1 and 200") }
    if let o = r.offset, o < 0 || o > 100000 { throw HelperError.invalid("offset must be between 0 and 100000") }
    if let s = r.sort, !["date_desc", "date_asc"].contains(s) { throw HelperError.invalid("sort must be date_desc or date_asc") }
}

// MARK: - Per-item failures (photos.image, photos.ocr)

struct PhotosItemError: Error {
    let code: String      // not_found | icloud_only | too_large | timeout | unsupported | internal
    let message: String
}

func photosItemFailure(_ e: Error) -> (code: String, message: String) {
    if let p = e as? PhotosItemError { return (p.code, p.message) }
    if let h = e as? HelperError {
        switch h.code {
        case .not_found: return ("not_found", h.message)
        case .invalid: return ("unsupported", h.message)
        default: return ("internal", h.message)
        }
    }
    return ("internal", "\(e)")
}

// MARK: - Small concurrency helpers

/// Runs blocking work (Vision, ImageIO) off the cooperative pool.
func photosRunBlocking<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
    let result: Result<T, Error> = await withCheckedContinuation { c in
        DispatchQueue.global(qos: .userInitiated).async { c.resume(returning: Result { try work() }) }
    }
    return try result.get()
}

/// Maps ids with at most `limit` tasks in flight; results keep the input order.
func photosMapConcurrent<T: Sendable>(_ ids: [String], limit: Int, _ work: @escaping @Sendable (Int, String) async -> T) async -> [T] {
    await withTaskGroup(of: (Int, T).self) { group in
        var out: [T?] = Array(repeating: nil, count: ids.count)
        var next = 0
        while next < min(limit, ids.count) { let j = next; group.addTask { (j, await work(j, ids[j])) }; next += 1 }
        while let (i, v) = await group.next() {
            out[i] = v
            if next < ids.count { let j = next; next += 1; group.addTask { (j, await work(j, ids[j])) } }
        }
        return out.compactMap { $0 }
    }
}

// MARK: - Image helpers (shared by both stores)

/// NSImage -> CGImage. `cgImage(forProposedRect:)` answers nil for some Photos results on recent macOS, so fall back to drawing.
func photosCGImage(from image: NSImage) -> CGImage? {
    var rect = CGRect(origin: .zero, size: image.size)
    if let cg = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) { return cg }
    let w = Int(image.size.width.rounded()), h = Int(image.size.height.rounded())
    guard w > 0, h > 0, let space = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
    image.draw(in: CGRect(x: 0, y: 0, width: w, height: h), from: .zero, operation: .copy, fraction: 1.0)
    NSGraphicsContext.restoreGraphicsState()
    return ctx.makeImage()
}

/// Draws `cg` into an opaque sRGB bitmap of at most `maxDim` on its longest side, then JPEG-encodes it. If the file would
/// exceed `maxBytes`: lower the quality first, then shrink the picture (down to 256 px), else `too_large`.
/// No metadata is written (no EXIF, no GPS).
func photosEncodeJPEG(_ cg: CGImage, maxDim: Int, quality: Double, maxBytes: Int64) throws -> (data: Data, width: Int, height: Int) {
    var dim = max(1, min(maxDim, max(cg.width, cg.height)))
    let qualities = [quality, 0.65, 0.5, 0.35].filter { $0 <= quality + 1e-9 }
    guard let space = CGColorSpace(name: CGColorSpace.sRGB) else { throw PhotosItemError(code: "internal", message: "sRGB color space unavailable") }
    while true {
        let (w, h) = photosScaled(cg.width, cg.height, maxDim: dim)
        guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw PhotosItemError(code: "internal", message: "Cannot create bitmap")
        }
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.interpolationQuality = .high
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        guard let img = ctx.makeImage() else { throw PhotosItemError(code: "internal", message: "Cannot render image") }
        for q in qualities {
            let data = NSMutableData()
            guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { throw PhotosItemError(code: "internal", message: "Cannot create JPEG encoder") }
            CGImageDestinationAddImage(dest, img, [kCGImageDestinationLossyCompressionQuality: q] as CFDictionary)
            guard CGImageDestinationFinalize(dest) else { throw PhotosItemError(code: "internal", message: "Cannot encode JPEG") }
            if Int64(data.length) <= maxBytes { return (data as Data, w, h) }
        }
        if dim <= 256 { throw PhotosItemError(code: "too_large", message: "The image cannot be compressed under maxBytes=\(maxBytes) even at 256 px") }
        dim = max(256, Int(Double(dim) * 0.75))
    }
}

/// Writes JPEG bytes as `<dir>/img-<index>-<short id>.jpg` (owner-only permissions) and returns the path.
func photosWriteJPEG(_ data: Data, dir: String, index: Int, id: String) throws -> String {
    let stem = try photosSafeStem("img-\(index)-\(photosShortId(id))", fallback: "img-\(index)")
    let url = try photosResolveTarget(dir: dir, stem: stem, ext: "jpg")
    do { try data.write(to: url, options: .atomic) } catch { throw PhotosItemError(code: "internal", message: "Cannot write the image file: \(error.localizedDescription)") }
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    return url.path
}

func photosImageItem(index: Int, id: String, dir: String, cg: CGImage, source: String, maxDim: Int, quality: Double, maxBytes: Int64) -> PhotosImageItem {
    do {
        let enc = try photosEncodeJPEG(cg, maxDim: maxDim, quality: quality, maxBytes: maxBytes)
        let path = try photosWriteJPEG(enc.data, dir: dir, index: index, id: id)
        return PhotosImageItem(id: id, ok: true, path: path, mimeType: "image/jpeg", bytes: Int64(enc.data.count), width: enc.width, height: enc.height, source: source)
    } catch {
        let f = photosItemFailure(error)
        return PhotosImageItem(id: id, ok: false, error: f.message, errorCode: f.code)
    }
}

// MARK: - EXIF parsing (ImageIO; also used by the synthetic store on a generated JPEG)

private func photosNum(_ v: Any?) -> Double? { (v as? NSNumber)?.doubleValue }

func photosParseExif(id: String, data: Data, fallbackSize: (Int, Int)) throws -> PhotosExifResponse {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil), let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] else {
        throw HelperError(code: .internal_error, message: "ImageIO could not read the image metadata")
    }
    let exif = props[kCGImagePropertyExifDictionary] as? [CFString: Any] ?? [:]
    let tiff = props[kCGImagePropertyTIFFDictionary] as? [CFString: Any] ?? [:]
    let gpsD = props[kCGImagePropertyGPSDictionary] as? [CFString: Any] ?? [:]
    let pw = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? fallbackSize.0
    let ph = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? fallbackSize.1
    var out = PhotosExifResponse(id: id, pixelWidth: pw, pixelHeight: ph)

    let cam = PhotosExifCamera(make: tiff[kCGImagePropertyTIFFMake] as? String, model: tiff[kCGImagePropertyTIFFModel] as? String,
                               lens: exif[kCGImagePropertyExifLensModel] as? String, software: tiff[kCGImagePropertyTIFFSoftware] as? String)
    if cam.make != nil || cam.model != nil || cam.lens != nil || cam.software != nil { out.camera = cam }

    var ex = PhotosExifExposure()
    if let isos = exif[kCGImagePropertyExifISOSpeedRatings] as? [NSNumber], let first = isos.first { ex.iso = first.intValue }
    ex.fNumber = photosNum(exif[kCGImagePropertyExifFNumber])
    ex.exposureTime = photosNum(exif[kCGImagePropertyExifExposureTime])
    ex.focalLength = photosNum(exif[kCGImagePropertyExifFocalLength])
    ex.focalLength35mm = photosNum(exif[kCGImagePropertyExifFocalLenIn35mmFilm])
    if let f = (exif[kCGImagePropertyExifFlash] as? NSNumber)?.intValue { ex.flash = (f & 1) == 1 }
    if let m = (exif[kCGImagePropertyExifMeteringMode] as? NSNumber)?.intValue { ex.meteringMode = photosMeteringName(m) }
    if let p = (exif[kCGImagePropertyExifExposureProgram] as? NSNumber)?.intValue { ex.exposureProgram = photosProgramName(p) }
    if ex.iso != nil || ex.fNumber != nil || ex.exposureTime != nil || ex.focalLength != nil || ex.focalLength35mm != nil || ex.flash != nil || ex.meteringMode != nil || ex.exposureProgram != nil { out.exposure = ex }

    // EXIF "2024:03:10 10:00:00" (camera local time, no zone) -> "2024-03-10T10:00:00"; the zone, when recorded, is offsetTime.
    if let d = exif[kCGImagePropertyExifDateTimeOriginal] as? String {
        let parts = d.split(separator: " ")
        if parts.count == 2 { out.dateTimeOriginal = parts[0].replacingOccurrences(of: ":", with: "-") + "T" + parts[1] } else { out.dateTimeOriginal = d }
    }
    out.offsetTime = (exif["OffsetTimeOriginal" as CFString] as? String) ?? (exif["OffsetTime" as CFString] as? String)
    out.colorSpace = (props[kCGImagePropertyProfileName] as? String) ?? (props[kCGImagePropertyColorModel] as? String)
    out.orientation = (props[kCGImagePropertyOrientation] as? NSNumber)?.intValue
    if let lat = photosNum(gpsD[kCGImagePropertyGPSLatitude]), let lon = photosNum(gpsD[kCGImagePropertyGPSLongitude]) {
        let latSign = (gpsD[kCGImagePropertyGPSLatitudeRef] as? String)?.uppercased() == "S" ? -1.0 : 1.0
        let lonSign = (gpsD[kCGImagePropertyGPSLongitudeRef] as? String)?.uppercased() == "W" ? -1.0 : 1.0
        var g = PhotosExifGps(latitude: lat * latSign, longitude: lon * lonSign)
        if let alt = photosNum(gpsD[kCGImagePropertyGPSAltitude]) { g.altitude = ((gpsD[kCGImagePropertyGPSAltitudeRef] as? NSNumber)?.intValue == 1) ? -alt : alt }
        g.speed = photosNum(gpsD[kCGImagePropertyGPSSpeed]); g.direction = photosNum(gpsD[kCGImagePropertyGPSImgDirection])
        out.gps = g
    }
    out.fileSizeBytes = Int64(data.count)
    out.uti = CGImageSourceGetType(src) as String?
    return out
}

private func photosMeteringName(_ v: Int) -> String {
    ["unknown", "average", "center_weighted", "spot", "multi_spot", "pattern", "partial"].indices.contains(v)
        ? ["unknown", "average", "center_weighted", "spot", "multi_spot", "pattern", "partial"][v] : (v == 255 ? "other" : "unknown")
}
private func photosProgramName(_ v: Int) -> String {
    let n = ["not_defined", "manual", "normal", "aperture_priority", "shutter_priority", "creative", "action", "portrait", "landscape"]
    return n.indices.contains(v) ? n[v] : "not_defined"
}

// MARK: - Vision OCR

func photosRecognize(_ cg: CGImage, accurate: Bool, languages: [String]?) throws -> [PhotosOcrLine] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = accurate ? .accurate : .fast
    req.usesLanguageCorrection = accurate
    if let l = languages, !l.isEmpty { req.recognitionLanguages = l } else { req.automaticallyDetectsLanguage = true }
    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    do { try handler.perform([req]) }
    catch {
        if languages != nil, let supported = try? req.supportedRecognitionLanguages(), !(languages ?? []).allSatisfy({ supported.contains($0) }) {
            throw HelperError.invalid("Unsupported OCR language. Supported: \(supported.joined(separator: ", "))")
        }
        throw HelperError(code: .internal_error, message: "Vision text recognition failed: \(error.localizedDescription)")
    }
    return (req.results ?? []).compactMap { obs in
        guard let c = obs.topCandidates(1).first, !c.string.isEmpty else { return nil }
        return PhotosOcrLine(text: c.string, confidence: Double(c.confidence))
    }
}

func photosDominantLanguage(_ text: String) -> String? {
    guard !text.isEmpty else { return nil }
    return NLLanguageRecognizer.dominantLanguage(for: text)?.rawValue
}

// MARK: - Subtypes and paging (PhotoKit)

func photosSubtypeNames(_ a: PHAsset, selfie: Bool) -> [String] {
    var st: [String] = []
    let m = a.mediaSubtypes
    if m.contains(.photoScreenshot) { st.append("screenshot") }
    if selfie { st.append("selfie") }
    if m.contains(.photoLive) { st.append("live") }
    if m.contains(.photoDepthEffect) { st.append("portrait") }
    if m.contains(.photoPanorama) { st.append("panorama") }
    if m.contains(.photoHDR) { st.append("hdr") }
    if m.contains(.videoHighFrameRate) { st.append("slowmo") }
    if m.contains(.videoTimelapse) { st.append("timelapse") }
    if m.contains(.videoCinematic) { st.append("cinematic") }
    if m.contains(.videoScreenRecording) { st.append("screen_recording") }
    if m.contains(.spatialMedia) { st.append("spatial") }
    if a.burstIdentifier != nil { st.append("burst") }
    return st
}

/// Predicate for the subtype filters that map onto PHAsset.mediaSubtypes / burstIdentifier (selfie is album based).
func photosSubtypePredicate(_ s: String) -> NSPredicate? {
    let bit: PHAssetMediaSubtype?
    switch s {
    case "live": bit = .photoLive
    case "portrait": bit = .photoDepthEffect
    case "panorama": bit = .photoPanorama
    case "hdr": bit = .photoHDR
    case "slowmo": bit = .videoHighFrameRate
    case "timelapse": bit = .videoTimelapse
    case "cinematic": bit = .videoCinematic
    case "screen_recording": bit = .videoScreenRecording
    case "spatial": bit = .spatialMedia
    default: bit = nil
    }
    if let b = bit { return NSPredicate(format: "(mediaSubtypes & %d) != 0", Int(b.rawValue)) }
    if s == "burst" { return NSPredicate(format: "burstIdentifier != nil") }
    return nil
}

struct PhotosPageResult {
    let page: [PHAsset]; let total: Int?; let hasMore: Bool; let scanLimited: Bool
}

/// Walks one or more date-sorted fetch results (several when ids are fetched in batches) as a single merged, sorted stream.
/// Plain paging on one unfiltered fetch result reads only the requested slice; counting without filters uses `count`
/// and never materializes assets; geographic / membership filters stream assets and keep only the page.
func photosRunSegments(_ fetches: [PHFetchResult<PHAsset>], idFilter: Set<String>?, geo: (Double, Double, Double)?, asc: Bool,
                       offset: Int, limit: Int, countOnly: Bool, scanCap: Int) -> PhotosPageResult {
    let simple = idFilter == nil && geo == nil
    func keep(_ a: PHAsset) -> Bool {
        if let s = idFilter, !s.contains(a.localIdentifier) { return false }
        if let g = geo {
            guard let loc = a.location else { return false }
            if photosHaversineKm(g.0, g.1, loc.coordinate.latitude, loc.coordinate.longitude) > g.2 { return false }
        }
        return true
    }
    if countOnly {
        if simple { return PhotosPageResult(page: [], total: fetches.reduce(0) { $0 + $1.count }, hasMore: false, scanLimited: false) }
        var n = 0, scanned = 0, limited = false
        for f in fetches where !limited {
            f.enumerateObjects { a, _, stop in
                if geo != nil && scanned >= scanCap { limited = true; stop.pointee = true; return }
                scanned += 1
                if keep(a) { n += 1 }
            }
        }
        return PhotosPageResult(page: [], total: n, hasMore: false, scanLimited: limited)
    }
    var page: [PHAsset] = []
    if simple && fetches.count == 1 {
        let f = fetches[0]; let total = f.count
        let end = min(total, offset + limit)
        if offset < end { for i in offset..<end { page.append(f.object(at: i)) } }
        return PhotosPageResult(page: page, total: nil, hasMore: total > end, scanLimited: false)
    }
    // Merged stream over the sorted segments.
    var idx = Array(repeating: 0, count: fetches.count)
    var heads: [PHAsset?] = fetches.map { $0.count > 0 ? $0.object(at: 0) : nil }
    func pop() -> PHAsset? {
        var best = -1
        for i in heads.indices {
            guard let h = heads[i] else { continue }
            if best < 0 { best = i; continue }
            let d = h.creationDate ?? .distantPast, bd = heads[best]!.creationDate ?? .distantPast
            if asc ? (d < bd) : (d > bd) { best = i }
        }
        guard best >= 0, let out = heads[best] else { return nil }
        idx[best] += 1
        heads[best] = idx[best] < fetches[best].count ? fetches[best].object(at: idx[best]) : nil
        return out
    }
    var matched = 0, scanned = 0, hasMore = false, limited = false
    while let a = pop() {
        if geo != nil { scanned += 1; if scanned > scanCap { limited = true; break } }
        if !keep(a) { continue }
        matched += 1
        if matched <= offset { continue }
        if page.count < limit { page.append(a) } else { hasMore = true; break }
    }
    return PhotosPageResult(page: page, total: nil, hasMore: hasMore, scanLimited: limited)
}

// MARK: - PhotoKit store: search, export, collections, image, ocr, exif

extension PhotosKitStore {
    /// Identifiers of the Selfies smart album (PhotoKit exposes no per-asset selfie flag).
    func photosKitSelfieIds() -> Set<String> {
        guard let c = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumSelfPortraits, options: nil).firstObject else { return [] }
        var s = Set<String>()
        PHAsset.fetchAssets(in: c, options: nil).enumerateObjects { a, _, _ in s.insert(a.localIdentifier) }
        return s
    }

    func searchKit(_ r: PhotosSearchRequest) throws -> PhotosSearchResponse {
        let acc = try photosRequireAccess(authStatus())
        let v = try photosValidateSearch(r)
        let includeHidden = r.includeHidden ?? false
        let countOnly = r.countOnly ?? false
        let opts = PHFetchOptions()
        var preds: [NSPredicate] = []
        if let f = r.from { preds.append(NSPredicate(format: "creationDate >= %@", f as NSDate)) }
        if let t = r.to { preds.append(NSPredicate(format: "creationDate < %@", t as NSDate)) }
        if let fav = r.favorite { preds.append(NSPredicate(format: "favorite == %@", NSNumber(value: fav))) }
        switch r.mediaType {
        case "photo":
            preds.append(NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue))
            preds.append(NSPredicate(format: "(mediaSubtypes & %d) == 0", Int(PHAssetMediaSubtype.photoScreenshot.rawValue)))
        case "video": preds.append(NSPredicate(format: "mediaType == %d", PHAssetMediaType.video.rawValue))
        case "screenshot": preds.append(NSPredicate(format: "(mediaSubtypes & %d) != 0", Int(PHAssetMediaSubtype.photoScreenshot.rawValue)))
        default: break
        }
        if let s = r.subtype, let p = photosSubtypePredicate(s) { preds.append(p) }
        if r.ids != nil && !includeHidden { preds.append(NSPredicate(format: "hidden == NO")) }
        if !preds.isEmpty { opts.predicate = NSCompoundPredicate(andPredicateWithSubpredicates: preds) }
        opts.includeHiddenAssets = includeHidden
        opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: v.asc)]

        let wantSelfie = r.subtype == "selfie"
        var fetches: [PHFetchResult<PHAsset>] = []
        var idFilter: Set<String>? = nil
        var selfies: Set<String>? = nil
        if r.albumId != nil || wantSelfie {
            let coll: PHAssetCollection
            if let al = r.albumId {
                guard let c = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [al], options: nil).firstObject else { throw HelperError.notFound("Album not found: \(al)") }
                coll = c
            } else {
                guard let c = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .smartAlbumSelfPortraits, options: nil).firstObject else {
                    return PhotosSearchResponse(access: acc, assets: [], hasMore: false, scanLimited: false, total: countOnly ? 0 : nil)
                }
                coll = c
            }
            fetches = [PHAsset.fetchAssets(in: coll, options: opts)]
            var f: Set<String>? = r.ids.map(Set.init)
            if r.albumId != nil && wantSelfie { let sel = photosKitSelfieIds(); selfies = sel; f = f.map { $0.intersection(sel) } ?? sel }
            idFilter = f
        } else if let ids = r.ids {
            var seen = Set<String>()
            let unique = ids.filter { seen.insert($0).inserted }
            var i = 0
            while i < unique.count {
                let batch = Array(unique[i..<min(unique.count, i + photosFetchBatch)])
                fetches.append(PHAsset.fetchAssets(withLocalIdentifiers: batch, options: opts))
                i += photosFetchBatch
            }
        } else {
            fetches = [PHAsset.fetchAssets(with: opts)]
        }
        let run = photosRunSegments(fetches, idFilter: idFilter, geo: v.geo, asc: v.asc, offset: v.offset, limit: v.limit, countOnly: countOnly, scanCap: Self.scanCap)
        if countOnly { return PhotosSearchResponse(access: acc, assets: [], hasMore: false, scanLimited: run.scanLimited, total: run.total) }
        let sel = wantSelfie ? (selfies ?? Set(run.page.map { $0.localIdentifier })) : (run.page.isEmpty ? [] : photosKitSelfieIds())
        return PhotosSearchResponse(access: acc, assets: run.page.map { info($0, selfies: sel) }, hasMore: run.hasMore, scanLimited: run.scanLimited)
    }

    func exportVersioned(_ r: PhotosExportRequest) async throws -> PhotosExportResponse {
        _ = try photosRequireAccess(authStatus())
        try photosCheckExport(r)
        let a = try fetchOne(r.id)
        let isVideo = a.mediaType == .video
        if a.mediaType != .image && !isVideo { throw HelperError.invalid("Only photos and videos can be exported") }
        if isVideo && !(r.allowVideo ?? false) { throw HelperError.invalid("This asset is a video. Pass allowVideo=true to export the original video file.") }
        let timeout = r.timeoutSeconds ?? 60
        let maxBytes = r.maxBytes ?? 50 * 1024 * 1024
        let version = r.version ?? "original"
        let rs = resources(a)
        let editedRes = rs.first { $0.type == (isVideo ? .fullSizeVideo : .fullSizePhoto) }
        if version == "edited" && editedRes == nil { throw HelperError.notFound("Asset \(a.localIdentifier) has no edited version") }
        let chosen: PHAssetResource?
        switch version {
        case "edited": chosen = editedRes
        case "current": chosen = editedRes ?? primary(rs, video: isVideo)
        default: chosen = primary(rs, video: isVideo)
        }
        guard let res = chosen else { throw HelperError.notFound("Asset has no exportable resource") }
        let fromIcloud = locallyAvailable(res).map { !$0 }
        let origStem = (res.originalFilename as NSString).deletingPathExtension
        let stem = try photosSafeStem(r.stem ?? "\(origStem)_\(photosShortId(a.localIdentifier))", fallback: "photo")
        let wantJpeg = !isVideo && (r.format == "jpeg" || r.maxDimension != nil)

        if wantJpeg {
            let (w, h) = photosScaled(a.pixelWidth, a.pixelHeight, maxDim: r.maxDimension)
            let url = try photosResolveTarget(dir: r.dir, stem: stem, ext: "jpg")
            let cg = try await photosRequestImage(a, width: w, height: h, timeout: timeout, version: version == "original" ? .unadjusted : .current)
            let n = try photosWriteImage(cg, to: url, type: .jpeg)
            if n > maxBytes { try? FileManager.default.removeItem(at: url); throw HelperError.invalid("File is \(n) bytes, above maxBytes=\(maxBytes)") }
            return PhotosExportResponse(assetId: a.localIdentifier, path: url.path, mimeType: "image/jpeg", bytes: n, width: cg.width, height: cg.height, converted: true, fromIcloud: fromIcloud)
        }

        if let s = fileSize(res), s > maxBytes { throw HelperError.invalid("File is \(s) bytes, above maxBytes=\(maxBytes)") }
        let ut = UTType(res.uniformTypeIdentifier)
        let ext = ut?.preferredFilenameExtension ?? (res.originalFilename as NSString).pathExtension
        let url = try photosResolveTarget(dir: r.dir, stem: stem, ext: ext)
        let n = try await photosDownload(res, to: url, maxBytes: maxBytes, timeout: timeout)
        return PhotosExportResponse(assetId: a.localIdentifier, path: url.path, mimeType: ut?.preferredMIMEType ?? "application/octet-stream", bytes: n,
                                    width: isVideo ? nil : a.pixelWidth, height: isVideo ? nil : a.pixelHeight, converted: false, fromIcloud: fromIcloud)
    }

    // MARK: collections

    private func smartSubtypeName(_ s: PHAssetCollectionSubtype) -> String {
        switch s {
        case .smartAlbumGeneric: return "generic"; case .smartAlbumPanoramas: return "panoramas"; case .smartAlbumVideos: return "videos"
        case .smartAlbumFavorites: return "favorites"; case .smartAlbumTimelapses: return "timelapses"; case .smartAlbumAllHidden: return "hidden"
        case .smartAlbumRecentlyAdded: return "recently_added"; case .smartAlbumBursts: return "bursts"; case .smartAlbumSlomoVideos: return "slomo"
        case .smartAlbumUserLibrary: return "library"; case .smartAlbumSelfPortraits: return "selfies"; case .smartAlbumScreenshots: return "screenshots"
        case .smartAlbumDepthEffect: return "portraits"; case .smartAlbumLivePhotos: return "live_photos"; case .smartAlbumAnimated: return "animated"
        case .smartAlbumLongExposures: return "long_exposures"; case .smartAlbumUnableToUpload: return "unable_to_upload"; case .smartAlbumRAW: return "raw"
        case .smartAlbumCinematic: return "cinematic"; case .smartAlbumSpatial: return "spatial"; case .smartAlbumScreenRecordings: return "screen_recordings"
        default: return "other"
        }
    }

    private func albumSubtypeName(_ s: PHAssetCollectionSubtype) -> String {
        switch s {
        case .albumRegular: return "regular"; case .albumCloudShared: return "shared"; case .albumImported: return "imported"
        case .albumMyPhotoStream: return "photo_stream"; case .albumSyncedAlbum: return "synced"; case .albumSyncedEvent: return "synced_event"
        case .albumSyncedFaces: return "synced_faces"
        default: return "other"
        }
    }

    private func collInfo(_ c: PHCollection, parentId: String?) -> PhotosCollectionInfo {
        if let a = c as? PHAssetCollection {
            let smart = a.assetCollectionType == .smartAlbum
            return PhotosCollectionInfo(id: a.localIdentifier, title: a.localizedTitle ?? "", kind: smart ? "smart_album" : "album",
                                        subtype: smart ? smartSubtypeName(a.assetCollectionSubtype) : albumSubtypeName(a.assetCollectionSubtype),
                                        assetCount: PHAsset.fetchAssets(in: a, options: nil).count, estimated: false, parentId: parentId,
                                        startDate: a.startDate, endDate: a.endDate)
        }
        return PhotosCollectionInfo(id: c.localIdentifier, title: c.localizedTitle ?? "", kind: "folder", subtype: "regular", parentId: parentId)
    }

    func collections(_ r: PhotosCollectionsRequest) async throws -> PhotosCollectionsResponse {
        let acc = try photosRequireAccess(authStatus())
        let limit = r.limit ?? 100, offset = r.offset ?? 0
        var items: [PHCollection] = []
        switch r.kind {
        case "folder", "album":
            if let p = r.parentId {
                guard let list = PHCollectionList.fetchCollectionLists(withLocalIdentifiers: [p], options: nil).firstObject else { throw HelperError.notFound("Folder not found: \(p)") }
                PHCollection.fetchCollections(in: list, options: nil).enumerateObjects { c, _, _ in items.append(c) }
            } else {
                PHCollection.fetchTopLevelUserCollections(with: nil).enumerateObjects { c, _, _ in items.append(c) }
                // Shared albums sit at the root of the sidebar but are not part of the user collection tree.
                var seen = Set(items.map { $0.localIdentifier })
                PHAssetCollection.fetchAssetCollections(with: .album, subtype: .albumCloudShared, options: nil).enumerateObjects { c, _, _ in
                    if seen.insert(c.localIdentifier).inserted { items.append(c) }
                }
            }
            if r.kind == "album" { items = items.filter { $0 is PHAssetCollection } }
        case "smart_album":
            PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: .any, options: nil).enumerateObjects { c, _, _ in items.append(c) }
        default:
            throw HelperError.invalid("Memories and moments are not exposed by PhotoKit on macOS (PHCollectionList has no memory type here); read memories from the Photos library database instead.")
        }
        let slice = Array(items.dropFirst(offset).prefix(limit))
        let out = slice.map { collInfo($0, parentId: r.parentId) }
        return PhotosCollectionsResponse(access: acc, collections: out, hasMore: items.count > offset + limit)
    }

    func collectionAssets(_ r: PhotosCollectionAssetsRequest) async throws -> PhotosSearchResponse {
        let acc = try photosRequireAccess(authStatus())
        guard let coll = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [r.id], options: nil).firstObject else {
            throw HelperError.notFound("Collection not found: \(r.id) (only albums and smart albums are readable through PhotoKit on macOS; memories are not)")
        }
        let asc = (r.sort ?? "date_desc") == "date_asc"
        let opts = PHFetchOptions()
        opts.includeHiddenAssets = coll.assetCollectionSubtype == .smartAlbumAllHidden
        opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: asc)]
        let fetch = PHAsset.fetchAssets(in: coll, options: opts)
        let run = photosRunSegments([fetch], idFilter: nil, geo: nil, asc: asc, offset: r.offset ?? 0, limit: r.limit ?? 25, countOnly: false, scanCap: Self.scanCap)
        let sel = run.page.isEmpty ? [] : photosKitSelfieIds()
        return PhotosSearchResponse(access: acc, assets: run.page.map { info($0, selfies: sel) }, hasMore: run.hasMore, scanLimited: false)
    }

    // MARK: image loading

    /// Loads a picture sized for `maxDim`. `allowNetwork=false` on an iCloud-only asset gives `icloud_only`.
    func photosKitCGImage(_ a: PHAsset, maxDim: Int, allowNetwork: Bool, timeout: Double) async throws -> CGImage {
        let (w, h) = photosScaled(a.pixelWidth, a.pixelHeight, maxDim: maxDim)
        let o = PHImageRequestOptions()
        o.isNetworkAccessAllowed = allowNetwork; o.deliveryMode = .highQualityFormat; o.resizeMode = .exact; o.isSynchronous = false; o.version = .current
        let once = PhotosOnce()
        let reqId = PhotosBox<PHImageRequestID>(PHInvalidImageRequestID)
        return try await withCheckedThrowingContinuation { (cont: CheckedContinuation<CGImage, Error>) in
            let mgr = PHImageManager.default()
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                if once.first() {
                    mgr.cancelImageRequest(reqId.value)
                    cont.resume(throwing: PhotosItemError(code: "timeout", message: "Timed out after \(Int(timeout)) s loading the image (iCloud download or slow disk)."))
                }
            }
            reqId.value = mgr.requestImage(for: a, targetSize: CGSize(width: max(1, w), height: max(1, h)), contentMode: .aspectFit, options: o) { image, info in
                let inCloud = (info?[PHImageResultIsInCloudKey] as? Bool) == true
                if (info?[PHImageResultIsDegradedKey] as? Bool) == true {
                    if inCloud && !allowNetwork, once.first() {
                        cont.resume(throwing: PhotosItemError(code: "icloud_only", message: "The full image is only in iCloud and network access is not allowed."))
                    }
                    return
                }
                guard once.first() else { return }
                if let image, let cg = photosCGImage(from: image) { cont.resume(returning: cg) }
                else if inCloud && !allowNetwork { cont.resume(throwing: PhotosItemError(code: "icloud_only", message: "The full image is only in iCloud and network access is not allowed.")) }
                else {
                    let ns = info?[PHImageErrorKey] as? NSError
                    let why = ns.map { "\($0.localizedDescription) [\($0.domain) \($0.code)]" } ?? "no image returned"
                    let cancelled = (info?[PHImageCancelledKey] as? Bool) == true
                    cont.resume(throwing: PhotosItemError(code: inCloud ? "icloud_only" : "internal", message: "Could not load the image (\(why)\(cancelled ? ", cancelled" : ""), in iCloud: \(inCloud))."))
                }
            }
        }
    }

    /// Poster frame of a video. The Photos poster derivative is tried first (fast, no full video download); when Photos
    /// has none, the frame is extracted with AVAssetImageGenerator (which may download the whole video from iCloud).
    func photosKitPoster(_ a: PHAsset, maxDim: Int, allowNetwork: Bool, timeout: Double) async throws -> CGImage {
        let started = Date()
        do { return try await photosKitCGImage(a, maxDim: maxDim, allowNetwork: allowNetwork, timeout: timeout) }
        catch let e as PhotosItemError where e.code == "icloud_only" && !allowNetwork { throw e }
        catch { /* fall through to the frame extractor */ }
        let timeout = max(1, timeout - Date().timeIntervalSince(started))
        let o = PHVideoRequestOptions()
        o.isNetworkAccessAllowed = allowNetwork; o.deliveryMode = .highQualityFormat; o.version = .current
        let once = PhotosOnce()
        let reqId = PhotosBox<PHImageRequestID>(PHInvalidImageRequestID)
        let t = CMTime(seconds: min(1.0, max(0, a.duration / 2)), preferredTimescale: 600)
        let poster: CGImage? = await withCheckedContinuation { (cont: CheckedContinuation<CGImage?, Never>) in
            let mgr = PHImageManager.default()
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                if once.first() { mgr.cancelImageRequest(reqId.value); cont.resume(returning: nil) }
            }
            reqId.value = mgr.requestAVAsset(forVideo: a, options: o) { asset, _, _ in
                guard let asset else { if once.first() { cont.resume(returning: nil) }; return }
                let gen = AVAssetImageGenerator(asset: asset)
                gen.appliesPreferredTrackTransform = true
                gen.maximumSize = CGSize(width: maxDim, height: maxDim)
                gen.generateCGImagesAsynchronously(forTimes: [NSValue(time: t)]) { _, image, _, _, _ in
                    _ = gen   // keep the generator alive until it answers
                    guard once.first() else { return }
                    cont.resume(returning: image)
                }
            }
        }
        if let poster { return poster }
        throw PhotosItemError(code: allowNetwork ? "internal" : "icloud_only", message: "Could not extract a poster frame from the video.")
    }

    // MARK: photos.image

    func image(_ r: PhotosImageRequest) async throws -> PhotosImageResponse {
        _ = try photosRequireAccess(authStatus())
        _ = try photosResolveTarget(dir: r.dir, stem: "probe", ext: "jpg")   // directory must exist
        let maxDim = r.maxDimension ?? 1568, quality = r.quality ?? 0.8
        let timeout = r.timeoutSeconds ?? 60, maxBytes = r.maxBytes ?? 4 * 1024 * 1024
        let allowNet = r.allowNetwork ?? true
        let dir = r.dir
        let items = await photosMapConcurrent(r.ids, limit: 3) { idx, id in
            await self.imageOne(index: idx, id: id, dir: dir, maxDim: maxDim, quality: quality, maxBytes: maxBytes, timeout: timeout, allowNetwork: allowNet)
        }
        return PhotosImageResponse(images: items)
    }

    private func imageOne(index: Int, id: String, dir: String, maxDim: Int, quality: Double, maxBytes: Int64, timeout: Double, allowNetwork: Bool) async -> PhotosImageItem {
        do {
            guard let a = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else { throw PhotosItemError(code: "not_found", message: "Asset not found: \(id)") }
            let cg: CGImage; let source: String
            switch a.mediaType {
            case .image: cg = try await photosKitCGImage(a, maxDim: maxDim, allowNetwork: allowNetwork, timeout: timeout); source = "photo"
            case .video: cg = try await photosKitPoster(a, maxDim: maxDim, allowNetwork: allowNetwork, timeout: timeout); source = "video_poster"
            default: throw PhotosItemError(code: "unsupported", message: "Only photos and videos can be rendered as images")
            }
            return photosImageItem(index: index, id: id, dir: dir, cg: cg, source: source, maxDim: maxDim, quality: quality, maxBytes: maxBytes)
        } catch {
            let f = photosItemFailure(error)
            return PhotosImageItem(id: id, ok: false, error: f.message, errorCode: f.code)
        }
    }

    // MARK: photos.ocr

    func ocr(_ r: PhotosOcrRequest) async throws -> PhotosOcrResponse {
        _ = try photosRequireAccess(authStatus())
        let maxDim = r.maxDimension ?? 2560, timeout = r.timeoutSeconds ?? 60, allowNet = r.allowNetwork ?? false
        let accurate = (r.level ?? "accurate") == "accurate"
        let langs = r.languages
        let items = await photosMapConcurrent(r.ids, limit: 2) { _, id in
            await self.ocrOne(id: id, maxDim: maxDim, timeout: timeout, allowNetwork: allowNet, accurate: accurate, languages: langs)
        }
        return PhotosOcrResponse(results: items)
    }

    private func ocrOne(id: String, maxDim: Int, timeout: Double, allowNetwork: Bool, accurate: Bool, languages: [String]?) async -> PhotosOcrItem {
        do {
            guard let a = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else { throw PhotosItemError(code: "not_found", message: "Asset not found: \(id)") }
            guard a.mediaType == .image else { throw PhotosItemError(code: "unsupported", message: "OCR only reads images, not videos or audio") }
            let mod = a.modificationDate
            let cg = try await photosKitCGImage(a, maxDim: maxDim, allowNetwork: allowNetwork, timeout: timeout)
            let lines = try await photosRunBlocking { try photosRecognize(cg, accurate: accurate, languages: languages) }
            let text = lines.map { $0.text }.joined(separator: "\n")
            return PhotosOcrItem(id: id, ok: true, text: text, lines: lines, language: photosDominantLanguage(text), modificationDate: mod)
        } catch {
            let f = photosItemFailure(error)
            return PhotosOcrItem(id: id, ok: false, error: f.message, errorCode: f.code)
        }
    }

    // MARK: photos.exif

    func exif(_ r: PhotosExifRequest) async throws -> PhotosExifResponse {
        _ = try photosRequireAccess(authStatus())
        let a = try fetchOne(r.id)
        guard a.mediaType == .image else { throw HelperError.invalid("EXIF is only read from photos, not videos or audio") }
        let allowNet = r.allowNetwork ?? true
        let o = PHImageRequestOptions()
        o.isNetworkAccessAllowed = allowNet; o.version = .original; o.deliveryMode = .highQualityFormat; o.isSynchronous = false
        let once = PhotosOnce()
        let reqId = PhotosBox<PHImageRequestID>(PHInvalidImageRequestID)
        let data: Data = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, Error>) in
            let mgr = PHImageManager.default()
            DispatchQueue.global().asyncAfter(deadline: .now() + 60) {
                if once.first() { mgr.cancelImageRequest(reqId.value); cont.resume(throwing: HelperError(code: .internal_error, message: "Timed out after 60 s reading the image data (iCloud download?).")) }
            }
            reqId.value = mgr.requestImageDataAndOrientation(for: a, options: o) { data, _, _, info in
                guard once.first() else { return }
                if let data { cont.resume(returning: data) }
                else if (info?[PHImageResultIsInCloudKey] as? Bool) == true && !allowNet {
                    cont.resume(throwing: HelperError.invalid("The original is only in iCloud and allowNetwork is false."))
                } else {
                    let why = (info?[PHImageErrorKey] as? NSError)?.localizedDescription ?? "no data returned"
                    cont.resume(throwing: HelperError(code: .internal_error, message: "Could not read the image data (\(why))."))
                }
            }
        }
        return try photosParseExif(id: a.localIdentifier, data: data, fallbackSize: (a.pixelWidth, a.pixelHeight))
    }
}

extension PhotosKitStore: PhotosDeepStore {}
