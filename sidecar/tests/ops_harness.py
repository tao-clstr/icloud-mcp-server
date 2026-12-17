"""Test harness for the service operations (photos, drive, downloads): a real PyiCloudService brought to an authenticated state
without SRP, the in-process fake Apple installed under it, and a minimal ops context. Nothing reaches the network.

    h = Harness(tmp_path)
    result = h.call("photos.search", limit=5)       # runs ops.photos.METHODS["photos.search"](ctx, params)
    h.apple.state["photos"].fail_status = 503       # knobs of the fakes
    h.close()

PCS (the consent step before Photos / Drive / Notes / Reminders) is answered here, per ``apple.state["pcs"]["mode"]``:
``ok`` (default), ``adp_never`` (consent never granted, the PCS retries run out), ``adp_then_ok`` (granted after two polls).
"""

from __future__ import annotations

import os
from types import SimpleNamespace
from typing import Any

from pyicloud import PyiCloudService

from icloud_mcp_sidecar.errors import SidecarError, map_exception
from icloud_mcp_sidecar.ops import downloads as downloads_ops
from icloud_mcp_sidecar.ops import drive as drive_ops
from icloud_mcp_sidecar.ops import photos as photos_ops
from tests.fake_apple.router import FakeApple
from tests.fake_apple.services import drive as drive_fake
from tests.fake_apple.services import photos as photos_fake

SETUP = "/setup/ws/1"


def register_pcs(apple: FakeApple) -> None:
    apple.state.setdefault("pcs", {"mode": "ok", "polls": 0})

    def state() -> dict[str, Any]:
        return apple.state["pcs"]

    @apple.route("POST", "setup.icloud.com", SETUP + r"/requestWebAccessState")
    def web_access(req: Any) -> tuple[int, Any]:
        mode = state()["mode"]
        if mode == "ok":
            return 200, {"isICDRSDisabled": False, "isDeviceConsentedForPCS": True}
        return 200, {"isICDRSDisabled": True, "isDeviceConsentedForPCS": mode == "adp_then_ok" and state()["polls"] >= 2}

    @apple.route("POST", "setup.icloud.com", SETUP + r"/enableDeviceConsentForPCS")
    def enable(req: Any) -> tuple[int, Any]:
        return 200, {"isDeviceConsentNotificationSent": True}

    @apple.route("POST", "setup.icloud.com", SETUP + r"/requestPCS")
    def request_pcs(req: Any) -> tuple[int, Any]:
        st = state()
        st["polls"] += 1
        if st["mode"] in ("ok",) or (st["mode"] == "adp_then_ok" and st["polls"] >= 3):
            return 200, {"status": "success", "message": "PCS granted"}
        return 200, {"status": "failure", "message": "Requested the device to upload cookies."}


def authenticated_api(cookie_directory: str) -> PyiCloudService:
    api = PyiCloudService("tester@example.com", "not-a-real-password", cookie_directory=cookie_directory, authenticate=False)
    webservices = {**photos_fake.WEBSERVICES, **drive_fake.WEBSERVICES}
    api.data = {
        "dsInfo": {"dsid": "1234567890", "hsaVersion": 2},
        "hsaTrustedBrowser": True,
        "hsaChallengeRequired": False,
        "webservices": webservices,
    }
    api._update_state()  # noqa: SLF001 - what a real login does after accountLogin
    api.session.data["session_token"] = "FAKE-SESSION-TOKEN"
    api.session.cookies.set("X-APPLE-WEBAUTH-TOKEN", "FAKE-WEBAUTH", domain=".icloud.com", path="/")
    api.session.cookies.set("X-APPLE-WEBAUTH-VALIDATE", "v=1:t=FAKE-UPLOAD-TOKEN:s=x", domain=".icloud.com", path="/")
    return api


class Harness:
    def __init__(self, tmp_path: Any, *, hydration_timeout: float = 2.0) -> None:
        self.apple = FakeApple()
        register_pcs(self.apple)
        photos_fake.register(self.apple)
        drive_fake.register(self.apple)
        self.apple.install()
        cookies = os.path.join(str(tmp_path), "cookies")
        self.tmpdir = os.path.join(str(tmp_path), "sidecar-tmp")
        os.makedirs(self.tmpdir, mode=0o700)
        self.api = authenticated_api(cookies)
        self.api._upload_hydration_timeout = hydration_timeout  # noqa: SLF001 - keeps the "not indexed yet" test fast
        self.api._upload_hydration_interval = 0.05  # noqa: SLF001
        self.downloads = downloads_ops.Downloads(self.tmpdir, sweep_interval=None)
        self.ctx = SimpleNamespace(api=self.api, tmpdir=self.tmpdir, downloads=self.downloads)
        self.methods = {**photos_ops.METHODS, **drive_ops.METHODS, **downloads_ops.METHODS}

    @property
    def photos(self) -> photos_fake.PhotosFake:
        return self.apple.state["photos"]

    @property
    def drive(self) -> drive_fake.DriveFake:
        return self.apple.state["drive"]

    def call(self, method: str, **params: Any) -> Any:
        return self.methods[method](self.ctx, params)

    def error(self, method: str, **params: Any) -> SidecarError:
        """The SidecarError a call ends in, after the core's ``map_exception`` (what the Node side would see)."""
        try:
            self.call(method, **params)
        except BaseException as exc:  # noqa: BLE001
            return map_exception(exc)
        raise AssertionError(f"{method} did not fail")

    def tmp_files(self) -> list[str]:
        """Every file left in the sidecar's private folder (a leak check)."""
        found = []
        for root, _dirs, files in os.walk(self.tmpdir):
            found += [os.path.join(root, f) for f in files]
        return found

    def close(self) -> None:
        self.downloads.close_all()
        self.apple.uninstall()
