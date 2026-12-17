"""The cache of the Reminders reads (``ops/reminders_cache.py``), against the in-process fake Apple.

What is counted is the HTTP traffic the fake sees: a hot read makes none, a stale one makes one cheap "anything changed?" call, a write
drops the snapshots, and the lists catch up by sync-token delta instead of paging the whole zone again.
"""

from __future__ import annotations

import pytest
from pyicloud.services.reminders.exceptions import RemindersApiError, RemindersAuthError
from pyicloud.services.reminders.models import RemindersList

from icloud_mcp_sidecar.errors import SidecarError
from icloud_mcp_sidecar.ops import reminders_cache
from tests.fake_apple.services import reminders as fake
from tests.ops_harness_cloudkit import captured_logs, world  # noqa: F401 - fixtures

PERSONAL, SHOPPING = fake.LIST_PERSONAL, fake.LIST_SHOPPING
PLUMBER, MILK = fake.REM_PLUMBER, fake.REM_MILK


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


@pytest.fixture
def clock(monkeypatch):
    ticking = Clock()
    monkeypatch.setattr(reminders_cache, "_now", ticking)
    return ticking


def traffic(w):
    """(changes/zone, records/query, zones/list) calls the fake has seen so far."""
    return tuple(fake.calls_to(w.apple, end) for end in ("private/changes/zone", "private/records/query", "zones/list"))


def titles(result):
    return {r["id"]: r["title"] for r in result["reminders"]}


def cache_of(w):
    return reminders_cache.cache_of(w.api.reminders)


# ---- first fill ---------------------------------------------------------------------------------------------------------
def test_first_fill_reads_the_lists_by_query_and_never_pages_the_zone(world, clock):
    result = world.call("reminders.list_lists")
    assert [item["id"] for item in result["lists"]] == [PERSONAL, SHOPPING]
    changes, queries, zones = traffic(world)
    assert changes == 0                     # the whole change feed is not walked
    assert queries == 1 + 2                 # the Lists query, then one snapshot per live list
    assert zones == 1                       # the shared zones, once


def test_first_fill_falls_back_to_paging_when_apple_refuses_the_lists_query(world, clock):
    world.reminders["lists_query"] = "fail"
    world.reminders["page_size"] = 2
    result = world.call("reminders.list_lists")
    assert [item["id"] for item in result["lists"]] == [PERSONAL, SHOPPING]
    assert traffic(world)[0] >= 2           # the change feed, page by page
    assert cache_of(world).lists_token and cache_of(world).lists_token.startswith("seq-")


def test_first_fill_falls_back_to_paging_when_the_lists_query_is_empty(world, clock):
    world.reminders["lists_query"] = "empty"
    assert [item["id"] for item in world.call("reminders.list_lists")["lists"]] == [PERSONAL, SHOPPING]
    assert traffic(world)[0] >= 1


# ---- hot reads ----------------------------------------------------------------------------------------------------------
def test_a_read_inside_the_ttl_makes_no_call_to_apple(world, clock):
    first = world.call("reminders.list")
    before = len(world.apple.calls)
    clock.advance(reminders_cache.TTL_SECONDS - 1)
    assert world.call("reminders.list") == first
    assert world.call("reminders.list_lists")["lists"][0]["count"] == 4
    assert world.call("reminders.list_tags")["tags"]
    assert len(world.apple.calls) == before


def test_other_filters_and_completed_reminders_are_cached_separately(world, clock):
    world.call("reminders.list")
    queries = traffic(world)[1]
    world.call("reminders.list", include_completed=True)
    assert traffic(world)[1] == queries + 2   # one more snapshot per list: completed ones are another read
    queries = traffic(world)[1]
    world.call("reminders.list", include_completed=True)
    world.call("reminders.list", list_id=SHOPPING)
    assert traffic(world)[1] == queries


# ---- after the TTL ------------------------------------------------------------------------------------------------------
def test_after_the_ttl_one_cheap_call_renews_an_unchanged_cache(world, clock):
    first = world.call("reminders.list")
    changes, queries, zones = traffic(world)
    clock.advance(reminders_cache.TTL_SECONDS + 1)
    assert world.call("reminders.list") == first
    assert traffic(world) == (changes + 1, queries, zones)
    clock.advance(10)                                  # renewed: quiet again
    before = len(world.apple.calls)
    world.call("reminders.list")
    assert len(world.apple.calls) == before


def test_a_change_made_elsewhere_shows_up_after_the_ttl_and_not_before(world, clock):
    assert titles(world.call("reminders.list"))[PLUMBER] == "Appeler le plombier"
    fake.external_edit(world.apple, PLUMBER, TitleDocument=fake.title_field("Appeler le plombier demain"))
    clock.advance(reminders_cache.TTL_SECONDS - 1)
    assert titles(world.call("reminders.list"))[PLUMBER] == "Appeler le plombier"           # still inside the window
    clock.advance(2)
    assert titles(world.call("reminders.list"))[PLUMBER] == "Appeler le plombier demain"    # one check, then a re-read
    assert titles(world.call("reminders.list"))[PLUMBER] == "Appeler le plombier demain"


def test_a_list_added_or_deleted_elsewhere_arrives_by_delta_not_by_paging(world, clock):
    world.call("reminders.list_lists")
    changes_before = traffic(world)[0]
    fake.external_add(world.apple, fake.new_list("List/5A0F6C1E-1111-4000-8000-000000000009", "Voyage"))
    fake.external_edit(world.apple, SHOPPING, Deleted={"type": "INT64", "value": 1})
    clock.advance(reminders_cache.TTL_SECONDS + 1)
    names = [item["name"] for item in world.call("reminders.list_lists")["lists"]]
    assert names == ["Personnel", "Voyage"]
    assert traffic(world)[0] == changes_before + 2     # the check, then the list delta: two small calls, no history replay
    assert cache_of(world).lists_token == f"seq-{world.reminders['seq']}"


def test_a_failed_check_counts_as_a_change_and_never_as_an_error(world, clock, monkeypatch):
    world.call("reminders.list")
    clock.advance(reminders_cache.TTL_SECONDS + 1)
    raw = world.api.reminders._raw
    real = raw.changes

    def flaky(*, zone_req, results_limit=None):
        if zone_req.desiredKeys == []:
            raise RemindersApiError("boom")
        return real(zone_req=zone_req, results_limit=results_limit)

    monkeypatch.setattr(raw, "changes", flaky)
    assert ids_of(world.call("reminders.list")) == [PLUMBER, fake.REM_BIRTHDAY, fake.REM_TAXES, fake.REM_TAXES_SUB1, MILK]


def ids_of(result):
    return [r["id"] for r in result["reminders"]]


def test_an_expired_session_during_the_check_is_reported_as_needs_login(world, clock, monkeypatch):
    world.call("reminders.list")
    clock.advance(reminders_cache.TTL_SECONDS + 1)

    def expired(**_kwargs):
        raise RemindersAuthError("session")

    monkeypatch.setattr(world.api.reminders._raw, "changes", expired)
    with pytest.raises(SidecarError) as caught:
        world.call("reminders.list")
    assert caught.value.kind == "needs_login"


def test_with_a_shared_list_the_private_token_cannot_vouch_so_only_the_ttl_applies(world, clock, monkeypatch):
    shared = RemindersList(id="List/SHARED-1", title="Famille", scope="shared", zone_name="Reminders", zone_owner="_other")
    svc = world.api.reminders
    monkeypatch.setattr(svc._reads, "_shared_lists", lambda **_kw: iter([shared]))
    held = reminders_cache.ensure_fresh(svc)
    assert held.has_shared is True and [item.id for item in held.shared] == ["List/SHARED-1"]
    held.snapshots["marker"] = object()
    changes = traffic(world)[0]
    clock.advance(reminders_cache.TTL_SECONDS + 1)
    reminders_cache.ensure_fresh(svc)
    assert "marker" not in held.snapshots              # read again: nothing vouched for it
    assert traffic(world)[0] == changes + 1            # the list delta only, no "anything changed?" shortcut


# ---- writes -------------------------------------------------------------------------------------------------------------
def test_a_write_is_visible_at_once_in_the_next_read(world, clock):
    assert "Nouveau" not in titles(world.call("reminders.list")).values()
    created = world.call("reminders.create", list_id=SHOPPING, title="Nouveau")
    assert created["title"] == "Nouveau"
    assert titles(world.call("reminders.list", list_id=SHOPPING))[created["id"]] == "Nouveau"
    assert world.call("reminders.list_lists")["lists"][1]["count"] == 2
    world.call("reminders.complete", id=created["id"])
    assert created["id"] not in titles(world.call("reminders.list", list_id=SHOPPING))
    world.call("reminders.update", id=MILK, title="Acheter du lait entier")
    assert titles(world.call("reminders.list", list_id=SHOPPING))[MILK] == "Acheter du lait entier"
    world.call("reminders.delete", id=MILK)
    assert MILK not in titles(world.call("reminders.list", list_id=SHOPPING))


def test_after_a_write_the_lists_catch_up_by_delta(world, clock):
    world.call("reminders.list")
    changes = traffic(world)[0]
    world.call("reminders.create", list_id=SHOPPING, title="Nouveau")
    world.call("reminders.list")
    assert traffic(world)[0] == changes + 1            # one list delta, not a replay


def test_a_failed_write_still_drops_the_snapshots(world, clock):
    world.call("reminders.list")
    assert cache_of(world).snapshots
    with pytest.raises(SidecarError) as caught:
        world.call("reminders.delete", id="Reminder/NOPE")
    assert caught.value.kind == "not_found"
    assert not cache_of(world).snapshots and cache_of(world).token is None


def test_a_list_created_here_can_be_filled_at_once(world, clock):
    world.call("reminders.list_lists")
    made = world.call("reminders.create_list", name="Voyage", color="red")
    assert [item["name"] for item in world.call("reminders.list_lists")["lists"]] == ["Personnel", "Courses", "Voyage"]
    item = world.call("reminders.create", list_id=made["id"], title="Passeport")
    assert titles(world.call("reminders.list", list_id=made["id"])) == {item["id"]: "Passeport"}


# ---- get ----------------------------------------------------------------------------------------------------------------
def test_get_always_reads_apple_even_inside_the_ttl(world, clock):
    world.call("reminders.list")
    fake.external_edit(world.apple, PLUMBER, TitleDocument=fake.title_field("Appeler le plombier demain"))
    assert world.call("reminders.get", id=PLUMBER)["title"] == "Appeler le plombier demain"
    assert titles(world.call("reminders.list"))[PLUMBER] == "Appeler le plombier"            # the list view waits for the TTL


def test_get_does_not_walk_the_lists(world, clock):
    world.call("reminders.get", id=PLUMBER)
    assert traffic(world)[0] == 0 and cache_of(world).lists_token is None


# ---- hygiene ------------------------------------------------------------------------------------------------------------
def test_the_cache_logs_counts_and_never_a_title(world, clock, captured_logs):
    world.call("reminders.list")
    clock.advance(reminders_cache.TTL_SECONDS + 1)
    world.call("reminders.list")
    text = captured_logs.text
    assert "reminders cache filled" in text and "reminders cache unchanged" in text
    for secret in ("plombier", "Numéro dans le carnet", "Personnel", "lait"):
        assert secret.lower() not in text.lower()


def test_each_service_has_its_own_cache(world, clock):
    world.call("reminders.list")
    other = reminders_cache.RemindersCache()
    assert other.snapshots == {} and cache_of(world).snapshots
