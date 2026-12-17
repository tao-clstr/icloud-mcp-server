"""Fake Apple sign-in: a real SRP-6a server (the password is really checked), HSA2 2FA, session trust, accountLogin,
validate, logout and the ADP (PCS) consent endpoints. Nothing here touches the network.

``register(apple)`` installs the routes and sets the defaults of ``apple.state``. Switches a test can flip (all in
``apple.state``; keys starting with ``_`` are internal and never serialised):

  account                  expected accountName (lower case Apple ID); None accepts any
  password                 the password the SRP verifier is built from
  code                     the 2FA code Apple accepts
  require_2fa              True: an unknown device gets a 409 HSA2 challenge (default); False: signs in directly
  two_fa_mode              "sms" (default: trusted phone, pushMode sms), "push" (trusted devices, code shown there, no
                           bridge route), "bridge" (like "push", plus the HSA2 trusted-device bridge boot data Apple's web
                           client gets: pyicloud then opens the bridge websocket, see bridge_ws), "security_key"
                           (fsaChallenge, no phone)
  bridge_ws                "unreachable" (default): the bridge websocket cannot be opened (router.install replaces pyicloud's
                           websocket client, so nothing reaches the network); pyicloud then raises
                           PyiCloudTrustedDevicePromptException, as seen on 2026-12-17
  device_prompts           counter: sign-in prompts Apple pushed to the trusted devices by itself ("push" and "bridge" modes
                           push one at every 409 of signin/complete, like the real HSA2 flow)
  srp_protocol             "s2k" (default) or "s2k_fo"
  srp_iterations           PBKDF2 rounds (small, to keep tests fast)
  signin_init_status       e.g. 503: signin/init answers that status
  signin_init_drop_salt    signin/init answers without "salt" (the pyicloud KeyError seen on 2026-12-11)
  account_locked           signin/complete answers the "account locked" service error
  code_expired             the code endpoints refuse every code (stale challenge)
  accept_with_409          the trusted-device code endpoint answers 409 with securityCode.valid (how Apple accepts a bridge code)
  validate_status          401/421: /validate answers that status (the token expired as far as validate is concerned)
  account_login_status     e.g. 503: accountLogin answers that status
  pcs_mode                 "off" (no ADP, default), "consented", "pending" (consent granted after pcs_pending_polls
                           requestWebAccessState calls), "never" (the iPhone approval never comes)
  tokens / trust_tokens / sessions   server-side session tables (JSON-able, so a launcher can persist them)
"""

from __future__ import annotations

import base64
import hashlib
import itertools
import os
from typing import Any

import srp
import srp._pysrp as pysrp
from pyicloud.srp_password import SrpPassword, SrpProtocolType

from . import router

IDMSA = "idmsa.apple.com"
SETUP_HOSTS = ("setup.icloud.com", "setup.icloud.com.cn")
AUTH = "/appleauth/auth"
SETUP = "/setup/ws/1"
_ids = itertools.count(1)


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _header(req: router.FakeRequest, name: str) -> str | None:
    for key, value in req.headers.items():
        if key.lower() == name.lower():
            return value
    return None


def _cookie(req: router.FakeRequest, name: str) -> str | None:
    for part in (_header(req, "Cookie") or "").split(";"):
        key, _, value = part.strip().partition("=")
        if key == name:
            return value
    return None


def _service_error(status: int, code: str, message: str) -> tuple:
    return status, {"serviceErrors": [{"code": code, "message": message}]}


def defaults() -> dict[str, Any]:
    return {
        "account": None, "password": "correct horse battery", "code": "123456", "require_2fa": True, "two_fa_mode": "sms",
        "srp_protocol": "s2k", "srp_iterations": 1000, "signin_init_status": None, "signin_init_drop_salt": False,
        "account_locked": False, "code_expired": False, "accept_with_409": False, "validate_status": None,
        "account_login_status": None, "pcs_mode": "off", "pcs_pending_polls": 2, "bridge_ws": "unreachable", "device_prompts": 0,
        "tokens": {}, "trust_tokens": [], "sessions": {}, "sms_requests": 0, "verified_sessions": [], "_pcs_polls": 0, "_srp": {},
    }


def _new_token(apple: router.FakeApple, *, trusted: bool) -> str:
    token = f"tok-{next(_ids)}-{os.urandom(6).hex()}"
    apple.state["tokens"][token] = {"trusted": trusted}
    return token


def _session_headers(apple: router.FakeApple, token: str, session_id: str | None = None) -> dict[str, Any]:
    session_id = session_id or f"sess-{next(_ids)}-{os.urandom(4).hex()}"
    apple.state["sessions"][session_id] = token
    return {"X-Apple-Session-Token": token, "X-Apple-ID-Session-Id": session_id, "scnt": f"scnt-{os.urandom(6).hex()}",
            "X-Apple-ID-Account-Country": "FRA"}


def _account_data(apple: router.FakeApple, token: str) -> dict[str, Any]:
    from tests.fake_apple import services  # noqa: PLC0415 - sibling package, imported late

    trusted = bool(apple.state["tokens"][token]["trusted"])
    webservices: dict[str, Any] = {
        "account": {"url": "https://p01-accountws.icloud.com:443", "status": "active"},
        "ckdatabasews": {"url": "https://p01-ckdatabasews.icloud.com:443", "status": "active"},
    }
    webservices.update(services.webservices())
    return {
        "dsInfo": {"dsid": "1234567890", "hsaVersion": 2, "hsaEnabled": True, "fullName": "Fake User", "appleId": "fake@icloud.com"},
        "hsaChallengeRequired": not trusted, "hsaTrustedBrowser": trusted,
        "webservices": webservices, "apps": {}, "termsUpdateNeeded": False,
    }


def _auth_options(apple: router.FakeApple) -> dict[str, Any]:
    mode = apple.state["two_fa_mode"]
    phone = {"id": 1, "numberWithDialCode": "+33 6 ** ** ** 12", "obfuscatedNumber": "** ** ** 12", "lastTwoDigits": "12",
             "pushMode": "sms" if mode == "sms" else "push", "nonFTEU": True}
    options: dict[str, Any] = {"authenticationType": "hsa2", "securityCode": {"length": 6}}
    if mode == "security_key":
        options["fsaChallenge"] = {"challenge": "Y2hhbGxlbmdl", "keyHandles": ["a2V5"], "rpId": "apple.com"}
        options["keyNames"] = ["Fake key"]
        return options
    options["trustedPhoneNumbers"] = [phone]
    options["trustedPhoneNumber"] = phone
    options["mode"] = "push" if mode == "bridge" else mode
    if mode == "bridge":
        # The shape pyicloud's Hsa2BootContext reads (direct.twoSV), as in the boot_args of Apple's HTML sign-in shell.
        options["direct"] = {
            "authInitialRoute": "auth/bridge/step", "hasTrustedDevices": True,
            "twoSV": {
                "authFactors": ["trusted_device", "sms"], "sourceAppId": "1159",
                "bridgeInitiateData": {"apnsTopic": "com.apple.idmsauthwidget", "webSocketUrl": "websocket.push.apple.com",
                                       "apnsEnvironment": "production"},
                "phoneNumberVerification": {"trustedPhoneNumber": phone, "trustedPhoneNumbers": [phone]},
            },
        }
    return options


def register(apple: router.FakeApple) -> None:
    for key, value in defaults().items():
        apple.state.setdefault(key, value)
    st = apple.state

    @apple.route("GET", IDMSA, AUTH + r"/authorize/signin")
    def authorize(req: router.FakeRequest) -> tuple:
        return 200, {}

    # ---- SRP -------------------------------------------------------------------------------------------------------
    @apple.route("POST", IDMSA, AUTH + r"/signin/init")
    def signin_init(req: router.FakeRequest) -> tuple:
        if st["signin_init_status"]:
            return int(st["signin_init_status"]), {"error": "service unavailable"}
        body = req.json() or {}
        name = body.get("accountName")
        if st["account"] and name != st["account"]:
            return _service_error(401, "-20101", "Your Apple ID or password was incorrect.")
        offered = body.get("protocols") or ["s2k"]
        protocol = st["srp_protocol"] if st["srp_protocol"] in offered else offered[0]
        salt = os.urandom(16)
        derived = SrpPassword(st["password"])
        derived.set_encrypt_info(salt, int(st["srp_iterations"]), 32, SrpProtocolType(protocol))
        # Same flags as the client side (pyicloud sets them before every SRP exchange).
        srp.rfc5054_enable()
        srp.no_username_in_x()
        n_value, g_value = pysrp.get_ng(srp.NG_2048, None, None)
        x = pysrp.gen_x(hashlib.sha256, salt, "", derived.encode())
        verifier_value = pysrp.long_to_bytes(pow(g_value, x, n_value))
        verifier = srp.Verifier(name, salt, verifier_value, base64.b64decode(body["a"]), hash_alg=srp.SHA256, ng_type=srp.NG_2048)
        _, b_public = verifier.get_challenge()
        if b_public is None:
            return _service_error(401, "-20101", "bad A")
        st["_srp"][name] = verifier
        payload = {"iteration": int(st["srp_iterations"]), "salt": _b64(salt), "protocol": protocol, "b": _b64(b_public), "c": f"c-{os.urandom(4).hex()}"}
        if st["signin_init_drop_salt"]:
            payload.pop("salt")
        return 200, payload

    @apple.route("POST", IDMSA, AUTH + r"/signin/complete")
    def signin_complete(req: router.FakeRequest) -> tuple:
        body = req.json() or {}
        name = body.get("accountName")
        verifier = st["_srp"].pop(name, None)
        if verifier is None:
            return _service_error(401, "-20101", "No sign-in in progress.")
        if st["account_locked"]:
            return _service_error(403, "-20209", "This Apple ID has been locked for security reasons.")
        h_amk = verifier.verify_session(base64.b64decode(body.get("m1", "")))
        if h_amk is None or base64.b64decode(body.get("m2", "")) != h_amk:
            return _service_error(401, "-20101", "Your Apple ID or password was incorrect.")
        trusted = (not st["require_2fa"]) or any(t in st["trust_tokens"] for t in body.get("trustTokens") or [])
        token = _new_token(apple, trusted=trusted)
        headers = _session_headers(apple, token)
        if trusted:
            if st["trust_tokens"]:
                headers["X-Apple-TwoSV-Trust-Token"] = st["trust_tokens"][-1]
            return 200, {}, headers
        headers["X-Apple-TwoSV-Trust-Eligible"] = "true"
        if st["two_fa_mode"] in ("push", "bridge"):
            st["device_prompts"] += 1  # Apple shows "Allow" and then the code on the trusted devices without being asked
        return 409, {"authType": "hsa2"}, headers

    # ---- 2FA -------------------------------------------------------------------------------------------------------
    @apple.route("GET", IDMSA, AUTH)
    def options(req: router.FakeRequest) -> tuple:
        return 200, _auth_options(apple)

    @apple.route("PUT", IDMSA, AUTH + r"/verify/phone")
    def verify_phone_request(req: router.FakeRequest) -> tuple:
        st["sms_requests"] += 1
        return 200, {"mode": "sms", "trustedPhoneNumber": _auth_options(apple).get("trustedPhoneNumber")}

    def _check_code(req: router.FakeRequest, *, with_409: bool) -> tuple:
        body = req.json() or {}
        code = (body.get("securityCode") or {}).get("code")
        if st["code_expired"] or code != st["code"]:
            return 400, {"service_errors": [{"code": "-21669", "message": "Incorrect verification code."}], "hasError": True}
        session_id = _header(req, "X-Apple-ID-Session-Id")
        if session_id and session_id not in st["verified_sessions"]:
            st["verified_sessions"].append(session_id)
        if with_409:
            return 409, {"authType": "hsa2", "securityCode": {"valid": True}}
        return 204, ""

    @apple.route("POST", IDMSA, AUTH + r"/verify/trusteddevice/securitycode")
    def verify_trusted_device(req: router.FakeRequest) -> tuple:
        return _check_code(req, with_409=bool(st["accept_with_409"]))

    @apple.route("POST", IDMSA, AUTH + r"/verify/phone/securitycode")
    def verify_phone(req: router.FakeRequest) -> tuple:
        if (req.json() or {}).get("mode") != "sms":
            return 400, {"service_errors": [{"code": "-21669", "message": "Incorrect verification code."}], "hasError": True}
        if not st["sms_requests"]:
            return 400, {"service_errors": [{"code": "-21669", "message": "No code was sent."}], "hasError": True}
        return _check_code(req, with_409=False)

    @apple.route("GET", IDMSA, AUTH + r"/2sv/trust")
    def trust(req: router.FakeRequest) -> tuple:
        session_id = _header(req, "X-Apple-ID-Session-Id")
        if not session_id or session_id not in st["verified_sessions"]:
            return 400, {"error": "code not verified"}
        trust_token = f"trust-{os.urandom(8).hex()}"
        st["trust_tokens"].append(trust_token)
        token = _new_token(apple, trusted=True)
        headers = _session_headers(apple, token, session_id)
        headers["X-Apple-TwoSV-Trust-Token"] = trust_token
        return 204, "", headers

    # ---- setup.icloud.com ------------------------------------------------------------------------------------------
    for host in SETUP_HOSTS:
        _register_setup(apple, host)


def _register_setup(apple: router.FakeApple, host: str) -> None:
    st = apple.state

    @apple.route("POST", host, SETUP + r"/accountLogin")
    def account_login(req: router.FakeRequest) -> tuple:
        if st["account_login_status"]:
            return int(st["account_login_status"]), {"error": "unavailable"}
        token = (req.json() or {}).get("dsWebAuthToken")
        if token not in st["tokens"]:
            return 421, {"error": "Invalid session token"}
        cookie = f"X-APPLE-WEBAUTH-TOKEN={token}; Domain=.icloud.com; Path=/; Max-Age=2592000"
        return 200, _account_data(apple, token), {"Set-Cookie": [cookie]}

    @apple.route("POST", host, SETUP + r"/validate")
    def validate(req: router.FakeRequest) -> tuple:
        if st["validate_status"]:
            return int(st["validate_status"]), {"error": "Invalid session token"}
        token = _cookie(req, "X-APPLE-WEBAUTH-TOKEN")
        if token not in st["tokens"]:
            return 421, {"error": "Invalid session token"}
        return 200, _account_data(apple, token)

    @apple.route("POST", host, SETUP + r"/logout")
    def logout(req: router.FakeRequest) -> tuple:
        st["tokens"].pop(_cookie(req, "X-APPLE-WEBAUTH-TOKEN"), None)
        return 200, {"success": True}

    # ---- ADP / PCS -------------------------------------------------------------------------------------------------
    def _consented() -> bool:
        mode = st["pcs_mode"]
        if mode == "consented":
            return True
        if mode == "pending":
            return st["_pcs_polls"] > int(st["pcs_pending_polls"])
        return False

    @apple.route("POST", host, SETUP + r"/requestWebAccessState")
    def web_access_state(req: router.FakeRequest) -> tuple:
        st["_pcs_polls"] += 1
        if st["pcs_mode"] == "off":
            return 200, {"isICDRSDisabled": False}
        return 200, {"isICDRSDisabled": True, "isDeviceConsentedForPCS": _consented()}

    @apple.route("POST", host, SETUP + r"/enableDeviceConsentForPCS")
    def enable_consent(req: router.FakeRequest) -> tuple:
        return 200, {"isDeviceConsentNotificationSent": True}

    @apple.route("POST", host, SETUP + r"/requestPCS")
    def request_pcs(req: router.FakeRequest) -> tuple:
        if st["pcs_mode"] == "off" or _consented():
            return 200, {"status": "success", "message": "PCS cookies are ready."}
        return 200, {"status": "failure", "message": "Requested the device to upload cookies."}
