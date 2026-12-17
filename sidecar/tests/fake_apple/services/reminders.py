"""Fake iCloud Reminders: the CloudKit container ``com.apple.reminders`` (iOS 13+ reminders) as pyicloud 2026.12.3 reads it.

Routes (host ``p01-ckdatabasews.icloud.com``): ``/database/1/com.apple.reminders/production/private/`` ``records/query``
(the compound ``reminderList`` query: a list's reminders plus their alarms, triggers, attachments, hashtags and recurrence
rules, paged with a continuation marker), ``records/lookup``, ``changes/zone`` (``List`` records), ``records/modify``
(create / update / delete of any record, change-tag checked, ``atomic`` batches all-or-nothing), ``zones/list``; and
``.../shared/zones/list`` (no shared zone).

Records are stored in wire form. Titles and notes are CRDT documents encoded by pyicloud's own encoder. Writes change the
stored records, so a later read sees them. Soft-deleted records stay in the store (``Deleted`` = 1) and the compound query
still returns them, like Apple does: callers must filter.

State: ``apple.state["reminders"]``. Hook: ``apple.state["ck_fail"] = 503`` makes every CloudKit route answer that status.

Change feed: every write (ours through ``records/modify``, another device's through ``external_edit`` / ``external_delete``) moves a
sequence number. ``changes/zone`` without a token pages the whole zone (``rst-N`` tokens in between); with a ``seq-N`` token (what a
finished read, a query and a modify answer with) it returns only what changed after N, stubs without fields when ``desiredKeys`` is
empty, and tombstones for what was deleted. ``records/query`` of the ``Lists`` pseudo-type answers per ``state["lists_query"]``:
``ok`` (default), ``fail`` (HTTP 400) or ``empty``.
"""

from __future__ import annotations

import json
import plistlib
import time
from datetime import datetime, timezone
from typing import Any

from pyicloud.services.reminders._protocol import _encode_crdt_document

HOST = "p01-ckdatabasews.icloud.com"
WEBSERVICES = {"ckdatabasews": {"url": f"https://{HOST}:443", "status": "active"}}
BASE = r"/database/1/com\.apple\.reminders/production/private"
SHARED_BASE = r"/database/1/com\.apple\.reminders/production/shared"
ZONE = {"zoneName": "Reminders", "ownerRecordName": "_fakeowner0000", "zoneType": "REGULAR_CUSTOM_ZONE"}

LIST_PERSONAL = "List/5A0F6C1E-1111-4000-8000-000000000001"   # sorted manually
LIST_SHOPPING = "List/5A0F6C1E-1111-4000-8000-000000000002"
LIST_OLD = "List/5A0F6C1E-1111-4000-8000-000000000003"        # deleted

REM_PLUMBER = "Reminder/9C000000-0000-4000-8000-000000000001"    # high, flagged, due, date alarm, tag, url, notes
REM_TAXES = "Reminder/9C000000-0000-4000-8000-000000000002"      # medium, parent of the next two
REM_TAXES_SUB1 = "Reminder/9C000000-0000-4000-8000-000000000003"
REM_TAXES_SUB2 = "Reminder/9C000000-0000-4000-8000-000000000004"  # completed
REM_MILK = "Reminder/9C000000-0000-4000-8000-000000000005"       # Shopping list, low, location alarm, tag
REM_BOOKS = "Reminder/9C000000-0000-4000-8000-000000000006"      # completed
REM_BIRTHDAY = "Reminder/9C000000-0000-4000-8000-000000000007"   # all day, yearly recurrence
REM_DELETED = "Reminder/9C000000-0000-4000-8000-000000000008"    # soft deleted

ALARM_PLUMBER = "Alarm/AA000000-0000-4000-8000-000000000001"
TRIGGER_PLUMBER = "AlarmTrigger/AB000000-0000-4000-8000-000000000001"
ALARM_MILK = "Alarm/AA000000-0000-4000-8000-000000000002"
TRIGGER_MILK = "AlarmTrigger/AB000000-0000-4000-8000-000000000002"
TAG_HOME = "Hashtag/AC000000-0000-4000-8000-000000000001"
TAG_SHOP = "Hashtag/AC000000-0000-4000-8000-000000000002"
ATT_PLUMBER = "Attachment/AD000000-0000-4000-8000-000000000001"
RULE_BIRTHDAY = "RecurrenceRule/AE000000-0000-4000-8000-000000000001"


def _ms(*args: int) -> int:
    return int(datetime(*args, tzinfo=timezone.utc).timestamp() * 1000)


T_CREATED = _ms(2026, 12, 1, 8, 0)
T_MODIFIED = _ms(2026, 12, 16, 18, 30)
DUE_PLUMBER = _ms(2026, 12, 18, 9, 0)
DUE_TAXES = _ms(2027, 1, 15, 17, 0)
DUE_BIRTHDAY = _ms(2026, 12, 24, 0, 0)
DONE_AT = _ms(2026, 12, 10, 12, 15)


def _s(value: str | None, *, enc: bool = False) -> dict[str, Any]:
    out: dict[str, Any] = {"type": "STRING", "value": value}
    if enc:
        out["isEncrypted"] = True
    return out


def _i(value: int) -> dict[str, Any]:
    return {"type": "INT64", "value": value}


def _t(value: int | None) -> dict[str, Any]:
    return {"type": "TIMESTAMP", "value": value}


def _ref(name: str) -> dict[str, Any]:
    return {"type": "REFERENCE", "value": {"recordName": name, "action": "VALIDATE"}}


def _ids(names: list[str]) -> dict[str, Any]:
    return {"type": "STRING_LIST", "value": [n.split("/", 1)[1] for n in names]}


def _record(name: str, rtype: str, fields: dict[str, Any], *, parent: str | None = None, tag: str | None = None) -> dict[str, Any]:
    out = {
        "recordName": name, "recordType": rtype, "fields": fields, "pluginFields": {}, "recordChangeTag": tag or f"rtag-{name[-4:]}-1",
        "created": {"timestamp": T_CREATED, "userRecordName": "_fakeuser0000", "deviceID": "FAKEDEVICE"},
        "modified": {"timestamp": T_MODIFIED, "userRecordName": "_fakeuser0000", "deviceID": "FAKEDEVICE"},
        "deleted": False, "zoneID": dict(ZONE),
    }
    if parent:
        out["parent"] = {"recordName": parent}
    return out


def date_components_archive(year: int, month: int, day: int, hour: int, minute: int, tz_name: str) -> bytes:
    """An NSKeyedArchiver archive of an NSDateComponents, shaped like the ones Reminders stores in DateComponentsData."""
    uid = plistlib.UID
    objects: list[Any] = [
        "$null",
        {"$class": uid(4), "NS.calendar": uid(2), "NS.timezone": uid(3), "NS.year": year, "NS.month": month, "NS.day": day,
         "NS.hour": hour, "NS.minute": minute, "NS.second": 0, "NS.era": 1},
        {"$class": uid(5), "NS.identifier": uid(7)},
        {"$class": uid(6), "NS.name": uid(8)},
        {"$classname": "NSDateComponents", "$classes": ["NSDateComponents", "NSObject"]},
        {"$classname": "NSCalendar", "$classes": ["NSCalendar", "NSObject"]},
        {"$classname": "NSTimeZone", "$classes": ["NSTimeZone", "NSObject"]},
        "gregorian",
        tz_name,
    ]
    return plistlib.dumps({"$version": 100000, "$archiver": "NSKeyedArchiver", "$top": {"root": uid(1)}, "$objects": objects}, fmt=plistlib.FMT_BINARY)


def _b64(raw: bytes) -> str:
    import base64  # noqa: PLC0415

    return base64.b64encode(raw).decode("ascii")


def _reminder(name: str, list_id: str, title: str, *, notes: str = "", due: int | None = None, all_day: bool = False, priority: int = 0,
              flagged: bool = False, completed_at: int | None = None, parent: str | None = None, deleted: bool = False,
              time_zone: str | None = None, alarms: list[str] | None = None, tags: list[str] | None = None,
              attachments: list[str] | None = None, rules: list[str] | None = None) -> dict[str, Any]:
    fields: dict[str, Any] = {
        "TitleDocument": _s(_encode_crdt_document(title)), "NotesDocument": _s(_encode_crdt_document(notes)),
        "List": _ref(list_id), "Completed": _i(1 if completed_at else 0), "AllDay": _i(1 if all_day else 0), "Priority": _i(priority),
        "Flagged": _i(1 if flagged else 0), "Deleted": _i(1 if deleted else 0), "Imported": _i(0),
        "CreationDate": _t(T_CREATED), "LastModifiedDate": _t(T_MODIFIED), "ResolutionTokenMap": _s('{"map":{}}'),
    }
    if completed_at:
        fields["CompletionDate"] = _t(completed_at)
    if due is not None:
        fields["DueDate"] = _t(due)
    if time_zone:
        fields["TimeZone"] = _s(time_zone)
    if parent:
        fields["ParentReminder"] = _ref(parent)
    for key, names in (("AlarmIDs", alarms), ("HashtagIDs", tags), ("AttachmentIDs", attachments), ("RecurrenceRuleIDs", rules)):
        if names:
            fields[key] = _ids(names)
    return _record(name, "Reminder", fields, parent=list_id)


def _list(name: str, title: str, color: str, members: list[str], *, sorting: str = "auto", deleted: bool = False) -> dict[str, Any]:
    fields = {
        "Name": _s(title), "Color": _s(json.dumps({"daHexString": color, "ckSymbolicColorName": "blue"})), "BadgeEmblem": _s('{"emoji":""}'),
        "SortingStyle": _s(sorting), "IsGroup": _i(0), "Deleted": _i(1 if deleted else 0),
        "ReminderIDs": _s(json.dumps([m.split("/", 1)[1] for m in members], separators=(",", ":"))), "ResolutionTokenMap": _s('{"map":{}}'),
    }
    return _record(name, "List", fields)


def seed() -> dict[str, Any]:
    records: list[dict[str, Any]] = [
        _list(LIST_PERSONAL, "Personnel", "#007AFF", [REM_PLUMBER, REM_TAXES, REM_BOOKS, REM_BIRTHDAY], sorting="manual"),
        _list(LIST_SHOPPING, "Courses", "#34C759", [REM_MILK]),
        _list(LIST_OLD, "Ancienne liste", "#FF3B30", [], deleted=True),
        _reminder(REM_PLUMBER, LIST_PERSONAL, "Appeler le plombier", notes="Numéro dans le carnet", due=DUE_PLUMBER, priority=1, flagged=True,
                  time_zone="UTC", alarms=[ALARM_PLUMBER], tags=[TAG_HOME], attachments=[ATT_PLUMBER]),
        _reminder(REM_TAXES, LIST_PERSONAL, "Préparer le dossier fiscal", due=DUE_TAXES, priority=5, time_zone="UTC"),
        _reminder(REM_TAXES_SUB1, LIST_PERSONAL, "Rassembler les factures", parent=REM_TAXES),
        _reminder(REM_TAXES_SUB2, LIST_PERSONAL, "Envoyer le formulaire", parent=REM_TAXES, completed_at=DONE_AT),
        _reminder(REM_MILK, LIST_SHOPPING, "Acheter du lait", priority=9, alarms=[ALARM_MILK], tags=[TAG_SHOP]),
        _reminder(REM_BOOKS, LIST_PERSONAL, "Rendre les livres", completed_at=DONE_AT, due=_ms(2026, 12, 9, 10, 0), time_zone="UTC"),
        _reminder(REM_BIRTHDAY, LIST_PERSONAL, "Anniversaire de Léa", due=DUE_BIRTHDAY, all_day=True, rules=[RULE_BIRTHDAY]),
        _reminder(REM_DELETED, LIST_PERSONAL, "Rappel supprimé", deleted=True),
        _record(ALARM_PLUMBER, "Alarm", {"AlarmUID": _s(ALARM_PLUMBER.split("/")[1]), "Deleted": _i(0), "Imported": _i(0), "Reminder": _ref(REM_PLUMBER),
                                          "TriggerID": _s(TRIGGER_PLUMBER.split("/")[1]), "DueDateResolutionTokenAsNonce": {"type": "DOUBLE", "value": 100000000123.5}},
                parent=REM_PLUMBER),
        _record(TRIGGER_PLUMBER, "AlarmTrigger", {"Type": _s("Date"), "Alarm": _ref(ALARM_PLUMBER), "Deleted": _i(0),
                                                   "DateComponentsData": {"type": "BYTES", "value": _b64(date_components_archive(2026, 12, 18, 8, 30, "UTC"))}},
                parent=ALARM_PLUMBER),
        _record(ALARM_MILK, "Alarm", {"AlarmUID": _s(ALARM_MILK.split("/")[1]), "Deleted": _i(0), "Imported": _i(0), "Reminder": _ref(REM_MILK),
                                       "TriggerID": _s(TRIGGER_MILK.split("/")[1]), "DueDateResolutionTokenAsNonce": {"type": "DOUBLE", "value": 100000000456.5}},
                parent=REM_MILK),
        _record(TRIGGER_MILK, "AlarmTrigger", {
            "Type": _s("Location"), "Alarm": _ref(ALARM_MILK), "Deleted": _i(0), "Title": _s("Supermarché", enc=True), "Address": _s("1 rue du Marché, Lyon", enc=True),
            "Latitude": {"type": "DOUBLE", "value": 45.764, "isEncrypted": True}, "Longitude": {"type": "DOUBLE", "value": 4.8357, "isEncrypted": True},
            "Radius": {"type": "DOUBLE", "value": 150.0}, "Proximity": _i(1), "LocationUID": _s("LOC-1"), "ReferenceFrameString": _s("1", enc=True)},
                parent=ALARM_MILK),
        _record(TAG_HOME, "Hashtag", {"Name": _s("maison", enc=True), "Type": _i(0), "Imported": _i(0), "Deleted": _i(0), "Reminder": _ref(REM_PLUMBER),
                                      "CreationDate": _t(T_CREATED)}),
        _record(TAG_SHOP, "Hashtag", {"Name": _s("Courses", enc=True), "Type": _i(0), "Imported": _i(0), "Deleted": _i(0), "Reminder": _ref(REM_MILK),
                                      "CreationDate": _t(T_CREATED)}),
        _record(ATT_PLUMBER, "Attachment", {"Type": _s("URL"), "Reminder": _ref(REM_PLUMBER), "URL": _s("https://example.com/plombier", enc=True),
                                            "UTI": _s("public.url"), "Imported": _i(0), "Deleted": _i(0)}, parent=REM_PLUMBER),
        _record(RULE_BIRTHDAY, "RecurrenceRule", {"Frequency": _i(3), "Interval": _i(1), "OccurrenceCount": _i(0), "FirstDayOfTheWeek": _i(0),
                                                  "Reminder": _ref(REM_BIRTHDAY)}, parent=REM_BIRTHDAY),
    ]
    return {"records": {r["recordName"]: r for r in records}, "counter": 100, "page_size": 1000, "write_log": [], "bump": set(), "reject_types": set(),
            "seq": 0, "rev": {}, "tombs": {}, "lists_query": "ok"}


def _bump_seq(st: dict[str, Any], name: str) -> None:
    st["seq"] += 1
    st["rev"][name] = st["seq"]
    st["tombs"].pop(name, None)


def external_edit(apple: Any, record_name: str, **fields: Any) -> None:
    """Another device changes a record (wire-form field wrappers by name): the change feed moves on, our caches do not know."""
    st = state_of(apple)
    record = st["records"][record_name]
    record["fields"].update(fields)
    record["recordChangeTag"] = f"rtag-ext-{st['seq'] + 1}"
    _bump_seq(st, record_name)


def external_add(apple: Any, record: dict[str, Any]) -> None:
    st = state_of(apple)
    st["records"][record["recordName"]] = record
    _bump_seq(st, record["recordName"])


def external_delete(apple: Any, record_name: str) -> None:
    st = state_of(apple)
    del st["records"][record_name]
    st["seq"] += 1
    st["rev"].pop(record_name, None)
    st["tombs"][record_name] = st["seq"]


def title_field(title: str) -> dict[str, Any]:
    return _s(_encode_crdt_document(title))


def new_list(name: str, title: str, color: str = "#FF9500") -> dict[str, Any]:
    return _list(name, title, color, [])


def calls_to(apple: Any, endpoint: str) -> int:
    return sum(1 for _method, path in apple.calls if path.endswith(endpoint))


def bump_on_next_lookup(apple: Any, record_name: str) -> None:
    """The next lookup of that record returns it, then another device "edits" it (its change tag moves on)."""
    state_of(apple)["bump"].add(record_name)


def state_of(apple: Any) -> dict[str, Any]:
    return apple.state["reminders"]


def _fail(apple: Any) -> tuple | None:
    status = apple.state.get("ck_fail")
    if not status:
        return None
    return int(status), {"error": f"fake apple: forced {status}"}


def _ref_name(record: dict[str, Any], field: str) -> str | None:
    wrapper = record["fields"].get(field)
    value = (wrapper or {}).get("value")
    return value.get("recordName") if isinstance(value, dict) else None


def _compound(st: dict[str, Any], list_id: str, include_completed: bool) -> list[dict[str, Any]]:
    """Reminders of the list and every record that points to them, Deleted ones included (the caller must filter)."""
    reminders = [r for r in st["records"].values()
                 if r["recordType"] == "Reminder" and _ref_name(r, "List") == list_id
                 and (include_completed or not r["fields"].get("Completed", {}).get("value"))]
    names = {r["recordName"] for r in reminders}
    out = list(reminders)
    alarms = [r for r in st["records"].values() if r["recordType"] == "Alarm" and _ref_name(r, "Reminder") in names]
    out += alarms
    alarm_names = {a["recordName"] for a in alarms}
    out += [r for r in st["records"].values() if r["recordType"] == "AlarmTrigger" and _ref_name(r, "Alarm") in alarm_names]
    for kind in ("Attachment", "Hashtag", "RecurrenceRule"):
        out += [r for r in st["records"].values() if r["recordType"] == kind and _ref_name(r, "Reminder") in names]
    return out


def register(apple: Any) -> None:
    apple.state["reminders"] = seed()
    st = state_of(apple)

    def next_tag() -> str:
        st["counter"] += 1
        return f"rtag-{st['counter']}"

    @apple.route("POST", HOST, BASE + r"/zones/list")
    def zones_list(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        return 200, {"zones": [{"zoneID": dict(ZONE), "syncToken": "rst-zone"}]}

    @apple.route("POST", HOST, SHARED_BASE + r"/zones/list")
    def shared_zones_list(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        return 200, {"zones": []}

    @apple.route("POST", HOST, BASE + r"/changes/zone")
    def changes(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        body = req.json()
        zones = []
        for zone_req in body["zones"]:
            types = zone_req.get("desiredRecordTypes")
            token = zone_req.get("syncToken") or ""
            if token.startswith("seq-"):
                since = int(token[4:])
                stubs = zone_req.get("desiredKeys") == []
                rows = []
                for name, rev in st["rev"].items():
                    record = st["records"].get(name)
                    if rev > since and record is not None and (not types or record["recordType"] in types):
                        rows.append({**record, "fields": {}} if stubs else dict(record))
                rows += [{"recordName": name, "deleted": True, "zoneID": dict(ZONE)} for name, rev in st["tombs"].items() if rev > since]
                zones.append({"zoneID": dict(ZONE), "records": rows, "moreComing": False, "syncToken": f"seq-{st['seq']}"})
                continue
            rows = [r for r in st["records"].values() if not types or r["recordType"] in types]
            start = int(token[4:]) if token.startswith("rst-") and token[4:].isdigit() else 0
            size = min(int(body.get("resultsLimit") or 200), int(st["page_size"]))
            chunk = rows[start:start + size]
            more = start + size < len(rows)
            zones.append({"zoneID": dict(ZONE), "records": chunk, "moreComing": more, "syncToken": f"rst-{start + size}" if more else f"seq-{st['seq']}"})
        return 200, {"zones": zones}

    @apple.route("POST", HOST, BASE + r"/records/query")
    def query(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        body = req.json()
        q = body["query"]
        token = f"seq-{st['seq']}"
        if q["recordType"] == "Lists":
            if st["lists_query"] == "fail":
                return 400, {"error": "fake apple: Lists is not queryable"}
            rows = [] if st["lists_query"] == "empty" else [r for r in st["records"].values() if r["recordType"] == "List"]
            return 200, {"records": rows, "syncToken": token}
        if q["recordType"] != "reminderList":
            return 200, {"records": [], "syncToken": token}
        filters = {f["fieldName"]: f["fieldValue"]["value"] for f in q.get("filterBy", [])}
        rows = _compound(st, filters["List"]["recordName"], bool(filters.get("includeCompleted")))
        start = int(body.get("continuationMarker") or 0)
        size = min(int(body.get("resultsLimit") or 100), int(st["page_size"]))
        chunk = rows[start:start + size]
        out: dict[str, Any] = {"records": chunk, "syncToken": token}
        if start + size < len(rows):
            out["continuationMarker"] = str(start + size)
        return 200, out

    @apple.route("POST", HOST, BASE + r"/records/lookup")
    def lookup(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        records = []
        for item in req.json()["records"]:
            name = item["recordName"]
            record = st["records"].get(name)
            if record is None:
                records.append({"recordName": name, "serverErrorCode": "NOT_FOUND", "reason": "Record not found"})
                continue
            records.append(dict(record))  # a copy: the bump below must not reach this answer
            if name in st["bump"]:
                st["bump"].discard(name)
                record["recordChangeTag"] = next_tag()
        return 200, {"records": records, "syncToken": "rst-lookup"}

    @apple.route("POST", HOST, BASE + r"/records/modify")
    def modify(req: Any) -> tuple:
        if (failed := _fail(apple)):
            return failed
        body = req.json()
        atomic = bool(body.get("atomic"))
        ops = body["operations"]
        errors: dict[str, dict[str, Any]] = {}
        for op in ops:  # validation pass
            sent = op["record"]
            name = sent["recordName"]
            stored = st["records"].get(name)
            kind = op["operationType"]
            if sent.get("recordType") in st["reject_types"]:
                errors[name] = {"recordName": name, "serverErrorCode": "INTERNAL_ERROR", "reason": "forced by the test"}
            elif kind == "create" and stored is not None:
                errors[name] = {"recordName": name, "serverErrorCode": "ALREADY_EXISTS", "reason": "record exists"}
            elif kind in ("update", "forceUpdate", "delete", "forceDelete") and stored is None:
                errors[name] = {"recordName": name, "serverErrorCode": "NOT_FOUND", "reason": "Record not found"}
            elif kind in ("update", "delete") and sent.get("recordChangeTag") not in (None, stored["recordChangeTag"]):
                errors[name] = {"recordName": name, "serverErrorCode": "CONFLICT", "reason": "record changed on the server"}
            elif kind == "create":
                for field_name in ("List", "ParentReminder", "Reminder", "Alarm"):
                    target = _ref_name(sent, field_name) if "fields" in sent else None
                    if target is not None and target not in st["records"] and not any(o["record"]["recordName"] == target for o in ops):
                        errors[name] = {"recordName": name, "serverErrorCode": "VALIDATING_REFERENCE_ERROR", "reason": f"missing {field_name}"}
        if errors:
            if atomic:
                out = [errors.get(o["record"]["recordName"]) or {"recordName": o["record"]["recordName"], "serverErrorCode": "ATOMIC_ERROR",
                                                                   "reason": "batch failed"} for o in ops]
            else:
                out = list(errors.values())
            return 200, {"records": out, "syncToken": "rst-modify"}
        out = []
        now = int(time.time() * 1000)
        for op in ops:
            sent = op["record"]
            name = sent["recordName"]
            kind = op["operationType"]
            if kind in ("delete", "forceDelete"):
                del st["records"][name]
                st["seq"] += 1
                st["rev"].pop(name, None)
                st["tombs"][name] = st["seq"]
                st["write_log"].append((kind, name))
                out.append({"recordName": name, "deleted": True, "zoneID": dict(ZONE)})
                continue
            stored = st["records"].get(name)
            if stored is None:
                stored = {"recordName": name, "recordType": sent["recordType"], "fields": {}, "pluginFields": {},
                          "created": {"timestamp": now, "userRecordName": "_fakeuser0000", "deviceID": "FAKEDEVICE"}, "deleted": False, "zoneID": dict(ZONE)}
                st["records"][name] = stored
            for field_name, wrapper in (sent.get("fields") or {}).items():
                if wrapper.get("value") is None:
                    stored["fields"].pop(field_name, None)
                else:
                    stored["fields"][field_name] = wrapper
            if sent.get("parent"):
                stored["parent"] = {"recordName": sent["parent"]["recordName"]}
            stored["recordChangeTag"] = next_tag()
            stored["modified"] = {"timestamp": now, "userRecordName": "_fakeuser0000", "deviceID": "FAKEDEVICE"}
            _bump_seq(st, name)
            st["write_log"].append((kind, name))
            out.append(stored)
        return 200, {"records": out, "syncToken": f"seq-{st['seq']}"}
