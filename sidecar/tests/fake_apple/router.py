"""In-process fake Apple: a requests transport adapter that answers pyicloud's HTTPS calls from Python handlers.

Nothing reaches the network. Usage::

    apple = FakeApple()
    @apple.route("POST", "idmsa.apple.com", r"/appleauth/auth/signin/init")
    def init(req): return 200, {...}
    apple.install()          # every PyiCloudSession created afterwards uses the fake
    ...
    apple.uninstall()

A handler returns ``(status, body)`` or ``(status, body, headers)``; ``body`` is a dict/list (sent as JSON), ``bytes`` or
``str``. ``req`` is a ``FakeRequest`` (method, url, host, path, query, headers, body bytes, ``json()``). Unknown routes
answer 599 and are recorded in ``apple.unhandled`` so a test can assert none happened.
Handlers for the auth flow live in ``auth.py``; the services in ``services/<name>.py`` (each exposes ``register(apple)``).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import parse_qs, urlsplit

import requests
from requests.adapters import BaseAdapter, HTTPAdapter
from requests.structures import CaseInsensitiveDict


@dataclass
class FakeRequest:
    method: str
    url: str
    host: str
    path: str
    query: dict[str, list[str]]
    headers: dict[str, str]
    body: bytes
    match: re.Match[str] | None = None

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8")) if self.body else None


Handler = Callable[[FakeRequest], tuple]


@dataclass
class _Route:
    method: str
    host: str
    pattern: re.Pattern[str]
    handler: Handler


@dataclass
class FakeApple:
    """Routes plus shared mutable state (``state``) that handlers and tests read and change."""

    state: dict[str, Any] = field(default_factory=dict)
    calls: list[tuple[str, str]] = field(default_factory=list)
    unhandled: list[tuple[str, str]] = field(default_factory=list)
    _routes: list[_Route] = field(default_factory=list)
    _original_init: Any = None
    _original_send: Any = None
    _original_ws: Any = None

    def route(self, method: str, host: str, path_regex: str) -> Callable[[Handler], Handler]:
        def deco(fn: Handler) -> Handler:
            self._routes.append(_Route(method.upper(), host, re.compile(path_regex + r"$"), fn))
            return fn
        return deco

    def handle(self, req: FakeRequest) -> requests.Response:
        self.calls.append((req.method, f"{req.host}{req.path}"))
        for r in self._routes:
            if r.method in (req.method, "*") and (r.host == req.host or r.host == "*"):
                m = r.pattern.match(req.path)
                if m:
                    req.match = m
                    return _response(req, *r.handler(req))
        self.unhandled.append((req.method, f"{req.host}{req.path}"))
        return _response(req, 599, {"error": "fake apple: no route"})

    @property
    def adapter(self) -> BaseAdapter:
        apple = self

        class _Adapter(BaseAdapter):
            def send(self, request: requests.PreparedRequest, **_kw: Any) -> requests.Response:  # noqa: D401
                parts = urlsplit(request.url or "")
                body = request.body or b""
                if isinstance(body, str):
                    body = body.encode("utf-8")
                elif not isinstance(body, (bytes, bytearray)):
                    body = b"".join(body)  # generator / file-like uploads
                req = FakeRequest(
                    method=(request.method or "GET").upper(), url=request.url or "", host=parts.hostname or "",
                    path=parts.path or "/", query=parse_qs(parts.query), headers=dict(request.headers), body=bytes(body),
                )
                resp = apple.handle(req)
                resp.request = request
                return resp

            def close(self) -> None:
                pass

        return _Adapter()

    def install(self) -> None:
        """Mounts the fake on every requests.Session created from now on (PyiCloudSession, downloads).

        Sessions get a plain ``HTTPAdapter(max_retries=0)`` whose ``send`` answers from the fake: pyicloud's CloudKit client
        (Notes and Reminders writes) calls ``HTTPAdapter.send(adapter, ...)`` itself and refuses any adapter that is not
        exactly an ``HTTPAdapter`` without retries, so a custom adapter class would turn every write into an uncertain one."""
        from pyicloud import session as pysession  # noqa: PLC0415

        fake_adapter = self.adapter
        self._original_init = requests.Session.__init__
        self._original_send = HTTPAdapter.send
        original_init = self._original_init

        def send(adapter: HTTPAdapter, request: requests.PreparedRequest, **_kw: Any) -> requests.Response:
            return fake_adapter.send(request)

        def patched(sess: requests.Session, *a: Any, **kw: Any) -> None:
            original_init(sess, *a, **kw)
            sess.mount("https://", HTTPAdapter(max_retries=0))
            sess.mount("http://", HTTPAdapter(max_retries=0))

        HTTPAdapter.send = send  # type: ignore[method-assign]
        requests.Session.__init__ = patched  # type: ignore[method-assign]
        assert pysession.PyiCloudSession.__mro__[1] is requests.Session

        # The HSA2 trusted-device bridge talks to Apple's push service over a raw TLS websocket, outside requests. The fake
        # answers it the way an unreachable push service would (OSError), and records the attempt as ("WSS", host).
        from pyicloud import hsa2_bridge  # noqa: PLC0415

        apple = self

        def websocket(url: str, timeout: float, origin: str, user_agent: str) -> Any:
            apple.calls.append(("WSS", urlsplit(url).hostname or ""))
            raise OSError("fake apple: the trusted-device bridge websocket is unreachable")

        self._original_ws = hsa2_bridge._RawWebSocketClient  # noqa: SLF001
        hsa2_bridge._RawWebSocketClient = websocket  # type: ignore[assignment,misc]  # noqa: SLF001

    def uninstall(self) -> None:
        if self._original_init is not None:
            requests.Session.__init__ = self._original_init  # type: ignore[method-assign]
            self._original_init = None
        if self._original_send is not None:
            HTTPAdapter.send = self._original_send  # type: ignore[method-assign]
        if self._original_ws is not None:
            from pyicloud import hsa2_bridge  # noqa: PLC0415

            hsa2_bridge._RawWebSocketClient = self._original_ws  # noqa: SLF001
            self._original_ws = None
            self._original_send = None


def _response(req: FakeRequest, status: int, body: Any = None, headers: dict[str, Any] | None = None) -> requests.Response:
    """``headers["Set-Cookie"]`` may be a list of cookie strings ("NAME=value; Domain=.icloud.com; Path=/"): they reach
    the session's cookie jar exactly as a real response's would."""
    import io  # noqa: PLC0415
    from http.client import HTTPMessage  # noqa: PLC0415

    resp = requests.Response()
    resp.status_code = status
    resp.url = req.url
    headers = dict(headers or {})
    set_cookies = headers.pop("Set-Cookie", [])
    if isinstance(set_cookies, str):
        set_cookies = [set_cookies]
    msg = HTTPMessage()
    for c in set_cookies:
        msg.add_header("Set-Cookie", c)

    class _Original:
        def __init__(self, m: HTTPMessage) -> None:
            self.msg = m

        def info(self) -> HTTPMessage:
            return self.msg

    hdrs = CaseInsensitiveDict(headers)
    if isinstance(body, (dict, list)):
        raw = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    elif isinstance(body, str):
        raw = body.encode("utf-8")
        hdrs.setdefault("Content-Type", "text/plain; charset=utf-8")
    else:
        raw = body or b""
    resp.headers = hdrs
    resp._content = raw  # noqa: SLF001
    resp.reason = "fake"
    resp.encoding = "utf-8"
    stream = io.BytesIO(raw)
    stream._original_response = _Original(msg)  # type: ignore[attr-defined]  # read by requests' cookie extraction
    resp.raw = stream
    return resp
