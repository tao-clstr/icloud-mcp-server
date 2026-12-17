"""Typed errors of the sidecar and the mapping from pyicloud exceptions.

Every failure that leaves the sidecar is a ``SidecarError`` with one of the kinds of ``src/vps/protocol.ts``
(``ErrorKind``). Messages are short, English, and safe to show to the user and to the model: they never contain a
password, a code, a cookie, a token, a URL with a query string, or note, mail or file content.
"""

from __future__ import annotations

from typing import Any

KINDS = frozenset({
    "not_initialized", "not_set_up", "needs_login", "needs_2fa", "bad_code", "bad_password", "locked",
    "adp_approval_required", "service_not_activated", "apple_unavailable", "endpoint_gone", "not_found",
    "conflict", "unsupported", "too_large", "invalid_params", "internal",
})


class SidecarError(Exception):
    """A failure with a kind the Node side switches on."""

    def __init__(self, kind: str, message: str, *, retry_after: int | None = None, status: int | None = None) -> None:
        if kind not in KINDS:
            kind = "internal"
        super().__init__(message)
        self.kind = kind
        self.message = message
        self.retry_after = retry_after
        self.status = status

    def to_data(self) -> dict[str, Any]:
        data: dict[str, Any] = {"kind": self.kind}
        if self.retry_after is not None:
            data["retryAfter"] = self.retry_after
        if self.status is not None:
            data["status"] = self.status
        return data


ADP_MESSAGE = (
    "Advanced Data Protection is on for this Apple ID. On the iPhone: Settings > [your name] > iCloud > turn on "
    "'Access iCloud Data on the Web', then approve the request that appears on the iPhone, and try again."
)


def _status_of(exc: BaseException) -> int | None:
    response = getattr(exc, "response", None)
    status = getattr(response, "status_code", None)
    if isinstance(status, int):
        return status
    code = getattr(exc, "code", None)
    return code if isinstance(code, int) else None


def _retry_after(exc: BaseException, default: int = 60) -> int:
    """Seconds to wait from a Retry-After header or a ``retry_after`` attribute; ``default`` when Apple gave none (or junk)."""
    candidates: list[Any] = [getattr(exc, "retry_after", None)]
    headers = getattr(getattr(exc, "response", None), "headers", None)
    if headers is not None:
        try:
            candidates.append(headers.get("Retry-After"))
        except Exception:  # noqa: BLE001 - informational
            pass
    for value in candidates:
        try:
            seconds = int(float(value))
        except (TypeError, ValueError):
            continue
        if 0 < seconds <= 3600:
            return seconds
    return default


def _map_service_exception(exc: BaseException, status: int | None) -> SidecarError | None:
    """pyicloud's service-layer errors (Notes, Reminders, Photos, CloudKit). The ops translate their own before this is reached;
    this is the safety net for anything that slips through, using only kinds that already exist."""
    from pyicloud.common.cloudkit.client import CloudKitAuthError, CloudKitRateLimited, CloudKitZoneNotFoundError  # noqa: PLC0415
    from pyicloud.services.notes import exceptions as notes_x  # noqa: PLC0415
    from pyicloud.services.photos import exceptions as photos_x  # noqa: PLC0415
    from pyicloud.services.reminders import exceptions as reminders_x  # noqa: PLC0415

    if isinstance(exc, (notes_x.NotesRateLimited, photos_x.PhotosRateLimited, CloudKitRateLimited)):
        return SidecarError("apple_unavailable", "iCloud is rate limiting requests. Try again later.", retry_after=_retry_after(exc), status=429)
    if isinstance(exc, (notes_x.NotesAuthError, reminders_x.RemindersAuthError, photos_x.PhotosAuthError, CloudKitAuthError)):
        return SidecarError("needs_login", "The iCloud session expired. Sign in again on the /auth page.", status=status)
    if isinstance(exc, (notes_x.NotesZoneNotFoundError, reminders_x.RemindersZoneNotFoundError, photos_x.PhotosZoneNotFoundError, CloudKitZoneNotFoundError)):
        return SidecarError("service_not_activated", "This iCloud service is not turned on for the account (check iCloud settings on the iPhone).", status=status)
    if isinstance(exc, notes_x.NoteNotFound):
        return SidecarError("not_found", "Not found.", status=status)
    if isinstance(exc, notes_x.NoteRevisionConflict):
        return SidecarError("conflict", "The item changed since it was read. Read it again and retry.", status=status)
    if isinstance(exc, (notes_x.NotesError, notes_x.NotesWriteRejected, reminders_x.RemindersApiError, photos_x.PhotosApiError)):
        return SidecarError("internal", "iCloud request failed.", status=status)
    return None


def map_exception(exc: BaseException) -> SidecarError:
    """Turns any exception raised while talking to Apple into a SidecarError. Order matters: subclasses first."""
    if isinstance(exc, SidecarError):
        return exc
    # Imported lazily so this module stays importable without pyicloud (unit tests of the RPC layer).
    from pyicloud import exceptions as e  # noqa: PLC0415

    status = _status_of(exc)
    text = str(exc)
    if isinstance(exc, e.PyiCloudAccountLockedException):
        return SidecarError("locked", "Apple locked this Apple ID. Unlock it at https://iforgot.apple.com, then run setup again.", status=status)
    if isinstance(exc, e.PyiCloudAPIResponseException) and status == 429:
        return SidecarError("apple_unavailable", "Apple is rate limiting requests. Try again later.", retry_after=_retry_after(exc), status=429)
    if isinstance(exc, e.PyiCloudPCSTimeoutException) or "PCS access" in text:
        return SidecarError("adp_approval_required", ADP_MESSAGE, status=status)
    if isinstance(exc, e.PyiCloudFailedLoginException):
        return SidecarError(
            "bad_password",
            "Apple refused the Apple ID or password. Use the real Apple ID password (an app-specific password does not work here) "
            "and the @icloud.com or @me.com address if your Apple ID uses a custom domain.",
            status=status,
        )
    if isinstance(exc, (e.PyiCloud2FARequiredException, e.PyiCloud2SARequiredException)):
        return SidecarError("needs_2fa", "Apple asks for a two-factor code.", status=status)
    if isinstance(exc, e.PyiCloudAuthRequiredException):
        return SidecarError("needs_login", "The iCloud session expired. Sign in again on the /auth page.", status=status)
    if isinstance(exc, e.PyiCloudNoStoredPasswordAvailableException):
        return SidecarError("not_set_up", "No password is stored. Run setup --mode vps.", status=status)
    if isinstance(exc, e.PyiCloudEndpointGoneException):
        return SidecarError("endpoint_gone", "Apple withdrew an endpoint this version uses (HTTP 410). Update icloud-mcp-server.", status=410)
    if isinstance(exc, e.PyiCloudServiceNotActivatedException):
        return SidecarError("service_not_activated", "This iCloud service is not turned on for the account (check iCloud settings on the iPhone).", status=status)
    if isinstance(exc, (e.PyiCloudConnectionException, e.PyiCloudServiceUnavailable)):
        return SidecarError("apple_unavailable", "iCloud could not be reached. Try again in a few minutes.", retry_after=300, status=status)
    if isinstance(exc, e.PyiCloudAPIResponseException):
        if status is not None and 500 <= status < 600:
            return SidecarError("apple_unavailable", f"Apple answered {status}. Try again in a few minutes.", retry_after=300, status=status)
        if status in (401, 421, 450):
            return SidecarError("needs_login", "The iCloud session expired. Sign in again on the /auth page.", status=status)
        if status == 404:
            return SidecarError("not_found", "Not found.", status=status)
        if status in (409, 412):
            return SidecarError("conflict", "The item changed since it was read. Read it again and retry.", status=status)
        if status == 413:
            return SidecarError("too_large", "Apple refused the size of this item.", status=status)
        return SidecarError("internal", f"iCloud request failed ({status})." if status else "iCloud request failed.", status=status)
    if isinstance(exc, e.PyiCloudException):
        mapped = _map_service_exception(exc, status)
        if mapped is not None:
            return mapped
        return SidecarError("internal", "iCloud request failed.", status=status)
    if isinstance(exc, KeyError) and exc.args and exc.args[0] in ("salt", "b", "c", "iteration"):
        # Seen in the wild: Apple changed the signin/init answer (KeyError 'salt'). Treat as an outage, not a bad password.
        return SidecarError("apple_unavailable", "Apple answered the sign-in in an unexpected format. Try again later; update icloud-mcp-server if it persists.", retry_after=900)
    return SidecarError("internal", "Internal error in the iCloud sidecar.")
