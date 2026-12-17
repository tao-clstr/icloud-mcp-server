"""The sidecar core: private folder, ``init``, method dispatch, session snapshots, process entry point."""

from __future__ import annotations

import importlib
import os
import platform
import shutil
import signal
import sys
import tempfile
import time
from importlib import metadata
from typing import Any, Callable, Iterable

from . import PROTOCOL_VERSION
from .auth import AuthManager, ICloudService
from .errors import SidecarError, map_exception
from .logs import SCRUBBER, configure_logging, log
from .rpc import RpcServer
from .sessionfiles import SessionFiles
from . import timing

OPS_MODULES = ("photos", "notes", "reminders", "drive", "downloads")
AUTH_METHODS = ("auth.status", "auth.login", "auth.request_code", "auth.verify_code", "auth.logout")

Handler = Callable[[Any, dict[str, Any]], dict[str, Any]]


def make_private_dir() -> str:
    """0700 folder: /dev/shm (RAM, never written to disk) when usable, else the system temp dir.
    ``ICLOUD_MCP_SIDECAR_TMPROOT`` overrides the parent (tests)."""
    root = os.environ.get("ICLOUD_MCP_SIDECAR_TMPROOT")
    if not root and os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK | os.X_OK):
        root = "/dev/shm"
    path = tempfile.mkdtemp(prefix="icloud-mcp-sidecar-", dir=root or None)
    os.chmod(path, 0o700)
    return path


def load_ops_methods() -> dict[str, Handler]:
    """Service methods of every ``ops/<module>.py`` that exists and imports. A missing or broken module is skipped, so
    the core (auth, ping) starts anyway."""
    merged: dict[str, Handler] = {}
    package = __package__ or "icloud_mcp_sidecar"
    for name in OPS_MODULES:
        qualified = f"{package}.ops.{name}"
        try:
            module = importlib.import_module(qualified)
        except ModuleNotFoundError as exc:
            if exc.name == qualified:
                log.info("ops module %s is not present: its methods are not served", name)
            else:
                log.warning("ops module %s skipped: missing dependency %s", name, exc.name)
            continue
        except Exception as exc:  # noqa: BLE001
            log.warning("ops module %s skipped: %s", name, type(exc).__name__)
            continue
        for method, fn in getattr(module, "METHODS", {}).items():
            if method in merged:
                log.warning("duplicate method %s ignored", method)
                continue
            merged[method] = fn
    return merged


class Context:
    """What service handlers receive as ``ctx`` (see ``ops/__init__.py``)."""

    def __init__(self, core: "Core") -> None:
        self._core = core

    @property
    def api(self) -> ICloudService:
        return self._core.auth.api  # type: ignore[union-attr]

    @property
    def tmpdir(self) -> str:
        return self._core.tmpdir

    @property
    def downloads(self) -> Any:
        return self._core.downloads()


class Core:
    def __init__(
        self,
        tmpdir: str,
        *,
        methods: dict[str, Handler] | None = None,
        extra_methods: dict[str, Handler] | None = None,
        unguarded: Iterable[str] = (),
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.tmpdir = tmpdir
        self.cookie_dir = os.path.join(tmpdir, "cookies")
        self.download_dir = os.path.join(tmpdir, "downloads")
        for folder in (self.cookie_dir, self.download_dir):
            os.makedirs(folder, mode=0o700, exist_ok=True)
        self.files = SessionFiles(self.cookie_dir)
        self.auth: AuthManager | None = None
        self.methods: dict[str, Handler] = dict(load_ops_methods() if methods is None else methods)
        self.methods.update(extra_methods or {})
        self.unguarded = frozenset(unguarded)
        self._clock = clock
        self._known_files: dict[str, str] = {}
        self._downloads: Any = None
        self._ctx = Context(self)

    # -- dispatcher interface (rpc.py) ----------------------------------------------------------------------------
    def has_method(self, name: str) -> bool:
        return name in ("init", "ping") or name in AUTH_METHODS or name in self.methods

    def call(self, name: str, params: dict[str, Any]) -> dict[str, Any]:
        if name == "ping":
            return {"ok": True}
        if name == "init":
            return self._init(params)
        if self.auth is None:
            raise SidecarError("not_initialized", "Call init first.")
        if name == "auth.status":
            return self.auth.status()
        if name == "auth.login":
            return self.auth.login(params.get("password"))
        if name == "auth.request_code":
            return self.auth.request_code(bool(params.get("sms", False)))
        if name == "auth.verify_code":
            return self.auth.verify_code(params.get("code"))
        if name == "auth.logout":
            self.auth.logout()
            return {"ok": True}
        handler = self.methods[name]
        started = time.perf_counter()
        try:
            if name in self.unguarded:
                return handler(self._ctx, params)
            return self._call_service(handler, params)
        finally:
            log.info("method=%s ms=%d", name, round((time.perf_counter() - started) * 1000))

    def after_request(self) -> list[dict[str, Any]]:
        current = self.files.read()
        if current == self._known_files:
            return []
        self._known_files = current
        if self.auth is not None:
            self.auth._remember_secrets()  # noqa: SLF001
        return [{"jsonrpc": "2.0", "method": "session.changed", "params": {"files": current}}]

    # -- methods --------------------------------------------------------------------------------------------------
    def _init(self, params: dict[str, Any]) -> dict[str, Any]:
        apple_id = params.get("apple_id")
        password = params.get("password")
        china = params.get("china_mainland", False)
        session = params.get("session")
        if not isinstance(apple_id, str) or not apple_id.strip() or "\0" in apple_id:
            raise SidecarError("invalid_params", "apple_id must be a non-empty string.")
        if password is not None and not isinstance(password, str):
            raise SidecarError("invalid_params", "password must be a string.")
        if not isinstance(china, bool):
            raise SidecarError("invalid_params", "china_mainland must be a boolean.")
        if session is not None and not isinstance(session, dict):
            raise SidecarError("invalid_params", "session must be an object.")
        self.files.write((session or {}).get("files"))  # validates before it touches anything
        self._known_files = self.files.read()
        api = ICloudService(apple_id, password or None, cookie_directory=self.cookie_dir, authenticate=False, china_mainland=china)
        timing.install(api.session)
        self.auth = AuthManager(api, password, self._clock)
        self.auth._remember_secrets()  # noqa: SLF001
        return {"protocol": PROTOCOL_VERSION, "pyicloud": metadata.version("pyicloud"), "python": platform.python_version()}

    def _call_service(self, handler: Handler, params: dict[str, Any]) -> dict[str, Any]:
        auth = self.auth
        assert auth is not None
        auth.session_ready()
        try:
            return handler(self._ctx, params)
        except Exception as exc:  # noqa: BLE001
            err = exc if isinstance(exc, SidecarError) else map_exception(exc)
            if err.kind != "needs_login" or not auth.may_refresh():
                raise err from exc
        # One silent refresh by token (never SRP, never a code), then one retry. No loop: the retry's error is final.
        auth.silent_refresh()
        return handler(self._ctx, params)

    # -- resources ------------------------------------------------------------------------------------------------
    def downloads(self) -> Any:
        if self._downloads is None:
            try:
                from .ops.downloads import Downloads  # noqa: PLC0415
            except ImportError as exc:
                raise SidecarError("internal", "Downloads are not available in this build.") from exc
            try:
                self._downloads = Downloads(self.download_dir)
            except TypeError:
                self._downloads = Downloads()
        return self._downloads

    def close(self) -> None:
        if self._downloads is not None:
            closer = getattr(self._downloads, "close_all", None) or getattr(self._downloads, "close", None)
            try:
                if closer:
                    closer()
            except Exception as exc:  # noqa: BLE001
                log.warning("downloads cleanup failed: %s", type(exc).__name__)
        shutil.rmtree(self.tmpdir, ignore_errors=True)


class _Terminate(BaseException):
    """Raised by the signal handler so that ``finally`` blocks run and the private folder is deleted."""


def _on_signal(signum: int, _frame: Any) -> None:
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, signal.SIG_IGN)
    raise _Terminate()


def main(
    argv: list[str] | None = None,
    *,
    extra_methods: dict[str, Handler] | None = None,
    unguarded: Iterable[str] = (),
    stdin: Any = None,
    stdout: Any = None,
) -> int:
    configure_logging()
    # stdout carries the protocol and nothing else: stray prints from any library go to stderr.
    proto_out = stdout if stdout is not None else sys.stdout.buffer
    proto_in = stdin if stdin is not None else sys.stdin.buffer
    if stdout is None:
        sys.stdout = sys.stderr
    tmpdir = make_private_dir()
    core: Core | None = None
    code = 0
    try:
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(sig, _on_signal)
        core = Core(tmpdir, extra_methods=extra_methods, unguarded=unguarded)
        log.info("sidecar started, %d service methods", len(core.methods))
        RpcServer(core, proto_out).serve(proto_in)
    except _Terminate:
        log.info("terminated by signal")
    except BrokenPipeError:
        pass
    except Exception as exc:  # noqa: BLE001
        log.error("fatal: %s", type(exc).__name__)
        code = 1
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if core is not None:
            core.close()
        else:
            shutil.rmtree(tmpdir, ignore_errors=True)
    return code
