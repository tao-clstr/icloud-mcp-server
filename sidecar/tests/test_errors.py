"""map_exception: the rate limit and the service-layer errors that the ops do not translate themselves."""

from __future__ import annotations

from types import SimpleNamespace

from pyicloud import exceptions as pe
from pyicloud.common.cloudkit.client import CloudKitRateLimited
from pyicloud.services.notes import exceptions as nx
from pyicloud.services.photos import exceptions as px
from pyicloud.services.reminders import exceptions as rx

from icloud_mcp_sidecar.errors import SidecarError, map_exception


def test_429_is_apple_unavailable_with_retry_after_header() -> None:
    exc = pe.PyiCloudAPIResponseException("Too Many Requests", 429)
    exc.response = SimpleNamespace(status_code=429, headers={"Retry-After": "120"})
    err = map_exception(exc)
    assert (err.kind, err.retry_after, err.status) == ("apple_unavailable", 120, 429)


def test_429_without_header_waits_a_minute() -> None:
    err = map_exception(pe.PyiCloudAPIResponseException("Too Many Requests", 429))
    assert (err.kind, err.retry_after) == ("apple_unavailable", 60)


def test_429_with_junk_or_huge_header_falls_back() -> None:
    for junk in ("soon", "999999", "-4"):
        exc = pe.PyiCloudAPIResponseException("x", 429)
        exc.response = SimpleNamespace(status_code=429, headers={"Retry-After": junk})
        assert map_exception(exc).retry_after == 60


def test_existing_kinds_are_unchanged() -> None:
    assert map_exception(pe.PyiCloudAPIResponseException("x", 503)).kind == "apple_unavailable"
    assert map_exception(pe.PyiCloudAPIResponseException("x", 421)).kind == "needs_login"
    assert map_exception(pe.PyiCloudAPIResponseException("x", 404)).kind == "not_found"
    assert map_exception(pe.PyiCloudAPIResponseException("x", 500)).retry_after == 300
    assert map_exception(pe.PyiCloudFailedLoginException("x")).kind == "bad_password"
    assert map_exception(RuntimeError("boom")).kind == "internal"
    assert map_exception(SidecarError("conflict", "c")).kind == "conflict"


def test_service_layer_errors() -> None:
    limited = map_exception(nx.NotesRateLimited("slow down", retry_after=30))
    assert (limited.kind, limited.retry_after) == ("apple_unavailable", 30)
    assert map_exception(CloudKitRateLimited("slow", retry_after=None)).retry_after == 60
    assert map_exception(px.PhotosRateLimited("slow")).kind == "apple_unavailable"
    assert map_exception(nx.NotesAuthError("401")).kind == "needs_login"
    assert map_exception(rx.RemindersAuthError("401")).kind == "needs_login"
    assert map_exception(px.PhotosAuthError("401")).kind == "needs_login"
    assert map_exception(rx.RemindersZoneNotFoundError("zone")).kind == "service_not_activated"
    assert map_exception(nx.NoteNotFound("gone")).kind == "not_found"
    assert map_exception(nx.NoteRevisionConflict("rev")).kind == "conflict"
    for exc in (nx.NotesError("x"), nx.NotesWriteUncertain("x"), rx.RemindersApiError("x"), px.PhotosApiError("x")):
        err = map_exception(exc)
        assert err.kind == "internal" and "x" not in err.message
