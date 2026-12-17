"""Logging for the sidecar: stderr only, scrubbed.

The sidecar never logs request params, passwords, codes, cookies, tokens or content. On top of that every record goes
through ``Scrubber``, which blanks the secrets the core registered (password, 2FA code, session and trust tokens, cookie
values) and a few ``key=value`` shapes, and drops tracebacks (an exception message can quote a response body).
"""

from __future__ import annotations

import logging
import re
import sys
from typing import Iterable

_PATTERNS = (
    re.compile(r"(?i)\b(password|passwd|pwd|secret|token|cookie|authorization|session[_-]?id)\b(\s*[=:]\s*)[^\s,;&'\"]+"),
    re.compile(r"(?i)\bX-APPLE-[A-Z0-9-]+=[^\s;,]+"),
    re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+"),
)
MIN_SECRET_LENGTH = 3


class Scrubber(logging.Filter):
    def __init__(self) -> None:
        super().__init__()
        self._secrets: set[str] = set()

    def add(self, *values: object) -> None:
        for value in values:
            if isinstance(value, str) and len(value) >= MIN_SECRET_LENGTH:
                self._secrets.add(value)

    def add_many(self, values: Iterable[object]) -> None:
        self.add(*values)

    def scrub(self, text: str) -> str:
        for secret in sorted(self._secrets, key=len, reverse=True):
            text = text.replace(secret, "***")
        text = _PATTERNS[0].sub(lambda m: f"{m.group(1)}{m.group(2)}***", text)
        for pattern in _PATTERNS[1:]:
            text = pattern.sub("***", text)
        return text

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:  # noqa: BLE001 - a bad format string must not break logging
            message = str(record.msg)
        record.msg = self.scrub(message)
        record.args = ()
        record.exc_info = None
        record.exc_text = None
        record.stack_info = None
        return True


SCRUBBER = Scrubber()
log = logging.getLogger("icloud_mcp_sidecar")


def configure_logging(stream=None) -> None:
    handler = logging.StreamHandler(stream or sys.stderr)
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    handler.addFilter(SCRUBBER)
    root = logging.getLogger()
    for old in list(root.handlers):
        root.removeHandler(old)
    root.addHandler(handler)
    root.setLevel(logging.WARNING)
    log.setLevel(logging.INFO)
    for noisy in ("pyicloud", "urllib3", "requests", "fido2"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
