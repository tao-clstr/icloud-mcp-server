"""Fake iCloud web services (Photos, Notes, Reminders, iCloud Drive). Each module exposes ``register(apple)`` and
``WEBSERVICES``: the ``{name: {"url": ..., "status": "active"}}`` entries the fake ``accountLogin``/``validate`` answers
must list so that pyicloud finds the service URLs."""

from __future__ import annotations

import importlib
from typing import Any

MODULES = ("photos", "notes", "reminders", "drive")


def _load(name: str) -> Any | None:
    try:
        return importlib.import_module(f"{__name__}.{name}")
    except ModuleNotFoundError as exc:  # a service fake not written yet
        if exc.name and exc.name.endswith(name):
            return None
        raise


def register_all(apple: Any) -> None:
    for name in MODULES:
        mod = _load(name)
        if mod is not None:
            mod.register(apple)


def webservices() -> dict[str, Any]:
    merged: dict[str, Any] = {}
    for name in MODULES:
        mod = _load(name)
        if mod is not None:
            merged.update(getattr(mod, "WEBSERVICES", {}))
    return merged
