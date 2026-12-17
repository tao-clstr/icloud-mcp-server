"""Framing, errors, init, session snapshots, the guard around service methods, and the real process."""

from __future__ import annotations

import base64
import json
import os
import signal
import stat
import time

import pytest

from icloud_mcp_sidecar import auth as sidecar_auth
from icloud_mcp_sidecar.core import Core, load_ops_methods, make_private_dir
from icloud_mcp_sidecar.errors import SidecarError

from tests.conftest import APPLE_ID, CODE, PASSWORD, Client, RpcError, login_fully


def count(apple, needle: str, method: str | None = None) -> int:
    return sum(1 for m, u in apple.calls if needle in u and (method is None or m == method))


def srp_or_code_calls(apple) -> list[tuple[str, str]]:
    return [(m, u) for m, u in apple.calls if "/signin/" in u or u.endswith("/appleauth/auth") or "/verify/" in u]


# ---- framing ---------------------------------------------------------------------------------------------------------
def test_ping_works_before_init_and_service_methods_need_init(apple, make_client):
    c = make_client(methods={"x.echo": lambda ctx, p: {"ok": True}})
    assert c.call("ping") == {"ok": True}
    for method in ("auth.status", "auth.login", "auth.request_code", "auth.verify_code", "auth.logout", "x.echo"):
        with pytest.raises(RpcError) as err:
            c.call(method, code="123456")
        assert (err.value.code, err.value.kind) == (-32000, "not_initialized"), method


def test_json_errors_and_unknown_method(apple, make_client):
    c = make_client()
    [parse] = c.raw(b"{not json\n")
    assert parse == {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": parse["error"]["message"], "data": {"kind": "invalid_params"}}}
    [binary] = c.raw(b"\xff\xfe\n")
    assert binary["error"]["code"] == -32700
    [unknown] = c.request("photos.nope")
    assert unknown["error"]["code"] == -32601 and unknown["error"]["data"] == {"kind": "invalid_params"} and unknown["id"] == 1
    [no_method] = c.raw(b'{"jsonrpc":"2.0","id":7}\n')
    assert no_method["error"]["code"] == -32600 and no_method["id"] == 7
    [array] = c.raw(b"[1,2]\n")
    assert array["error"]["code"] == -32600 and array["id"] is None
    [bad_params] = c.raw(b'{"jsonrpc":"2.0","id":8,"method":"ping","params":[1]}\n')
    assert bad_params["error"]["code"] == -32602 and bad_params["id"] == 8
    assert c.raw(b"\n   \n") == []  # blank lines are ignored


def test_notification_without_id_gets_no_response(apple, make_client):
    c = make_client()
    assert c.raw(b'{"jsonrpc":"2.0","method":"ping"}\n') == []
    assert c.raw(b'{"jsonrpc":"2.0","method":"nope"}\n') == []


def test_handler_failures_are_typed_and_leak_nothing(apple, make_client, tmp_path):
    def boom(ctx, params):
        raise RuntimeError(f"secret detail {PASSWORD}")

    def typed(ctx, params):
        raise SidecarError("not_found", "Not found.", status=404)

    c = make_client(methods={"x.boom": boom, "x.typed": typed})
    c.init()
    c.call("auth.login")
    c.call("auth.request_code")
    c.call("auth.verify_code", code=CODE)
    with pytest.raises(RpcError) as err:
        c.call("x.boom")
    assert err.value.code == -32000 and err.value.kind == "internal" and PASSWORD not in str(err.value) and "secret" not in str(err.value)
    with pytest.raises(RpcError) as err:
        c.call("x.typed")
    assert err.value.kind == "not_found" and err.value.data == {"kind": "not_found", "status": 404}


def test_unserialisable_result_becomes_internal_error(apple, make_client):
    c = make_client(methods={"x.bytes": lambda ctx, p: {"data": b"raw"}})
    c.init()
    c.call("auth.login")
    c.call("auth.request_code")
    c.call("auth.verify_code", code=CODE)
    [response] = c.request("x.bytes")
    assert response["error"]["data"]["kind"] == "internal"


# ---- init ------------------------------------------------------------------------------------------------------------
def test_init_returns_versions(apple, make_client):
    c = make_client()
    result = c.init()
    assert result["protocol"] == 1 and result["pyicloud"] == "2026.12.3" and result["python"].startswith("3.")


@pytest.mark.parametrize("params", [
    {}, {"apple_id": ""}, {"apple_id": 3}, {"apple_id": "a@b.c", "password": 5}, {"apple_id": "a@b.c", "china_mainland": "yes"},
    {"apple_id": "a@b.c", "session": []},
    {"apple_id": "a@b.c", "session": {"files": {"../evil": "AA=="}}},
    {"apple_id": "a@b.c", "session": {"files": {"a/b": "AA=="}}},
    {"apple_id": "a@b.c", "session": {"files": {"a..b": "AA=="}}},
    {"apple_id": "a@b.c", "session": {"files": {"/abs": "AA=="}}},
    {"apple_id": "a@b.c", "session": {"files": {"ok": "***not base64***"}}},
    {"apple_id": "a@b.c", "session": {"files": {"ok": 12}}},
    {"apple_id": "a@b.c", "session": {"files": []}},
])
def test_init_rejects_bad_params_and_writes_nothing(apple, make_client, tmp_path, params):
    c = make_client()
    with pytest.raises(RpcError) as err:
        c.call("init", **params)
    assert err.value.kind == "invalid_params"
    assert os.listdir(c.core.cookie_dir) == []
    assert not (tmp_path / "evil").exists() and not (tmp_path / "proc0" / "evil").exists()


def test_init_writes_snapshot_files_privately_and_replaces_old_ones(apple, make_client):
    c = make_client()
    files = {"user.session": base64.b64encode(b'{"session_token":"x"}').decode(), "user.cookiejar": base64.b64encode(b"#LWP-Cookies-2.0\n").decode()}
    c.init(session={"files": files})
    folder = c.core.cookie_dir
    assert sorted(os.listdir(folder)) == ["user.cookiejar", "user.session"]
    assert open(os.path.join(folder, "user.session"), "rb").read() == b'{"session_token":"x"}'
    assert stat.S_IMODE(os.stat(os.path.join(folder, "user.session")).st_mode) == 0o600
    c.init(session={"files": {"other.session": "e30="}})
    assert os.listdir(folder) == ["other.session"]
    assert c.notifications() == []  # what was handed in is already known: no session.changed


def test_private_folder_is_0700(apple, make_client, monkeypatch, tmp_path):
    c = make_client()
    for path in (c.core.tmpdir, c.core.cookie_dir, c.core.download_dir):
        assert stat.S_IMODE(os.stat(path).st_mode) == 0o700, path
    monkeypatch.setenv("ICLOUD_MCP_SIDECAR_TMPROOT", str(tmp_path))
    made = make_private_dir()
    assert os.path.dirname(made) == str(tmp_path) and stat.S_IMODE(os.stat(made).st_mode) == 0o700


def test_core_starts_whatever_ops_modules_exist(apple):
    methods = load_ops_methods()  # modules written by other agents may be missing: no exception either way
    assert isinstance(methods, dict) and all(isinstance(k, str) and "." in k for k in methods)


# ---- session.changed -------------------------------------------------------------------------------------------------
def test_session_changed_comes_before_the_response_and_only_on_change(apple, client):
    login_fully(client)
    verify_index = max(i for i, m in enumerate(client.messages) if "result" in m and m["result"].get("trusted_at"))
    note_index = max(i for i, m in enumerate(client.messages) if m.get("method") == "session.changed")
    assert note_index == verify_index - 1
    files = client.messages[note_index]["params"]["files"]
    assert all(n.endswith((".cookiejar", ".session")) and "/" not in n for n in files)
    session = json.loads(base64.b64decode(next(v for n, v in files.items() if n.endswith(".session"))))
    assert session["session_token"] and session["trust_token"]
    seen = len(client.notifications())
    client.call("auth.status")
    client.call("ping")
    assert len(client.notifications()) == seen


def test_logout_empties_the_snapshot(apple, client):
    login_fully(client)
    assert client.call("auth.logout") == {"ok": True}
    assert client.notifications()[-1]["params"] == {"files": {}}
    assert client.messages[-1]["result"] == {"ok": True}
    assert count(apple, "/setup/ws/1/logout") == 1
    assert client.call("auth.status")["state"] == "needs_login"


# ---- guard around service methods ------------------------------------------------------------------------------------
def make_service(c_factory, handler):
    return c_factory(methods={"x.run": handler})


def test_service_methods_refuse_without_session(apple, make_client):
    calls = []
    c = make_service(make_client, lambda ctx, p: calls.append(1) or {"ok": True})
    c.init(password=None)
    with pytest.raises(RpcError) as err:
        c.call("x.run")
    assert err.value.kind == "not_set_up"
    c.init(password=PASSWORD)
    with pytest.raises(RpcError) as err:
        c.call("x.run")
    assert err.value.kind == "needs_login"
    c.call("auth.login")  # 2FA pending
    with pytest.raises(RpcError) as err:
        c.call("x.run")
    assert err.value.kind == "needs_2fa"
    assert calls == [] and apple.unhandled == []


def test_needs_login_from_a_handler_gets_one_silent_refresh_and_one_retry(apple, make_client):
    now = [1000.0]
    calls = []

    def handler(ctx, params):
        calls.append(1)
        raise SidecarError("needs_login", "The iCloud session expired. Sign in again on the /auth page.", status=421)

    c = make_client(methods={"x.run": handler}, clock=lambda: now[0])
    login_fully(c)
    srp_before = len(srp_or_code_calls(apple))
    logins_before = count(apple, "accountLogin")

    with pytest.raises(RpcError) as err:
        c.call("x.run")
    assert err.value.kind == "needs_login"
    assert len(calls) == 2  # first try + exactly one retry
    assert count(apple, "accountLogin") == logins_before + 1

    with pytest.raises(RpcError):
        c.call("x.run")  # within 15 minutes: no new refresh
    assert len(calls) == 3 and count(apple, "accountLogin") == logins_before + 1

    now[0] += sidecar_auth.REFRESH_INTERVAL + 1
    with pytest.raises(RpcError):
        c.call("x.run")
    assert len(calls) == 5 and count(apple, "accountLogin") == logins_before + 2
    assert len(srp_or_code_calls(apple)) == srp_before  # never SRP, never a code


def test_retry_after_refresh_can_succeed(apple, make_client):
    seen = []

    def handler(ctx, params):
        seen.append(1)
        if len(seen) == 1:
            raise SidecarError("needs_login", "expired")
        return {"ok": True, "tries": len(seen)}

    c = make_client(methods={"x.run": handler})
    login_fully(c)
    assert c.call("x.run") == {"ok": True, "tries": 2}


def test_other_errors_do_not_trigger_a_refresh(apple, make_client):
    def handler(ctx, params):
        raise SidecarError("not_found", "Not found.")

    c = make_client(methods={"x.run": handler})
    login_fully(c)
    before = count(apple, "accountLogin")
    with pytest.raises(RpcError) as err:
        c.call("x.run")
    assert err.value.kind == "not_found" and count(apple, "accountLogin") == before


def test_failed_refresh_is_final_and_never_falls_back_to_srp(apple, make_client):
    calls = []

    def handler(ctx, params):
        calls.append(1)
        raise SidecarError("needs_login", "expired")

    c = make_client(methods={"x.run": handler})
    login_fully(c)
    srp_before = len(srp_or_code_calls(apple))
    apple.state["tokens"].clear()  # Apple forgot the session: accountLogin answers 421
    with pytest.raises(RpcError) as err:
        c.call("x.run")
    assert err.value.kind == "needs_login" and len(calls) == 1
    assert len(srp_or_code_calls(apple)) == srp_before


def test_cached_session_is_loaded_by_token_on_first_service_call(apple, make_client):
    first = make_client()
    login_fully(first)
    snapshot = first.last_snapshot()
    second = make_client(methods={"x.run": lambda ctx, p: {"url": ctx.api.get_webservice_url("ckdatabasews")}})
    second.init(session=snapshot)
    before = len(srp_or_code_calls(apple))
    assert second.call("x.run")["url"].startswith("https://")
    assert len(srp_or_code_calls(apple)) == before


# ---- the real process ------------------------------------------------------------------------------------------------
def test_real_process_end_to_end(spawn):
    proc = spawn()
    assert proc.call("ping") == {"ok": True}
    init = proc.call("init", apple_id=APPLE_ID, password=PASSWORD)
    assert init["protocol"] == 1 and init["pyicloud"] == "2026.12.3"
    assert proc.call("auth.status")["state"] == "needs_login"
    login = proc.call("auth.login")
    assert login["state"] == "needs_2fa" and login["delivery"] == "sms"
    assert proc.call("auth.request_code", sms=True)["deliveryNotice"].startswith("A code was sent")
    with pytest.raises(RpcError) as err:
        proc.call("auth.verify_code", code="000000")
    assert err.value.kind == "bad_code" and "request a new code" in str(err.value).lower()
    with pytest.raises(RpcError) as err:
        proc.call("auth.verify_code", code="12ab")
    assert err.value.kind == "invalid_params"
    proc.notes.clear()
    ok = proc.call("auth.verify_code", code=CODE)
    assert ok["state"] == "ok" and ok["trusted"] is True and ok["trusted_at"].endswith("+00:00")
    assert [n["method"] for n in proc.notes] == ["session.changed"]
    assert any(name.endswith(".session") for name in proc.notes[0]["params"]["files"])
    with pytest.raises(RpcError) as err:
        proc.call("photos.nothing")
    assert err.value.code == -32601
    exit_code, stderr = proc.close()
    assert exit_code == 0
    text = stderr.decode()
    for secret in (PASSWORD, CODE, "tok-", "trust-", "X-APPLE-WEBAUTH-TOKEN"):
        assert secret not in text, secret
    assert os.listdir(spawn.root) == []  # the private folder is gone


def test_real_process_deletes_its_folder_on_sigterm(spawn):
    proc = spawn()
    proc.call("init", apple_id=APPLE_ID, password=PASSWORD)
    folders = os.listdir(spawn.root)
    assert len(folders) == 1 and stat.S_IMODE(os.stat(spawn.root / folders[0]).st_mode) == 0o700
    proc.popen.send_signal(signal.SIGTERM)
    assert proc.popen.wait(timeout=20) == 0
    assert os.listdir(spawn.root) == []


def test_real_process_survives_garbage_and_keeps_stdout_clean(spawn):
    proc = spawn()
    proc.popen.stdin.write(b"garbage\n")
    proc.popen.stdin.flush()
    message = proc.read_message()
    assert message["error"]["code"] == -32700
    assert proc.call("ping") == {"ok": True}
    code, stderr = proc.close()
    assert code == 0
    assert b"Traceback" not in stderr


def test_real_process_new_process_reuses_the_session_without_a_code(spawn, tmp_path):
    state_file = str(tmp_path / "apple-state.json")
    env = {"FAKE_APPLE_STATE_FILE": state_file}
    first = spawn(env=env)
    first.call("init", apple_id=APPLE_ID, password=PASSWORD)
    first.call("auth.login")
    first.call("auth.request_code")
    first.notes.clear()
    first.call("auth.verify_code", code=CODE)
    snapshot = {"files": first.notes[-1]["params"]["files"]}
    assert first.close()[0] == 0

    second = spawn(env=env)
    second.call("init", apple_id=APPLE_ID, password=PASSWORD, session=snapshot)
    assert second.call("auth.status")["state"] == "ok"
    assert second.call("auth.login")["state"] == "ok"
    calls = second.call("fake.calls")["calls"]
    assert not [c for c in calls if "/signin/" in c or "/verify/" in c or c.endswith("/appleauth/auth")]
    # a handler-level needs_login: one silent refresh by token and one retry (2 calls), then the error; no loop
    with pytest.raises(RpcError) as err:
        second.call("fake.needs_login")
    assert err.value.kind == "needs_login"
    assert second.call("fake.calls")["needs_login_calls"] == 2
    assert second.close()[0] == 0


def test_real_process_adp_waits_a_bounded_time(spawn):
    proc = spawn({"pcs_mode": "never"})
    proc.call("init", apple_id=APPLE_ID, password=PASSWORD)
    proc.call("auth.login")
    proc.call("auth.request_code")
    proc.call("auth.verify_code", code=CODE)
    started = time.monotonic()
    with pytest.raises(RpcError) as err:
        proc.call("fake.pcs")
    assert err.value.kind == "adp_approval_required" and "Access iCloud Data on the Web" in str(err.value)
    assert time.monotonic() - started < 20
    assert proc.close()[0] == 0
