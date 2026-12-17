"""Authentication against Apple through pyicloud, with the rules of ``src/vps/protocol.ts``:

- ``auth.status`` never starts an SRP login and never asks for a code: it only validates the cached session token.
- ``auth.login`` reuses a valid trusted session; otherwise it runs SRP and, when Apple wants 2FA, stops there without
  asking for a code (pyicloud would send one by itself during the login; that is held back here).
- ``auth.request_code`` is the only call that makes Apple deliver a code. When pyicloud cannot open Apple's trusted-device
  bridge (``PyiCloudTrustedDevicePromptException``, no SMS route), the sign-in prompt Apple already pushed to the devices
  ("Allow", then a 6-digit code) is used: that code is checked on the legacy trusted-device endpoint.
- Service calls refresh the session by its token at most once per ``REFRESH_INTERVAL`` seconds, never by SRP.
"""

from __future__ import annotations

import re
import time
from datetime import datetime, timezone
from typing import Any, Callable

import pyicloud.base as pyicloud_base
from pyicloud import PyiCloudService
from pyicloud import exceptions as pe

from .errors import SidecarError, map_exception
from .logs import SCRUBBER, log

# Advanced Data Protection: the default is 10 retries x 5 s, twice (about 100 s). A call must not block that long.
pyicloud_base.PCS_MAX_RETRIES = 3

REFRESH_INTERVAL = 15 * 60
_CODE = re.compile(r"[0-9]{6}", re.ASCII)
_DELIVERIES = ("trusted_device", "sms", "security_key", "unknown")
DEVICE_PROMPT_NOTICE = ("Apple sent a sign-in request to your Apple devices (iPhone, iPad, Mac). Tap Allow, then type the "
                        "6-digit code it shows. Nothing on the devices? Ask for the code by SMS.")


class ICloudService(PyiCloudService):
    """PyiCloudService plus three hooks the sidecar needs: hold back automatic code delivery during a login, and remember
    why a token validation or a code verification failed (pyicloud swallows both)."""

    hold_code_requests = False
    last_validate_error: BaseException | None = None
    last_verify_error: BaseException | None = None

    def request_2fa_code(self) -> bool:
        if self.hold_code_requests:
            return False
        return super().request_2fa_code()

    def _validate_token(self) -> Any:
        self.last_validate_error = None
        try:
            return super()._validate_token()
        except pe.PyiCloudAPIResponseException as exc:
            self.last_validate_error = exc
            raise

    def _validate_trusted_device_code(self, code: str) -> None:
        self.last_verify_error = None
        try:
            super()._validate_trusted_device_code(code)
        except Exception as exc:
            self.last_verify_error = exc
            raise

    def _validate_sms_code(self, code: str) -> None:
        self.last_verify_error = None
        try:
            super()._validate_sms_code(code)
        except Exception as exc:
            self.last_verify_error = exc
            raise


def _needs_login() -> SidecarError:
    return SidecarError("needs_login", "The iCloud session expired. Sign in again on the /auth page.")


class AuthManager:
    def __init__(self, api: ICloudService, password: str | None, clock: Callable[[], float] = time.monotonic) -> None:
        self.api = api
        self.password = password or None
        self._clock = clock
        self._last_refresh: float | None = None
        self._code_sent = False
        self._device_prompt = False  # the bridge failed: the code is the one Apple showed on the devices
        if self.password:
            SCRUBBER.add(self.password)

    # -- helpers --------------------------------------------------------------------------------------------------
    @property
    def _token(self) -> str | None:
        return self.api.session.data.get("session_token") or None

    def _delivery(self) -> str:
        try:
            method = self.api.two_factor_delivery_method
        except Exception:  # noqa: BLE001 - delivery is informational
            method = "unknown"
        return method if method in _DELIVERIES else "unknown"

    def _needs_2fa(self) -> dict[str, Any]:
        delivery = self._delivery()
        notice = self.api.two_factor_delivery_notice
        if delivery == "security_key":
            notice = notice or "This account only offers a security key, which this server cannot use."
        elif delivery == "trusted_device" and self._device_prompt:
            notice = DEVICE_PROMPT_NOTICE
        elif delivery == "trusted_device":
            notice = notice or ("A code was sent to your trusted devices." if self._code_sent
                                else "Ask for a code: it will appear on your trusted devices.")
        elif delivery == "sms":
            notice = notice or ("A code was sent by SMS to your trusted phone number." if self._code_sent
                                else "Ask for a code: it will be sent by SMS to your trusted phone number.")
        else:
            notice = notice or "Ask for a code, then type the 6 digits."
        return {"state": "needs_2fa", "delivery": delivery, "deliveryNotice": notice, "message": "Apple asks for a two-factor code."}

    def _remember_secrets(self) -> None:
        data = self.api.session.data
        SCRUBBER.add(*(data.get(k) for k in ("session_token", "trust_token", "scnt", "session_id", "grant_code")))
        try:
            SCRUBBER.add(*(c.value for c in self.api.session.cookies))
        except Exception:  # noqa: BLE001
            pass

    def _ok(self) -> dict[str, Any]:
        self._remember_secrets()
        return {"state": "ok", "trusted": bool(self.api.is_trusted_session)}

    def _challenge_open(self) -> bool:
        return bool(self.api._requires_mfa)  # noqa: SLF001

    # -- auth.status ----------------------------------------------------------------------------------------------
    def status(self) -> dict[str, Any]:
        api = self.api
        if self._challenge_open():
            return self._needs_2fa()
        if not self._token and not self.password:
            return {"state": "not_set_up", "message": "No Apple ID password is stored. Run setup --mode vps."}
        kept = (api.data, api._webservices, api.params.get("dsid"))  # noqa: SLF001
        state = api.get_auth_status()
        if state.get("authenticated"):
            if state.get("trusted_session") and not state.get("requires_2fa") and not state.get("requires_2sa"):
                return self._ok()
            self._code_sent = False
            return self._needs_2fa()
        failure = api.last_validate_error
        if failure is not None:
            err = map_exception(failure)
            if err.kind == "apple_unavailable":
                # A 5xx says nothing about the token: put back what get_auth_status() cleared.
                api.data, api._webservices = kept[0], kept[1]  # noqa: SLF001
                if kept[2] is not None:
                    api.params["dsid"] = kept[2]
                out: dict[str, Any] = {"state": "apple_unavailable", "message": err.message}
                if err.retry_after is not None:
                    out["retryAfter"] = err.retry_after
                return out
        return {"state": "needs_login", "message": "No valid iCloud session. Sign in again on the /auth page."}

    # -- auth.login -----------------------------------------------------------------------------------------------
    def login(self, password: str | None = None) -> dict[str, Any]:
        api = self.api
        if password is not None:
            if not isinstance(password, str) or password == "":
                raise SidecarError("invalid_params", "password must be a non-empty string.")
            self.password = password
            api._password_raw = password  # noqa: SLF001
            SCRUBBER.add(password)
        if not self.password and not self._token:
            raise SidecarError("not_set_up", "No Apple ID password is stored. Run setup --mode vps.")
        self._code_sent = False
        self._device_prompt = False
        api.hold_code_requests = True
        try:
            api.authenticate()
        except pe.PyiCloudAccountLockedException:
            raise
        except pe.PyiCloudFailedLoginException as exc:
            if not self.password:
                raise SidecarError("not_set_up", "No Apple ID password is stored. Run setup --mode vps.") from exc
            raise
        finally:
            api.hold_code_requests = False
        if self._challenge_open():
            return self._needs_2fa()
        self._last_refresh = None
        return self._ok()

    # -- auth.request_code ----------------------------------------------------------------------------------------
    def request_code(self, sms: bool = False) -> dict[str, Any]:
        api = self.api
        if not self._challenge_open() and not api._auth_data:  # noqa: SLF001
            current = self.status()
            if current["state"] != "needs_2fa":
                if current["state"] in ("needs_login", "not_set_up"):
                    raise SidecarError(current["state"], "No sign-in is in progress. Sign in first.")
                return current
            # New process, untrusted session left by an earlier login: load the challenge options (no code is sent).
            api._auth_data = api._get_mfa_auth_options()  # noqa: SLF001
            api._requires_mfa = True  # noqa: SLF001
        if api._auth_data.get("fsaChallenge") or api.security_key_names:  # noqa: SLF001
            has_other = api._trusted_phone_number() is not None or api._supports_trusted_device_bridge()  # noqa: SLF001
            if not has_other:
                raise SidecarError("unsupported", "This Apple ID can only verify with a security key, which this server cannot use. "
                                                  "Add a trusted phone number or use trusted devices in the Apple ID settings.")
        try:
            if sms and self._sms_route():
                api._request_sms_2fa_code()  # noqa: SLF001
                self._device_prompt = False
            else:
                try:
                    sent = api.request_2fa_code()
                except pe.PyiCloudTrustedDevicePromptException as exc:
                    # pyicloud could not open Apple's trusted-device bridge and had no SMS route to fall back to. Apple
                    # already pushed the sign-in prompt to the devices: use that code (legacy verifier), like pyicloud's CLI
                    # does after a failed code request. Never a dead end: SMS stays available.
                    cause = exc.__cause__
                    log.warning("trusted-device bridge unavailable (%s: %s%s); using the code shown on the devices",
                                type(exc).__name__, exc, f"; cause {type(cause).__name__}" if cause is not None else "")
                    api.use_existing_trusted_device_code()
                    self._device_prompt = True
                else:
                    self._device_prompt = False
                    if not sent:
                        if api.two_factor_delivery_method == "security_key":
                            raise SidecarError("unsupported", "This Apple ID can only verify with a security key, which this server cannot use.")
                        # No bridge and no SMS mode: Apple already showed the code on the trusted devices (legacy route).
                        api.use_existing_trusted_device_code()
        except pe.PyiCloudNoTrustedNumberAvailable as exc:
            raise SidecarError("unsupported", "This Apple ID has no trusted phone number to send a code to.") from exc
        self._code_sent = True
        return self._needs_2fa()

    def _sms_route(self) -> bool:
        """True when a code can go by SMS. Apple's web client offers "text me" for any trusted phone number, even when the
        challenge's default is the devices (pushMode "push", or the bridge): the challenge is then switched to SMS, so the
        request and the later verification both say mode "sms"."""
        api = self.api
        if api._can_request_sms_2fa_code():  # noqa: SLF001
            return True
        phone = api._trusted_phone_number()  # noqa: SLF001
        if phone is None:
            return False
        entry: dict[str, Any] = {"id": phone.device_id, "pushMode": "sms"}
        if phone.non_fteu is not None:
            entry["nonFTEU"] = phone.non_fteu
        api._auth_data["trustedPhoneNumber"] = entry  # noqa: SLF001
        api._auth_data["mode"] = "sms"  # noqa: SLF001
        return True

    # -- auth.verify_code -----------------------------------------------------------------------------------------
    def verify_code(self, code: Any) -> dict[str, Any]:
        if not isinstance(code, str) or not _CODE.fullmatch(code.strip()):
            raise SidecarError("invalid_params", "The code must be exactly 6 digits.")
        code = code.strip()
        SCRUBBER.add(code)
        api = self.api
        if not self._challenge_open() and not self._token:
            raise SidecarError("needs_login", "No sign-in is in progress. Sign in first.")
        stale = SidecarError("bad_code", "Apple refused the code or the challenge expired. Request a new code and try again.")
        api.last_verify_error = None
        try:
            accepted = api.validate_2fa_code(code)
        except (pe.PyiCloudNoTrustedNumberAvailable, pe.PyiCloudTrustedDeviceVerificationException) as exc:
            raise stale from exc
        if not accepted:
            failure = api.last_verify_error
            if failure is not None and map_exception(failure).kind == "apple_unavailable":
                raise map_exception(failure)
            raise stale
        self._code_sent = False
        self._device_prompt = False
        out = self._ok()
        out["trusted_at"] = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
        return out

    # -- auth.logout ----------------------------------------------------------------------------------------------
    def logout(self) -> None:
        api = self.api
        try:
            api.logout(keep_trusted=False, all_sessions=False, clear_local_session=True)
        except Exception as exc:  # noqa: BLE001 - always end with a clean local state
            log.info("remote logout failed: %s", type(exc).__name__)
        try:
            api.session.clear_persistence(remove_files=True)
        except Exception as exc:  # noqa: BLE001
            log.warning("could not clear the session: %s", type(exc).__name__)
        api._clear_authenticated_state()  # noqa: SLF001
        self._code_sent = False
        self._device_prompt = False
        self._last_refresh = None

    # -- service calls --------------------------------------------------------------------------------------------
    def session_ready(self) -> None:
        """Raises unless a service call may go ahead. Loads the account data from the cached token the first time."""
        api = self.api
        if self._challenge_open():
            raise SidecarError("needs_2fa", "Apple asks for a two-factor code. Finish signing in on the /auth page.")
        if not self._token:
            if not self.password:
                raise SidecarError("not_set_up", "No Apple ID password is stored. Run setup --mode vps.")
            raise _needs_login()
        if not api.data or not api.webservices:
            self.silent_refresh()

    def may_refresh(self) -> bool:
        return self._last_refresh is None or self._clock() - self._last_refresh >= REFRESH_INTERVAL

    def silent_refresh(self) -> None:
        """Renews the account data from the session token. Never SRP, never a code request."""
        self._last_refresh = self._clock()
        if not self._token:
            raise _needs_login()
        try:
            self.api._authenticate_with_token()  # noqa: SLF001
        except pe.PyiCloudAccountLockedException:
            raise
        except pe.PyiCloudFailedLoginException as exc:
            raise _needs_login() from exc
        except pe.PyiCloud2FARequiredException as exc:
            raise SidecarError("needs_2fa", "Apple asks for a two-factor code. Sign in again on the /auth page.") from exc
        self._remember_secrets()
