"""Photos operations (photos.*), on top of pyicloud's CloudKit Photos service.

Design notes:
- Albums are read from the root (PrimarySync) library. "All Photos" is pyicloud's smart album "Library".
- Searches walk an album newest first (every list index Apple offers for albums is ordered by asset date, so a flipped copy
  of the album gives the newest photos first) and stop as soon as the date window is passed. ``scanned`` is the number of
  assets the walk looked at, ``truncated`` says the answer may be incomplete.
- A photo is looked up by its asset id with two CloudKit ``records/lookup`` calls (CPLAsset, then its CPLMaster). pyicloud's
  own ``album.get(id)`` falls back to scanning the whole library when an id is unknown, which is not acceptable here.
- Pixels leave the sidecar only through ``photos.view`` (resized JPEGs, in memory) and ``photos.download`` (a registered
  temporary file). Nothing about a photo is written to the logs.
"""

from __future__ import annotations

import base64
import binascii
import copy
import functools
import io
import os
import secrets
import shutil
from datetime import date, datetime, time as dtime, timedelta, timezone
from typing import Any, Callable, Iterator

from PIL import Image, ImageOps

from pyicloud.common.cloudkit import CKRecord, CKZoneIDReq
from pyicloud.common.cloudkit.client import CloudKitApiError, CloudKitAuthError, CloudKitRateLimited, CloudKitZoneNotFoundError
from pyicloud.exceptions import PyiCloudAPIResponseException, PyiCloudServiceUnavailable
from pyicloud.services.photos.constants import PRIMARY_ZONE, DirectionEnum, ListTypeEnum, SmartAlbumEnum
from pyicloud.services.photos.exceptions import (
    PhotosApiError,
    PhotosAuthError,
    PhotosRateLimited,
    PhotosServiceException,
    PhotosZoneNotFoundError,
)
from pyicloud.services.photos.mappers import record_field_value
from pyicloud.services.photos.service import PHOTO_DESIRED_KEYS, PhotoAlbumFolder, PhotoAsset, SmartPhotoAlbum

from ..errors import SidecarError, map_exception
from .downloads import guess_mime, safe_filename

ALL_PHOTOS_NAME = "All Photos"
DEFAULT_LIMIT, MAX_LIMIT = 50, 200
DEFAULT_SCAN_LIMIT, MAX_SCAN_LIMIT = 500, 5000
DEFAULT_MAX_DIMENSION, MAX_MAX_DIMENSION, MIN_MAX_DIMENSION = 1568, 2048, 64
DEFAULT_QUALITY = 0.8
DEFAULT_VIEW_BUDGET = 4 * 1024 * 1024
MAX_VIEW_BUDGET = 32 * 1024 * 1024
MAX_VIEW_IDS = 6
FLOOR_DIMENSION = 320
FLOOR_QUALITY = 0.4
MAX_VIEW_SOURCE_BYTES = 48 * 1024 * 1024  # a source picture bigger than this is not decoded for a preview
MAX_IMPORT_BYTES = 25 * 1024 * 1024
COUNT_BUDGET = 40  # album counts cost one request each; beyond this many albums, counts are left out
IMPORT_EXTENSIONS = frozenset({
    ".jpg", ".jpeg", ".png", ".heic", ".heif", ".gif", ".tif", ".tiff", ".webp", ".bmp", ".dng",
    ".mov", ".mp4", ".m4v", ".avi",
})

# Album indexes ordered by asset date: walking them newest first lets a date window stop the walk early.
_CHRONOLOGICAL_LISTS = frozenset({
    ListTypeEnum.DEFAULT, ListTypeEnum.SMART_ALBUM, ListTypeEnum.CONTAINER, ListTypeEnum.HIDDEN, ListTypeEnum.STACK,
})
_MEDIA_TYPES = ("photo", "video", "live_photo", "screenshot", "any")
_UTI_MIME = {
    "public.jpeg": "image/jpeg", "public.png": "image/png", "public.heic": "image/heic", "public.heif": "image/heif",
    "com.apple.quicktime-movie": "video/quicktime", "public.mpeg-4": "video/mp4", "com.apple.m4v-video": "video/x-m4v",
    "com.adobe.raw-image": "image/x-adobe-dng",
}
_VIEWABLE_ORIGINAL_TYPES = frozenset({"public.jpeg", "public.png"})
_SCREENSHOT_SUBTYPE_BIT = 4  # PHAssetMediaSubtypePhotoScreenshot
_SYSTEMIC_KINDS = frozenset({
    "needs_login", "needs_2fa", "apple_unavailable", "service_not_activated", "adp_approval_required", "endpoint_gone", "locked", "bad_password",
})


# ---------------------------------------------------------------------------------------------------------------------
# errors
# ---------------------------------------------------------------------------------------------------------------------
def _translate(exc: BaseException) -> BaseException:
    """pyicloud's Photos layer wraps transport errors (``PhotosApiError`` ... ``from`` the session's
    PyiCloudAPIResponseException). ``errors.map_exception`` knows the latter (503, 421, 410 ...) and not the wrappers, so
    unwrap them; wrappers that carry no HTTP cause get a typed SidecarError here."""
    cause: BaseException | None = exc
    for _ in range(6):
        if cause is None:
            break
        if isinstance(cause, PyiCloudAPIResponseException):
            return cause
        cause = cause.__cause__ or cause.__context__
    if isinstance(exc, (PhotosRateLimited, CloudKitRateLimited)):
        retry = getattr(exc, "retry_after", None)
        return SidecarError("apple_unavailable", "Apple is rate limiting Photos requests. Try again later.", retry_after=int(retry) if retry else 60, status=429)
    if isinstance(exc, (PhotosAuthError, CloudKitAuthError)):
        return SidecarError("needs_login", "The iCloud session expired. Sign in again on the /auth page.", status=401)
    if isinstance(exc, (PhotosZoneNotFoundError, CloudKitZoneNotFoundError)):
        return SidecarError("service_not_activated", "iCloud Photos is not set up for this account.")
    if isinstance(exc, (PhotosApiError, CloudKitApiError)):
        status = getattr(exc, "status", None)
        if isinstance(status, int):
            return PyiCloudAPIResponseException("Apple request failed", status)  # errors.map_exception decides the kind
        return SidecarError("internal", "iCloud Photos request failed.")
    if isinstance(exc, PhotosServiceException):
        return SidecarError("internal", "iCloud Photos request failed.")
    return exc


def _guard(fn: Callable[[Any, dict[str, Any]], dict[str, Any]]) -> Callable[[Any, dict[str, Any]], dict[str, Any]]:
    @functools.wraps(fn)
    def wrapper(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
        try:
            return fn(ctx, params)
        except SidecarError:
            raise
        except (PhotosServiceException, CloudKitApiError, CloudKitAuthError, CloudKitRateLimited) as exc:
            mapped = _translate(exc)
            if mapped is exc:
                raise
            raise mapped from exc
    return wrapper


# ---------------------------------------------------------------------------------------------------------------------
# params
# ---------------------------------------------------------------------------------------------------------------------
def _int(params: dict[str, Any], name: str, default: int, low: int, high: int) -> int:
    value = params.get(name)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != int(value):
        raise SidecarError("invalid_params", f"{name} must be an integer.")
    return max(low, min(high, int(value)))


def _float(params: dict[str, Any], name: str, default: float, low: float, high: float) -> float:
    value = params.get(name)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise SidecarError("invalid_params", f"{name} must be a number.")
    return max(low, min(high, float(value)))


def _opt_str(params: dict[str, Any], name: str) -> str | None:
    value = params.get(name)
    if value is None:
        return None
    if not isinstance(value, str):
        raise SidecarError("invalid_params", f"{name} must be a string.")
    value = value.strip()
    return value or None


def _opt_bool(params: dict[str, Any], name: str) -> bool:
    value = params.get(name)
    if value is None:
        return False
    if not isinstance(value, bool):
        raise SidecarError("invalid_params", f"{name} must be a boolean.")
    return value


def _asset_id(value: Any) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 200:
        raise SidecarError("invalid_params", "id must be a non-empty string.")
    return value.strip()


def _parse_when(value: Any, name: str, *, end: bool) -> datetime | None:
    """ISO 8601. A date without a time means the whole day (UTC): start of day for a start, the following midnight for an end
    (the window is [start, end)). A time without an offset is UTC."""
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise SidecarError("invalid_params", f"{name} must be an ISO 8601 string.")
    text = value.strip()
    try:
        if len(text) == 10:
            day = date.fromisoformat(text)
            moment = datetime.combine(day, dtime.min, tzinfo=timezone.utc)
            return moment + timedelta(days=1) if end else moment
        moment = datetime.fromisoformat(text)
    except ValueError:
        raise SidecarError("invalid_params", f"{name} is not a valid ISO 8601 date.") from None
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


# ---------------------------------------------------------------------------------------------------------------------
# assets
# ---------------------------------------------------------------------------------------------------------------------
def _media_type(asset: PhotoAsset) -> str:
    try:
        if asset.item_type == "movie":
            return "video"
        return "live_photo" if asset.is_live_photo else "photo"
    except Exception:  # noqa: BLE001 - a malformed record must not break a whole listing
        return "unknown"


def _looks_like_screenshot(asset: PhotoAsset) -> bool:
    """Heuristic used when no Screenshots smart album drives the search: the CPL subtype bit, or a name Apple's Mac and
    third party tools give screenshots."""
    for field in ("assetSubtypeV2", "assetSubtype"):
        value = record_field_value(asset.asset_record, field)
        if isinstance(value, int) and not isinstance(value, bool) and value & _SCREENSHOT_SUBTYPE_BIT:
            return True
    return asset.filename.lower().startswith("screenshot")


def _asset_dict(asset: PhotoAsset) -> dict[str, Any]:
    width, height = asset.dimensions
    out: dict[str, Any] = {
        "id": asset.id,
        "filename": asset.filename,
        "media_type": _media_type(asset),
        "created": _iso(asset.asset_date),
        "added": _iso(asset.added_date),
        "width": width,
        "height": height,
        "size": asset.size,
        "favorite": bool(record_field_value(asset.asset_record, "isFavorite")),
    }
    return {k: v for k, v in out.items() if v is not None}


def _lookup_asset(service: Any, asset_id: str) -> PhotoAsset:
    """The asset with this id (CPLAsset record name), or ``not_found``. Two lookups, never a library scan."""
    client = service.private_client
    zone = CKZoneIDReq(**PRIMARY_ZONE)
    response = client.lookup(record_names=[asset_id], zone_id=zone, desired_keys=PHOTO_DESIRED_KEYS)
    asset_record = next((r for r in response.records if isinstance(r, CKRecord) and r.recordName == asset_id and r.recordType == "CPLAsset"), None)
    if asset_record is None or asset_record.deleted:
        raise SidecarError("not_found", "No photo with this id.")
    ref = asset_record.fields.get_value("masterRef")
    master_name = getattr(ref, "recordName", None)
    if not master_name:
        raise SidecarError("not_found", "No photo with this id.")
    response = client.lookup(record_names=[master_name], zone_id=zone, desired_keys=PHOTO_DESIRED_KEYS)
    master_record = next((r for r in response.records if isinstance(r, CKRecord) and r.recordType == "CPLMaster"), None)
    if master_record is None:
        raise SidecarError("not_found", "No photo with this id.")
    return PhotoAsset(service, master_record, asset_record, library=None)


# ---------------------------------------------------------------------------------------------------------------------
# albums
# ---------------------------------------------------------------------------------------------------------------------
def _root_library(service: Any) -> Any:
    return service._get_root_library()  # noqa: SLF001 - pyicloud is pinned; the public ``libraries`` map costs two extra requests


def _album_kind(album: Any) -> str:
    if isinstance(album, SmartPhotoAlbum):
        return "smart"
    if isinstance(album, PhotoAlbumFolder):
        return "folder"
    return "user"


def _album_name(album: Any) -> str:
    if album.id == SmartAlbumEnum.ALL_PHOTOS.value:
        return ALL_PHOTOS_NAME
    return str(getattr(album, "fullname", None) or album.name)


def _match_album(albums: Any, ref: str) -> Any | None:
    by_id = albums.get(ref)
    if by_id is not None:
        return by_id
    exact = [a for a in albums if ref in (a.name, getattr(a, "fullname", a.name), _album_name(a))]
    if len(exact) == 1:
        return exact[0]
    if len(exact) > 1:
        raise SidecarError("invalid_params", "Several albums have this name; use the album id from photos.list_albums.")
    folded = ref.casefold()
    loose = [a for a in albums if folded in (a.name.casefold(), str(getattr(a, "fullname", a.name)).casefold(), _album_name(a).casefold())]
    if len(loose) == 1:
        return loose[0]
    if len(loose) > 1:
        raise SidecarError("invalid_params", "Several albums have this name; use the album id from photos.list_albums.")
    return None


def _resolve_album(service: Any, ref: str | None) -> Any:
    """An album by id, exact name, or case-insensitive unique name. None, "All Photos" and "Library" mean the whole library."""
    if ref is None or ref.casefold() in (ALL_PHOTOS_NAME.casefold(), SmartAlbumEnum.ALL_PHOTOS.value.casefold()):
        return service.all
    found = _match_album(service.albums, ref)
    if found is None:  # the cached listing may predate a new album
        found = _match_album(_root_library(service).refresh_albums(), ref)
    if found is None:
        raise SidecarError("not_found", "No album with this name or id.")
    return found


def _smart_album(service: Any, smart: SmartAlbumEnum) -> Any | None:
    return service.albums.get(smart.value)


def _list_albums(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    include_shared = _opt_bool(params, "include_shared")
    service = ctx.api.photos
    albums = list(_root_library(service).refresh_albums())
    out: list[dict[str, Any]] = []
    for album in albums:
        kind = _album_kind(album)
        entry: dict[str, Any] = {"id": album.id, "name": _album_name(album), "kind": kind}
        if kind != "folder" and len(albums) <= COUNT_BUDGET:
            try:
                entry["count"] = len(album)
            except (PhotosServiceException, CloudKitApiError):
                pass  # a count that Apple refuses is left out; the listing itself already worked
        out.append(entry)
    if include_shared:
        try:
            shared = list(service.shared_streams)
        except PyiCloudServiceUnavailable:
            shared = []
        for album in shared:
            out.append({"id": album.id, "name": album.name, "kind": "shared"})
    return {"albums": out}


# ---------------------------------------------------------------------------------------------------------------------
# photos.search
# ---------------------------------------------------------------------------------------------------------------------
def _newest_first(album: Any) -> tuple[bool, Iterator[PhotoAsset]]:
    """(is the walk chronological, iterator newest first). Albums whose index is not by asset date (Recently Deleted,
    Recently Added) are walked as they come, with no early stop."""
    chronological = getattr(album, "_list_type", None) in _CHRONOLOGICAL_LISTS
    if chronological and getattr(album, "_direction", None) == DirectionEnum.ASCENDING:
        album = copy.copy(album)
        album._direction = DirectionEnum.DESCENDING  # noqa: SLF001
        album._len = None  # noqa: SLF001
    return chronological, iter(album.photos)


def _search(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    limit = _int(params, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT)
    scan_limit = _int(params, "scan_limit", DEFAULT_SCAN_LIMIT, 1, MAX_SCAN_LIMIT)
    start = _parse_when(params.get("start_date"), "start_date", end=False)
    end = _parse_when(params.get("end_date"), "end_date", end=True)
    media_type = params.get("media_type") or "any"
    if media_type not in _MEDIA_TYPES:
        raise SidecarError("invalid_params", f"media_type must be one of {', '.join(_MEDIA_TYPES)}.")
    favorites_only = _opt_bool(params, "favorites_only")
    needle = (_opt_str(params, "filename") or "").casefold()
    album_ref = _opt_str(params, "album")

    service = ctx.api.photos
    trusted_screenshots = False
    album = None
    if media_type == "screenshot" and (album_ref is None or album_ref.casefold() == ALL_PHOTOS_NAME.casefold()):
        album = _smart_album(service, SmartAlbumEnum.SCREENSHOTS)  # Apple's own classification, no guessing
        trusted_screenshots = album is not None
    if album is None:
        album = _resolve_album(service, album_ref)

    chronological, walk = _newest_first(album)
    found: list[dict[str, Any]] = []
    scanned = 0
    truncated = False
    for asset in walk:
        scanned += 1
        when = asset.asset_date
        if chronological and start is not None and when < start:
            break  # newest first: everything after this is older than the window
        match = (start is None or when >= start) and (end is None or when < end)
        if match and favorites_only and not record_field_value(asset.asset_record, "isFavorite"):
            match = False
        if match and needle and needle not in asset.filename.casefold():
            match = False
        if match and media_type != "any":
            kind = _media_type(asset)
            if media_type == "screenshot":
                match = trusted_screenshots or (kind == "photo" and _looks_like_screenshot(asset))
            else:
                match = kind == media_type
        if match:
            if len(found) >= limit:
                truncated = True
                break
            found.append(_asset_dict(asset))
        if scanned >= scan_limit:
            nxt = next(walk, None)
            truncated = truncated or (nxt is not None and not (chronological and start is not None and nxt.asset_date < start))
            break
    return {"photos": found, "scanned": scanned, "truncated": truncated}


# ---------------------------------------------------------------------------------------------------------------------
# photos.get
# ---------------------------------------------------------------------------------------------------------------------
def _get(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    asset_id = _asset_id(params.get("id"))
    service = ctx.api.photos
    album_ref = _opt_str(params, "album")
    if album_ref is not None:
        _resolve_album(service, album_ref)  # validates the album; ids are unique in the library, so membership is not re-checked
    asset = _lookup_asset(service, asset_id)
    out = _asset_dict(asset)
    versions = []
    for name, res in asset.resources.items():
        item = {"name": name, "width": res.width, "height": res.height, "size": res.size, "type": res.type}
        versions.append({k: v for k, v in item.items() if v is not None})
    out["versions"] = versions
    return out


# ---------------------------------------------------------------------------------------------------------------------
# photos.view
# ---------------------------------------------------------------------------------------------------------------------
def _view_sources(asset: PhotoAsset) -> list[tuple[str, str]]:
    """(resource key, reported source) in the order they are tried."""
    resources = asset.resources
    if asset.item_type == "movie":
        order = [("medium_image", "video_poster"), ("thumb_image", "video_poster")]
    else:
        order = [("medium", "medium"), ("thumb", "thumb")]
        original = resources.get("original")
        if original is not None and original.type in _VIEWABLE_ORIGINAL_TYPES:
            order.append(("original", "original"))
    return [(key, source) for key, source in order if key in resources]


def _open_image(data: bytes, max_dimension: int) -> Image.Image:
    img = Image.open(io.BytesIO(data))
    img.load()
    img = ImageOps.exif_transpose(img)
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        flat = Image.new("RGB", rgba.size, (255, 255, 255))
        flat.paste(rgba, mask=rgba.getchannel("A"))
        img = flat
    elif img.mode != "RGB":
        img = img.convert("RGB")
    img.thumbnail((max_dimension, max_dimension), Image.Resampling.LANCZOS)  # bounds memory; never upscales
    return img


def _encode(img: Image.Image, dimension: int, quality: float) -> tuple[bytes, int, int]:
    work = img
    if max(img.size) > dimension:
        work = img.copy()
        work.thumbnail((dimension, dimension), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    work.save(buf, format="JPEG", quality=max(1, min(95, int(round(quality * 100)))), optimize=True)
    return buf.getvalue(), work.width, work.height


def _fetch_view_image(asset: PhotoAsset, max_dimension: int) -> tuple[Image.Image, str]:
    errors: list[str] = []
    for key, source in _view_sources(asset):
        res = asset.resources[key]
        if res.size is not None and res.size > MAX_VIEW_SOURCE_BYTES:
            errors.append("too_large")
            continue
        data = asset.download(key)
        if not data:
            continue
        try:
            return _open_image(data, max_dimension), source
        except (OSError, ValueError, Image.DecompressionBombError):
            errors.append("undecodable")
    if "too_large" in errors:
        raise SidecarError("too_large", "The picture is too large to preview.")
    raise SidecarError("unsupported", "No previewable image for this item (for example a HEIC original with no JPEG preview).")


def _view(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    ids = params.get("ids")
    if not isinstance(ids, list) or not 1 <= len(ids) <= MAX_VIEW_IDS:
        raise SidecarError("invalid_params", f"ids must be a list of 1 to {MAX_VIEW_IDS} photo ids.")
    ids = [_asset_id(i) for i in ids]
    max_dimension = _int(params, "max_dimension", DEFAULT_MAX_DIMENSION, MIN_MAX_DIMENSION, MAX_MAX_DIMENSION)
    quality = _float(params, "quality", DEFAULT_QUALITY, 0.1, 1.0)
    budget = _int(params, "max_total_bytes", DEFAULT_VIEW_BUDGET, 1024, MAX_VIEW_BUDGET)

    service = ctx.api.photos
    slots: list[dict[str, Any]] = []
    loaded: list[tuple[int, PhotoAsset, Image.Image, str]] = []
    for index, asset_id in enumerate(ids):
        slot: dict[str, Any] = {"id": asset_id, "ok": False}
        slots.append(slot)
        try:
            asset = _lookup_asset(service, asset_id)
            slot["filename"] = asset.filename
            slot["created"] = _iso(asset.asset_date)
            img, source = _fetch_view_image(asset, max_dimension)
            loaded.append((index, asset, img, source))
        except SidecarError as exc:
            slot["error"], slot["error_kind"] = exc.message, exc.kind
        except (PhotosServiceException, CloudKitApiError, CloudKitAuthError, CloudKitRateLimited, PyiCloudAPIResponseException) as exc:
            # One picture failing must not fail the others, unless the whole session or Apple is the problem.
            err = map_exception(_translate(exc))
            if err.kind in _SYSTEMIC_KINDS:
                raise err from exc
            slot["error"], slot["error_kind"] = err.message, err.kind

    dimension, q = max_dimension, quality
    reduced = False
    encoded: list[tuple[bytes, int, int]] = []
    while True:
        encoded = [_encode(img, dimension, q) for _, _, img, _ in loaded]
        total = sum(len(e[0]) for e in encoded)
        if total <= budget or (dimension <= FLOOR_DIMENSION and q <= FLOOR_QUALITY):
            break
        reduced = True
        dimension = max(FLOOR_DIMENSION, int(dimension * 0.85))
        q = max(FLOOR_QUALITY, round(q - 0.07, 2))
    # Still over budget at the floor: drop pictures from the end, each reported as too_large.
    keep = len(loaded)
    total = sum(len(e[0]) for e in encoded)
    while keep > 0 and total > budget:
        keep -= 1
        total -= len(encoded[keep][0])
    for pos, (index, asset, _img, source) in enumerate(loaded):
        slot = slots[index]
        if pos >= keep:
            slot["error"], slot["error_kind"] = "Over the preview budget even at the lowest quality; ask for fewer pictures.", "too_large"
            continue
        data, width, height = encoded[pos]
        slot.update({
            "ok": True, "data_base64": base64.b64encode(data).decode("ascii"), "width": width, "height": height,
            "bytes": len(data), "source": source,
        })
    return {"images": slots, "total_bytes": total, "reduced": reduced, "max_dimension": dimension, "quality": q}


# ---------------------------------------------------------------------------------------------------------------------
# photos.download / photos.import
# ---------------------------------------------------------------------------------------------------------------------
def _download(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    asset_id = _asset_id(params.get("id"))
    version = params.get("version") or "original"
    if version not in ("original", "medium", "thumb"):
        raise SidecarError("invalid_params", "version must be original, medium or thumb.")
    service = ctx.api.photos
    asset = _lookup_asset(service, asset_id)
    res = asset.resources.get(version)
    if res is None or not res.url:
        raise SidecarError("not_found", f"This item has no {version} version.")
    filename = safe_filename(res.filename, default="photo")
    mime = _UTI_MIME.get(res.type or "") or guess_mime(filename)
    from .downloads import MAX_DOWNLOAD_BYTES  # noqa: PLC0415

    if res.size is not None and res.size > MAX_DOWNLOAD_BYTES:
        raise SidecarError("too_large", f"The file is larger than the {MAX_DOWNLOAD_BYTES // (1024 * 1024)} MiB download cap.")
    stream = service.private_client._client.download_asset_stream(res.url)  # noqa: SLF001 - streams to disk instead of RAM
    return ctx.downloads.store_chunks(stream, filename, mime)


def _import(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    name = params.get("filename")
    data_b64 = params.get("data_base64")
    if not isinstance(name, str) or not name.strip():
        raise SidecarError("invalid_params", "filename must be a non-empty string.")
    if not isinstance(data_b64, str) or not data_b64:
        raise SidecarError("invalid_params", "data_base64 must be a non-empty base64 string.")
    if len(data_b64) > (MAX_IMPORT_BYTES // 3 + 1) * 4 + 8:
        raise SidecarError("too_large", f"The file is larger than {MAX_IMPORT_BYTES // (1024 * 1024)} MB.")
    try:
        data = base64.b64decode(data_b64, validate=True)
    except (binascii.Error, ValueError):
        raise SidecarError("invalid_params", "data_base64 is not valid base64.") from None
    if len(data) > MAX_IMPORT_BYTES:
        raise SidecarError("too_large", f"The file is larger than {MAX_IMPORT_BYTES // (1024 * 1024)} MB.")
    if not data:
        raise SidecarError("invalid_params", "The file is empty.")
    filename = safe_filename(name, default="upload")
    if os.path.splitext(filename)[1].lower() not in IMPORT_EXTENSIONS:
        raise SidecarError("unsupported", "iCloud Photos accepts pictures and videos (jpg, png, heic, gif, tiff, webp, dng, mov, mp4, m4v).")
    album_ref = _opt_str(params, "album")

    service = ctx.api.photos
    if not service.upload_root:
        raise SidecarError("unsupported", "Apple does not offer Photos upload for this account (no photosupload service).")
    album = None
    if album_ref is not None and album_ref.casefold() not in (ALL_PHOTOS_NAME.casefold(), SmartAlbumEnum.ALL_PHOTOS.value.casefold()):
        album = _resolve_album(service, album_ref)
        if _album_kind(album) != "user":
            raise SidecarError("unsupported", "Photos can only be imported into the library or into one of your own albums.")

    work = os.path.join(ctx.tmpdir, "up-" + secrets.token_hex(8))
    os.makedirs(work, mode=0o700)
    try:
        path = os.path.join(work, filename)
        with open(path, "wb") as fh:
            fh.write(data)
        asset = album.upload(path) if album is not None else service.upload(path)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    out: dict[str, Any] = {"filename": filename}
    if asset is None:
        if album is not None:
            raise SidecarError(
                "apple_unavailable",
                "The file was uploaded but Apple has not indexed it yet, so it was not added to the album. "
                "Retry in a minute: duplicates are detected and the retry will add it.",
                retry_after=60,
            )
        return out  # uploaded; Apple was still indexing it, so there is no id yet
    out["id"] = asset.id
    if album is not None:
        out["album"] = _album_name(album)
    return out


METHODS = {
    "photos.list_albums": _guard(_list_albums),
    "photos.search": _guard(_search),
    "photos.get": _guard(_get),
    "photos.view": _guard(_view),
    "photos.download": _guard(_download),
    "photos.import": _guard(_import),
}
