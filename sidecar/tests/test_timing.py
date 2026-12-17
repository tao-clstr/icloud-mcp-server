"""The timing of CloudKit calls: one log line each, with the endpoint and the duration, never content."""

from __future__ import annotations

import logging

from icloud_mcp_sidecar import timing


class FakeSession:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def request(self, method, url, *args, **kwargs):
        self.calls.append(url)
        return "response"


def test_describe_names_container_scope_and_endpoint_only():
    url = "https://p10-ckdatabasews.icloud.com/database/1/com.apple.reminders/production/private/changes/zone?dsid=1&token=SECRET"
    assert timing.describe(url) == "reminders private/changes/zone"
    assert timing.describe("https://p10-ckdatabasews.icloud.com/database/1/com.apple.notes/production/shared/records/query") == "notes shared/records/query"
    assert timing.describe("https://setup.icloud.com/setup/ws/1/accountLogin") is None
    assert timing.describe("https://p10-ckdatabasews.icloud.com/database/1/short") is None


def test_install_logs_each_cloudkit_call_and_passes_the_result_through(caplog):
    session = FakeSession()
    timing.install(session)
    with caplog.at_level(logging.INFO, logger="icloud_mcp_sidecar"):
        assert session.request("POST", "https://x.icloud.com/database/1/com.apple.reminders/production/private/records/query?a=SECRET") == "response"
        assert session.request("GET", "https://x.icloud.com/setup/ws/1/validate") == "response"
    lines = [r.getMessage() for r in caplog.records if r.name == "icloud_mcp_sidecar"]
    assert len(lines) == 1 and lines[0].startswith("apple call=reminders private/records/query ms=")
    assert "SECRET" not in lines[0]
    assert len(session.calls) == 2
