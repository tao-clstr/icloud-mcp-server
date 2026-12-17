// Contact photos: contacts.photo (read, recompressed JPEG in a caller-owned private folder) and contacts.setPhoto
// (replace the photo from an existing image file). Nothing is ever deleted; the source file is only read.
// Fake mode (APPLE_MCP_HELPER_FAKE=1) draws a synthetic picture, so no real contact data is involved.
import Contacts
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct ContactPhotoPayload: Decodable { var id: String; var maxDimension: Int?; var quality: Double?; var dir: String; var full: Bool? }
struct ContactSetPhotoPayload: Decodable { var id: String; var path: String }

struct ContactPhotoResult: Encodable {
    var id: String; var ok: Bool; var path: String; var mimeType: String; var bytes: Int; var width: Int; var height: Int; var source: String
}
struct ContactSetPhotoResult: Encodable { var id: String; var ok: Bool }

private let maxSourceBytes = 25 * 1024 * 1024

/// Decode any image bytes, scale down (never up) so the longest side is at most `maxDim`, flatten on white, encode as JPEG.
func contactsEncodeJPEG(_ data: Data, maxDim: Int, quality: Double) throws -> (data: Data, width: Int, height: Int) {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(src) > 0,
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        throw HelperError.invalid("The data is not a readable image.")
    }
    let f = min(1.0, Double(maxDim) / Double(max(img.width, img.height)))
    let w = max(1, Int((Double(img.width) * f).rounded())), h = max(1, Int((Double(img.height) * f).rounded()))
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
        throw HelperError(code: .internal_error, message: "Cannot create bitmap")
    }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    guard let out = ctx.makeImage() else { throw HelperError(code: .internal_error, message: "Cannot render image") }
    let buf = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(buf, UTType.jpeg.identifier as CFString, 1, nil) else { throw HelperError(code: .internal_error, message: "Cannot create JPEG encoder") }
    CGImageDestinationAddImage(dest, out, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { throw HelperError(code: .internal_error, message: "Cannot encode JPEG") }
    return (buf as Data, w, h)
}

func contactsPhotoCommand(_ store: any ContactsStore, _ p: ContactPhotoPayload) throws -> ContactPhotoResult {
    guard !p.id.isEmpty else { throw HelperError.invalid("id is required") }
    let maxDim = p.maxDimension ?? 512, quality = p.quality ?? 0.85
    guard maxDim >= 16 && maxDim <= 1024 else { throw HelperError.invalid("maxDimension must be between 16 and 1024") }
    guard quality >= 0.1 && quality <= 1.0 else { throw HelperError.invalid("quality must be between 0.1 and 1.0") }
    guard p.dir.hasPrefix("/") else { throw HelperError.invalid("dir must be an absolute path") }
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: p.dir, isDirectory: &isDir), isDir.boolValue else { throw HelperError.invalid("dir must be an existing folder") }
    let (raw, source) = try store.photoData(id: p.id, full: p.full ?? false)
    let jpeg = try contactsEncodeJPEG(raw, maxDim: maxDim, quality: quality)
    // File name derived from a hash, never from the id itself.
    let tag = String(format: "%08x", p.id.unicodeScalars.reduce(UInt32(5381)) { ($0 &* 33) &+ $1.value })
    let url = URL(fileURLWithPath: p.dir).appendingPathComponent("contact-\(tag).jpg")
    do { try jpeg.data.write(to: url, options: .atomic) } catch { throw HelperError(code: .internal_error, message: "Cannot write the image file: \(error.localizedDescription)") }
    return ContactPhotoResult(id: p.id, ok: true, path: url.path, mimeType: "image/jpeg", bytes: jpeg.data.count, width: jpeg.width, height: jpeg.height, source: source)
}

func contactsSetPhotoCommand(_ store: any ContactsStore, _ p: ContactSetPhotoPayload) throws -> ContactSetPhotoResult {
    guard !p.id.isEmpty else { throw HelperError.invalid("id is required") }
    guard p.path.hasPrefix("/") else { throw HelperError.invalid("path must be an absolute path") }
    let url = URL(fileURLWithPath: p.path).resolvingSymlinksInPath()
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else { throw HelperError.invalid("path must be an existing image file") }
    let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)??.intValue ?? 0
    guard size > 0 && size <= maxSourceBytes else { throw HelperError.invalid("The image file must be between 1 byte and 25 MiB.") }
    guard let data = FileManager.default.contents(atPath: url.path) else { throw HelperError.invalid("The file cannot be read.") }
    guard let src = CGImageSourceCreateWithData(data as CFData, nil), let type = CGImageSourceGetType(src),
          UTType(type as String)?.conforms(to: .image) == true else {
        throw HelperError.invalid("The file is not an image (JPEG, PNG, HEIC, TIFF, GIF or BMP expected).")
    }
    // Normalised to a JPEG of at most 1024 px: keeps the stored photo small and accepts HEIC/PNG sources.
    let jpeg = try contactsEncodeJPEG(data, maxDim: 1024, quality: 0.9)
    try store.setPhotoData(id: p.id, data: jpeg.data)
    return ContactSetPhotoResult(id: p.id, ok: true)
}

extension RealContactsStore {
    func photoData(id: String, full: Bool) throws -> (data: Data, source: String) {
        try requireAccess()
        do {
            let keys: [CNKeyDescriptor] = [CNContactIdentifierKey, CNContactImageDataAvailableKey, CNContactThumbnailImageDataKey, CNContactImageDataKey].map { $0 as CNKeyDescriptor }
            let req = CNContactFetchRequest(keysToFetch: keys)
            req.predicate = CNContact.predicateForContacts(withIdentifiers: [id])
            req.unifyResults = false
            var found: CNContact?
            try store.enumerateContacts(with: req) { c, stop in found = c; stop.pointee = true }
            guard let c = found else { throw HelperError.notFound("No contact with id \(id)") }
            guard c.imageDataAvailable else { throw HelperError.notFound("This contact has no photo.") }
            if full, let d = c.imageData { return (d, "full") }
            if let t = c.thumbnailImageData { return (t, "thumbnail") }
            if let d = c.imageData { return (d, "full") }
            throw HelperError.notFound("This contact has no photo.")
        } catch { throw mapError(error) }
    }

    func setPhotoData(id: String, data: Data) throws {
        try requireAccess()
        do {
            let req0 = CNContactFetchRequest(keysToFetch: [CNContactIdentifierKey as CNKeyDescriptor])
            req0.predicate = CNContact.predicateForContacts(withIdentifiers: [id])
            req0.unifyResults = false
            var found: CNContact?
            try store.enumerateContacts(with: req0) { c, stop in found = c; stop.pointee = true }
            guard let c = found, let m = c.mutableCopy() as? CNMutableContact else { throw HelperError.notFound("No contact with id \(id)") }
            m.imageData = data
            let req = CNSaveRequest()
            req.update(m)
            try store.execute(req)
        } catch { throw mapError(error) }
    }
}

extension FakeContactsStore {
    /// Synthetic picture: gradient coloured from the id, with a white square. 600 px for "full", 120 px for the thumbnail.
    private func fakePicture(id: String, side: Int) throws -> Data {
        let seed = Double(id.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) % 997 }) / 997.0
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw HelperError(code: .internal_error, message: "Cannot create bitmap")
        }
        ctx.setFillColor(CGColor(red: 0.2 + 0.5 * seed, green: 0.5, blue: 0.9 - 0.5 * seed, alpha: 1)); ctx.fill(CGRect(x: 0, y: 0, width: side, height: side))
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1)); ctx.fill(CGRect(x: side / 4, y: side / 4, width: side / 2, height: side / 2))
        guard let img = ctx.makeImage() else { throw HelperError(code: .internal_error, message: "Cannot render image") }
        let buf = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(buf, UTType.png.identifier as CFString, 1, nil) else { throw HelperError(code: .internal_error, message: "Cannot encode") }
        CGImageDestinationAddImage(dest, img, nil)
        guard CGImageDestinationFinalize(dest) else { throw HelperError(code: .internal_error, message: "Cannot encode") }
        return buf as Data
    }

    func photoData(id: String, full: Bool) throws -> (data: Data, source: String) {
        guard try fakePhotoState(id: id) else { throw HelperError.notFound("This contact has no photo.") }
        return (try fakePicture(id: id, side: full ? 600 : 120), full ? "full" : "thumbnail")
    }

    func setPhotoData(id: String, data: Data) throws {
        try fakeMarkPhoto(id: id)
    }
}
