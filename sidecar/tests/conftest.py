"""Shared fixtures: the fake Apple, in-process cores driven through the real RPC layer, and a subprocess runner."""

from __future__ import annotations

import io
import json
import os
import select
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pyicloud.base
import pytest

from icloud_mcp_sidecar.core import Core
from icloud_mcp_sidecar.logs import SCRUBBER, configure_logging
from icloud_mcp_sidecar.rpc import RpcServer

from tests.fake_apple import auth as fake_auth
from tests.fake_apple import router, services

SIDECAR_DIR = Path(__file__).resolve().parent.parent
APPLE_ID = "Fake.User@icloud.com"
PASSWORD = "correct horse battery"
CODE = "123456"


class RpcError(Exception):
    def __init__(self, error: dict[str, Any]) -> None:
        super().__init__(error.get("message"))
        self.code = error["code"]
        self.data = error.get("data") or {}
        self.kind = self.data.get("kind")


class Client:
    """Drives a Core through RpcServer.handle_line, like the Node side would, and records every message in order."""

    def __init__(self, core: Core) -> None:
        self.core = core
        self.out = io.BytesIO()
        self.server = RpcServer(core, self.out)
        self.messages: list[dict[str, Any]] = []
        self._next_id = 0

    def raw(self, line: bytes) -> list[dict[str, Any]]:
        before = self.out.tell()
        self.server.handle_line(line)
        self.out.seek(before)
        new = [json.loads(x) for x in self.out.read().splitlines() if x]
        self.messages.extend(new)
        return new

    def request(self, method: str, **params: Any) -> list[dict[str, Any]]:
        self._next_id += 1
        return self.raw(json.dumps({"jsonrpc": "2.0", "id": self._next_id, "method": method, "params": params}).encode() + b"\n")

    def call(self, method: str, **params: Any) -> Any:
        messages = self.request(method, **params)
        response = messages[-1]
        assert "id" in response, messages
        if "error" in response:
            raise RpcError(response["error"])
        return response["result"]

    def notifications(self, name: str = "session.changed") -> list[dict[str, Any]]:
        return [m for m in self.messages if m.get("method") == name]

    def init(self, session: dict[str, Any] | None = None, password: str | None = PASSWORD, **extra: Any) -> Any:
        params: dict[str, Any] = {"apple_id": APPLE_ID, **extra}
        if password is not None:
            params["password"] = password
        if session is not None:
            params["session"] = session
        return self.call("init", **params)

    def last_snapshot(self) -> dict[str, Any]:
        notes = self.notifications()
        return {"files": notes[-1]["params"]["files"]} if notes else {"files": {}}


@pytest.fixture(autouse=True)
def _quiet_logging():
    configure_logging()
    yield
    SCRUBBER._secrets.clear()  # noqa: SLF001


@pytest.fixture
def apple(monkeypatch):
    fake = router.FakeApple()
    fake_auth.register(fake)
    services.register_all(fake)
    fake.state.update({"account": "fake.user@icloud.com", "password": PASSWORD, "code": CODE})
    monkeypatch.setattr(pyicloud.base, "PCS_SLEEP_TIME", 0)
    fake.install()
    yield fake
    fake.uninstall()


@pytest.fixture
def make_client(tmp_path, monkeypatch):
    """Factory of in-process "sidecar processes" (each one has its own private folder). Extra service methods can be given."""
    made: list[Core] = []

    def factory(*, methods: dict[str, Any] | None = None, extra: dict[str, Any] | None = None, clock=None) -> Client:
        folder = tmp_path / f"proc{len(made)}"
        folder.mkdir(mode=0o700)
        kwargs: dict[str, Any] = {"methods": methods if methods is not None else {}, "extra_methods": extra}
        if clock is not None:
            kwargs["clock"] = clock
        core = Core(str(folder), **kwargs)
        made.append(core)
        return Client(core)

    yield factory
    for core in made:
        core.close()


@pytest.fixture
def client(apple, make_client) -> Client:
    return make_client()


def login_fully(c: Client, apple_state: dict[str, Any] | None = None) -> dict[str, Any]:
    """init -> login -> request_code -> verify_code. Returns the verify result."""
    c.init()
    assert c.call("auth.login")["state"] == "needs_2fa"
    c.call("auth.request_code")
    return c.call("auth.verify_code", code=CODE)


# ---- real processes --------------------------------------------------------------------------------------------------
class Proc:
    """The real entry point (tests.fake_apple.launcher -> core.main) in a subprocess."""

    def __init__(self, tmp_root: Path, scenario: dict[str, Any] | None = None, env: dict[str, str] | None = None) -> None:
        full_env = {**os.environ, "ICLOUD_MCP_SIDECAR_TMPROOT": str(tmp_root), "PYTHONUNBUFFERED": "1"}
        full_env["FAKE_APPLE_SCENARIO"] = json.dumps(scenario or {})
        full_env.update(env or {})
        self.popen = subprocess.Popen(
            [sys.executable, "-m", "tests.fake_apple.launcher"], cwd=SIDECAR_DIR, env=full_env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        self._buffer = b""
        self._next_id = 0

    def send(self, method: str, **params: Any) -> int:
        self._next_id += 1
        line = json.dumps({"jsonrpc": "2.0", "id": self._next_id, "method": method, "params": params}) + "\n"
        assert self.popen.stdin is not None
        self.popen.stdin.write(line.encode())
        self.popen.stdin.flush()
        return self._next_id

    def read_message(self, timeout: float = 30.0) -> dict[str, Any]:
        assert self.popen.stdout is not None
        deadline = time.monotonic() + timeout
        fd = self.popen.stdout.fileno()
        while b"\n" not in self._buffer:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
                raise TimeoutError("no message from the sidecar")
            chunk = os.read(fd, 65536)
            if not chunk:
                raise EOFError("sidecar closed stdout")
            self._buffer += chunk
        line, _, self._buffer = self._buffer.partition(b"\n")
        return json.loads(line)

    def call(self, method: str, **params: Any) -> Any:
        """Sends a request and returns its result; notifications received before the response go to ``self.notes``."""
        request_id = self.send(method, **params)
        while True:
            message = self.read_message()
            if message.get("id") == request_id:
                if "error" in message:
                    raise RpcError(message["error"])
                return message["result"]
            self.notes.append(message)

    notes: list[dict[str, Any]]

    def close(self) -> tuple[int, bytes]:
        """Closes stdin (EOF) and returns (exit code, stderr)."""
        assert self.popen.stdin is not None and self.popen.stderr is not None
        try:
            self.popen.stdin.close()
        except BrokenPipeError:
            pass
        code = self.popen.wait(timeout=30)
        stderr = self.popen.stderr.read()
        self.popen.stdout.close()  # type: ignore[union-attr]
        self.popen.stderr.close()
        return code, stderr


@pytest.fixture
def spawn(tmp_path):
    procs: list[Proc] = []
    root = tmp_path / "shm"
    root.mkdir()

    def factory(scenario: dict[str, Any] | None = None, **kw: Any) -> Proc:
        scenario = {"account": "fake.user@icloud.com", "password": PASSWORD, "code": CODE, **(scenario or {})}
        proc = Proc(root, scenario, **kw)
        proc.notes = []
        procs.append(proc)
        return proc

    factory.root = root  # type: ignore[attr-defined]
    yield factory
    for proc in procs:
        if proc.popen.poll() is None:
            proc.popen.kill()
            proc.popen.wait()
        for stream in (proc.popen.stdin, proc.popen.stdout, proc.popen.stderr):
            try:
                if stream:
                    stream.close()
            except OSError:
                pass
