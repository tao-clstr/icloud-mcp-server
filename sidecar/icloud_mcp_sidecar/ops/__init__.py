"""Service operations of the sidecar (Photos, Notes, Reminders, iCloud Drive, downloads).

Contract between the RPC core (``rpc.py``, ``auth.py``, ``__main__.py``) and the operation modules:

- Each module ``ops/<name>.py`` exposes ``METHODS: dict[str, Handler]``, keyed by the RPC method name of
  ``src/vps/protocol.ts`` (``"photos.search"``, ...). A handler takes ``(ctx, params)`` and returns a JSON-serialisable
  dict with snake_case keys, exactly the ``result`` shape of the protocol.
- A handler validates its own params and raises ``SidecarError("invalid_params", ...)`` on bad input. It may let pyicloud
  exceptions propagate: the core maps them with ``errors.map_exception`` (and retries once after a silent session
  refresh when the kind is ``needs_login``). It never catches ``BaseException`` and never logs content.
- ``ctx.api`` is the authenticated ``PyiCloudService`` (the core raises ``needs_login`` / ``not_set_up`` before calling a
  handler when there is none). ``ctx.tmpdir`` is the sidecar's private 0700 folder. ``ctx.downloads`` is the registry of
  ``ops/downloads.py``.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Callable, Protocol

if TYPE_CHECKING:  # pragma: no cover
    from pyicloud import PyiCloudService

    from .downloads import Downloads


class OpsContext(Protocol):
    @property
    def api(self) -> "PyiCloudService": ...

    @property
    def tmpdir(self) -> str: ...

    @property
    def downloads(self) -> "Downloads": ...


Handler = Callable[[OpsContext, dict[str, Any]], dict[str, Any]]


def all_methods() -> dict[str, Handler]:
    """Every service method, by RPC name. Imported lazily by the core."""
    from . import downloads, drive, notes, photos, reminders  # noqa: PLC0415

    merged: dict[str, Handler] = {}
    for mod in (photos, notes, reminders, drive, downloads):
        for name, fn in mod.METHODS.items():
            if name in merged:
                raise RuntimeError(f"duplicate sidecar method {name}")
            merged[name] = fn
    return merged
