"""JSON-RPC 2.0 framing over stdio: one JSON object per line, requests handled one at a time, in order.

``RpcServer`` knows nothing about iCloud. It talks to a dispatcher with three members:

- ``has_method(name) -> bool``
- ``call(name, params) -> dict`` (may raise anything; mapped to a ``SidecarError``)
- ``after_request() -> list[dict]``: notifications to send BEFORE the response of the request just handled
"""

from __future__ import annotations

import json
from typing import Any, BinaryIO, Protocol

from .errors import SidecarError, map_exception
from .logs import log

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
APP_ERROR = -32000


class Dispatcher(Protocol):
    def has_method(self, name: str) -> bool: ...

    def call(self, name: str, params: dict[str, Any]) -> dict[str, Any]: ...

    def after_request(self) -> list[dict[str, Any]]: ...


class RpcServer:
    def __init__(self, dispatcher: Dispatcher, out: BinaryIO) -> None:
        self._dispatcher = dispatcher
        self._out = out

    # -- output ---------------------------------------------------------------------------------------------------
    def write(self, message: dict[str, Any]) -> None:
        line = json.dumps(message, separators=(",", ":"), ensure_ascii=True)
        self._out.write(line.encode("ascii") + b"\n")
        self._out.flush()

    def _error(self, request_id: Any, code: int, message: str, kind: str) -> None:
        self.write({"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message, "data": {"kind": kind}}})

    # -- input ----------------------------------------------------------------------------------------------------
    def serve(self, stream: BinaryIO) -> None:
        """Reads until EOF. Raises nothing on a bad line."""
        while True:
            raw = stream.readline()
            if not raw:
                return
            self.handle_line(raw)

    def handle_line(self, raw: bytes) -> None:
        line = raw.strip()
        if not line:
            return
        try:
            message = json.loads(line.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            self._error(None, PARSE_ERROR, "Parse error: the line is not valid JSON.", "invalid_params")
            return
        if not isinstance(message, dict):
            self._error(None, INVALID_REQUEST, "Invalid request: expected a JSON object.", "invalid_params")
            return

        has_id = "id" in message
        request_id = message.get("id")
        if has_id and (isinstance(request_id, bool) or not isinstance(request_id, (int, str, type(None)))):
            self._error(None, INVALID_REQUEST, "Invalid request: bad id.", "invalid_params")
            return
        method = message.get("method")
        if message.get("jsonrpc") != "2.0" or not isinstance(method, str) or not method:
            self._error(request_id if has_id else None, INVALID_REQUEST, "Invalid request: not a JSON-RPC 2.0 request.", "invalid_params")
            return
        params = message.get("params")
        if params is None:
            params = {}
        elif not isinstance(params, dict):
            if has_id:
                self._error(request_id, INVALID_PARAMS, "Invalid params: expected a JSON object.", "invalid_params")
            return

        if not self._dispatcher.has_method(method):
            if has_id:
                self._error(request_id, METHOD_NOT_FOUND, "Method not found.", "invalid_params")
            return

        response: dict[str, Any]
        try:
            result = self._dispatcher.call(method, params)
            json.dumps(result)  # fail here, not half-way through the write
            response = {"jsonrpc": "2.0", "id": request_id, "result": result}
        except Exception as exc:  # noqa: BLE001 - every failure becomes a typed error
            err = exc if isinstance(exc, SidecarError) else map_exception(exc)
            log.info("method=%s failed kind=%s", method, err.kind)
            if err.kind == "internal" and not isinstance(exc, SidecarError):
                log.warning("method=%s unexpected %s", method, type(exc).__name__)
            response = {"jsonrpc": "2.0", "id": request_id, "error": {"code": APP_ERROR, "message": err.message, "data": err.to_data()}}

        try:
            for notification in self._dispatcher.after_request():
                self.write(notification)
        except Exception as exc:  # noqa: BLE001
            log.warning("could not emit session snapshot: %s", type(exc).__name__)
        if has_id:
            self.write(response)
