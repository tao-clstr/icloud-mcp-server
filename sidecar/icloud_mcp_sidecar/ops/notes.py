"""Notes operations (iCloud Notes through pyicloud's CloudKit ``NotesService``).

Methods: ``notes.list_folders``, ``notes.list``, ``notes.search``, ``notes.read``, ``notes.create``, ``notes.update``,
``notes.trash``. Result shapes are the ones of ``src/vps/protocol.ts`` (``NoteFolder``, ``NoteSummary``, ``NoteFull``).

Rules this module enforces on top of pyicloud:

- Text only. A note body is read as plain text (attachments are listed, never downloaded). ``notes.update`` replaces the
  text and refuses (``unsupported``) a shared note, a locked note, a note in Recently Deleted, a note whose body holds an
  attachment, and a note whose formatting pyicloud cannot re-encode (headings, lists, bold ...): rewriting those would lose
  them. ``notes.trash`` moves a note to Recently Deleted; there is no way to delete for good from here.
- A note is "shared" when its record carries sharing metadata (pyicloud itself refuses to write those).
- Nothing here logs or returns anything but what the caller asked for; exception messages of pyicloud are never forwarded.
"""

from __future__ import annotations

import functools
from datetime import datetime, timezone
from itertools import islice
from typing import Any, Callable

from pyicloud.common.cloudkit import CKRecord
from pyicloud.services.notes.decoding import BodyDecoder
from pyicloud.services.notes.encoding import MAX_INLINE_NOTE_BYTES, encode_new_note
from pyicloud.services.notes.exceptions import (
    NoteLockedError,
    NoteNotFound,
    NoteRevisionConflict,
    NotesApiError,
    NotesAuthError,
    NotesError,
    NotesLinkedWriteIncomplete,
    NotesRateLimited,
    NotesWriteRejected,
    NotesWriteUncertain,
    NotesZoneNotFoundError,
)

from ..errors import SidecarError

TRASH_FOLDER_ID = "TrashFolder-CloudKit"
DEFAULT_FOLDER_ID = "DefaultFolder-CloudKit"
TRASH_NAME = "Recently Deleted"

_LIST_DEFAULT, _LIST_MAX = 50, 200
_SCAN_DEFAULT, _SCAN_MAX = 500, 2000
_READ_DEFAULT, _READ_MAX = 20_000, 100_000
_RECENTS_SLACK = 50          # recents also lists notes of Recently Deleted; ask for a few more than needed
_BODY_CHUNK = 25             # notes whose text is fetched in one lookup during an in_body search
_COUNT_SCAN_MAX = 5000       # folder counts are skipped beyond that many notes
_UNSUPPORTED_EDIT = (
    "iCloud Notes cannot change this note from here: it may be shared, locked, formatted (lists, headings, bold), "
    "hold an attachment, or sit in Recently Deleted."
)


# ---------------------------------------------------------------------------------------------------------------------
# Parameters
def _bad(message: str) -> SidecarError:
    return SidecarError("invalid_params", message)


def _opt_str(params: dict[str, Any], key: str, *, max_len: int = 200_000) -> str | None:
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise _bad(f"{key} must be a string")
    if len(value) > max_len:
        raise SidecarError("too_large", f"{key} is too long")
    return value


def _req_str(params: dict[str, Any], key: str, *, max_len: int = 200_000) -> str:
    value = _opt_str(params, key, max_len=max_len)
    if value is None or not value.strip():
        raise _bad(f"{key} is required")
    return value


def _int(params: dict[str, Any], key: str, default: int, maximum: int) -> int:
    value = params.get(key)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise _bad(f"{key} must be an integer")
    if value < 1:
        raise _bad(f"{key} must be at least 1")
    return min(value, maximum)


def _flag(params: dict[str, Any], key: str) -> bool:
    value = params.get(key)
    if value is None:
        return False
    if not isinstance(value, bool):
        raise _bad(f"{key} must be a boolean")
    return value


def _normalise_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


# ---------------------------------------------------------------------------------------------------------------------
# Errors
def _translate(exc: BaseException) -> SidecarError | None:
    """Notes-specific pyicloud errors that ``errors.map_exception`` would flatten to ``internal``."""
    if isinstance(exc, NoteNotFound):
        return SidecarError("not_found", "Note not found.")
    if isinstance(exc, NoteRevisionConflict):
        return SidecarError("conflict", "The note changed since it was read. Read it again and retry.")
    if isinstance(exc, NoteLockedError):
        return SidecarError("unsupported", "This note is locked with a password; its content cannot be read or changed.")
    if isinstance(exc, NotesWriteRejected):
        code = str(getattr(exc, "error_code", "") or "")
        if code in ("CONFLICT", "OPLOCK_FAILED", "oplock"):
            return SidecarError("conflict", "The note changed since it was read. Read it again and retry.")
        if code == "NOT_FOUND":
            return SidecarError("not_found", "Note not found.")
        return SidecarError("internal", f"iCloud refused the change ({code or 'unknown reason'}).")
    if isinstance(exc, (NotesWriteUncertain, NotesLinkedWriteIncomplete)):
        return SidecarError("internal", "iCloud did not confirm the change. Read the note again before retrying.")
    if isinstance(exc, NotesZoneNotFoundError):
        return SidecarError("service_not_activated", "iCloud Notes is not set up for this account.")
    if isinstance(exc, NotesRateLimited):
        wait = getattr(exc, "retry_after", None)
        return SidecarError("apple_unavailable", "iCloud is rate limiting requests. Try again later.", retry_after=int(wait) if wait else 60)
    if isinstance(exc, NotesAuthError):
        return SidecarError("needs_login", "The iCloud session expired. Sign in again on the /auth page.")
    if isinstance(exc, NotesApiError):
        return SidecarError("internal", "iCloud Notes request failed.")
    if type(exc) is NotesError:  # pyicloud's write guards ("only supported private notes ...") use the bare base class
        return SidecarError("unsupported", _UNSUPPORTED_EDIT)
    return None


def _guarded(fn: Callable[[Any, dict[str, Any]], dict[str, Any]]) -> Callable[[Any, dict[str, Any]], dict[str, Any]]:
    @functools.wraps(fn)
    def wrapper(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(params, dict):
            raise _bad("params must be an object")
        try:
            return fn(ctx, params)
        except SidecarError:
            raise
        except Exception as exc:
            mapped = _translate(exc)
            if mapped is None:
                raise
            raise mapped from exc

    return wrapper


# ---------------------------------------------------------------------------------------------------------------------
# Records
def _service(ctx: Any) -> Any:
    return ctx.api.notes


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _text_of(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return str(value)


def _lookup(svc: Any, note_id: str) -> CKRecord:
    response = svc.raw.lookup([note_id])
    for rec in response.records:
        if isinstance(rec, CKRecord) and rec.recordName == note_id and rec.recordType in ("Note", "PasswordProtectedNote"):
            return rec
    raise SidecarError("not_found", "Note not found.")


def _folder_id_of(rec: CKRecord) -> str | None:
    ref = rec.fields.get_value("Folder")
    if ref is not None and getattr(ref, "recordName", None):
        return str(ref.recordName)
    refs = rec.fields.get_value("Folders")
    if refs:
        return str(refs[0].recordName)
    return None


def _is_shared(rec: CKRecord) -> bool:
    zone = rec.zoneID.zoneName if rec.zoneID is not None else "Notes"
    return bool(rec.share is not None or rec.currentUserParticipant is not None or rec.participants or rec.publicPermission or zone != "Notes")


def _is_locked(rec: CKRecord) -> bool:
    return rec.recordType == "PasswordProtectedNote"


def _is_trashed(rec: CKRecord) -> bool:
    return bool(rec.fields.get_value("Deleted")) or _folder_id_of(rec) == TRASH_FOLDER_ID


def _body_of(rec: CKRecord) -> Any:
    raw = rec.fields.get_value("TextDataEncrypted")
    return BodyDecoder().decode(raw) if raw else None


def _has_attachment_marker(rec: CKRecord, body: Any) -> bool:
    if body is not None and body.attachment_ids:
        return True
    return bool(rec.fields.get_value("Attachments")) or rec.fields.get_value("FirstAttachmentThumbnail") is not None


def _folder_name(svc: Any, folder_id: str | None, cache: dict[str, str | None]) -> str | None:
    if not folder_id:
        return None
    if folder_id == TRASH_FOLDER_ID:
        return TRASH_NAME
    if folder_id not in cache:
        name = None
        for rec in svc.raw.lookup([folder_id], desired_keys=["TitleEncrypted"]).records:
            if isinstance(rec, CKRecord) and rec.recordName == folder_id:
                name = _text_of(rec.fields.get_value("TitleEncrypted"))
        cache[folder_id] = name
    return cache[folder_id]


def _compact(row: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in row.items() if v is not None}


def _summary_of_record(svc: Any, rec: CKRecord, cache: dict[str, str | None], body: Any = None) -> dict[str, Any]:
    folder_id = _folder_id_of(rec)
    return _compact({
        "id": rec.recordName,
        "title": _text_of(rec.fields.get_value("TitleEncrypted")) or "",
        "folder_id": folder_id,
        "folder": _folder_name(svc, folder_id, cache),
        "modified": _iso(rec.fields.get_value("ModificationDate")),
        "snippet": _text_of(rec.fields.get_value("SnippetEncrypted")),
        "shared": _is_shared(rec),
        "locked": _is_locked(rec),
        "has_attachments": _has_attachment_marker(rec, body),
    })


def _summary_of_listing(item: Any) -> dict[str, Any]:
    """From pyicloud's NoteSummary (list and search): sharing and attachments are only known after notes.read."""
    return _compact({
        "id": item.id, "title": item.title or "", "folder_id": item.folder_id, "folder": item.folder_name,
        "modified": _iso(item.modified_at), "snippet": item.snippet, "locked": bool(item.is_locked),
    })


def _folders(svc: Any) -> list[Any]:
    return list(svc.folders())


def _resolve_folder(svc: Any, reference: str) -> Any:
    candidates = [f for f in _folders(svc) if f.id != TRASH_FOLDER_ID]
    for folder in candidates:
        if folder.id == reference:
            return folder
    wanted = reference.strip().casefold()
    named = [f for f in candidates if (f.name or "").strip().casefold() == wanted]
    if len(named) == 1:
        return named[0]
    if len(named) > 1:
        raise _bad("Several folders have that name; use the folder id from notes.list_folders.")
    raise SidecarError("not_found", "Folder not found.")


# ---------------------------------------------------------------------------------------------------------------------
# Methods
@_guarded
def list_folders(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    folders = [f for f in _folders(svc) if f.id != TRASH_FOLDER_ID]
    counts: dict[str, int] | None = {}
    scanned = 0
    for item in svc.iter_all():
        scanned += 1
        if scanned > _COUNT_SCAN_MAX:
            counts = None
            break
        if not item.is_deleted and item.folder_id:
            counts[item.folder_id] = counts.get(item.folder_id, 0) + 1  # type: ignore[index]
    rows = []
    for folder in folders:
        rows.append(_compact({
            "id": folder.id, "name": folder.name or "", "parent_id": folder.parent_id,
            "count": counts.get(folder.id, 0) if counts is not None else None,
        }))
    return {"folders": rows}


@_guarded
def list_notes(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    limit = _int(params, "limit", _LIST_DEFAULT, _LIST_MAX)
    reference = _opt_str(params, "folder", max_len=500)
    rows: list[Any] = []
    window_hit = False
    if reference and reference.strip():
        folder = _resolve_folder(svc, reference)
        source = svc.in_folder(folder.id, limit=limit + 1)
        for item in source:
            if not item.is_deleted:
                rows.append(item)
    else:
        window = limit + 1 + _RECENTS_SLACK
        scanned = 0
        for item in svc.recents(limit=window):
            scanned += 1
            if not item.is_deleted:
                rows.append(item)
            if len(rows) > limit:
                break
        window_hit = scanned >= window and len(rows) <= limit
    truncated = len(rows) > limit or window_hit
    return {"notes": [_summary_of_listing(i) for i in rows[:limit]], "truncated": truncated}


def _bodies(svc: Any, ids: list[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    if not ids:
        return out
    for rec in svc.raw.lookup(ids, desired_keys=["TextDataEncrypted"]).records:
        if isinstance(rec, CKRecord) and not _is_locked(rec):
            body = _body_of(rec)
            out[rec.recordName] = (body.text or "") if body is not None else ""
    return out


@_guarded
def search(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    query = _req_str(params, "query", max_len=500).strip().casefold()
    limit = _int(params, "limit", _LIST_DEFAULT, _LIST_MAX)
    scan_limit = _int(params, "scan_limit", _SCAN_DEFAULT, _SCAN_MAX)
    in_body = _flag(params, "in_body")

    seen = list(islice(svc.recents(limit=scan_limit + 1), scan_limit + 1))
    more_unscanned = len(seen) > scan_limit
    seen = seen[:scan_limit]
    live = [(index, item) for index, item in enumerate(seen) if not item.is_deleted]

    matched: list[Any] = []
    examined = 0
    for start in range(0, len(live), _BODY_CHUNK):
        chunk = live[start:start + _BODY_CHUNK]
        hits = [query in (item.title or "").casefold() or query in (item.snippet or "").casefold() for _, item in chunk]
        if in_body:
            pending = [item.id for (_, item), hit in zip(chunk, hits) if not hit and not item.is_locked]
            texts = _bodies(svc, pending)
            hits = [hit or query in texts.get(item.id, "").casefold() for (_, item), hit in zip(chunk, hits)]
        matched.extend(item for (_, item), hit in zip(chunk, hits) if hit)
        examined = chunk[-1][0] + 1
        if len(matched) > limit:
            break
    else:
        examined = len(seen)
    truncated = len(matched) > limit or (more_unscanned and examined >= len(seen))
    return {"notes": [_summary_of_listing(i) for i in matched[:limit]], "scanned": examined, "truncated": truncated}


@_guarded
def read(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    note_id = _req_str(params, "id", max_len=300)
    max_chars = _int(params, "max_chars", _READ_DEFAULT, _READ_MAX)
    rec = _lookup(svc, note_id)
    if _is_locked(rec):
        raise SidecarError("unsupported", "This note is locked with a password; its content cannot be read.")
    body = _body_of(rec)
    text = (body.text if body is not None and body.text else "").replace("\ufffc", "[attachment]")
    row = _summary_of_record(svc, rec, {}, body)
    row["text"] = text[:max_chars]
    row["truncated"] = len(text) > max_chars
    row["attachments"] = [
        {"id": a.identifier, "type": a.type_uti or "unknown"} for a in (body.attachment_ids if body is not None else [])
    ]
    return row


def _validate_new_text(title: str, body: str) -> None:
    """Runs pyicloud's own checks (control characters, size) before anything is sent."""
    if "\n" in title or "\r" in title or not title.strip():
        raise _bad("title must be one non-empty line")
    if len((title + "\n\n" + body).encode("utf-8", "replace")) > MAX_INLINE_NOTE_BYTES:
        raise SidecarError("too_large", "A note body is limited to 64 KiB of text.")
    try:
        encode_new_note(title, body)
    except ValueError as exc:
        raise _bad("The text holds control or attachment characters that Notes cannot store.") from exc


def _default_folder(svc: Any) -> Any:
    candidates = [f for f in _folders(svc) if f.id != TRASH_FOLDER_ID]
    for folder in candidates:
        if folder.id == DEFAULT_FOLDER_ID:
            return folder
    top = [f for f in candidates if not f.parent_id]
    if top:
        return top[0]
    raise SidecarError("not_found", "This account has no Notes folder to put the note in.")


@_guarded
def create(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    title = _req_str(params, "title", max_len=1_000).strip()
    body = _normalise_newlines(_opt_str(params, "body") or "")
    reference = _opt_str(params, "folder", max_len=500)
    _validate_new_text(title, body)
    folder = _resolve_folder(svc, reference) if reference and reference.strip() else _default_folder(svc)
    result = svc.create_note(title, body, folder_id=folder.id)
    return _summary_of_record(svc, _lookup(svc, result.id), {folder.id: folder.name})


def _parse_expected(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise _bad("expected_modified must be an ISO 8601 date-time (the 'modified' value of the note).") from exc
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _same_instant(expected: datetime, actual: datetime | None) -> bool:
    if actual is None:
        return False
    if actual.tzinfo is None:
        actual = actual.replace(tzinfo=timezone.utc)
    if expected.microsecond == 0:  # the caller kept second precision only
        return int(expected.timestamp()) == int(actual.timestamp())
    return int(round(expected.timestamp() * 1000)) == int(round(actual.timestamp() * 1000))


def _split_text(text: str) -> tuple[str, str]:
    """(title, body) of a stored note text: the first line, then the rest minus the separator line pyicloud writes."""
    head, _, rest = text.partition("\n")
    if rest.startswith("\n"):
        rest = rest[1:]
    if rest.endswith("\n"):
        rest = rest[:-1]
    return head.strip(), rest


@_guarded
def update(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    note_id = _req_str(params, "id", max_len=300)
    new_title = _opt_str(params, "title", max_len=1_000)
    new_body = _opt_str(params, "body")
    expected = _opt_str(params, "expected_modified", max_len=100)
    if new_title is None and new_body is None:
        raise _bad("Give a title, a body, or both.")
    expected_at = _parse_expected(expected) if expected else None

    rec = _lookup(svc, note_id)
    if _is_locked(rec):
        raise SidecarError("unsupported", "This note is locked with a password; it cannot be changed.")
    if _is_shared(rec):
        raise SidecarError("unsupported", "This note is shared; changing it from here is not supported.")
    if _is_trashed(rec):
        raise SidecarError("unsupported", "This note is in Recently Deleted; restore it in the Notes app before editing.")
    body = _body_of(rec)
    if body is None or body.text is None:
        raise SidecarError("unsupported", "The text of this note could not be read, so it cannot be rewritten safely.")
    if _has_attachment_marker(rec, body):
        raise SidecarError("unsupported", "This note holds an attachment; rewriting its text would lose it.")
    if expected_at is not None and not _same_instant(expected_at, rec.fields.get_value("ModificationDate")):
        raise SidecarError("conflict", "The note changed since it was read. Read it again and retry.")

    current_title, current_body = _split_text(body.text)
    title = new_title.strip() if new_title is not None else current_title
    text = _normalise_newlines(new_body) if new_body is not None else current_body
    if not title:
        raise _bad("The note has no title line; give a title.")
    _validate_new_text(title, text)
    try:
        svc.update_note(note_id, title=title, text=text, expected_change_tag=rec.recordChangeTag or "")
    except ValueError as exc:  # pyicloud found formatting it cannot re-encode (validated above for the new text)
        raise SidecarError("unsupported", _UNSUPPORTED_EDIT) from exc
    return _summary_of_record(svc, _lookup(svc, note_id), {})


@_guarded
def trash(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    note_id = _req_str(params, "id", max_len=300)
    rec = _lookup(svc, note_id)
    if _is_locked(rec):
        raise SidecarError("unsupported", "This note is locked with a password; it cannot be moved from here.")
    if _is_shared(rec):
        raise SidecarError("unsupported", "This note is shared; moving it to Recently Deleted from here is not supported.")
    if _is_trashed(rec):
        return {"id": note_id, "trashed": True}
    svc.trash_note(note_id, expected_change_tag=rec.recordChangeTag or "")
    return {"id": note_id, "trashed": True}


METHODS = {
    "notes.list_folders": list_folders,
    "notes.list": list_notes,
    "notes.search": search,
    "notes.read": read,
    "notes.create": create,
    "notes.update": update,
    "notes.trash": trash,
}
