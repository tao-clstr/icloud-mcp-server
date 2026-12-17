"""iCloud Drive operations (drive.*), on top of pyicloud's DriveService.

Paths are "/"-separated from the Drive root ("/" is the root, "/Documents/notes.txt"); a segment matches a name exactly, else
case-insensitively when that is unambiguous. Every operation goes through pyicloud's own calls (retrieveItemDetailsInFolders,
docws download, upload/web + update/documents, createFolders, moveItemsToTrash): no URL given by a caller is ever fetched.
Content never reaches a log: file bytes are returned (read_text), stored in a private temp file (download), or sent to Apple.
"""

from __future__ import annotations

import codecs
import io
import os
import time
from collections import deque
from datetime import timezone
from typing import Any, Iterator

from pyicloud.exceptions import TokenException
from pyicloud.services.drive import CLOUD_DOCS_ZONE_ID_ROOT, DriveNode

from ..errors import SidecarError
from .downloads import MAX_DOWNLOAD_BYTES, guess_mime, safe_filename

DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT = 200, 2000
DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT = 50, 200
DEFAULT_MAX_DEPTH, MAX_MAX_DEPTH = 4, 8
DEFAULT_SCAN_LIMIT, MAX_SCAN_LIMIT = 2000, 20000
MAX_FOLDER_LISTINGS = 150  # one request each: a search never costs more than this many folder reads
DEFAULT_READ_BYTES, MAX_READ_BYTES = 200_000, 1_000_000
MAX_WRITE_BYTES = 5 * 1024 * 1024
MAX_PATH_SEGMENTS = 30
MAX_NAME_LENGTH = 255
LISTING_RETRIES = 3

FOLDER_TYPES = frozenset({"folder", "app_library"})
BINARY_EXTENSIONS = frozenset({
    "png", "jpg", "jpeg", "gif", "heic", "heif", "webp", "bmp", "tif", "tiff", "ico", "psd", "ai", "raw", "dng", "cr2", "nef", "arw",
    "pdf", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar", "dmg", "iso", "pkg", "app", "exe", "dll", "so", "dylib", "bin", "class", "jar", "pyc",
    "mov", "mp4", "m4v", "avi", "mkv", "webm", "mp3", "m4a", "aac", "wav", "flac", "ogg", "aiff",
    "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key", "sketch", "fig",
    "sqlite", "sqlite3", "db", "otf", "ttf", "woff", "woff2", "icns",
})

_sleep = time.sleep  # patched by tests


# ---------------------------------------------------------------------------------------------------------------------
# params and names
# ---------------------------------------------------------------------------------------------------------------------
def _int(params: dict[str, Any], name: str, default: int, low: int, high: int) -> int:
    value = params.get(name)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != int(value):
        raise SidecarError("invalid_params", f"{name} must be an integer.")
    return max(low, min(high, int(value)))


def _split_path(path: Any) -> list[str]:
    if not isinstance(path, str):
        raise SidecarError("invalid_params", "path must be a string.")
    if "\x00" in path:
        raise SidecarError("invalid_params", "path contains a NUL character.")
    segments = [s for s in path.replace("\\", "/").split("/") if s not in ("", ".")]
    if ".." in segments:
        raise SidecarError("invalid_params", "path must not contain '..'.")
    if len(segments) > MAX_PATH_SEGMENTS or any(len(s) > MAX_NAME_LENGTH for s in segments):
        raise SidecarError("invalid_params", "path is too long.")
    return segments


def _check_new_name(name: str) -> None:
    if not name or name in (".", "..") or "\x00" in name or "/" in name or len(name) > MAX_NAME_LENGTH or name != name.strip():
        raise SidecarError("invalid_params", "Not a valid file or folder name.")


def _join(parent_path: str, name: str) -> str:
    return (parent_path.rstrip("/") + "/" + name) if parent_path != "/" else "/" + name


# ---------------------------------------------------------------------------------------------------------------------
# nodes
# ---------------------------------------------------------------------------------------------------------------------
def _display_name(service: Any, data: dict[str, Any]) -> str:
    return DriveNode(service, data).name


def _kind(data: dict[str, Any]) -> str:
    return str(data.get("type") or "unknown").lower()


def _is_root(data: dict[str, Any]) -> bool:
    return data.get("drivewsid") == CLOUD_DOCS_ZONE_ID_ROOT


def _fetch(service: Any, drivewsid: str) -> dict[str, Any]:
    data = service.get_node_data(drivewsid)
    if not isinstance(data, dict) or data.get("status") not in (None, "OK") or "drivewsid" not in data:
        raise SidecarError("not_found", "No Drive item with this id.")
    return data


def _folder_data(service: Any, data: dict[str, Any]) -> dict[str, Any]:
    """The node with its ``items``. A child seen in a listing is a summary: read the folder itself."""
    if "items" in data:
        return data
    if _kind(data) not in FOLDER_TYPES and not _is_root(data):
        raise SidecarError("unsupported", "This item is not a folder.")
    return _fetch(service, data["drivewsid"])


def _children(service: Any, data: dict[str, Any]) -> list[dict[str, Any]]:
    items = _folder_data(service, data).get("items") or []
    return [i for i in items if isinstance(i, dict)]


def _pick(service: Any, items: list[dict[str, Any]], wanted: str) -> dict[str, Any] | None:
    named = [(i, _display_name(service, i)) for i in items]
    exact = [i for i, n in named if n == wanted]
    if exact:
        return exact[0]
    folded = [i for i, n in named if n.casefold() == wanted.casefold()]
    if len(folded) == 1:
        return folded[0]
    if len(folded) > 1:
        raise SidecarError("invalid_params", f"Several items in the same folder match '{wanted}' ignoring case; use the exact name or an id.")
    return None


def _walk(service: Any, segments: list[str]) -> tuple[dict[str, Any], str]:
    """(node data, canonical path) for a list of segments; ``not_found`` when one is missing."""
    current = _fetch(service, CLOUD_DOCS_ZONE_ID_ROOT)
    path = "/"
    for index, wanted in enumerate(segments):
        if _kind(current) == "file":
            raise SidecarError("not_found", "A parent in this path is a file, not a folder.")
        child = _pick(service, _children(service, current), wanted)
        if child is None:
            raise SidecarError("not_found", f"Not found: {_join(path, wanted)}")
        path = _join(path, _display_name(service, child))
        current = child
    return current, path


def _path_of(service: Any, data: dict[str, Any]) -> str:
    """Path of a node known by id only: climbs the parent links (one request per level)."""
    if _is_root(data):
        return "/"
    names = [_display_name(service, data)]
    parent = data.get("parentId")
    for _ in range(MAX_PATH_SEGMENTS):
        if not parent or parent == CLOUD_DOCS_ZONE_ID_ROOT:
            break
        try:
            node = _fetch(service, parent)
        except SidecarError:
            break
        names.append(_display_name(service, node))
        parent = node.get("parentId")
    return "/" + "/".join(reversed(names))


def _target(service: Any, params: dict[str, Any]) -> tuple[dict[str, Any], str]:
    node_id, path = params.get("id"), params.get("path")
    if node_id is not None:
        if not isinstance(node_id, str) or not node_id.strip() or len(node_id) > 300:
            raise SidecarError("invalid_params", "id must be a non-empty string.")
        data = _fetch(service, node_id.strip())
        return data, _path_of(service, data)
    return _walk(service, _split_path("/" if path is None else path))


def _modified(service: Any, data: dict[str, Any]) -> str | None:
    try:
        moment = DriveNode(service, data).date_modified
    except ValueError:
        return None
    return moment.replace(tzinfo=timezone.utc).isoformat().replace("+00:00", "Z") if moment else None


def _size(data: dict[str, Any]) -> int | None:
    try:
        return int(data["size"])
    except (KeyError, TypeError, ValueError):
        return None


def _item(service: Any, data: dict[str, Any], path: str) -> dict[str, Any]:
    kind = _kind(data)
    root = _is_root(data)
    out: dict[str, Any] = {
        "id": data["drivewsid"],
        "name": "iCloud Drive" if root else _display_name(service, data),
        "path": path,
        "type": "folder" if root else (kind if kind in ("file", "folder", "app_library") else "file"),
    }
    size = _size(data) if kind == "file" else None  # pyicloud's DriveNode.size reports an empty file as None
    modified = _modified(service, data)
    extra = {"size": size, "modified": modified, "extension": data.get("extension") or None, "etag": data.get("etag")}
    out.update({k: v for k, v in extra.items() if v is not None})
    return out


def _file_target(service: Any, params: dict[str, Any]) -> tuple[DriveNode, dict[str, Any], str]:
    data, path = _target(service, params)
    if _kind(data) != "file":
        raise SidecarError("unsupported", "This item is a folder, not a file.")
    return DriveNode(service, data), data, path


def _open(node: DriveNode) -> Any:
    try:
        return node.open(stream=True)
    except KeyError:
        raise SidecarError("unsupported", "Apple offers no download for this item.") from None


# ---------------------------------------------------------------------------------------------------------------------
# list / search / info
# ---------------------------------------------------------------------------------------------------------------------
def _list(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    limit = _int(params, "limit", DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT)
    service = ctx.api.drive
    data, path = _target(service, params)
    if _kind(data) == "file":
        raise SidecarError("unsupported", "This item is a file, not a folder.")
    data = _folder_data(service, data)
    items = _children(service, data)
    shown = items[:limit]
    return {
        "folder": _item(service, data, path),
        "items": [_item(service, i, _join(path, _display_name(service, i))) for i in shown],
        "truncated": len(items) > limit,
    }


def _search(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    query = params.get("query")
    if not isinstance(query, str) or not query.strip():
        raise SidecarError("invalid_params", "query must be a non-empty string.")
    needle = query.strip().casefold()
    max_depth = _int(params, "max_depth", DEFAULT_MAX_DEPTH, 1, MAX_MAX_DEPTH)
    limit = _int(params, "limit", DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT)
    scan_limit = _int(params, "scan_limit", DEFAULT_SCAN_LIMIT, 1, MAX_SCAN_LIMIT)
    service = ctx.api.drive
    start, start_path = _target(service, {"path": params.get("path", "/")})
    if _kind(start) == "file":
        raise SidecarError("unsupported", "path must be a folder.")

    found: list[dict[str, Any]] = []
    scanned = 0
    listings = 0
    incomplete = False
    queue: deque[tuple[dict[str, Any], str, int]] = deque([(start, start_path, 0)])
    while queue:
        node, path, depth = queue.popleft()
        if "items" not in node:
            if listings >= MAX_FOLDER_LISTINGS:
                incomplete = True
                break
            listings += 1
        for child in _children(service, node):
            scanned += 1
            name = _display_name(service, child)
            child_path = _join(path, name)
            if needle in name.casefold():
                if len(found) >= limit:
                    incomplete = True
                    break
                found.append(_item(service, child, child_path))
            if _kind(child) in FOLDER_TYPES:
                if depth < max_depth:
                    queue.append((child, child_path, depth + 1))
                else:
                    incomplete = True  # deeper levels exist and were not read
            if scanned >= scan_limit:
                incomplete = True
                break
        else:
            continue
        break
    return {"items": found, "scanned": scanned, "truncated": incomplete}


def _info(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    service = ctx.api.drive
    data, path = _target(service, params)
    return _item(service, data, path)


# ---------------------------------------------------------------------------------------------------------------------
# read / download
# ---------------------------------------------------------------------------------------------------------------------
def _read_text(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    max_bytes = _int(params, "max_bytes", DEFAULT_READ_BYTES, 1, MAX_READ_BYTES)
    service = ctx.api.drive
    node, data, path = _file_target(service, params)
    extension = str(data.get("extension") or os.path.splitext(node.name)[1].lstrip(".")).lower()
    if extension in BINARY_EXTENSIONS:
        raise SidecarError("unsupported", f"A .{extension} file is binary; use drive.download instead.")
    response = _open(node)
    try:
        buffer = bytearray()
        for chunk in response.iter_content(65536):
            buffer += chunk
            if len(buffer) > max_bytes:
                break
    finally:
        response.close()
    truncated = len(buffer) > max_bytes
    raw = bytes(buffer[:max_bytes])
    if b"\x00" in raw:
        raise SidecarError("unsupported", "This file is binary (it contains NUL bytes); use drive.download instead.")
    # The incremental decoder keeps a multi-byte character cut by the limit out of the text instead of garbling it.
    text = codecs.getincrementaldecoder("utf-8")(errors="replace").decode(raw, final=not truncated)
    if text.startswith("\ufeff"):
        text = text[1:]
    return {"item": _item(service, data, path), "text": text, "truncated": truncated, "encoding": "utf-8"}


def _download(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    service = ctx.api.drive
    node, data, _path = _file_target(service, params)
    size = node.size
    if size is not None and size > MAX_DOWNLOAD_BYTES:
        raise SidecarError("too_large", f"The file is larger than the {MAX_DOWNLOAD_BYTES // (1024 * 1024)} MiB download cap.")
    filename = safe_filename(node.name, default="file")
    response = _open(node)

    def chunks() -> Iterator[bytes]:
        try:
            yield from response.iter_content(65536)
        finally:
            response.close()

    stream = chunks()
    try:
        return ctx.downloads.store_chunks(stream, filename, guess_mime(filename))
    finally:
        stream.close()


# ---------------------------------------------------------------------------------------------------------------------
# write / mkdir
# ---------------------------------------------------------------------------------------------------------------------
class _NamedBytes(io.BytesIO):
    """pyicloud takes the upload's name from ``file_object.name`` (sent to Apple as is): keep it a bare file name."""

    def __init__(self, data: bytes, name: str) -> None:
        super().__init__(data)
        self.name = name


def _find_uploaded(service: Any, folder: dict[str, Any], name: str) -> dict[str, Any] | None:
    for attempt in range(LISTING_RETRIES):
        fresh = _fetch(service, folder["drivewsid"])
        match = _pick(service, [i for i in _children(service, fresh) if _kind(i) == "file"], name)
        if match is not None:
            return match
        if attempt + 1 < LISTING_RETRIES:
            _sleep(0.5)
    return None


def _upload(service: Any, folder: dict[str, Any], name: str, data: bytes) -> None:
    try:
        service.send_file(folder["docwsid"], _NamedBytes(data, name), zone=folder["zone"])
    except TokenException:
        raise SidecarError("needs_login", "The iCloud session has no upload token. Sign in again on the /auth page.") from None


def _write_text(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    text = params.get("text")
    overwrite = params.get("overwrite", False)
    if not isinstance(text, str):
        raise SidecarError("invalid_params", "text must be a string.")
    if not isinstance(overwrite, bool):
        raise SidecarError("invalid_params", "overwrite must be a boolean.")
    segments = _split_path(params.get("path"))
    if not segments:
        raise SidecarError("invalid_params", "path must name a file.")
    name = segments[-1]
    _check_new_name(name)
    data = text.encode("utf-8")
    if len(data) > MAX_WRITE_BYTES:
        raise SidecarError("too_large", f"The text is larger than {MAX_WRITE_BYTES // (1024 * 1024)} MiB.")

    service = ctx.api.drive
    parent, parent_path = _walk(service, segments[:-1])
    if _kind(parent) == "file":
        raise SidecarError("not_found", "The parent of this path is a file.")
    parent = _folder_data(service, parent)
    existing = _pick(service, _children(service, parent), name)
    if existing is not None:
        if _kind(existing) != "file":
            raise SidecarError("conflict", "A folder with this name already exists.")
        if not overwrite:
            raise SidecarError("conflict", "A file with this name already exists; pass overwrite to replace it.")
        name = _display_name(service, existing)  # keep Apple's spelling of the name

    trashed: tuple[str, str] | None = None
    if existing is not None:
        # Replace = the old file goes to Recently Deleted (recoverable for 30 days), then the new one takes its name.
        # Nothing else is touched. If the upload fails, the old file is put back.
        moved = service.move_items_to_trash(existing["drivewsid"], existing.get("etag", ""))
        reply: dict[str, Any] = {}
        try:
            reply = moved["items"][0]
        except (KeyError, IndexError, TypeError):
            pass
        if reply.get("status") not in (None, "OK"):
            raise SidecarError("conflict", "The file changed since it was read, so nothing was replaced. Read it again and retry.")
        trashed = (existing["drivewsid"], reply.get("etag") or existing.get("etag", ""))
    try:
        _upload(service, parent, name, data)
        created = _find_uploaded(service, parent, name)
    except BaseException:
        if trashed is not None:
            try:
                service.recover_items_from_trash(*trashed)
            except Exception:  # noqa: BLE001 - best effort; the old file is still in Recently Deleted
                pass
        raise
    if created is None:
        raise SidecarError("apple_unavailable", "Apple accepted the upload but the file is not listed yet. Check the folder in a minute.", retry_after=60)
    return _item(service, created, _join(parent_path, _display_name(service, created)))


def _make_folder(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    segments = _split_path(params.get("path"))
    if not segments:
        raise SidecarError("invalid_params", "path must name a folder.")
    for name in segments:
        _check_new_name(name)
    service = ctx.api.drive
    current = _fetch(service, CLOUD_DOCS_ZONE_ID_ROOT)
    path = "/"
    for name in segments:
        child = _pick(service, _children(service, current), name)
        if child is not None:
            if _kind(child) not in FOLDER_TYPES:
                raise SidecarError("conflict", f"A file named '{_display_name(service, child)}' is in the way.")
            current, path = child, _join(path, _display_name(service, child))
            continue
        created = service.create_folders(current["drivewsid"], name)
        folders = created.get("folders") if isinstance(created, dict) else None
        new = folders[0] if folders and isinstance(folders[0], dict) and "drivewsid" in folders[0] and folders[0].get("status") in (None, "OK") else None
        if new is None:  # read it back
            new = _pick(service, _children(service, _fetch(service, current["drivewsid"])), name)
        if new is None:
            raise SidecarError("apple_unavailable", "Apple did not confirm the new folder. Check iCloud Drive in a minute.", retry_after=60)
        current, path = new, _join(path, name)
    return _item(service, current, path)


def _guard(fn: Any) -> Any:
    def wrapper(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
        try:
            return fn(ctx, params)
        except TokenException:
            raise SidecarError("needs_login", "The iCloud session has no Drive token. Sign in again on the /auth page.") from None

    wrapper.__name__ = fn.__name__
    return wrapper


METHODS = {
    "drive.list": _guard(_list),
    "drive.search": _guard(_search),
    "drive.info": _guard(_info),
    "drive.read_text": _guard(_read_text),
    "drive.download": _guard(_download),
    "drive.write_text": _guard(_write_text),
    "drive.make_folder": _guard(_make_folder),
}
