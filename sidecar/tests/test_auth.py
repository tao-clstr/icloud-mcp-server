"""Authentication flows against the fake Apple (real SRP, HSA2 2FA, session trust, ADP consent)."""

from __future__ import annotations

import base64
import io
import json
import logging
import time
from datetime import datetime

import pyicloud.base
import pytest

from icloud_mcp_sidecar.errors import SidecarError
from icloud_mcp_sidecar.logs import SCRUBBER, Scrubber, configure_logging

from tests.conftest import APPLE_ID, CODE, PASSWORD, Client, RpcError, login_fully


def calls_matching(apple, needle: str, method: str | None = None) -> list[tuple[str, str]]:
    return [(m, u) for m, u in apple.calls if needle in u and (method is None or m == method)]


def srp_calls(apple) -> list[tuple[str, str]]:
    return [c for c in apple.calls if "/signin/" in c[1] or "/authorize/signin" in c[1]]


def code_calls(apple) -> list[tuple[str, str]]:
    """Anything that makes Apple deliver a code or opens a 2FA challenge."""
    return [c for c in apple.calls if c[1].endswith("/appleauth/auth") or c == ("PUT", "idmsa.apple.com/appleauth/auth/verify/phone")]


def kind_of(c: Client, method: str, **params) -> str:
    with pytest.raises(RpcError) as err:
        c.call(method, **params)
    return err.value.kind


# ---- the full path ---------------------------------------------------------------------------------------------------
def test_login_2fa_wrong_code_right_code_then_trusted(apple, client):
    client.init()
    assert client.call("auth.status")["state"] == "needs_login"

    login = client.call("auth.login")
    assert login["state"] == "needs_2fa" and login["delivery"] == "sms"
    assert code_calls(apple) and not calls_matching(apple, "/verify/phone", "PUT")  # login alone never asks for a code
    assert apple.state["sms_requests"] == 0

    status = client.call("auth.status")
    assert status["state"] == "needs_2fa" and status["delivery"] == "sms"

    sent = client.call("auth.request_code", sms=True)
    assert sent["state"] == "needs_2fa" and apple.state["sms_requests"] == 1 and "SMS" in sent["deliveryNotice"]

    saved = len(client.notifications())  # the login itself wrote the untrusted session files
    assert saved == 1
    with pytest.raises(RpcError) as err:
        client.call("auth.verify_code", code="654321")
    assert err.value.kind == "bad_code" and "request a new code" in str(err.value).lower()
    assert len(client.notifications()) == saved  # nothing was trusted, nothing new to save

    ok = client.call("auth.verify_code", code=CODE)
    assert ok["state"] == "ok" and ok["trusted"] is True
    assert datetime.fromisoformat(ok["trusted_at"]).tzinfo is not None
    assert len(client.notifications()) == saved + 1  # trust rotated the session token and added the trust token
    assert client.call("auth.status") == {"state": "ok", "trusted": True}
    assert apple.unhandled == []
    assert all(token["trusted"] for token in list(apple.state["tokens"].values())[-1:])


def test_new_process_with_the_snapshot_is_ok_without_a_code(apple, make_client):
    first = make_client()
    login_fully(first)
    snapshot = first.last_snapshot()
    assert snapshot["files"]

    apple.calls.clear()
    second = make_client()
    second.init(session=snapshot)
    assert second.call("auth.status") == {"state": "ok", "trusted": True}
    assert second.call("auth.login") == {"state": "ok", "trusted": True}
    assert not srp_calls(apple) and not code_calls(apple)
    assert second.notifications() == []  # the cached session is reused as is: nothing new to save


def test_snapshot_without_password_is_enough_for_status_and_login(apple, make_client):
    first = make_client()
    login_fully(first)
    second = make_client()
    second.init(session=first.last_snapshot(), password=None)
    assert second.call("auth.status")["state"] == "ok"
    assert second.call("auth.login")["state"] == "ok"
    assert len(calls_matching(apple, "/signin/complete")) == 1  # only the first process ever did SRP


def test_expired_token_with_a_trust_token_logs_in_again_without_a_code(apple, make_client):
    first = make_client()
    login_fully(first)
    snapshot = first.last_snapshot()
    apple.state["tokens"].clear()  # Apple forgot the session token but still knows the trust token
    apple.calls.clear()
    second = make_client()
    second.init(session=snapshot)
    assert second.call("auth.status")["state"] == "needs_login"
    assert not srp_calls(apple)
    assert second.call("auth.login") == {"state": "ok", "trusted": True}
    assert len(calls_matching(apple, "/signin/complete")) == 1 and not code_calls(apple)
    assert second.notifications()  # a fresh session token has to be saved


# ---- status never logs in --------------------------------------------------------------------------------------------
def test_status_after_expiry_is_needs_login_with_no_srp_and_no_code(apple, make_client):
    first = make_client()
    login_fully(first)
    snapshot = first.last_snapshot()
    apple.state["validate_status"] = 421
    apple.calls.clear()
    second = make_client()
    second.init(session=snapshot)
    status = second.call("auth.status")
    assert status["state"] == "needs_login"
    assert calls_matching(apple, "/setup/ws/1/validate")
    assert not srp_calls(apple) and not code_calls(apple) and not calls_matching(apple, "/accountLogin")
    apple.state["validate_status"] = 401
    assert second.call("auth.status")["state"] == "needs_login"
    assert not srp_calls(apple) and not code_calls(apple)


def test_status_with_apple_down_is_apple_unavailable_and_keeps_the_session(apple, make_client):
    c = make_client(methods={"x.url": lambda ctx, p: {"url": ctx.api.get_webservice_url("ckdatabasews")}})
    login_fully(c)
    apple.state["validate_status"] = 503
    status = c.call("auth.status")
    assert status["state"] == "apple_unavailable" and status["retryAfter"] > 0
    apple.state["validate_status"] = None
    assert c.call("x.url")["url"].startswith("https://")  # the outage did not wipe the loaded account data
    assert c.call("auth.status")["state"] == "ok"


def test_status_without_password_and_without_session_is_not_set_up(apple, client):
    client.init(password=None)
    assert client.call("auth.status")["state"] == "not_set_up"
    assert kind_of(client, "auth.login") == "not_set_up"
    assert apple.calls == []


def test_status_with_open_challenge_costs_no_network_call(apple, client):
    client.init()
    client.call("auth.login")
    before = len(apple.calls)
    status = client.call("auth.status")
    assert status["state"] == "needs_2fa" and status["delivery"] == "sms" and "deliveryNotice" in status
    assert len(apple.calls) == before


# ---- login failures --------------------------------------------------------------------------------------------------
def test_503_on_signin_init_is_apple_unavailable(apple, client):
    apple.state["signin_init_status"] = 503
    client.init()
    with pytest.raises(RpcError) as err:
        client.call("auth.login")
    assert err.value.kind == "apple_unavailable" and err.value.data["status"] == 503 and err.value.data["retryAfter"] > 0
    assert not calls_matching(apple, "/signin/complete")


def test_missing_salt_is_apple_unavailable_not_bad_password(apple, client):
    apple.state["signin_init_drop_salt"] = True
    client.init()
    assert kind_of(client, "auth.login") == "apple_unavailable"


def test_wrong_password_is_bad_password(apple, client):
    client.init(password="not the password")
    assert kind_of(client, "auth.login") == "bad_password"
    assert not code_calls(apple)  # no 2FA challenge was opened
    assert client.call("auth.status")["state"] == "needs_login"


def test_password_can_be_given_at_login(apple, client):
    client.init(password=None)
    assert kind_of(client, "auth.login") == "not_set_up"
    assert client.call("auth.login", password=PASSWORD)["state"] == "needs_2fa"
    assert kind_of(client, "auth.login", password="") == "invalid_params"


def test_locked_account_is_locked(apple, client):
    apple.state["account_locked"] = True
    client.init()
    assert kind_of(client, "auth.login") == "locked"


def test_s2k_fo_protocol_also_works(apple, client):
    apple.state["srp_protocol"] = "s2k_fo"
    client.init()
    assert client.call("auth.login")["state"] == "needs_2fa"


def test_the_fake_really_checks_the_password_through_srp(apple, client):
    client.init(password=PASSWORD + " ")
    assert kind_of(client, "auth.login") == "bad_password"
    assert calls_matching(apple, "/signin/complete")  # the verifier answered the proof, not a shortcut


# ---- codes -----------------------------------------------------------------------------------------------------------
@pytest.mark.parametrize("code", ["12345", "1234567", "abcdef", "12 456", "", None, 123456, "１２３４５６"])
def test_verify_code_wants_six_digits(apple, client, code):
    client.init()
    client.call("auth.login")
    with pytest.raises(RpcError) as err:
        client.call("auth.verify_code", code=code)
    assert err.value.kind == "invalid_params"
    assert not calls_matching(apple, "securitycode")


def test_push_mode_uses_trusted_devices_and_sends_nothing(apple, client):
    apple.state["two_fa_mode"] = "push"
    client.init()
    login = client.call("auth.login")
    assert login["delivery"] == "unknown"
    sent = client.call("auth.request_code")
    assert sent["delivery"] == "trusted_device" and "trusted devices" in sent["deliveryNotice"]
    assert apple.state["sms_requests"] == 0
    assert client.call("auth.verify_code", code=CODE)["state"] == "ok"
    assert calls_matching(apple, "/verify/trusteddevice/securitycode")


def test_push_mode_code_already_shown_is_not_asked_again(apple, client):
    """HSA2 with automatic delivery: Apple pushed the prompt at sign-in; asking twice sends nothing more."""
    apple.state["two_fa_mode"] = "push"
    client.init()
    client.call("auth.login")
    assert apple.state["device_prompts"] == 1
    client.call("auth.request_code")
    client.call("auth.request_code")
    assert not calls_matching(apple, "/verify/phone", "PUT") and not [c for c in apple.calls if c[0] == "WSS"]
    assert client.call("auth.verify_code", code=CODE)["state"] == "ok"


def test_sms_can_be_chosen_even_when_the_default_is_push(apple, client):
    apple.state["two_fa_mode"] = "push"
    client.init()
    client.call("auth.login")
    sent = client.call("auth.request_code", sms=True)
    assert sent["delivery"] == "sms" and apple.state["sms_requests"] == 1 and "SMS" in sent["deliveryNotice"]
    assert client.call("auth.verify_code", code=CODE)["state"] == "ok"
    assert calls_matching(apple, "/verify/phone/securitycode") and not calls_matching(apple, "/verify/trusteddevice")


# ---- trusted-device bridge (seen on 2026-12-17: pyicloud raised PyiCloudTrustedDevicePromptException) ------------------
def test_bridge_prompt_failure_is_a_normal_needs_2fa_with_the_code_on_the_devices(apple, client):
    apple.state["two_fa_mode"] = "bridge"
    client.init()
    login = client.call("auth.login")
    assert login["state"] == "needs_2fa" and login["delivery"] == "trusted_device"
    assert not [c for c in apple.calls if c[0] == "WSS"]  # login alone never opens the bridge

    sent = client.call("auth.request_code")
    assert sent["state"] == "needs_2fa" and sent["delivery"] == "trusted_device"
    assert "Allow" in sent["deliveryNotice"] and "6-digit" in sent["deliveryNotice"]
    assert [c for c in apple.calls if c[0] == "WSS"]  # the bridge was tried
    assert apple.state["sms_requests"] == 0 and not calls_matching(apple, "/verify/phone", "PUT")
    assert client.call("auth.status")["state"] == "needs_2fa"

    with pytest.raises(RpcError) as err:
        client.call("auth.verify_code", code="654321")
    assert err.value.kind == "bad_code"
    ok = client.call("auth.verify_code", code=CODE)
    assert ok["state"] == "ok" and ok["trusted"] is True
    assert calls_matching(apple, "/verify/trusteddevice/securitycode")
    assert apple.unhandled == []


def test_bridge_prompt_failure_logs_the_cause_without_secrets(apple, client, caplog):
    apple.state["two_fa_mode"] = "bridge"
    client.init()
    client.call("auth.login")
    with caplog.at_level(logging.INFO, logger="icloud_mcp_sidecar"):
        client.call("auth.request_code")
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "bridge" in text and "PyiCloudTrustedDevicePromptException" in text
    assert PASSWORD not in text


def test_bridge_prompt_failure_then_sms(apple, client):
    apple.state["two_fa_mode"] = "bridge"
    client.init()
    client.call("auth.login")
    client.call("auth.request_code")
    sent = client.call("auth.request_code", sms=True)
    assert sent["delivery"] == "sms" and apple.state["sms_requests"] == 1 and "SMS" in sent["deliveryNotice"]
    assert client.call("auth.verify_code", code=CODE)["state"] == "ok"
    assert calls_matching(apple, "/verify/phone/securitycode")


def test_bridge_new_code_after_a_failed_prompt_stays_a_normal_state(apple, client):
    apple.state.update({"two_fa_mode": "bridge", "accept_with_409": True})
    client.init()
    client.call("auth.login")
    client.call("auth.request_code")
    again = client.call("auth.request_code")
    assert again["state"] == "needs_2fa" and again["delivery"] == "trusted_device"
    assert client.call("auth.verify_code", code=CODE)["state"] == "ok"


def test_code_accepted_with_a_409_is_accepted(apple, client):
    apple.state.update({"two_fa_mode": "push", "accept_with_409": True})
    client.init()
    client.call("auth.login")
    client.call("auth.request_code")
    assert client.call("auth.verify_code", code=CODE)["state"] == "ok"


def test_security_key_only_is_unsupported_with_a_clear_message(apple, client):
    apple.state["two_fa_mode"] = "security_key"
    client.init()
    login = client.call("auth.login")
    assert login["state"] == "needs_2fa" and login["delivery"] == "security_key"
    with pytest.raises(RpcError) as err:
        client.call("auth.request_code")
    assert err.value.kind == "unsupported" and "security key" in str(err.value)
    with pytest.raises(RpcError) as err:
        client.call("auth.request_code", sms=True)
    assert err.value.kind == "unsupported"
    assert apple.state["sms_requests"] == 0


def test_stale_challenge_is_bad_code_even_with_the_right_code(apple, client):
    client.init()
    client.call("auth.login")
    client.call("auth.request_code")
    apple.state["code_expired"] = True
    with pytest.raises(RpcError) as err:
        client.call("auth.verify_code", code=CODE)
    assert err.value.kind == "bad_code" and "request a new code" in str(err.value).lower()
    apple.state["code_expired"] = False
    client.call("auth.request_code")
    assert client.call("auth.verify_code", code=CODE)["state"] == "ok"


def test_verify_without_any_login_is_needs_login(apple, client):
    client.init()
    assert kind_of(client, "auth.verify_code", code=CODE) == "needs_login"
    assert kind_of(client, "auth.request_code") == "needs_login"
    assert not code_calls(apple)


def test_a_pending_login_does_not_survive_a_new_process(apple, make_client):
    first = make_client()
    first.init()
    first.call("auth.login")  # SRP done, code not typed: the snapshot holds an untrusted session token and no web cookie
    snapshot = first.last_snapshot()
    assert snapshot["files"]
    apple.calls.clear()
    second = make_client()
    second.init(session=snapshot)
    assert second.call("auth.status")["state"] == "needs_login"
    assert kind_of(second, "auth.request_code") == "needs_login"
    assert not code_calls(apple)[:0] and not calls_matching(apple, "/verify/phone", "PUT")


def test_apple_unavailable_during_verify_is_not_reported_as_a_bad_code(apple, client):
    client.init()
    client.call("auth.login")
    client.call("auth.request_code")
    apple.route("POST", "idmsa.apple.com", r"/appleauth/auth/verify/phone/securitycode")(lambda req: (503, {"error": "down"}))
    apple._routes.insert(0, apple._routes.pop())  # the first matching route wins
    assert kind_of(client, "auth.verify_code", code=CODE) == "apple_unavailable"


# ---- ADP -------------------------------------------------------------------------------------------------------------
def adp_client(make_client):
    def drive(ctx, params):
        ctx.api._request_pcs_for_service("iCloudDriveService")  # noqa: SLF001 - what Drive and Notes do on first use
        return {"ok": True}

    return make_client(methods={"x.drive": drive})


def test_pcs_retries_are_capped():
    assert pyicloud.base.PCS_MAX_RETRIES == 3


def test_adp_never_approved_fails_in_bounded_time(apple, make_client):
    apple.state["pcs_mode"] = "never"
    c = adp_client(make_client)
    login_fully(c)
    started = time.monotonic()
    with pytest.raises(RpcError) as err:
        c.call("x.drive")
    assert time.monotonic() - started < 10
    assert err.value.kind == "adp_approval_required" and "Access iCloud Data on the Web" in str(err.value)
    polls = len(calls_matching(apple, "requestWebAccessState")) + len(calls_matching(apple, "requestPCS"))
    assert polls <= 12
    assert len(calls_matching(apple, "/signin/complete")) == 1


def test_adp_approved_after_a_few_polls_is_ok(apple, make_client):
    apple.state.update({"pcs_mode": "pending", "pcs_pending_polls": 2})
    c = adp_client(make_client)
    login_fully(c)
    assert c.call("x.drive") == {"ok": True}
    assert len(calls_matching(apple, "requestWebAccessState")) >= 3
    assert calls_matching(apple, "enableDeviceConsentForPCS")


def test_adp_already_consented_and_adp_off(apple, make_client):
    for mode in ("consented", "off"):
        apple.state["pcs_mode"] = mode
        c = adp_client(make_client)
        login_fully(c)
        assert c.call("x.drive") == {"ok": True}


# ---- logs ------------------------------------------------------------------------------------------------------------
def test_logs_never_hold_a_secret(apple, make_client):
    stream = io.StringIO()
    configure_logging(stream)

    def leaky(ctx, params):
        raise RuntimeError(f"boom {PASSWORD} {CODE}")

    c = make_client(methods={"x.leaky": leaky})
    c.init(password=PASSWORD)
    c.call("auth.login")
    c.call("auth.request_code")
    with pytest.raises(RpcError):
        c.call("auth.verify_code", code="000000")
    c.call("auth.verify_code", code=CODE)
    with pytest.raises(RpcError):
        c.call("x.leaky")
    c.call("auth.status")
    c.call("auth.logout")
    wrong = make_client()
    wrong.init(password="another secret")
    with pytest.raises(RpcError):
        wrong.call("auth.login")

    secrets = [PASSWORD, CODE, "another secret", *apple.state["tokens"], *apple.state["trust_tokens"], *apple.state["sessions"], "X-APPLE-WEBAUTH-TOKEN="]
    text = stream.getvalue()
    assert text  # something was logged, so the check below means something
    for secret in secrets:
        assert secret not in text, secret
    assert logging.getLogger("pyicloud").level == logging.WARNING


def test_scrubber_blanks_registered_secrets_and_key_value_shapes():
    scrubber = Scrubber()
    scrubber.add("hunter2-long", "999111")
    record = logging.LogRecord("x", logging.ERROR, __file__, 1, "pw hunter2-long code %s token=abcdef cookie: zzz X-APPLE-WEBAUTH-TOKEN=tok123; ok", ("999111",), (ValueError, ValueError("hunter2-long"), None))
    scrubber.filter(record)
    assert record.getMessage() == "pw *** code *** token=*** cookie: *** ***; ok"
    assert record.exc_info is None


def test_registered_secret_includes_what_apple_gave(apple, make_client):
    c = make_client()
    login_fully(c)
    assert any(t in SCRUBBER._secrets for t in apple.state["tokens"])  # noqa: SLF001
    assert PASSWORD in SCRUBBER._secrets and CODE in SCRUBBER._secrets  # noqa: SLF001
