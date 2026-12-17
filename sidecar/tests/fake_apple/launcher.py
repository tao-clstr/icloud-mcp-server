"""Runs the real sidecar entry point (``icloud_mcp_sidecar.core.main``) with the fake Apple installed.

    cd sidecar && python -m tests.fake_apple.launcher

Environment:
  FAKE_APPLE_SCENARIO    JSON object merged into ``apple.state`` (see ``auth.py`` for the switches)
  FAKE_APPLE_STATE_FILE  optional path: the sign-in part of ``apple.state`` (``auth.defaults()`` keys) is loaded at start and saved after every
                         Apple call, so a second launch behaves like the same Apple seen by a new process

Test-only RPC methods (``fake.*``), served in addition to the real ones:
  fake.pcs         asks pyicloud for PCS access (ADP consent), as Drive or Notes would
  fake.needs_login a service method that always fails with needs_login (counts its calls)
  fake.calls       the list of Apple calls so far, the unhandled ones and the counters   (not guarded)
  fake.set_state   merges ``state`` into ``apple.state``                                  (not guarded)
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any

import pyicloud.base

from icloud_mcp_sidecar import core
from icloud_mcp_sidecar.errors import SidecarError

from . import auth, router, services


def _jsonable_state(state: dict[str, Any]) -> dict[str, Any]:
    """Only the sign-in tables and switches: the service fakes keep their own (not always JSON-able) state."""
    return {k: v for k, v in state.items() if k in auth.defaults() and not k.startswith("_")}


def build_apple() -> router.FakeApple:
    apple = router.FakeApple()
    auth.register(apple)
    services.register_all(apple)
    state_file = os.environ.get("FAKE_APPLE_STATE_FILE")
    if state_file and os.path.exists(state_file):
        with open(state_file, encoding="utf-8") as handle:
            apple.state.update(json.load(handle))
    scenario = os.environ.get("FAKE_APPLE_SCENARIO")
    if scenario:
        apple.state.update(json.loads(scenario))
    if state_file:
        original = apple.handle

        def handle_and_save(req: router.FakeRequest):  # type: ignore[no-untyped-def]
            response = original(req)
            with open(state_file, "w", encoding="utf-8") as out:
                json.dump(_jsonable_state(apple.state), out)
            return response

        apple.handle = handle_and_save  # type: ignore[method-assign]
    return apple


def debug_methods(apple: router.FakeApple) -> tuple[dict[str, Any], frozenset[str]]:
    counters = {"needs_login_calls": 0}

    def pcs(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
        ctx.api._request_pcs_for_service("iCloudDriveService")  # noqa: SLF001
        return {"ok": True}

    def needs_login(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
        counters["needs_login_calls"] += 1
        raise SidecarError("needs_login", "The iCloud session expired. Sign in again on the /auth page.")

    def calls(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
        return {"calls": [f"{m} {u}" for m, u in apple.calls], "unhandled": [f"{m} {u}" for m, u in apple.unhandled], **counters}

    def set_state(ctx: Any, params: dict[str, Any]) -> dict[str, Any]:
        apple.state.update(params.get("state") or {})
        return {"ok": True}

    methods = {"fake.pcs": pcs, "fake.needs_login": needs_login, "fake.calls": calls, "fake.set_state": set_state}
    return methods, frozenset({"fake.calls", "fake.set_state"})


def main() -> int:
    apple = build_apple()
    apple.install()
    pyicloud.base.PCS_SLEEP_TIME = 0  # the fake never makes anyone wait
    methods, unguarded = debug_methods(apple)
    return core.main(extra_methods=methods, unguarded=unguarded)


if __name__ == "__main__":
    sys.exit(main())
