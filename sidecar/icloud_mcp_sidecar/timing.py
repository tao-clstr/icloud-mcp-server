"""Timing of the calls the sidecar makes to Apple, for the logs.

One line per CloudKit call (``/database/1/<container>/<env>/<scope>/<endpoint>``): the short container name, the scope, the endpoint and
the duration. Never a query string, a body, a record name or any content. Other hosts (login, downloads) are not logged.
"""

from __future__ import annotations

import time
from typing import Any
from urllib.parse import urlsplit

from .logs import log

_PREFIX = "/database/1/"


def describe(url: str) -> str | None:
    """``reminders private/changes/zone`` for a CloudKit URL, else None."""
    path = urlsplit(url).path
    if not path.startswith(_PREFIX):
        return None
    parts = path[len(_PREFIX):].split("/")
    if len(parts) < 4:
        return None
    container = parts[0].removeprefix("com.apple.")
    return f"{container} {'/'.join(parts[2:])}"


def install(session: Any) -> None:
    """Wraps ``session.request`` (what ``session.post`` goes through) so each CloudKit call logs its duration."""
    original = session.request

    def timed(method: Any, url: Any, *args: Any, **kwargs: Any) -> Any:
        label = describe(url) if isinstance(url, str) else None
        started = time.perf_counter()
        try:
            return original(method, url, *args, **kwargs)
        finally:
            if label is not None:
                log.info("apple call=%s ms=%d", label, round((time.perf_counter() - started) * 1000))

    session.request = timed
