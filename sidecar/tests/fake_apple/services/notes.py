"""Fake iCloud Notes: the CloudKit container ``com.apple.notes`` as pyicloud 2026.12.3 talks to it.

Routes (host ``p01-ckdatabasews.icloud.com``, path ``/database/1/com.apple.notes/production/private/...``):
``records/query`` (the ``SearchIndexes`` "recents" index, paged with a continuation marker), ``records/lookup``,
``changes/zone`` (``Note`` and ``Folder`` records, paged with a sync token), ``records/modify`` (create / update of notes).

Records are stored in their wire form (the JSON Apple sends), so pyicloud parses exactly what it would parse live.
Note bodies are produced by pyicloud's own encoder (``encode_new_note``), never by hand; the image attachment run is
added with pyicloud's own protobuf classes. Writes change the stored records, so a later read sees them.

State: ``apple.state["notes"]`` (see ``seed``). Test hooks:
  ``apple.state["ck_fail"] = 503``            every CloudKit route (Notes and Reminders) answers that HTTP status
  ``state["notes"]["page_size"] = 2``          ``changes/zone`` and ``records/query`` return pages of that size
  ``bump_on_next_lookup(apple, note_id)``      the next lookup of that note returns it, then another device "edits" it
"""

from __future__ import annotations

import base64
import time
import zlib
from typing import Any

from pyicloud.services.notes.encoding import encode_new_note
from pyicloud.services.notes.protobuf import notes_pb2

HOST = "p01-ckdatabasews.icloud.com"
WEBSERVICES = {"ckdatabasews": {"url": f"https://{HOST}:443", "status": "active"}}
BASE = r"/database/1/com\.apple\.notes/production/private"
ZONE = {"zoneName": "Notes", "ownerRecordName": "_fakeowner0000", "zoneType": "REGULAR_CUSTOM_ZONE"}

DEFAULT_FOLDER = "DefaultFolder-CloudKit"
PROJECTS_FOLDER = "7C1D5E0A-3B52-4B0E-9C57-0F9E2A6D1B11"
TRASH_FOLDER = "TrashFolder-CloudKit"

NOTE_SHOPPING = "A1B2C3D4-0001-4000-8000-000000000001"      # plain, in "Projets"
NOTE_IDEA = "A1B2C3D4-0002-4000-8000-000000000002"          # plain, in "Notes"
NOTE_SHARED = "A1B2C3D4-0003-4000-8000-000000000003"        # shared with someone
NOTE_ATTACHMENT = "A1B2C3D4-0004-4000-8000-000000000004"    # body holds an image attachment
NOTE_LOCKED = "A1B2C3D4-0005-4000-8000-000000000005"        # password protected
NOTE_TRASHED = "A1B2C3D4-0006-4000-8000-000000000006"       # already in Recently Deleted
NOTE_FORMATTED = "A1B2C3D4-0007-4000-8000-000000000007"     # bold run: pyicloud refuses to re-encode it
ATTACHMENT_ID = "B0B0B0B0-0001-4000-8000-0000000000AA"

T0 = 1_797_000_000_000  # 2026-12-11T14:40:00Z, milliseconds


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def _ref(name: str) -> dict[str, Any]:
    return {"recordName": name, "action": "VALIDATE", "zoneID": dict(ZONE)}


def _audit(ms: int) -> dict[str, Any]:
    return {"timestamp": ms, "userRecordName": "_fakeuser0000", "deviceID": "FAKEDEVICE"}


def _note_record(name: str, *, title: str, body: str, folder: str, modified: int, text_data: str | None = None,
                 record_type: str = "Note", extra: dict[str, Any] | None = None, **top: Any) -> dict[str, Any]:
    encoded = encode_new_note(title, body)
    fields: dict[str, Any] = {
        "TitleEncrypted": {"type": "ENCRYPTED_BYTES", "value": encoded.title},
        "SnippetEncrypted": {"type": "ENCRYPTED_BYTES", "value": encoded.snippet},
        "TextDataEncrypted": {"type": "ENCRYPTED_BYTES", "value": text_data or encoded.body},
        "CreationDate": {"type": "TIMESTAMP", "value": modified - 86_400_000},
        "ModificationDate": {"type": "TIMESTAMP", "value": modified},
        "FoldersModificationDate": {"type": "TIMESTAMP", "value": modified - 86_400_000},
        "Folder": {"type": "REFERENCE", "value": _ref(folder)},
        "Folders": {"type": "REFERENCE_LIST", "value": [_ref(folder)]},
        "Deleted": {"type": "INT64", "value": 0},
    }
    fields.update(extra or {})
    record = {
        "recordName": name, "recordType": record_type, "fields": fields, "pluginFields": {},
        "recordChangeTag": f"tag-{name[-3:]}-1", "created": _audit(modified - 86_400_000), "modified": _audit(modified),
        "deleted": False, "zoneID": dict(ZONE), "parent": {"recordName": folder}, "shortGUID": f"SG{name[-4:]}",
    }
    record.update(top)
    return record


def _folder_record(name: str, title: str, parent: str | None = None) -> dict[str, Any]:
    fields: dict[str, Any] = {"TitleEncrypted": {"type": "ENCRYPTED_BYTES", "value": _b64(title.encode())}}
    if parent:
        fields["ParentFolder"] = {"type": "REFERENCE", "value": _ref(parent)}
    return {
        "recordName": name, "recordType": "Folder", "fields": fields, "pluginFields": {}, "recordChangeTag": f"ftag-{name[-3:]}",
        "created": _audit(T0 - 9_000_000_000), "modified": _audit(T0 - 9_000_000_000), "deleted": False, "zoneID": dict(ZONE),
    }


def _image_body(title: str) -> str:
    """A pyicloud-encoded plain note whose text gets one object-replacement character carrying an image attachment run."""
    encoded = encode_new_note(title, "")
    proto = notes_pb2.NoteStoreProto()
    proto.ParseFromString(zlib.decompress(base64.b64decode(encoded.body)))
    note = proto.document.note
    note.note_text += "\ufffc\n"
    marker = note.attribute_run.add(length=1)
    marker.attachment_info.attachment_identifier = ATTACHMENT_ID
    marker.attachment_info.type_uti = "public.jpeg"
    note.attribute_run.add(length=1)
    note.substring[1].length += 2
    note.timestamp.clock[0].replica_clock[0].clock += 2
    return _b64(zlib.compress(proto.SerializeToString()))


def _bold_body(title: str, body: str) -> str:
    """A pyicloud-encoded note with one bold run: its attribute runs are no longer plain, so pyicloud will not edit it."""
    encoded = encode_new_note(title, body)
    proto = notes_pb2.NoteStoreProto()
    proto.ParseFromString(zlib.decompress(base64.b64decode(encoded.body)))
    proto.document.note.attribute_run[-1].font_weight = notes_pb2.FontWeight.FONT_WEIGHT_BOLD
    return _b64(zlib.compress(proto.SerializeToString()))


def seed() -> dict[str, Any]:
    folders = [
        _folder_record(DEFAULT_FOLDER, "Notes"),
        _folder_record(PROJECTS_FOLDER, "Projets"),
        _folder_record(TRASH_FOLDER, "Recently Deleted"),
    ]
    notes = [
        _note_record(NOTE_SHOPPING, title="Liste de courses", body="Lait\nPain\nOeufs", folder=PROJECTS_FOLDER, modified=T0 + 5_000),
        _note_record(NOTE_IDEA, title="Idée appli", body="Un carnet de recettes qui lit les tickets de caisse.", folder=DEFAULT_FOLDER, modified=T0 + 4_000),
        _note_record(NOTE_SHARED, title="Budget partagé", body="Loyer 900\nInternet 30", folder=DEFAULT_FOLDER, modified=T0 + 3_000,
                     share={"recordName": "Share-0003", "zoneID": dict(ZONE)}),
        _note_record(NOTE_ATTACHMENT, title="Photo du frigo", body="", folder=DEFAULT_FOLDER, modified=T0 + 2_000, text_data=_image_body("Photo du frigo"),
                     extra={"Attachments": {"type": "REFERENCE_LIST", "value": [_ref(f"Attachment/{ATTACHMENT_ID}")]},
                            "FirstAttachmentUTIEncrypted": {"type": "ENCRYPTED_BYTES", "value": _b64(b"public.jpeg")}}),
        _note_record(NOTE_LOCKED, title="Journal privé", body="", folder=DEFAULT_FOLDER, modified=T0 + 1_000, record_type="PasswordProtectedNote",
                     text_data=_b64(b"\x13\x37" * 40),
                     extra={"PasswordHint": {"type": "BYTES", "value": _b64(b"hint")}, "CryptoInitializationVector": {"type": "BYTES", "value": _b64(b"iv" * 8)},
                            "CryptoSalt": {"type": "BYTES", "value": _b64(b"salt" * 4)}, "CryptoTag": {"type": "BYTES", "value": _b64(b"tag" * 4)},
                            "CryptoWrappedKey": {"type": "BYTES", "value": _b64(b"key" * 8)}, "CryptoIterationCount": {"type": "INT64", "value": 20000}}),
        _note_record(NOTE_TRASHED, title="Vieille note", body="À jeter", folder=TRASH_FOLDER, modified=T0 + 500),
        _note_record(NOTE_FORMATTED, title="Compte rendu", body="Réunion lundi", folder=DEFAULT_FOLDER, modified=T0 + 400,
                     text_data=_bold_body("Compte rendu", "Réunion lundi")),
    ]
    # SnippetEncrypted is absent on a locked note (Apple does not index its text).
    for note in notes:
        if note["recordType"] == "PasswordProtectedNote":
            del note["fields"]["SnippetEncrypted"]
            del note["fields"]["Deleted"]
    return {
        "records": {r["recordName"]: r for r in (*folders, *notes)}, "counter": 100, "page_size": 1000, "bump": set(),
        "write_log": [],
    }


def state_of(apple: Any) -> dict[str, Any]:
    return apple.state["notes"]


def bump_on_next_lookup(apple: Any, note_id: str) -> None:
    state_of(apple)["bump"].add(note_id)


# ---------------------------------------------------------------------------------------------------------------------
def _project(record: dict[str, Any], desired: list[str] | None) -> dict[str, Any]:
    if not desired:
        return record
    out = dict(record)
    out["fields"] = {k: v for k, v in record["fields"].items() if k in desired}
    return out


def _fail(apple: Any) -> tuple | None:
    status = apple.state.get("ck_fail")
    if not status:
        return None
    return int(status), {"error": f"fake apple: forced {status}"}


def _notes_sorted(st: dict[str, Any], *, types: tuple[str, ...]) -> list[dict[str, Any]]:
    rows = [r for r in st["records"].values() if r["recordType"] in types]
    return sorted(rows, key=lambda r: r["fields"]["ModificationDate"]["value"], reverse=True)


def _page(rows: list[dict[str, Any]], start: int, size: int) -> tuple[list[dict[str, Any]], int | None]:
    chunk = rows[start:start + size]
    return chunk, (start + size if start + size < len(rows) else None)


def _write_type(name: str) -> str:
    if name.endswith("Encrypted"):
        return "ENCRYPTED_BYTES"
    known = {"CreationDate": "TIMESTAMP", "ModificationDate": "TIMESTAMP", "FoldersModificationDate": "TIMESTAMP",
             "Folder": "REFERENCE", "Folders": "REFERENCE_LIST", "Deleted": "INT64", "FirstAttachmentThumbnail": "ASSETID",
             "TextDataAsset": "ASSETID", "AttachmentViewType": "INT64", "MinimumSupportedNotesVersion": "INT64", "PaperStyleType": "INT64"}
    return known[name]


def _norm_ref(value: Any) -> Any:
    if isinstance(value, list):
        return [_norm_ref(v) for v in value]
    return {"recordName": value["recordName"], "action": "VALIDATE", "zoneID": dict(ZONE)}


def register(apple: Any) -> None:
    apple.state["notes"] = seed()
    st = state_of(apple)

    def next_tag() -> str:
        st["counter"] += 1
        return f"tag-{st['counter']}"

    @apple.route("POST", HOST, BASE + r"/records/query")
    def query(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        body = req.json()
        q = body["query"]
        if q["recordType"] != "SearchIndexes":
            return 200, {"records": [], "syncToken": "st-0"}
        rows = _notes_sorted(st, types=("Note", "PasswordProtectedNote"))
        start = int(body.get("continuationMarker") or 0)
        size = min(int(body.get("resultsLimit") or 100), int(st["page_size"]))
        chunk, nxt = _page(rows, start, size)
        out: dict[str, Any] = {"records": [_project(r, body.get("desiredKeys")) for r in chunk], "syncToken": "st-recents"}
        if nxt is not None:
            out["continuationMarker"] = str(nxt)
        return 200, out

    @apple.route("POST", HOST, BASE + r"/records/lookup")
    def lookup(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        body = req.json()
        records: list[dict[str, Any]] = []
        for item in body["records"]:
            name = item["recordName"]
            record = st["records"].get(name)
            if record is None:
                records.append({"recordName": name, "serverErrorCode": "NOT_FOUND", "reason": "Record not found"})
                continue
            records.append(dict(_project(record, body.get("desiredKeys"))))  # a copy: the bump below must not reach this answer
            if name in st["bump"]:  # another device edits the note right after this read
                st["bump"].discard(name)
                record["recordChangeTag"] = next_tag()
        return 200, {"records": records, "syncToken": "st-lookup"}

    @apple.route("POST", HOST, BASE + r"/changes/zone")
    def changes(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        zones: list[dict[str, Any]] = []
        for zone_req in req.json()["zones"]:
            types = tuple(zone_req.get("desiredRecordTypes") or ())
            if "Note" in types:
                rows = _notes_sorted(st, types=types)  # newest first
                if zone_req.get("reverse") is not True:
                    rows = list(reversed(rows))
            else:
                rows = [r for r in st["records"].values() if not types or r["recordType"] in types]
            token = zone_req.get("syncToken") or ""
            start = int(token[3:]) if token.startswith("st-") and token[3:].isdigit() else 0
            chunk, nxt = _page(rows, start, int(st["page_size"]))
            zones.append({
                "zoneID": dict(ZONE), "records": [_project(r, zone_req.get("desiredKeys")) for r in chunk],
                "moreComing": nxt is not None, "syncToken": f"st-{nxt if nxt is not None else len(rows)}",
            })
        return 200, {"zones": zones}

    @apple.route("POST", HOST, BASE + r"/records/modify")
    def modify(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        out: list[dict[str, Any]] = []
        for op in req.json()["operations"]:
            sent = op["record"]
            name = sent["recordName"]
            stored = st["records"].get(name)
            kind = op["operationType"]
            if kind == "create":
                if stored is not None:
                    out.append({"recordName": name, "serverErrorCode": "ALREADY_EXISTS", "reason": "record exists"})
                    continue
                if sent.get("recordType", "Note") != "Note":
                    out.append({"recordName": name, "serverErrorCode": "BAD_REQUEST", "reason": "unsupported type"})
                    continue
                now = int(time.time() * 1000)
                stored = {"recordName": name, "recordType": "Note", "fields": {}, "pluginFields": {}, "created": _audit(now),
                          "deleted": False, "zoneID": dict(ZONE)}
                if sent.get("createShortGUID"):
                    stored["shortGUID"] = f"SG{name[:6].upper()}"
                st["records"][name] = stored
            elif kind == "update":
                if stored is None:
                    out.append({"recordName": name, "serverErrorCode": "NOT_FOUND", "reason": "Record not found"})
                    continue
                if sent.get("recordChangeTag") != stored["recordChangeTag"]:
                    out.append({"recordName": name, "serverErrorCode": "CONFLICT", "reason": "record changed on the server"})
                    continue
            else:
                out.append({"recordName": name, "serverErrorCode": "BAD_REQUEST", "reason": f"unsupported operation {kind}"})
                continue
            for field, wrapper in (sent.get("fields") or {}).items():
                value = (wrapper or {}).get("value")
                if value is None:
                    stored["fields"].pop(field, None)
                    continue
                kind_tag = _write_type(field)
                stored["fields"][field] = {"type": kind_tag, "value": _norm_ref(value) if kind_tag.startswith("REFERENCE") else value}
            if sent.get("parent"):
                stored["parent"] = {"recordName": sent["parent"]["recordName"]}
            if kind == "create":  # the server fills these in (pyicloud's update later requires FoldersModificationDate)
                stored["fields"].setdefault("FoldersModificationDate", {"type": "TIMESTAMP", "value": stored["fields"]["CreationDate"]["value"]})
            stored["recordChangeTag"] = next_tag()
            stored["modified"] = _audit(int(time.time() * 1000))
            st["write_log"].append((kind, name))
            out.append(stored)
        return 200, {"records": out, "syncToken": "st-modify"}
