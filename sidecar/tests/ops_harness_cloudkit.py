"""Harness of the CloudKit ops tests (Notes, Reminders).

A real ``PyiCloudService`` is built with ``authenticate=False`` and put in an authenticated state by hand (web services map,
dsid): no SRP, no 2FA. A private ``FakeApple`` (Notes + Reminders fakes, plus the PCS endpoints) answers every HTTPS call
in process. ``World.call`` plays the part of the sidecar core for one request: it runs the handler of ``METHODS`` with a
minimal context and maps any exception with ``errors.map_exception``, then checks the result survives JSON.

Fixtures: ``world`` (PCS not required), ``world_pcs_never`` (Advanced Data Protection: the iPhone approval never comes),
``captured_logs`` (every log record at DEBUG, pyicloud's included, as one text: the shared conftest's ``configure_logging`` removes
pytest's own capture handler, so ``caplog`` stays empty). Test files import them: ``from tests.ops_harness_cloudkit import world, ...``.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pyicloud.base
import pytest
import requests
from pyicloud import PyiCloudService

from icloud_mcp_sidecar.errors import SidecarError, map_exception
from icloud_mcp_sidecar.ops import notes as notes_ops
from icloud_mcp_sidecar.ops import reminders as reminders_ops
from tests.fake_apple import router
from tests.fake_apple.services import notes as fake_notes
from tests.fake_apple.services import reminders as fake_reminders

DSID = "1234567890"
SETUP_HOST = "setup.icloud.com"
SETUP = r"/setup/ws/1"


@dataclass
class Ctx:
    """The part of the sidecar's OpsContext the CloudKit operations use."""

    api: Any
    tmpdir: str
    downloads: Any = None


def register_pcs(apple: router.FakeApple) -> None:
    """requestWebAccessState / enableDeviceConsentForPCS / requestPCS. ``state["pcs_mode"]``: "off" (no ADP) or "never"."""
    apple.state.setdefault("pcs_mode", "off")

    @apple.route("POST", SETUP_HOST, SETUP + r"/requestWebAccessState")
    def web_access_state(req: router.FakeRequest) -> tuple:
        if apple.state["pcs_mode"] == "off":
            return 200, {"isICDRSDisabled": False}
        return 200, {"isICDRSDisabled": True, "isDeviceConsentedForPCS": False}

    @apple.route("POST", SETUP_HOST, SETUP + r"/enableDeviceConsentForPCS")
    def enable_consent(req: router.FakeRequest) -> tuple:
        return 200, {"isDeviceConsentNotificationSent": True}

    @apple.route("POST", SETUP_HOST, SETUP + r"/requestPCS")
    def request_pcs(req: router.FakeRequest) -> tuple:
        if apple.state["pcs_mode"] == "off":
            return 200, {"status": "success", "message": "PCS cookies are ready."}
        return 200, {"status": "failure", "message": "Cookies not available yet on server."}


def install_one_shot_http(apple: router.FakeApple) -> Any:
    """Kept for the callers: ``apple.install()`` now mounts the plain ``HTTPAdapter(max_retries=0)`` that pyicloud's one-shot writes
    require, so there is nothing more to install. Returns a no-op undo."""
    return lambda: None


class World:
    def __init__(self, apple: router.FakeApple, api: PyiCloudService, tmpdir: Path, undo_http: Any = None) -> None:
        self.apple = apple
        self._undo_http = undo_http
        self.api = api
        self.ctx = Ctx(api=api, tmpdir=str(tmpdir))
        self.methods: dict[str, Any] = {**notes_ops.METHODS, **reminders_ops.METHODS}

    def call(self, method: str, **params: Any) -> dict[str, Any]:
        """One request, the way the core handles it (exceptions mapped to SidecarError; the result must be JSON)."""
        try:
            result = self.methods[method](self.ctx, params)
        except SidecarError:
            raise
        except Exception as exc:  # noqa: BLE001 - the core maps every exception
            raise map_exception(exc) from exc
        return json.loads(json.dumps(result))

    @property
    def notes(self) -> dict[str, Any]:
        return fake_notes.state_of(self.apple)

    @property
    def reminders(self) -> dict[str, Any]:
        return fake_reminders.state_of(self.apple)

    def close(self) -> None:
        self.api.session.close()
        if self._undo_http is not None:
            self._undo_http()
        self.apple.uninstall()


def build_world(tmp_path: Path, *, pcs_mode: str = "off") -> World:
    apple = router.FakeApple()
    fake_notes.register(apple)
    fake_reminders.register(apple)
    register_pcs(apple)
    apple.state["pcs_mode"] = pcs_mode
    apple.install()
    undo_http = install_one_shot_http(apple)
    cookies = tmp_path / "cookies"
    cookies.mkdir(mode=0o700, exist_ok=True)
    api = PyiCloudService("fake.user@icloud.com", "unused-password", cookie_directory=str(cookies), authenticate=False)
    webservices = {**fake_notes.WEBSERVICES, **fake_reminders.WEBSERVICES}
    api.data = {"dsInfo": {"dsid": DSID, "hsaVersion": 2}, "hsaTrustedBrowser": True, "hsaChallengeRequired": False, "webservices": webservices}
    api.webservices = webservices
    api.params["dsid"] = DSID
    return World(apple, api, tmp_path, undo_http)


@pytest.fixture
def world(tmp_path, monkeypatch):
    monkeypatch.setattr(pyicloud.base, "PCS_SLEEP_TIME", 0)
    w = build_world(tmp_path)
    yield w
    w.close()


@pytest.fixture
def world_pcs_never(tmp_path, monkeypatch):
    monkeypatch.setattr(pyicloud.base, "PCS_SLEEP_TIME", 0)
    w = build_world(tmp_path, pcs_mode="never")
    yield w
    w.close()


class _Collector(logging.Handler):
    def __init__(self) -> None:
        super().__init__(logging.DEBUG)
        self.lines: list[str] = []
        self._formatter = logging.Formatter("%(name)s %(levelname)s %(message)s")

    def emit(self, record: logging.LogRecord) -> None:
        self.lines.append(self._formatter.format(record))

    @property
    def text(self) -> str:
        return "\n".join(self.lines)


@pytest.fixture
def captured_logs():
    collector = _Collector()
    root = logging.getLogger()
    watched = [root, logging.getLogger("pyicloud"), logging.getLogger("urllib3")]
    levels = [lg.level for lg in watched]
    root.addHandler(collector)
    for lg in watched:
        lg.setLevel(logging.DEBUG)
    yield collector
    for lg, level in zip(watched, levels):
        lg.setLevel(level)
    root.removeHandler(collector)
