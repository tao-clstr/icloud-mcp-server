"""The pyicloud cookie directory as a ``SessionSnapshot``: base names to base64 contents."""

from __future__ import annotations

import base64
import binascii
import os
from typing import Any

from .errors import SidecarError

MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_FILES = 16


def valid_name(name: Any) -> bool:
    return (
        isinstance(name, str)
        and name != ""
        and "/" not in name
        and "\\" not in name
        and ".." not in name
        and "\0" not in name
        and not name.startswith(".")
        and name == os.path.basename(name)
    )


class SessionFiles:
    def __init__(self, directory: str) -> None:
        self.directory = directory

    def clear(self) -> None:
        for entry in os.scandir(self.directory):
            if entry.is_file(follow_symlinks=False):
                os.unlink(entry.path)

    def write(self, files: Any) -> None:
        """Replaces the content of the folder. Validates everything before touching the disk."""
        if files is None:
            files = {}
        if not isinstance(files, dict) or len(files) > MAX_FILES:
            raise SidecarError("invalid_params", "session.files must be an object with a few files.")
        decoded: dict[str, bytes] = {}
        for name, value in files.items():
            if not valid_name(name):
                raise SidecarError("invalid_params", "Session file names must be plain base names.")
            try:
                data = base64.b64decode(value, validate=True) if isinstance(value, str) else None
            except (binascii.Error, ValueError):
                data = None
            if data is None or len(data) > MAX_FILE_BYTES:
                raise SidecarError("invalid_params", "Session file contents must be base64 and small.")
            decoded[name] = data
        self.clear()
        for name, data in decoded.items():
            fd = os.open(os.path.join(self.directory, name), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)

    def read(self) -> dict[str, str]:
        out: dict[str, str] = {}
        for entry in sorted(os.scandir(self.directory), key=lambda e: e.name):
            if entry.name.startswith(".") or not entry.is_file(follow_symlinks=False):
                continue  # pyicloud stages writes in ".pyicloud-*.tmp"
            with open(entry.path, "rb") as handle:
                out[entry.name] = base64.b64encode(handle.read(MAX_FILE_BYTES)).decode("ascii")
        return out
