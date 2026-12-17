"""In-memory cache of the Reminders reads, so a tool call does not walk Apple's zone history every time.

Why. pyicloud's ``lists()`` pages ``changes/zone`` from the start of the zone (no sync token): about eleven pages of 0.5 to 2 s, a
dozen seconds for an account with three lists, on every call. Then one ``records/query`` per list. Measured on the real account:
about 16 s per ``reminders_list_lists`` or ``reminders_list`` call, 12 s of it in the paging.

What. One ``RemindersCache`` per ``RemindersService`` (so it is dropped with the service on logout), holding:

- the lists, kept up to date with the zone sync token (one ``changes/zone`` call for the delta, never the whole history again). A first
  fill tries the ``Lists`` query (one call) and falls back to the paging when Apple refuses it;
- the compound snapshot of each list (``list_reminders``), by list and ``include_completed``;
- one zone token that says "everything above is accurate as of this state" and a ``valid_until`` (``TTL_SECONDS`` after it was last
  checked).

Freshness. Inside the TTL a read makes no Apple call. After it, ONE ``changes/zone`` call asks whether anything changed since the
token (no field is asked for): if nothing did, the TTL is renewed; otherwise everything is dropped and read again (lists by delta).
Any doubt (an error, an odd answer, a shared list, which the private token cannot see) means "changed" or "TTL only": never stale
beyond the TTL, never an exception caused by the cache. Every write drops the snapshots (``invalidate``), even a failed one.

Nothing here is written to disk and nothing is logged but counts.
"""

from __future__ import annotations

import time
from typing import Any

from pyicloud.common.cloudkit import CKQueryObject, CKRecord, CKTombstoneRecord, CKZoneChangesZoneReq
from pyicloud.services.reminders._constants import _REMINDERS_ZONE, _REMINDERS_ZONE_REQ
from pyicloud.services.reminders._reads import ListDiscoveryState
from pyicloud.services.reminders._support import _assert_read_success
from pyicloud.services.reminders.exceptions import RemindersAuthError
from pyicloud.services.reminders.models import RemindersList

from ..logs import log

TTL_SECONDS = 60.0
_PAGE = 200
_ATTRIBUTE = "_icloud_mcp_cache"

_now = time.monotonic  # replaced by tests


class RemindersCache:
    def __init__(self) -> None:
        self.private: dict[str, RemindersList] = {}
        self.shared: list[RemindersList] = []
        self.has_shared = False
        self.lists_token: str | None = None
        self.snapshots: dict[tuple[str, str, str, str | None, bool], Any] = {}
        self.token: str | None = None
        self.valid_until = 0.0

    def invalidate(self) -> None:
        """After a write: the snapshots are dropped and the next read re-baselines (the lists catch up by delta)."""
        self.snapshots.clear()
        self.token = None
        self.valid_until = 0.0

    def add_list(self, item: RemindersList) -> None:
        """A list this process just created: visible at once, without waiting for the change feed."""
        self.private[item.id] = item

    def all_lists(self) -> list[RemindersList]:
        return [*self.private.values(), *self.shared]


def cache_of(svc: Any) -> RemindersCache:
    found = getattr(svc, _ATTRIBUTE, None)
    if found is None:
        found = RemindersCache()
        setattr(svc, _ATTRIBUTE, found)
    return found


def invalidate_api(api: Any) -> None:
    """Drops the snapshots after a write. Never creates the service and never raises."""
    try:
        svc = getattr(api, "_reminders", None)
        found = getattr(svc, _ATTRIBUTE, None) if svc is not None else None
        if found is not None:
            found.invalidate()
    except Exception:  # noqa: BLE001 - a cache problem must not hide the result of the write
        pass


# ---------------------------------------------------------------------------------------------------------------------
# Lists
def _merge_list_records(svc: Any, records: list[Any], into: dict[str, RemindersList]) -> None:
    for rec in records:
        if isinstance(rec, CKRecord) and rec.recordType == "List":
            item = svc._mapper.record_to_list(rec)  # noqa: SLF001
            into[item.id] = item
        elif isinstance(rec, CKTombstoneRecord):
            into.pop(rec.recordName, None)


def _lists_by_query(svc: Any) -> tuple[dict[str, RemindersList], str] | None:
    """The ``Lists`` pseudo-type query (what pyicloud uses for shared zones): current lists in one call, with the zone token.
    None when Apple refuses it, or answers nothing usable: the caller pages the change feed instead."""
    found: dict[str, RemindersList] = {}
    token: str | None = None
    marker: str | None = None
    try:
        for _ in range(50):
            response = svc._raw.query(  # noqa: SLF001
                query=CKQueryObject(recordType="Lists"), zone_id=_REMINDERS_ZONE_REQ, results_limit=_PAGE, continuation=marker,
            )
            _assert_read_success(response.records, "Query reminder lists")
            token = token or response.syncToken
            _merge_list_records(svc, list(response.records), found)
            marker = response.continuationMarker
            if not marker:
                break
        else:
            return None
    except RemindersAuthError:
        raise
    except Exception:  # noqa: BLE001 - any refusal means "use the paging"
        log.info("reminders lists query unavailable, paging the change feed")
        return None
    return (found, token) if found and token else None


def _lists_by_changes(svc: Any, token: str | None, start: dict[str, RemindersList]) -> tuple[dict[str, RemindersList], str | None]:
    """Pages ``changes/zone`` for ``List`` records from ``token`` (None = from the start of the zone) on top of ``start``."""
    found = dict(start)
    last = token
    for zone in svc._reads._iter_zone_change_pages(desired_record_types=["List"], sync_token=token, results_limit=_PAGE):  # noqa: SLF001
        _assert_read_success(zone.records, "Fetch reminder lists")
        _merge_list_records(svc, list(zone.records), found)
        last = zone.syncToken
    return found, last


def _refresh_lists(svc: Any, cache: RemindersCache) -> str:
    """Brings the lists up to date; returns how it was done (for the log)."""
    how = "delta"
    done = False
    if cache.lists_token:
        try:
            cache.private, cache.lists_token = _lists_by_changes(svc, cache.lists_token, cache.private)
            done = cache.lists_token is not None
        except RemindersAuthError:
            raise
        except Exception:  # noqa: BLE001 - an unusable token: start over
            log.info("reminders list delta failed, reading the lists again")
    if not done:
        queried = _lists_by_query(svc)
        if queried is not None:
            cache.private, cache.lists_token = queried
            how = "query"
        else:
            cache.private, cache.lists_token = _lists_by_changes(svc, None, {})
            how = "paging"
    state = ListDiscoveryState()
    cache.shared = list(svc._reads._shared_lists(routing_only=False, state=state))  # noqa: SLF001
    cache.has_shared = bool(cache.shared) or not state.complete
    if state.complete:  # the routing table pyicloud's writes consult (what ``svc.lists()`` leaves behind)
        svc._list_zones = {(i.id, i.scope, i.zone_name, i.zone_owner): i for i in cache.all_lists() if not i.deleted}  # noqa: SLF001
    return how


# ---------------------------------------------------------------------------------------------------------------------
# Freshness
def _unchanged_since(svc: Any, token: str) -> str | None:
    """The new zone token when nothing changed since ``token`` (one call, no field requested), else None."""
    try:
        response = svc._raw.changes(  # noqa: SLF001
            zone_req=CKZoneChangesZoneReq(zoneID=_REMINDERS_ZONE, desiredKeys=[], syncToken=token), results_limit=1,
        )
    except RemindersAuthError:
        raise
    except Exception:  # noqa: BLE001
        return None
    if len(response.zones) != 1:
        return None
    zone = response.zones[0]
    if zone.records or zone.moreComing or not zone.syncToken:
        return None
    return zone.syncToken


def ensure_fresh(svc: Any) -> RemindersCache:
    """After this, the cache is accurate to within ``TTL_SECONDS`` (lists included, token set)."""
    cache = cache_of(svc)
    now = _now()
    if now < cache.valid_until:
        return cache
    if cache.token and not cache.has_shared:
        renewed = _unchanged_since(svc, cache.token)
        if renewed:
            cache.token, cache.valid_until = renewed, now + TTL_SECONDS
            log.info("reminders cache unchanged, renewed")
            return cache
    cache.snapshots.clear()
    cache.token = None
    how = _refresh_lists(svc, cache)
    cache.token, cache.valid_until = cache.lists_token, now + TTL_SECONDS
    log.info("reminders cache filled lists=%d via=%s shared=%s", len(cache.private) + len(cache.shared), how, cache.has_shared)
    return cache


def live_lists(svc: Any) -> list[RemindersList]:
    return [item for item in ensure_fresh(svc).all_lists() if not item.deleted and not item.is_group]


def snapshot(svc: Any, rlist: RemindersList, *, include_completed: bool, fresh: bool = False) -> Any:
    """The compound snapshot of a list. ``fresh`` reads Apple and caches nothing (a single reminder's detail must be current)."""
    if fresh:
        return svc.list_reminders(rlist, include_completed=include_completed, results_limit=200, download_assets=False)
    cache = ensure_fresh(svc)
    key = (rlist.id, rlist.scope, rlist.zone_name, rlist.zone_owner, include_completed)
    found = cache.snapshots.get(key)
    if found is None:
        found = svc.list_reminders(rlist, include_completed=include_completed, results_limit=200, download_assets=False)
        cache.snapshots[key] = found
    return found

