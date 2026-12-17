"""Registry of prepared downloads (photos.download, drive.download) and the RPC methods download.read / download.close.

A download is a file inside the sidecar's private temporary folder. The registry hands out an unguessable handle
(16 random bytes, urlsafe), serves the file in chunks of at most 1 MiB, and deletes it on ``download.close``, on
``close_all()`` (called by the core at exit) and 15 minutes after the last activity on it. Nothing here touches the
network and nothing here logs a file name or a byte of content.
"""

from __future__ import annotations

import base64
import mimetypes
import os
import re
import secrets
import threading
import time
import unicodedata
from dataclasses import dataclass
from typing import Any, Callable

from ..errors import SidecarError

MAX_READ_BYTES = 1024 * 1024
MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024
IDLE_TTL_SECONDS = 15 * 60
SWEEP_INTERVAL_SECONDS = 30.0


def guess_mime(filename: str, default: str = "application/octet-stream") -> str:
    return mimetypes.guess_type(filename)[0] or default


_UNSAFE_NAME_CHARS = re.compile(r'[\x00-\x1f\x7f/\\:*?"<>|]')


def safe_filename(name: str, default: str = "file", max_length: int = 120) -> str:
    """A plain base name that is safe to create on disk and to hand to Apple: no folders, no control characters, no
    characters Windows and macOS reject, no leading dot or trailing space, bounded length."""
    name = unicodedata.normalize("NFC", str(name)).replace("\\", "/")
    name = os.path.basename(name)
    name = _UNSAFE_NAME_CHARS.sub("_", name).strip(" .")
    if len(name) > max_length:
        stem, ext = os.path.splitext(name)
        ext = ext[:16]
        name = stem[: max_length - len(ext)] + ext
    return name or default


@dataclass
class _Entry:
    path: str
    filename: str
    size: int
    mime_type: str
    last_used: float


class Downloads:
    """Files prepared for the Node side, addressed by handle."""

    def __init__(
        self,
        tmpdir: str,
        *,
        ttl_seconds: float = IDLE_TTL_SECONDS,
        clock: Callable[[], float] = time.monotonic,
        sweep_interval: float | None = SWEEP_INTERVAL_SECONDS,
    ) -> None:
        self.tmpdir = os.path.realpath(tmpdir)
        self.ttl_seconds = ttl_seconds
        self._clock = clock
        self._entries: dict[str, _Entry] = {}
        self._lock = threading.RLock()
        self._stop = threading.Event()
        self._sweeper: threading.Thread | None = None
        self._sweep_interval = sweep_interval

    # ------------------------------------------------------------------ creation
    def new_path(self, filename: str) -> str:
        """A fresh path inside a private (0700) sub-folder of the temp folder; the caller writes the file there, then
        calls ``register``. ``filename`` must already be a plain base name."""
        base = os.path.basename(filename) or "download"
        directory = os.path.join(self.tmpdir, "dl-" + secrets.token_hex(8))
        os.makedirs(directory, mode=0o700)
        return os.path.join(directory, base)

    def store_chunks(self, chunks: Any, filename: str, mime_type: str, *, max_bytes: int | None = None) -> dict[str, Any]:
        """Writes an iterable of byte chunks to a new private file and registers it. Over ``max_bytes`` the partial file
        is deleted and ``too_large`` is raised; on any other failure too, nothing stays on disk."""
        max_bytes = MAX_DOWNLOAD_BYTES if max_bytes is None else max_bytes
        path = self.new_path(filename)
        total = 0
        try:
            with open(path, "wb") as fh:
                for chunk in chunks:
                    total += len(chunk)
                    if total > max_bytes:
                        raise SidecarError("too_large", f"The file is larger than the {max_bytes // (1024 * 1024)} MiB download cap.")
                    fh.write(chunk)
            return self.register(path, filename, mime_type)
        except BaseException:
            self._discard(path)
            raise

    def _discard(self, path: str) -> None:
        try:
            os.unlink(path)
        except OSError:
            pass
        parent = os.path.dirname(path)
        if parent != self.tmpdir and os.path.basename(parent).startswith("dl-"):
            try:
                os.rmdir(parent)
            except OSError:
                pass

    def register(self, path: str, filename: str, mime_type: str) -> dict[str, Any]:
        """Takes ownership of ``path`` (which must be inside the temp folder) and returns a DownloadHandle."""
        real = os.path.realpath(path)
        if os.path.commonpath([real, self.tmpdir]) != self.tmpdir or real == self.tmpdir:
            raise SidecarError("internal", "Download file is outside the private folder.")
        size = os.path.getsize(real)
        handle = secrets.token_urlsafe(16)
        with self._lock:
            self._sweep_locked()
            self._entries[handle] = _Entry(real, filename, size, mime_type, self._clock())
            self._start_sweeper()
        return {"handle": handle, "filename": filename, "size": size, "mime_type": mime_type}

    # ------------------------------------------------------------------ RPC
    def read(self, handle: Any, offset: Any, length: Any) -> dict[str, Any]:
        if not isinstance(handle, str) or not handle:
            raise SidecarError("invalid_params", "handle must be a string.")
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
            raise SidecarError("invalid_params", "offset must be a non-negative integer.")
        if isinstance(length, bool) or not isinstance(length, int) or not 1 <= length <= MAX_READ_BYTES:
            raise SidecarError("invalid_params", f"length must be between 1 and {MAX_READ_BYTES}.")
        with self._lock:
            self._sweep_locked()
            entry = self._entries.get(handle)
            if entry is None:
                raise SidecarError("not_found", "Unknown or expired download handle.")
            entry.last_used = self._clock()
            try:
                with open(entry.path, "rb") as fh:
                    fh.seek(offset)
                    data = fh.read(length)
            except FileNotFoundError:
                self._entries.pop(handle, None)
                raise SidecarError("not_found", "The download file is gone.") from None
        eof = offset + len(data) >= entry.size
        return {"data_base64": base64.b64encode(data).decode("ascii"), "eof": eof}

    def close(self, handle: Any) -> dict[str, Any]:
        if not isinstance(handle, str) or not handle:
            raise SidecarError("invalid_params", "handle must be a string.")
        with self._lock:
            entry = self._entries.pop(handle, None)
        if entry is not None:
            self._delete(entry)
        return {"ok": True}  # closing twice is not an error

    def close_all(self) -> None:
        """Deletes every file and stops the sweeper. Called by the core on exit."""
        self._stop.set()
        with self._lock:
            entries = list(self._entries.values())
            self._entries.clear()
        for entry in entries:
            self._delete(entry)

    def expire(self) -> int:
        """Deletes the downloads idle for longer than the TTL. Returns how many were removed."""
        with self._lock:
            return self._sweep_locked()

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)

    # ------------------------------------------------------------------ internals
    def _sweep_locked(self) -> int:
        now = self._clock()
        stale = [h for h, e in self._entries.items() if now - e.last_used >= self.ttl_seconds]
        for handle in stale:
            self._delete(self._entries.pop(handle))
        return len(stale)

    def _start_sweeper(self) -> None:
        if self._sweep_interval is None or (self._sweeper is not None and self._sweeper.is_alive()):
            return
        self._stop.clear()
        self._sweeper = threading.Thread(target=self._sweep_loop, name="downloads-sweeper", daemon=True)
        self._sweeper.start()

    def _sweep_loop(self) -> None:
        assert self._sweep_interval is not None
        while not self._stop.wait(self._sweep_interval):
            self.expire()

    def _delete(self, entry: _Entry) -> None:
        self._discard(entry.path)


def _read(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    return ctx.downloads.read(params.get("handle"), params.get("offset"), params.get("length"))


def _close(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
    return ctx.downloads.close(params.get("handle"))


METHODS = {
    "download.read": _read,
    "download.close": _close,
}
