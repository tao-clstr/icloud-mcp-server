"""Reminders operations (iCloud Reminders, the iOS 13+ CloudKit store, through pyicloud's ``RemindersService``).

Methods: ``reminders.list_lists``, ``list``, ``get``, ``create``, ``update``, ``complete``, ``delete``, ``create_list``,
``list_tags``. Result shapes are the ones of ``src/vps/protocol.ts`` (``ReminderListInfo``, ``ReminderItem``).

Conventions:

- Ids are CloudKit record names (``Reminder/<UUID>``, ``List/<UUID>``); a bare UUID is accepted on input.
- Priority is Apple's integer on the wire (0 none, 1 high, 5 medium, 9 low; EventKit reads 1-4 as high and 6-9 as low) and a
  word in the results (``none|low|medium|high``).
- ``due`` / alarm dates are ISO 8601. A value without an offset is read as UTC. An all-day reminder has a date-only ``due``.
- Date alarms can be created and removed; location alarms are read only (they are listed, never touched).
- ``delete`` is Apple's soft delete (``Deleted`` = 1: the Reminders app stops showing it). Subtasks are left as they are.
- pyicloud has no call for a new list or a date alarm: those two write CloudKit records directly (see ``_create_list`` and
  ``_add_date_alarms``). Their field layout follows what pyicloud reads and what it writes for the sibling records, and has
  only been exercised against the in-process fake, not against Apple.
- Reads go through ``reminders_cache`` (lists by sync-token delta, snapshots for 60 s, one cheap "anything changed?" call after that);
  every write drops the snapshots, even a failed one. ``get`` always reads Apple.
- Reminder text never reaches a log; exception messages of pyicloud are never forwarded.
"""

from __future__ import annotations

import base64
import functools
import json
import plistlib
import re
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable
from zoneinfo import ZoneInfo

from pyicloud.common.cloudkit import CKModifyOperation, CKRecord, CKWriteParent, CKWriteRecord
from pyicloud.services.reminders._constants import _REMINDERS_ZONE_REQ
from pyicloud.services.reminders._protocol import _as_record_name, _generate_resolution_token_map
from pyicloud.services.reminders.exceptions import (
    CRDTDecodeError,
    RemindersApiError,
    RemindersAuthError,
    RemindersZoneNotFoundError,
)
from pyicloud.services.reminders.models import (
    AlarmWithTrigger,
    DateTrigger,
    LocationTrigger,
    Proximity,
    RecurrenceFrequency,
    RemindersList,
    URLAttachment,
)

from ..errors import SidecarError, map_exception
from . import reminders_cache as cache

_LIST_DEFAULT, _LIST_MAX = 100, 500
_PRIORITY_TO_INT = {"none": 0, "high": 1, "medium": 5, "low": 9}
_MAX_TITLE, _MAX_NOTES, _MAX_URL, _MAX_TAGS, _MAX_ALARMS = 2_000, 20_000, 2_000, 30, 10
_TAG_RE = re.compile(r"^[^\s#]{1,64}$")
_CLEARABLE = ("due", "notes", "url", "alarms", "tags")
_NAMED_COLORS = {
    "red": "#FF3B30", "orange": "#FF9500", "yellow": "#FFCC00", "green": "#34C759", "blue": "#007AFF", "indigo": "#5856D6",
    "purple": "#AF52DE", "pink": "#FF2D55", "brown": "#A2845E", "gray": "#8E8E93", "grey": "#8E8E93",
}
_WEEKDAYS = {1: "SU", 2: "MO", 3: "TU", 4: "WE", 5: "TH", 6: "FR", 7: "SA"}
_VALIDATION_FAILED = "VALIDATING_REFERENCE_ERROR"


# ---------------------------------------------------------------------------------------------------------------------
# Parameters
def _bad(message: str) -> SidecarError:
    return SidecarError("invalid_params", message)


def _opt_str(params: dict[str, Any], key: str, *, max_len: int) -> str | None:
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise _bad(f"{key} must be a string")
    if len(value) > max_len:
        raise SidecarError("too_large", f"{key} is too long")
    return value


def _req_str(params: dict[str, Any], key: str, *, max_len: int) -> str:
    value = _opt_str(params, key, max_len=max_len)
    if value is None or not value.strip():
        raise _bad(f"{key} is required")
    return value


def _opt_bool(params: dict[str, Any], key: str) -> bool | None:
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, bool):
        raise _bad(f"{key} must be a boolean")
    return value


def _limit(params: dict[str, Any]) -> int:
    value = params.get("limit")
    if value is None:
        return _LIST_DEFAULT
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise _bad("limit must be a positive integer")
    return min(value, _LIST_MAX)


def _priority_in(params: dict[str, Any]) -> int | None:
    value = params.get("priority")
    if value is None:
        return None
    if not isinstance(value, str) or value.strip().lower() not in _PRIORITY_TO_INT:
        raise _bad("priority must be one of none, low, medium, high")
    return _PRIORITY_TO_INT[value.strip().lower()]


def _parse_when(value: str, *, name: str, end_of_day: bool = False) -> tuple[datetime, bool]:
    """(UTC instant, date_only). A date alone means the start of that day (the end of it when ``end_of_day``)."""
    text = value.strip()
    try:
        if len(text) == 10:
            day = date.fromisoformat(text)
            moment = datetime(day.year, day.month, day.day, tzinfo=timezone.utc)
            return (moment + timedelta(days=1) - timedelta(milliseconds=1) if end_of_day else moment), True
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError as exc:
        raise _bad(f"{name} must be an ISO 8601 date (YYYY-MM-DD) or date-time.") from exc
    return (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).astimezone(timezone.utc), False


def _tags_in(params: dict[str, Any], key: str = "tags") -> list[str] | None:
    value = params.get(key)
    if value is None:
        return None
    if not isinstance(value, list) or len(value) > _MAX_TAGS:
        raise _bad(f"{key} must be a list of at most {_MAX_TAGS} tag names")
    names: list[str] = []
    for item in value:
        if not isinstance(item, str):
            raise _bad("a tag must be a string")
        name = item.strip().lstrip("#")
        if not _TAG_RE.match(name):
            raise _bad("a tag is one word without spaces or '#' (64 characters at most)")
        if name.casefold() not in {n.casefold() for n in names}:
            names.append(name)
    return names


def _alarms_in(params: dict[str, Any]) -> list[datetime] | None:
    value = params.get("alarms")
    if value is None:
        return None
    if not isinstance(value, list) or len(value) > _MAX_ALARMS:
        raise _bad(f"alarms must be a list of at most {_MAX_ALARMS} objects {{date}}")
    moments: list[datetime] = []
    for item in value:
        text = item.get("date") if isinstance(item, dict) else None
        if not isinstance(text, str):
            raise _bad("each alarm needs a date (ISO 8601 date-time)")
        moment, date_only = _parse_when(text, name="alarm date")
        if date_only:
            raise _bad("an alarm date needs a time (ISO 8601 date-time)")
        if moment not in moments:
            moments.append(moment)
    return moments


def _url_in(params: dict[str, Any]) -> str | None:
    url = _opt_str(params, "url", max_len=_MAX_URL)
    if url is None:
        return None
    if not re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:[^\s]+$", url.strip()):
        raise _bad("url must be an absolute URL without spaces")
    return url.strip()


def _clear_in(params: dict[str, Any]) -> set[str]:
    value = params.get("clear_fields")
    if value is None:
        return set()
    if not isinstance(value, list) or any(not isinstance(v, str) or v not in _CLEARABLE for v in value):
        raise _bad(f"clear_fields takes values among {', '.join(_CLEARABLE)}")
    return set(value)


# ---------------------------------------------------------------------------------------------------------------------
# Errors
def _error_codes(payload: Any, depth: int = 0) -> set[str]:
    codes: set[str] = set()
    if depth > 3:
        return codes
    if isinstance(payload, dict):
        if isinstance(payload.get("serverErrorCode"), str):
            codes.add(payload["serverErrorCode"])
        for value in payload.values():
            if isinstance(value, (dict, list)):
                codes |= _error_codes(value, depth + 1)
    elif isinstance(payload, list):
        for value in payload:
            codes |= _error_codes(value, depth + 1)
    return codes


def _translate(exc: BaseException) -> SidecarError | None:
    """Reminders-specific pyicloud errors that ``errors.map_exception`` would flatten to ``internal``."""
    if isinstance(exc, LookupError):
        return SidecarError("not_found", "Reminder not found.")
    if isinstance(exc, RemindersAuthError):
        return SidecarError("needs_login", "The iCloud session expired. Sign in again on the /auth page.")
    if isinstance(exc, RemindersZoneNotFoundError):
        return SidecarError("service_not_activated", "iCloud Reminders is not set up for this account.")
    if isinstance(exc, CRDTDecodeError):
        return SidecarError("unsupported", "The text of this reminder could not be decoded, so it is not changed from here.")
    if isinstance(exc, RemindersApiError):
        payload = getattr(exc, "payload", None)
        if isinstance(payload, dict) and "retry_after" in payload:
            wait = payload.get("retry_after")
            return SidecarError("apple_unavailable", "iCloud is rate limiting requests. Try again later.", retry_after=int(wait) if wait else 60)
        codes = _error_codes(payload)
        if "NOT_FOUND" in codes:
            return SidecarError("not_found", "Reminder not found.")
        if codes & {"CONFLICT", "oplock", "OPLOCK_FAILED"}:
            return SidecarError("conflict", "The reminder changed since it was read. Read it again and retry.")
        if _VALIDATION_FAILED in codes:
            return _bad("A list or parent reminder referenced by this request does not exist.")
        return SidecarError("internal", "iCloud Reminders request failed.")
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


def _writes(fn: Callable[[Any, dict[str, Any]], dict[str, Any]]) -> Callable[[Any, dict[str, Any]], dict[str, Any]]:
    """A handler that writes: the cached snapshots are dropped afterwards, whatever the outcome (a failed write may have gone through
    in part)."""

    @functools.wraps(fn)
    def wrapper(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
        try:
            return fn(ctx, params)
        finally:
            cache.invalidate_api(ctx.api)

    return wrapper


# ---------------------------------------------------------------------------------------------------------------------
# Output
def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _priority_out(value: int) -> str:
    if value <= 0:
        return "none"
    if value <= 4:
        return "high"
    if value == 5:
        return "medium"
    return "low"


def _date_of(components: Any) -> str | None:
    if components is None or components.year is None or components.month is None or components.day is None:
        return None
    try:
        zone: Any = ZoneInfo(components.time_zone) if components.time_zone else timezone.utc
    except Exception:  # noqa: BLE001 - an unknown zone name falls back to UTC
        zone = timezone.utc
    try:
        local = datetime(components.year, components.month, components.day, components.hour or 0, components.minute or 0, components.second or 0, tzinfo=zone)
    except ValueError:
        return None
    return _iso(local)


def _alarm_row(entry: AlarmWithTrigger) -> dict[str, Any] | None:
    trigger = entry.trigger
    if isinstance(trigger, DateTrigger):
        row: dict[str, Any] = {"kind": "date"}
        moment = _date_of(trigger.date_components)
        if moment:
            row["date"] = moment
        return row
    if isinstance(trigger, LocationTrigger):
        row = {"kind": "location", "proximity": "leaving" if trigger.proximity == Proximity.LEAVING else "arriving"}
        place = trigger.title or trigger.address
        if place:
            row["location"] = place
        return row
    return None


def _recurrence_text(rule: Any) -> str:
    names = {RecurrenceFrequency.DAILY: "DAILY", RecurrenceFrequency.WEEKLY: "WEEKLY", RecurrenceFrequency.MONTHLY: "MONTHLY",
             RecurrenceFrequency.YEARLY: "YEARLY", RecurrenceFrequency.HOURLY: "HOURLY"}
    parts = [f"FREQ={names.get(rule.frequency, 'DAILY')}", f"INTERVAL={rule.interval}"]
    if rule.occurrence_count:
        parts.append(f"COUNT={rule.occurrence_count}")
    if rule.days_of_the_week:
        parts.append("BYDAY=" + ",".join(f"{d.week_number or ''}{_WEEKDAYS.get(d.day_of_the_week, '')}" for d in rule.days_of_the_week))
    if rule.days_of_the_month:
        parts.append("BYMONTHDAY=" + ",".join(str(d) for d in rule.days_of_the_month))
    if rule.months_of_the_year:
        parts.append("BYMONTH=" + ",".join(str(m) for m in rule.months_of_the_year))
    return ";".join(parts)


def _due_out(reminder: Any) -> str | None:
    if reminder.due_date is None:
        return None
    moment = reminder.due_date if reminder.due_date.tzinfo else reminder.due_date.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc).date().isoformat() if reminder.all_day else _iso(moment)


def _item(reminder: Any, alarms: list[AlarmWithTrigger], tags: list[Any], attachments: list[Any], rules: list[Any]) -> dict[str, Any]:
    url = next((a.url for a in attachments if isinstance(a, URLAttachment) and a.url), None)
    row: dict[str, Any] = {
        "id": reminder.id, "list_id": reminder.list_id, "title": reminder.title, "notes": reminder.desc or None,
        "completed": bool(reminder.completed), "completed_at": _iso(reminder.completed_date) if reminder.completed else None,
        "due": _due_out(reminder), "all_day": bool(reminder.all_day), "priority": _priority_out(int(reminder.priority or 0)),
        "flagged": bool(reminder.flagged), "url": url,
        "parent_id": _as_record_name(reminder.parent_reminder_id, "Reminder") if reminder.parent_reminder_id else None,
        "tags": [t.name for t in tags if t.name], "alarms": [r for r in (_alarm_row(a) for a in alarms) if r is not None],
        "recurrence": _recurrence_text(rules[0]) if rules else None, "created": _iso(reminder.created), "modified": _iso(reminder.modified),
    }
    return {k: v for k, v in row.items() if v is not None}


def _item_from_snapshot(reminder: Any, snap: Any) -> dict[str, Any]:
    alarms = []
    for raw in reminder.alarm_ids:
        alarm = snap.alarms.get(_as_record_name(raw, "Alarm"))
        if alarm is not None:
            alarms.append(AlarmWithTrigger(alarm=alarm, trigger=snap.triggers.get(_as_record_name(alarm.trigger_id, "AlarmTrigger")) if alarm.trigger_id else None))
    tags = [snap.hashtags[k] for k in (_as_record_name(r, "Hashtag") for r in reminder.hashtag_ids) if k in snap.hashtags]
    attachments = [snap.attachments[k] for k in (_as_record_name(r, "Attachment") for r in reminder.attachment_ids) if k in snap.attachments]
    rules = [snap.recurrence_rules[k] for k in (_as_record_name(r, "RecurrenceRule") for r in reminder.recurrence_rule_ids) if k in snap.recurrence_rules]
    return _item(reminder, alarms, tags, attachments, rules)


def _item_by_lookups(svc: Any, reminder: Any) -> dict[str, Any]:
    return _item(reminder, svc.alarms_for(reminder), svc.tags_for(reminder), svc.attachments_for(reminder), svc.recurrence_rules_for(reminder))


def _color_out(raw: str | None) -> str | None:
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except ValueError:
        return raw
    if isinstance(parsed, dict):
        return parsed.get("daHexString") or parsed.get("ckSymbolicColorName") or None
    return raw


# ---------------------------------------------------------------------------------------------------------------------
# Reads
def _service(ctx: Any) -> Any:
    return ctx.api.reminders


def _live_lists(svc: Any) -> list[RemindersList]:
    return cache.live_lists(svc)


def _pick_list(lists: list[RemindersList], list_id: str) -> RemindersList:
    wanted = _as_record_name(list_id.strip(), "List")
    for item in lists:
        if item.id == wanted:
            return item
    raise SidecarError("not_found", "List not found.")


def _snapshot(svc: Any, rlist: RemindersList, *, include_completed: bool, fresh: bool = False) -> Any:
    return cache.snapshot(svc, rlist, include_completed=include_completed, fresh=fresh)


def _live(snap: Any) -> list[Any]:
    return [r for r in snap.reminders if not r.deleted]


def _get_live(svc: Any, reminder_id: str) -> Any:
    reminder = svc.get(reminder_id.strip())
    if reminder.deleted:
        raise SidecarError("not_found", "Reminder not found.")
    return reminder


@_guarded
def list_lists(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    rows = []
    for rlist in _live_lists(svc):
        open_count = len(_live(_snapshot(svc, rlist, include_completed=False)))
        rows.append({k: v for k, v in {"id": rlist.id, "name": rlist.title, "color": _color_out(rlist.color), "count": open_count}.items() if v is not None})
    return {"lists": rows}


@_guarded
def list_reminders(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    list_id = _opt_str(params, "list_id", max_len=300)
    include_completed = bool(_opt_bool(params, "include_completed"))
    text = (_opt_str(params, "text", max_len=500) or "").strip().casefold()
    tag = (_opt_str(params, "tag", max_len=100) or "").strip().lstrip("#").casefold()
    due_from = _parse_when(v, name="due_from")[0] if (v := _opt_str(params, "due_from", max_len=100)) else None
    due_to = _parse_when(v, name="due_to", end_of_day=True)[0] if (v := _opt_str(params, "due_to", max_len=100)) else None
    limit = _limit(params)

    lists = _live_lists(svc)
    chosen = [_pick_list(lists, list_id)] if list_id and list_id.strip() else lists
    found: list[tuple[Any, dict[str, Any]]] = []
    for rlist in chosen:
        snap = _snapshot(svc, rlist, include_completed=include_completed)
        for reminder in _live(snap):
            row = _item_from_snapshot(reminder, snap)
            if text and text not in reminder.title.casefold() and text not in (reminder.desc or "").casefold():
                continue
            if tag and tag not in {t.casefold() for t in row["tags"]}:
                continue
            if due_from is not None or due_to is not None:
                if reminder.due_date is None:
                    continue
                moment = reminder.due_date if reminder.due_date.tzinfo else reminder.due_date.replace(tzinfo=timezone.utc)
                if (due_from is not None and moment < due_from) or (due_to is not None and moment > due_to):
                    continue
            found.append((reminder, row))
    far = datetime.max.replace(tzinfo=timezone.utc)
    ordered = sorted(enumerate(found), key=lambda pair: (pair[1][0].due_date is None, pair[1][0].due_date or far, pair[0]))
    rows = [pair[1][1] for pair in ordered]
    return {"reminders": rows[:limit], "truncated": len(rows) > limit}


@_guarded
def get(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    reminder = _get_live(svc, _req_str(params, "id", max_len=300))
    context = RemindersList(id=reminder.list_id, title="", scope=reminder.scope, zone_name=reminder.zone_name, zone_owner=reminder.zone_owner)
    snap = _snapshot(svc, context, include_completed=True, fresh=True)
    same = next((r for r in snap.reminders if r.id == reminder.id), None)
    row = _item_from_snapshot(same, snap) if same is not None else _item_by_lookups(svc, reminder)
    row["subtasks"] = [
        _item_from_snapshot(r, snap) for r in _live(snap)
        if r.parent_reminder_id and _as_record_name(r.parent_reminder_id, "Reminder") == reminder.id
    ]
    return row


# ---------------------------------------------------------------------------------------------------------------------
# Raw CloudKit writes pyicloud has no call for
def _modify(svc: Any, operations: list[CKModifyOperation], *, atomic: bool) -> Any:
    return svc._raw.modify(operations=operations, zone_id=_REMINDERS_ZONE_REQ, atomic=atomic or None)  # noqa: SLF001


def _tag_of(response: Any, record_name: str) -> str | None:
    for item in response.records:
        if isinstance(item, CKRecord) and item.recordName == record_name:
            return item.recordChangeTag
    return None


def _date_components_archive(moment: datetime) -> bytes:
    """NSKeyedArchiver archive of an NSDateComponents in UTC: what ``DateComponentsData`` holds and pyicloud decodes."""
    uid = plistlib.UID
    objects: list[Any] = [
        "$null",
        {"$class": uid(4), "NS.calendar": uid(2), "NS.timezone": uid(3), "NS.year": moment.year, "NS.month": moment.month, "NS.day": moment.day,
         "NS.hour": moment.hour, "NS.minute": moment.minute, "NS.second": moment.second},
        {"$class": uid(5), "NS.identifier": uid(7)},
        {"$class": uid(6), "NS.name": uid(8)},
        {"$classname": "NSDateComponents", "$classes": ["NSDateComponents", "NSObject"]},
        {"$classname": "NSCalendar", "$classes": ["NSCalendar", "NSObject"]},
        {"$classname": "NSTimeZone", "$classes": ["NSTimeZone", "NSObject"]},
        "gregorian",
        "UTC",
    ]
    return plistlib.dumps({"$version": 100000, "$archiver": "NSKeyedArchiver", "$top": {"root": uid(1)}, "$objects": objects}, fmt=plistlib.FMT_BINARY)


def _ref(name: str) -> dict[str, Any]:
    return {"type": "REFERENCE", "value": {"recordName": name, "action": "VALIDATE"}}


def _write(name: str, rtype: str, fields: dict[str, Any], *, parent: str | None = None, tag: str | None = None) -> CKWriteRecord:
    return CKWriteRecord(recordName=name, recordType=rtype, recordChangeTag=tag, fields=fields, parent=CKWriteParent(recordName=parent) if parent else None)


def _add_date_alarms(svc: Any, reminder: Any, moments: list[datetime]) -> None:
    """One atomic batch: the reminder's AlarmIDs, plus an Alarm and a Date AlarmTrigger record per moment (same layout as the
    location alarms pyicloud writes)."""
    reminder_name = _as_record_name(reminder.id, "Reminder")
    ids = [a.split("/", 1)[-1] for a in reminder.alarm_ids]
    now_ms = int(time.time() * 1000)
    operations: list[CKModifyOperation] = []
    created: list[str] = []
    for moment in moments:
        alarm_uuid, trigger_uuid = str(uuid.uuid4()).upper(), str(uuid.uuid4()).upper()
        alarm_name, trigger_name = f"Alarm/{alarm_uuid}", f"AlarmTrigger/{trigger_uuid}"
        created.append(alarm_uuid)
        operations.append(CKModifyOperation(operationType="create", record=_write(alarm_name, "Alarm", {
            "AlarmUID": {"type": "STRING", "value": alarm_uuid}, "Deleted": {"type": "INT64", "value": 0}, "Imported": {"type": "INT64", "value": 0},
            "Reminder": _ref(reminder_name), "TriggerID": {"type": "STRING", "value": trigger_uuid},
            "DueDateResolutionTokenAsNonce": {"type": "DOUBLE", "value": 100_000_000_000 + (time.time() - 978_307_200.0)},
        }, parent=reminder_name)))
        operations.append(CKModifyOperation(operationType="create", record=_write(trigger_name, "AlarmTrigger", {
            "Type": {"type": "STRING", "value": "Date"}, "Alarm": _ref(alarm_name), "Deleted": {"type": "INT64", "value": 0},
            "DateComponentsData": {"type": "BYTES", "value": base64.b64encode(_date_components_archive(moment)).decode("ascii")},
        }, parent=alarm_name)))
    reminder_op = CKModifyOperation(operationType="update", record=_write(reminder_name, "Reminder", {
        "AlarmIDs": {"type": "STRING_LIST", "value": [*ids, *created]},
        "ResolutionTokenMap": {"type": "STRING", "value": _generate_resolution_token_map(["alarmIDs", "lastModifiedDate"])},
        "LastModifiedDate": {"type": "TIMESTAMP", "value": now_ms},
    }, tag=reminder.record_change_tag))
    response = _modify(svc, [reminder_op, *operations], atomic=True)
    reminder.alarm_ids = [*ids, *created]
    reminder.record_change_tag = _tag_of(response, reminder_name) or reminder.record_change_tag


def _remove_date_alarms(svc: Any, reminder: Any) -> None:
    """Soft-deletes the date alarms of the reminder (location alarms are left alone)."""
    for entry in svc.alarms_for(reminder):
        if not isinstance(entry.trigger, DateTrigger):
            continue
        svc._writes._delete_linked_child(  # noqa: SLF001 - pyicloud's own soft delete + AlarmIDs update
            reminder=reminder, reminder_ids_attr="alarm_ids", child=entry.alarm, prefix="Alarm", record_type="Alarm",
            field_name="AlarmIDs", token_field_name="alarmIDs", operation_name="Delete alarm",
        )
        trigger = entry.trigger
        _modify(svc, [CKModifyOperation(operationType="update", record=_write(trigger.id, "AlarmTrigger", {
            "Deleted": {"type": "INT64", "value": 1}, "Alarm": _ref(entry.alarm.id),
        }, tag=trigger.record_change_tag))], atomic=False)


def _create_list(svc: Any, name: str, color_hex: str | None) -> Any:
    record_name = f"List/{str(uuid.uuid4()).upper()}"
    fields: dict[str, Any] = {
        "Name": {"type": "STRING", "value": name}, "SortingStyle": {"type": "STRING", "value": "manual"}, "IsGroup": {"type": "INT64", "value": 0},
        "Deleted": {"type": "INT64", "value": 0}, "Imported": {"type": "INT64", "value": 0}, "ReminderIDs": {"type": "STRING", "value": "[]"},
        "ResolutionTokenMap": {"type": "STRING", "value": _generate_resolution_token_map(["name", "color", "sortingStyle", "reminderIDs"])},
    }
    if color_hex:
        fields["Color"] = {"type": "STRING", "value": json.dumps({"daHexString": color_hex, "ckSymbolicColorName": "custom"})}
    response = _modify(svc, [CKModifyOperation(operationType="create", record=_write(record_name, "List", fields))], atomic=False)
    for item in response.records:
        if isinstance(item, CKRecord) and item.recordName == record_name:
            return svc._mapper.record_to_list(item)  # noqa: SLF001
    raise SidecarError("internal", "iCloud did not confirm the new list.")


# ---------------------------------------------------------------------------------------------------------------------
# Writes
def _step(what: str, reminder_id: str, fn: Callable[[], Any]) -> None:
    """A step after the reminder exists: a failure names the reminder so the caller does not create it twice."""
    try:
        fn()
    except SidecarError as exc:
        raise SidecarError(exc.kind, f"The reminder {reminder_id} was saved, but {what} failed: {exc.message}", retry_after=exc.retry_after, status=exc.status) from exc
    except Exception as exc:
        mapped = _translate(exc) or map_exception(exc)
        raise SidecarError(mapped.kind, f"The reminder {reminder_id} was saved, but {what} failed: {mapped.message}", retry_after=mapped.retry_after, status=mapped.status) from exc


def _set_tags(svc: Any, reminder: Any, wanted: list[str]) -> None:
    current = svc.tags_for(reminder)
    keep = {n.casefold() for n in wanted}
    have = {t.name.casefold() for t in current}
    for tag in current:
        if tag.name.casefold() not in keep:
            svc.delete_hashtag(reminder, tag)
    for name in wanted:
        if name.casefold() not in have:
            svc.create_hashtag(reminder, name)


def _set_url(svc: Any, reminder: Any, url: str | None) -> None:
    current = [a for a in svc.attachments_for(reminder) if isinstance(a, URLAttachment)]
    if url is None:
        for attachment in current:
            svc.delete_attachment(reminder, attachment)
        return
    if current:
        if current[0].url != url:
            svc.update_attachment(current[0], url=url)
        for extra in current[1:]:
            svc.delete_attachment(reminder, extra)
        return
    svc.create_url_attachment(reminder, url)


@_guarded
@_writes
def create(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    list_id = _req_str(params, "list_id", max_len=300)
    title = _req_str(params, "title", max_len=_MAX_TITLE).strip()
    notes = _opt_str(params, "notes", max_len=_MAX_NOTES) or ""
    due_text = _opt_str(params, "due", max_len=100)
    all_day_in = _opt_bool(params, "all_day")
    priority = _priority_in(params) or 0
    flagged = bool(_opt_bool(params, "flagged"))
    url = _url_in(params)
    tags = _tags_in(params) or []
    alarms = _alarms_in(params) or []
    parent_id = _opt_str(params, "parent_id", max_len=300)

    due: datetime | None = None
    all_day = bool(all_day_in)
    if due_text:
        due, date_only = _parse_when(due_text, name="due")
        all_day = all_day_in if all_day_in is not None else date_only
    elif all_day_in:
        raise _bad("all_day needs a due date")

    target = _pick_list(_live_lists(svc), list_id)
    parent_name: str | None = None
    if parent_id and parent_id.strip():
        parent = _get_live(svc, parent_id)
        if parent.list_id != target.id:
            raise _bad("A subtask must be in the same list as its parent.")
        parent_name = parent.id

    reminder = svc.create(
        target, title, desc=notes, due_date=due, priority=priority, flagged=flagged, all_day=all_day,
        time_zone=None, parent_reminder_id=parent_name,
    )
    if url:
        _step("adding the URL", reminder.id, lambda: svc.create_url_attachment(reminder, url))
    if tags:
        _step("adding the tags", reminder.id, lambda: [svc.create_hashtag(reminder, name) for name in tags])
    if alarms:
        _step("adding the alarms", reminder.id, lambda: _add_date_alarms(svc, reminder, alarms))
    return _item_by_lookups(svc, svc.get(reminder.id))


@_guarded
@_writes
def update(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    reminder = _get_live(svc, _req_str(params, "id", max_len=300))
    clear = _clear_in(params)
    title = _req_str(params, "title", max_len=_MAX_TITLE).strip() if params.get("title") is not None else None
    notes = _opt_str(params, "notes", max_len=_MAX_NOTES)
    due_text = _opt_str(params, "due", max_len=100)
    all_day_in = _opt_bool(params, "all_day")
    priority = _priority_in(params)
    flagged = _opt_bool(params, "flagged")
    url = _url_in(params)
    tags = _tags_in(params)
    alarms = _alarms_in(params)
    given = {"due": due_text, "notes": notes, "url": url, "alarms": alarms, "tags": tags}
    for field in clear:
        if given[field] is not None:
            raise _bad(f"{field} cannot be both set and cleared")
    if all(v is None for v in (title, notes, due_text, all_day_in, priority, flagged, url, tags, alarms)) and not clear:
        raise _bad("Nothing to change.")

    changed = False
    if title is not None:
        reminder.title, changed = title, True
    if notes is not None:
        reminder.desc, changed = notes, True
    if "notes" in clear:
        reminder.desc, changed = "", True
    if priority is not None:
        reminder.priority, changed = priority, True
    if flagged is not None:
        reminder.flagged, changed = flagged, True
    if "due" in clear:
        reminder.due_date, reminder.all_day, reminder.time_zone, changed = None, False, None, True
        if all_day_in:
            raise _bad("all_day needs a due date")
    elif due_text:
        moment, date_only = _parse_when(due_text, name="due")
        reminder.all_day = all_day_in if all_day_in is not None else date_only
        reminder.due_date = moment
        reminder.time_zone = None if reminder.all_day else (reminder.time_zone or "UTC")
        changed = True
    elif all_day_in is not None:
        if all_day_in and reminder.due_date is None:
            raise _bad("all_day needs a due date")
        reminder.all_day = all_day_in
        if all_day_in:
            reminder.time_zone = None
        elif reminder.due_date is not None and not reminder.time_zone:
            reminder.time_zone = "UTC"
        changed = True
    if changed:
        svc.update(reminder)
    if url is not None or "url" in clear:
        _step("changing the URL", reminder.id, lambda: _set_url(svc, reminder, url))
    if tags is not None or "tags" in clear:
        _step("changing the tags", reminder.id, lambda: _set_tags(svc, reminder, tags or []))
    if alarms is not None or "alarms" in clear:
        def swap() -> None:
            _remove_date_alarms(svc, reminder)
            if alarms:
                _add_date_alarms(svc, reminder, alarms)

        _step("changing the alarms", reminder.id, swap)
    return _item_by_lookups(svc, svc.get(reminder.id))


@_guarded
@_writes
def complete(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    reminder = _get_live(svc, _req_str(params, "id", max_len=300))
    done = _opt_bool(params, "completed")
    done = True if done is None else done
    if bool(reminder.completed) != done:
        reminder.completed = done
        reminder.completed_date = None  # pyicloud stamps "now" when completing and clears it when reopening
        svc.update(reminder)
        reminder = svc.get(reminder.id)
    return _item_by_lookups(svc, reminder)


@_guarded
@_writes
def delete(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    reminder = _get_live(svc, _req_str(params, "id", max_len=300))
    svc.delete(reminder)
    return {"id": reminder.id, "deleted": True}


@_guarded
@_writes
def create_list(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    name = _req_str(params, "name", max_len=200).strip()
    color = _opt_str(params, "color", max_len=50)
    color_hex: str | None = None
    if color and color.strip():
        text = color.strip()
        color_hex = _NAMED_COLORS.get(text.lower()) or (text.upper() if re.fullmatch(r"#[0-9A-Fa-f]{6}", text) else None)
        if color_hex is None:
            raise _bad(f"color must be #RRGGBB or one of {', '.join(sorted(_NAMED_COLORS))}")
    created = _create_list(svc, name, color_hex)
    cache.cache_of(svc).add_list(created)
    return {k: v for k, v in {"id": created.id, "name": created.title, "color": _color_out(created.color), "count": 0}.items() if v is not None}


@_guarded
def list_tags(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    svc = _service(ctx)
    counts: dict[str, list[Any]] = {}
    for rlist in _live_lists(svc):
        snap = _snapshot(svc, rlist, include_completed=False)
        for reminder in _live(snap):
            seen: set[str] = set()
            for raw in reminder.hashtag_ids:
                tag = snap.hashtags.get(_as_record_name(raw, "Hashtag"))
                if tag is None or not tag.name or tag.name.casefold() in seen:
                    continue
                seen.add(tag.name.casefold())
                entry = counts.setdefault(tag.name.casefold(), [tag.name, 0])
                entry[1] += 1
    return {"tags": [{"name": name, "count": count} for name, count in sorted(counts.values(), key=lambda e: e[0].casefold())]}


METHODS = {
    "reminders.list_lists": list_lists,
    "reminders.list": list_reminders,
    "reminders.get": get,
    "reminders.create": create,
    "reminders.update": update,
    "reminders.complete": complete,
    "reminders.delete": delete,
    "reminders.create_list": create_list,
    "reminders.list_tags": list_tags,
}
