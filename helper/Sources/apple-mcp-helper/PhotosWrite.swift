// Photos write commands: photos.createAlbum | addToAlbum | removeFromAlbum | setFavorite | importFile | trash.
// Real implementation on PhotoKit (PHPhotoLibrary.performChanges). Nothing here is ever deleted for good:
// removeFromAlbum only unlinks, trash moves to "Recently Deleted" (recoverable for 30 days), importFile never touches the source file.
// The synthetic store (PhotosFake.swift) implements the same contract without touching any library.
import Foundation
import Photos
import UniformTypeIdentifiers

// MARK: - Wire types

struct PhotosCreateAlbumRequest: Decodable { var title: String; var folderId: String? }
struct PhotosCreateAlbumResponse: Encodable { let id: String; let title: String }

struct PhotosAlbumItemsRequest: Decodable { var albumId: String; var ids: [String] }
struct PhotosAddToAlbumResponse: Encodable { let albumId: String; let added: Int; let alreadyThere: Int; let notFound: [String] }
struct PhotosRemoveFromAlbumResponse: Encodable { let albumId: String; let removed: Int; let notInAlbum: Int }

struct PhotosSetFavoriteRequest: Decodable { var ids: [String]; var favorite: Bool }
struct PhotosSetFavoriteResponse: Encodable { let updated: Int; let notFound: [String] }

struct PhotosImportRequest: Decodable { var path: String; var albumId: String?; var deleteSource: Bool? }
struct PhotosImportResponse: Encodable { let id: String; let filename: String; let mediaType: String; var albumId: String? }

struct PhotosTrashRequest: Decodable { var ids: [String] }
struct PhotosTrashResponse: Encodable { let trashed: Int; let notFound: [String] }

// MARK: - Validation shared by both stores

func photosCheckCreateAlbum(_ r: PhotosCreateAlbumRequest) throws {
    let t = r.title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !t.isEmpty, t.count <= 255 else { throw HelperError.invalid("title must be 1 to 255 characters") }
    if t.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) { throw HelperError.invalid("title must not contain control characters") }
}

func photosCheckAlbumItems(_ r: PhotosAlbumItemsRequest, max: Int) throws {
    guard !r.albumId.isEmpty else { throw HelperError.invalid("albumId is required") }
    try photosCheckIds(r.ids, max: max)
}

/// Validates an import request and returns the file URL, its file name and "photo" | "video".
func photosCheckImport(_ r: PhotosImportRequest) throws -> (url: URL, filename: String, mediaType: String) {
    if r.deleteSource == true { throw HelperError.invalid("deleteSource is not supported: the source file is never deleted") }
    guard r.path.hasPrefix("/") else { throw HelperError.invalid("path must be absolute") }
    let url = URL(fileURLWithPath: r.path).standardizedFileURL
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir) else { throw HelperError.notFound("File not found: \(url.path)") }
    guard !isDir.boolValue else { throw HelperError.invalid("path is a directory, not a file") }
    guard FileManager.default.isReadableFile(atPath: url.path) else { throw HelperError.invalid("File is not readable: \(url.path)") }
    let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)??.int64Value ?? 0
    guard size > 0 else { throw HelperError.invalid("File is empty") }
    let type = (try? url.resourceValues(forKeys: [.contentTypeKey]).contentType) ?? UTType(filenameExtension: url.pathExtension)
    guard let t = type else { throw HelperError.invalid("Cannot determine the file type (UTI) of \(url.lastPathComponent)") }
    if t.conforms(to: .movie) { return (url, url.lastPathComponent, "video") }
    if t.conforms(to: .image) { return (url, url.lastPathComponent, "photo") }
    throw HelperError.invalid("Unsupported file type \(t.identifier): only images and videos can be imported")
}

// MARK: - PhotoKit

private func photosChangeError(_ e: Error) -> HelperError {
    if let h = e as? HelperError { return h }
    let ns = e as NSError
    if ns.domain == PHPhotosErrorDomain {
        switch PHPhotosError.Code(rawValue: ns.code) {
        case .some(.accessUserDenied), .some(.accessRestricted):
            return HelperError.permission("Photos write access was refused. Allow full access to Photos for the app that hosts this server.")
        case .some(.userCancelled):
            return HelperError.invalid("The change was cancelled in the system confirmation dialog.")
        default: break
        }
    }
    return HelperError(code: .internal_error, message: "Photos could not apply the change: \(e.localizedDescription)")
}

/// Runs a PhotoKit change block. The block must capture only Sendable values (identifiers), refetching objects inside.
func photosPerformChanges(_ block: @escaping @Sendable () -> Void) async throws {
    do { try await PHPhotoLibrary.shared().performChanges(block) } catch { throw photosChangeError(error) }
}

extension PhotosKitStore {
    /// Fetches assets by identifier in batches; returns the found ones (input order lost) and the identifiers not found.
    func photosKitFetchByIds(_ ids: [String]) -> (found: [PHAsset], missing: [String]) {
        var seen = Set<String>()
        let unique = ids.filter { seen.insert($0).inserted }
        var found: [PHAsset] = []
        var i = 0
        while i < unique.count {
            let batch = Array(unique[i..<min(unique.count, i + photosFetchBatch)])
            PHAsset.fetchAssets(withLocalIdentifiers: batch, options: nil).enumerateObjects { a, _, _ in found.append(a) }
            i += photosFetchBatch
        }
        let have = Set(found.map { $0.localIdentifier })
        return (found, unique.filter { !have.contains($0) })
    }

    private func userAlbum(_ id: String, operation: PHCollectionEditOperation) throws -> PHAssetCollection {
        guard let album = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [id], options: nil).firstObject else { throw HelperError.notFound("Album not found: \(id)") }
        guard album.assetCollectionType == .album else { throw HelperError.invalid("Smart albums are computed by Photos and cannot be edited") }
        guard album.canPerform(operation) else { throw HelperError.invalid("This album is read-only (shared or synced albums cannot be edited here)") }
        return album
    }

    func createAlbum(_ r: PhotosCreateAlbumRequest) async throws -> PhotosCreateAlbumResponse {
        _ = try photosRequireAccess(authStatus())
        let title = r.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if let f = r.folderId, PHCollectionList.fetchCollectionLists(withLocalIdentifiers: [f], options: nil).firstObject == nil { throw HelperError.notFound("Folder not found: \(f)") }
        let folderId = r.folderId
        let box = PhotosBox<String>("")
        try await photosPerformChanges {
            let req = PHAssetCollectionChangeRequest.creationRequestForAssetCollection(withTitle: title)
            let placeholder = req.placeholderForCreatedAssetCollection
            box.value = placeholder.localIdentifier
            if let f = folderId, let list = PHCollectionList.fetchCollectionLists(withLocalIdentifiers: [f], options: nil).firstObject {
                PHCollectionListChangeRequest(for: list)?.addChildCollections([placeholder] as NSArray)
            }
        }
        return PhotosCreateAlbumResponse(id: box.value, title: title)
    }

    func addToAlbum(_ r: PhotosAlbumItemsRequest) async throws -> PhotosAddToAlbumResponse {
        _ = try photosRequireAccess(authStatus())
        let album = try userAlbum(r.albumId, operation: .addContent)
        let (found, missing) = photosKitFetchByIds(r.ids)
        var inAlbum = Set<String>()
        PHAsset.fetchAssets(in: album, options: nil).enumerateObjects { a, _, _ in inAlbum.insert(a.localIdentifier) }
        let toAdd = found.map { $0.localIdentifier }.filter { !inAlbum.contains($0) }
        if !toAdd.isEmpty {
            let albumId = r.albumId
            try await photosPerformChanges {
                guard let alb = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [albumId], options: nil).firstObject else { return }
                let assets = PHAsset.fetchAssets(withLocalIdentifiers: toAdd, options: nil)
                PHAssetCollectionChangeRequest(for: alb)?.addAssets(assets)
            }
        }
        return PhotosAddToAlbumResponse(albumId: r.albumId, added: toAdd.count, alreadyThere: found.count - toAdd.count, notFound: missing)
    }

    func removeFromAlbum(_ r: PhotosAlbumItemsRequest) async throws -> PhotosRemoveFromAlbumResponse {
        _ = try photosRequireAccess(authStatus())
        let album = try userAlbum(r.albumId, operation: .removeContent)
        var seen = Set<String>()
        let unique = r.ids.filter { seen.insert($0).inserted }
        var inAlbum = Set<String>()
        PHAsset.fetchAssets(in: album, options: nil).enumerateObjects { a, _, _ in inAlbum.insert(a.localIdentifier) }
        let toRemove = unique.filter { inAlbum.contains($0) }
        if !toRemove.isEmpty {
            let albumId = r.albumId
            try await photosPerformChanges {
                guard let alb = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [albumId], options: nil).firstObject else { return }
                let assets = PHAsset.fetchAssets(withLocalIdentifiers: toRemove, options: nil)
                PHAssetCollectionChangeRequest(for: alb)?.removeAssets(assets)
            }
        }
        return PhotosRemoveFromAlbumResponse(albumId: r.albumId, removed: toRemove.count, notInAlbum: unique.count - toRemove.count)
    }

    func setFavorite(_ r: PhotosSetFavoriteRequest) async throws -> PhotosSetFavoriteResponse {
        _ = try photosRequireAccess(authStatus())
        let (found, missing) = photosKitFetchByIds(r.ids)
        let ids = found.map { $0.localIdentifier }
        let fav = r.favorite
        if !ids.isEmpty {
            try await photosPerformChanges {
                PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil).enumerateObjects { a, _, _ in
                    let req = PHAssetChangeRequest(for: a)
                    if req.isFavorite != fav { req.isFavorite = fav }
                }
            }
        }
        return PhotosSetFavoriteResponse(updated: ids.count, notFound: missing)
    }

    func importFile(_ r: PhotosImportRequest) async throws -> PhotosImportResponse {
        _ = try photosRequireAccess(authStatus())
        let f = try photosCheckImport(r)
        if let al = r.albumId { _ = try userAlbum(al, operation: .addContent) }
        let albumId = r.albumId
        let box = PhotosBox<String>("")
        try await photosPerformChanges {
            let req = PHAssetCreationRequest.forAsset()
            let o = PHAssetResourceCreationOptions()
            o.shouldMoveFile = false            // never consume the source file
            o.originalFilename = f.filename
            req.addResource(with: f.mediaType == "video" ? .video : .photo, fileURL: f.url, options: o)
            let placeholder = req.placeholderForCreatedAsset
            box.value = placeholder?.localIdentifier ?? ""
            if let al = albumId, let alb = PHAssetCollection.fetchAssetCollections(withLocalIdentifiers: [al], options: nil).firstObject, let p = placeholder {
                PHAssetCollectionChangeRequest(for: alb)?.addAssets([p] as NSArray)
            }
        }
        guard !box.value.isEmpty else { throw HelperError(code: .internal_error, message: "Photos did not return an identifier for the imported asset") }
        return PhotosImportResponse(id: box.value, filename: f.filename, mediaType: f.mediaType, albumId: albumId)
    }

    func trash(_ r: PhotosTrashRequest) async throws -> PhotosTrashResponse {
        _ = try photosRequireAccess(authStatus())
        let (found, missing) = photosKitFetchByIds(r.ids)
        let ids = found.map { $0.localIdentifier }
        if !ids.isEmpty {
            // Moves to "Recently Deleted" (30 days). macOS may ask for a confirmation; that is expected.
            try await photosPerformChanges {
                PHAssetChangeRequest.deleteAssets(PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil))
            }
        }
        return PhotosTrashResponse(trashed: ids.count, notFound: missing)
    }
}
