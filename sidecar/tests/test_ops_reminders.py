"""Reminders operations against the in-process fake Apple (CloudKit), through the real pyicloud RemindersService."""

from __future__ import annotations

import json
import pytest

from icloud_mcp_sidecar.errors import SidecarError
from tests.fake_apple.services import reminders as fake
from tests.ops_harness_cloudkit import captured_logs, world, world_pcs_never  # noqa: F401 - fixtures

PERSONAL, SHOPPING, OLD_LIST = fake.LIST_PERSONAL, fake.LIST_SHOPPING, fake.LIST_OLD
PLUMBER, TAXES, SUB1, SUB2, MILK, BOOKS, BIRTHDAY, DELETED = (
    fake.REM_PLUMBER, fake.REM_TAXES, fake.REM_TAXES_SUB1, fake.REM_TAXES_SUB2, fake.REM_MILK, fake.REM_BOOKS, fake.REM_BIRTHDAY, fake.REM_DELETED,
)


def kind_of(w, method, **params):
    with pytest.raises(SidecarError) as caught:
        w.call(method, **params)
    return caught.value.kind


def writes(w):
    return list(w.reminders["write_log"])


def ids(result, key="reminders"):
    return [r["id"] for r in result[key]]


def wire(w, record_name, field):
    return (w.reminders["records"][record_name]["fields"].get(field) or {}).get("value")


# ---- lists --------------------------------------------------------------------------------------------------------------
def test_list_lists_skips_deleted_lists_and_counts_open_reminders(world):
    assert world.call("reminders.list_lists") == {"lists": [
        {"id": PERSONAL, "name": "Personnel", "color": "#007AFF", "count": 4},   # plumber, taxes, one open subtask, birthday
        {"id": SHOPPING, "name": "Courses", "color": "#34C759", "count": 1},
    ]}


# ---- list ---------------------------------------------------------------------------------------------------------------
def test_list_default_is_open_reminders_by_due_date_without_deleted_ones(world):
    result = world.call("reminders.list")
    assert ids(result) == [PLUMBER, BIRTHDAY, TAXES, SUB1, MILK]
    assert result["truncated"] is False
    plumber = result["reminders"][0]
    assert plumber == {
        "id": PLUMBER, "list_id": PERSONAL, "title": "Appeler le plombier", "notes": "Numéro dans le carnet", "completed": False,
        "due": "2026-12-18T09:00:00Z", "all_day": False, "priority": "high", "flagged": True, "url": "https://example.com/plombier",
        "tags": ["maison"], "alarms": [{"kind": "date", "date": "2026-12-18T08:30:00Z"}],
        "created": "2026-12-01T08:00:00Z", "modified": "2026-12-16T18:30:00Z",
    }
    assert DELETED not in ids(result)


def test_list_include_completed(world):
    result = world.call("reminders.list", include_completed=True)
    assert ids(result) == [BOOKS, PLUMBER, BIRTHDAY, TAXES, SUB1, SUB2, MILK]
    done = result["reminders"][0]
    assert done["completed"] is True and done["completed_at"] == "2026-12-10T12:15:00Z"


def test_list_by_list_id_accepts_the_bare_uuid(world):
    assert ids(world.call("reminders.list", list_id=SHOPPING)) == [MILK]
    assert ids(world.call("reminders.list", list_id=SHOPPING.split("/")[1])) == [MILK]
    assert kind_of(world, "reminders.list", list_id="List/NOPE") == "not_found"
    assert kind_of(world, "reminders.list", list_id=OLD_LIST) == "not_found"


def test_list_filters_text_and_tag(world):
    assert ids(world.call("reminders.list", text="PLOMBIER")) == [PLUMBER]
    assert ids(world.call("reminders.list", text="carnet")) == [PLUMBER]          # in the notes
    assert ids(world.call("reminders.list", tag="#maison")) == [PLUMBER]
    assert ids(world.call("reminders.list", tag="courses")) == [MILK]             # case-insensitive
    assert ids(world.call("reminders.list", text="plombier", tag="courses")) == []


def test_list_filters_due_window(world):
    assert ids(world.call("reminders.list", due_from="2026-12-19")) == [BIRTHDAY, TAXES]
    assert ids(world.call("reminders.list", due_to="2026-12-18")) == [PLUMBER]            # a date means the whole day
    assert ids(world.call("reminders.list", due_from="2026-12-18", due_to="2026-12-18")) == [PLUMBER]
    assert ids(world.call("reminders.list", due_to="2026-12-18T08:00:00Z")) == []
    assert ids(world.call("reminders.list", due_from="2026-12-18T09:00:00Z", due_to="2026-12-18T09:00:00Z")) == [PLUMBER]
    assert ids(world.call("reminders.list", due_to="2026-12-31", include_completed=True)) == [BOOKS, PLUMBER, BIRTHDAY]
    assert kind_of(world, "reminders.list", due_from="tomorrow") == "invalid_params"


def test_list_limit_and_paging(world):
    world.reminders["page_size"] = 2  # the compound query comes back in several CloudKit pages
    assert len(world.call("reminders.list")["reminders"]) == 5
    page = world.call("reminders.list", limit=2)
    assert ids(page) == [PLUMBER, BIRTHDAY] and page["truncated"] is True
    assert len(world.call("reminders.list", limit=100000)["reminders"]) == 5
    assert kind_of(world, "reminders.list", limit=0) == "invalid_params"


def test_priority_words_follow_apples_ranges(world):
    world.reminders["records"][TAXES]["fields"]["Priority"]["value"] = 3   # EventKit: 1-4 high, 5 medium, 6-9 low
    world.reminders["records"][MILK]["fields"]["Priority"]["value"] = 7
    by_id = {r["id"]: r["priority"] for r in world.call("reminders.list")["reminders"]}
    assert by_id[TAXES] == "high" and by_id[MILK] == "low" and by_id[SUB1] == "none"


# ---- get ----------------------------------------------------------------------------------------------------------------
def test_get_returns_subtasks_including_completed_ones(world):
    parent = world.call("reminders.get", id=TAXES)
    assert [s["id"] for s in parent["subtasks"]] == [SUB1, SUB2]
    assert parent["subtasks"][0]["parent_id"] == TAXES and parent["subtasks"][1]["completed"] is True
    assert parent["priority"] == "medium" and parent["due"] == "2027-01-15T17:00:00Z"
    assert world.call("reminders.get", id=SUB1)["subtasks"] == []


def test_get_alarms_tags_url_and_recurrence(world):
    plumber = world.call("reminders.get", id=PLUMBER.split("/")[1])  # bare uuid
    assert plumber["alarms"] == [{"kind": "date", "date": "2026-12-18T08:30:00Z"}]
    assert plumber["tags"] == ["maison"] and plumber["url"] == "https://example.com/plombier"
    milk = world.call("reminders.get", id=MILK)
    assert milk["alarms"] == [{"kind": "location", "location": "Supermarché", "proximity": "arriving"}]
    assert milk["priority"] == "low" and milk["tags"] == ["Courses"]
    birthday = world.call("reminders.get", id=BIRTHDAY)
    assert birthday["all_day"] is True and birthday["due"] == "2026-12-24" and birthday["recurrence"] == "FREQ=YEARLY;INTERVAL=1"


def test_get_date_alarm_in_another_time_zone_is_reported_in_utc(world):
    world.reminders["records"][fake.TRIGGER_PLUMBER]["fields"]["DateComponentsData"]["value"] = (
        __import__("base64").b64encode(fake.date_components_archive(2026, 12, 18, 9, 30, "Europe/Paris")).decode())
    assert world.call("reminders.get", id=PLUMBER)["alarms"] == [{"kind": "date", "date": "2026-12-18T08:30:00Z"}]


def test_get_refuses_deleted_and_unknown_reminders(world):
    assert kind_of(world, "reminders.get", id=DELETED) == "not_found"
    assert kind_of(world, "reminders.get", id="Reminder/NOPE") == "not_found"
    assert kind_of(world, "reminders.get", id=PERSONAL) == "not_found"   # a list is not a reminder
    assert kind_of(world, "reminders.get") == "invalid_params"


# ---- create -------------------------------------------------------------------------------------------------------------
def test_create_then_get_round_trip_with_everything(world):
    created = world.call(
        "reminders.create", list_id=PERSONAL, title="  Réserver le train ", notes="Aller 8h", due="2026-12-20T10:00:00+01:00", priority="medium",
        flagged=True, url="https://sncf.example/resa", tags=["#voyage", "Vacances", "voyage"], alarms=[{"date": "2026-12-20T08:00:00Z"}, {"date": "2026-12-19T18:00:00Z"}],
    )
    assert created["title"] == "Réserver le train" and created["list_id"] == PERSONAL
    assert created["due"] == "2026-12-20T09:00:00Z" and created["all_day"] is False
    assert created["priority"] == "medium" and created["flagged"] is True and created["completed"] is False
    assert created["url"] == "https://sncf.example/resa" and created["tags"] == ["voyage", "Vacances"]
    assert created["alarms"] == [{"kind": "date", "date": "2026-12-20T08:00:00Z"}, {"kind": "date", "date": "2026-12-19T18:00:00Z"}]
    assert created["notes"] == "Aller 8h"
    assert world.call("reminders.get", id=created["id"]) == {**created, "subtasks": []}
    assert created["id"] in ids(world.call("reminders.list", list_id=PERSONAL))
    assert wire(world, created["id"], "Priority") == 5 and wire(world, created["id"], "TimeZone") == "UTC"
    types = [world.reminders["records"][n]["recordType"] for k, n in writes(world) if k == "create"]
    assert types.count("Reminder") == 1 and types.count("Hashtag") == 2 and types.count("Attachment") == 1
    assert types.count("Alarm") == 2 and types.count("AlarmTrigger") == 2
    trigger = next(r for r in world.reminders["records"].values() if r["recordType"] == "AlarmTrigger" and r["recordName"] != fake.TRIGGER_PLUMBER
                   and r["fields"]["Type"]["value"] == "Date")
    assert trigger["fields"]["Deleted"]["value"] == 0


def test_create_maps_priorities_to_apples_integers(world):
    wire_values = {}
    for word in ("none", "low", "medium", "high"):
        item = world.call("reminders.create", list_id=SHOPPING, title=f"p-{word}", priority=word)
        assert item["priority"] == word
        wire_values[word] = wire(world, item["id"], "Priority")
    assert wire_values == {"none": 0, "low": 9, "medium": 5, "high": 1}


def test_create_appends_to_a_manually_sorted_list_only_for_top_level_items(world):
    top = world.call("reminders.create", list_id=PERSONAL, title="Top")
    sub = world.call("reminders.create", list_id=PERSONAL, title="Sub", parent_id=TAXES)
    order = json.loads(wire(world, PERSONAL, "ReminderIDs"))
    assert top["id"].split("/")[1] in order and sub["id"].split("/")[1] not in order
    assert sub["parent_id"] == TAXES
    assert ids(world.call("reminders.get", id=TAXES), "subtasks") == [SUB1, SUB2, sub["id"]]


def test_create_all_day_from_a_date(world):
    item = world.call("reminders.create", list_id=SHOPPING, title="Fête", due="2026-12-25")
    assert item["all_day"] is True and item["due"] == "2026-12-25"
    assert wire(world, item["id"], "AllDay") == 1 and wire(world, item["id"], "TimeZone") is None
    timed = world.call("reminders.create", list_id=SHOPPING, title="Minuit", due="2026-12-25", all_day=False)
    assert timed["all_day"] is False and timed["due"] == "2026-12-25T00:00:00Z"
    folded = world.call("reminders.create", list_id=SHOPPING, title="Jour", due="2026-12-26T15:00:00Z", all_day=True)
    assert folded["due"] == "2026-12-26" and folded["all_day"] is True


def test_create_validates_before_writing(world):
    bad = [
        {"list_id": PERSONAL, "title": ""}, {"list_id": PERSONAL}, {"title": "x"},
        {"list_id": PERSONAL, "title": "x", "priority": "urgent"}, {"list_id": PERSONAL, "title": "x", "due": "demain"},
        {"list_id": PERSONAL, "title": "x", "tags": ["two words"]}, {"list_id": PERSONAL, "title": "x", "tags": "maison"},
        {"list_id": PERSONAL, "title": "x", "alarms": [{"date": "2026-12-20"}]}, {"list_id": PERSONAL, "title": "x", "alarms": [{}]},
        {"list_id": PERSONAL, "title": "x", "url": "not a url"}, {"list_id": PERSONAL, "title": "x", "all_day": True},
        {"list_id": PERSONAL, "title": "x", "flagged": "yes"},
    ]
    for params in bad:
        assert kind_of(world, "reminders.create", **params) == "invalid_params", params
    assert writes(world) == []


def test_create_refuses_unknown_deleted_lists_and_foreign_parents(world):
    assert kind_of(world, "reminders.create", list_id="List/NOPE", title="x") == "not_found"
    assert kind_of(world, "reminders.create", list_id=OLD_LIST, title="x") == "not_found"
    assert kind_of(world, "reminders.create", list_id=SHOPPING, title="x", parent_id=TAXES) == "invalid_params"   # parent is in another list
    assert kind_of(world, "reminders.create", list_id=PERSONAL, title="x", parent_id=DELETED) == "not_found"
    assert writes(world) == []


def test_create_names_the_reminder_when_a_later_step_fails(world):
    world.reminders["reject_types"].add("Alarm")
    with pytest.raises(SidecarError) as caught:
        world.call("reminders.create", list_id=SHOPPING, title="Half done", alarms=[{"date": "2026-12-20T08:00:00Z"}])
    created = [n for k, n in writes(world) if k == "create" and n.startswith("Reminder/")]
    assert len(created) == 1
    assert created[0] in caught.value.message and "was saved" in caught.value.message and "alarms" in caught.value.message
    assert "Half done" in [r["title"] for r in world.call("reminders.list", list_id=SHOPPING)["reminders"]]


# ---- update -------------------------------------------------------------------------------------------------------------
def test_update_partial_fields_leave_the_rest_alone(world):
    before = world.call("reminders.get", id=PLUMBER)
    after = world.call("reminders.update", id=PLUMBER, title="Appeler le plombier (urgent)", priority="low", flagged=False)
    assert after["title"].endswith("(urgent)") and after["priority"] == "low" and after["flagged"] is False
    for same in ("notes", "due", "url", "tags", "alarms", "list_id", "all_day", "created"):
        assert after[same] == before[same], same
    assert wire(world, PLUMBER, "Priority") == 9 and wire(world, PLUMBER, "Flagged") == 0


def test_update_notes_due_and_all_day(world):
    item = world.call("reminders.update", id=SUB1, notes="Dans le classeur bleu", due="2026-12-30T08:00:00Z")
    assert item["notes"] == "Dans le classeur bleu" and item["due"] == "2026-12-30T08:00:00Z" and item["all_day"] is False
    item = world.call("reminders.update", id=SUB1, all_day=True)
    assert item["all_day"] is True and item["due"] == "2026-12-30"
    item = world.call("reminders.update", id=SUB1, due="2026-12-31T08:00:00Z", all_day=False)
    assert item["all_day"] is False and item["due"] == "2026-12-31T08:00:00Z"
    assert kind_of(world, "reminders.update", id=MILK, all_day=True) == "invalid_params"   # nothing to be all day about


def test_update_clear_fields(world):
    item = world.call("reminders.update", id=PLUMBER, clear_fields=["due", "notes", "url", "alarms", "tags"])
    assert "due" not in item and "notes" not in item and "url" not in item and item["alarms"] == [] and item["tags"] == []
    assert item["all_day"] is False
    assert wire(world, PLUMBER, "DueDate") is None
    assert wire(world, fake.TRIGGER_PLUMBER, "Deleted") == 1 and wire(world, fake.ALARM_PLUMBER, "Deleted") == 1   # soft deleted
    assert fake.TAG_HOME not in world.reminders["records"]                                                         # hashtags are removed
    assert wire(world, fake.ATT_PLUMBER, "Deleted") == 1
    assert world.call("reminders.get", id=PLUMBER) == {**item, "subtasks": []}


def test_update_cannot_set_and_clear_the_same_field(world):
    assert kind_of(world, "reminders.update", id=PLUMBER, due="2026-12-30", clear_fields=["due"]) == "invalid_params"
    assert kind_of(world, "reminders.update", id=PLUMBER, tags=["a"], clear_fields=["tags"]) == "invalid_params"
    assert kind_of(world, "reminders.update", id=PLUMBER, clear_fields=["title"]) == "invalid_params"
    assert kind_of(world, "reminders.update", id=PLUMBER) == "invalid_params"
    assert kind_of(world, "reminders.update", id=PLUMBER, title="") == "invalid_params"
    assert writes(world) == []


def test_update_tags_are_replaced_not_appended(world):
    item = world.call("reminders.update", id=PLUMBER, tags=["Maison", "urgent"])
    assert item["tags"] == ["maison", "urgent"]                       # "maison" kept as it was (same tag, other case)
    item = world.call("reminders.update", id=PLUMBER, tags=["urgent", "autre"])
    assert item["tags"] == ["urgent", "autre"] and fake.TAG_HOME not in world.reminders["records"]
    assert world.call("reminders.update", id=PLUMBER, tags=[])["tags"] == []


def test_update_url_set_replace_and_clear(world):
    assert world.call("reminders.update", id=SUB1, url="https://a.example/")["url"] == "https://a.example/"
    assert world.call("reminders.update", id=SUB1, url="https://b.example/")["url"] == "https://b.example/"
    assert "url" not in world.call("reminders.update", id=SUB1, clear_fields=["url"])
    created = [n for k, n in writes(world) if k == "create" and n.startswith("Attachment/")]
    assert len(created) == 1                                           # the URL attachment was edited in place the second time


def test_update_alarms_replaces_date_alarms_and_keeps_location_ones(world):
    item = world.call("reminders.update", id=MILK, alarms=[{"date": "2026-12-22T07:00:00Z"}])
    assert item["alarms"] == [{"kind": "location", "location": "Supermarché", "proximity": "arriving"}, {"kind": "date", "date": "2026-12-22T07:00:00Z"}]
    item = world.call("reminders.update", id=MILK, alarms=[{"date": "2026-12-23T07:00:00Z"}])
    assert [a["kind"] for a in item["alarms"]] == ["location", "date"] and item["alarms"][1]["date"] == "2026-12-23T07:00:00Z"
    item = world.call("reminders.update", id=MILK, clear_fields=["alarms"])
    assert item["alarms"] == [{"kind": "location", "location": "Supermarché", "proximity": "arriving"}]
    assert wire(world, fake.TRIGGER_MILK, "Deleted") == 0 and wire(world, fake.ALARM_MILK, "Deleted") == 0


def test_update_conflicts_when_the_reminder_changes_between_read_and_write(world):
    fake.bump_on_next_lookup(world.apple, PLUMBER)
    assert kind_of(world, "reminders.update", id=PLUMBER, title="mine") == "conflict"
    assert world.call("reminders.get", id=PLUMBER)["title"] == "Appeler le plombier"


def test_update_unknown_or_deleted(world):
    assert kind_of(world, "reminders.update", id="Reminder/NOPE", title="x") == "not_found"
    assert kind_of(world, "reminders.update", id=DELETED, title="x") == "not_found"
    assert writes(world) == []


# ---- complete, delete ---------------------------------------------------------------------------------------------------
def test_complete_and_reopen(world):
    done = world.call("reminders.complete", id=PLUMBER)
    assert done["completed"] is True and "completed_at" in done and wire(world, PLUMBER, "Completed") == 1
    assert PLUMBER not in ids(world.call("reminders.list"))
    assert world.call("reminders.get", id=PLUMBER)["completed"] is True
    reopened = world.call("reminders.complete", id=PLUMBER, completed=False)
    assert reopened["completed"] is False and "completed_at" not in reopened
    assert wire(world, PLUMBER, "Completed") == 0 and wire(world, PLUMBER, "CompletionDate") is None
    assert PLUMBER in ids(world.call("reminders.list"))


def test_complete_is_a_no_op_when_already_in_that_state(world):
    count = len(writes(world))
    assert world.call("reminders.complete", id=BOOKS)["completed"] is True
    assert world.call("reminders.complete", id=SUB1, completed=False)["completed"] is False
    assert len(writes(world)) == count
    assert world.call("reminders.complete", id=SUB2, completed=False)["completed"] is False   # reopen a subtask
    assert kind_of(world, "reminders.complete", id=PLUMBER, completed="yes") == "invalid_params"


def test_delete_is_a_soft_delete_and_leaves_subtasks_alone(world):
    assert world.call("reminders.delete", id=TAXES) == {"id": TAXES, "deleted": True}
    assert TAXES not in ids(world.call("reminders.list"))
    assert SUB1 in ids(world.call("reminders.list"))
    assert wire(world, TAXES, "Deleted") == 1 and TAXES in world.reminders["records"]
    assert kind_of(world, "reminders.get", id=TAXES) == "not_found"
    assert kind_of(world, "reminders.delete", id=TAXES) == "not_found"
    assert all(kind not in ("delete", "forceDelete") for kind, _ in writes(world))


# ---- lists and tags -----------------------------------------------------------------------------------------------------
def test_create_list_then_use_it(world):
    created = world.call("reminders.create_list", name="Voyage", color="green")
    assert created["name"] == "Voyage" and created["color"] == "#34C759" and created["count"] == 0 and created["id"].startswith("List/")
    assert {"id": created["id"], "name": "Voyage", "color": "#34C759", "count": 0} in world.call("reminders.list_lists")["lists"]
    item = world.call("reminders.create", list_id=created["id"], title="Billets")
    assert item["list_id"] == created["id"]
    assert ids(world.call("reminders.list", list_id=created["id"])) == [item["id"]]
    assert world.call("reminders.create_list", name="Sans couleur")["name"] == "Sans couleur"
    assert world.call("reminders.create_list", name="Hex", color="#ff8800")["color"] == "#FF8800"


def test_create_list_validates(world):
    assert kind_of(world, "reminders.create_list", name="") == "invalid_params"
    assert kind_of(world, "reminders.create_list", name="x", color="chartreuse") == "invalid_params"
    assert kind_of(world, "reminders.create_list") == "invalid_params"
    assert writes(world) == []


def test_list_tags_counts_open_reminders_case_insensitively(world):
    assert world.call("reminders.list_tags") == {"tags": [{"name": "Courses", "count": 1}, {"name": "maison", "count": 1}]}
    world.call("reminders.create", list_id=PERSONAL, title="a", tags=["COURSES", "zèbre"])
    world.call("reminders.complete", id=PLUMBER)
    # the spelling shown is the first one met (lists are read in Apple's order: Personnel before Courses)
    assert world.call("reminders.list_tags") == {"tags": [{"name": "COURSES", "count": 2}, {"name": "zèbre", "count": 1}]}


# ---- Apple failures -----------------------------------------------------------------------------------------------------
CALLS = [
    ("reminders.list_lists", {}), ("reminders.list", {}), ("reminders.get", {"id": PLUMBER}), ("reminders.create", {"list_id": PERSONAL, "title": "t"}),
    ("reminders.update", {"id": PLUMBER, "title": "t"}), ("reminders.complete", {"id": PLUMBER}), ("reminders.delete", {"id": PLUMBER}),
    ("reminders.create_list", {"name": "n"}), ("reminders.list_tags", {}),
]


@pytest.mark.parametrize("method,params", CALLS)
def test_503_is_apple_unavailable_and_421_needs_login(world, method, params):
    world.apple.state["ck_fail"] = 503
    with pytest.raises(SidecarError) as down:
        world.call(method, **params)
    assert down.value.kind == "apple_unavailable" and down.value.status == 503 and down.value.retry_after == 300
    world.apple.state["ck_fail"] = 421
    assert kind_of(world, method, **params) == "needs_login"
    assert writes(world) == []
    world.apple.state["ck_fail"] = 0
    world.call("reminders.list_lists")


@pytest.mark.parametrize("method,params", CALLS)
def test_pcs_never_approved_is_adp_approval_required(world_pcs_never, method, params):
    with pytest.raises(SidecarError) as caught:
        world_pcs_never.call(method, **params)
    assert caught.value.kind == "adp_approval_required"
    assert "Access iCloud Data on the Web" in caught.value.message
    assert writes(world_pcs_never) == []


# ---- hygiene ------------------------------------------------------------------------------------------------------------
def test_no_reminder_content_reaches_the_logs(world, captured_logs):
    world.call("reminders.list")
    world.call("reminders.get", id=PLUMBER)
    created = world.call("reminders.create", list_id=PERSONAL, title="Secret errand", notes="Secret notes", tags=["secrettag"], url="https://secret.example/x",
                         alarms=[{"date": "2026-12-20T08:00:00Z"}])
    world.call("reminders.update", id=created["id"], title="Other secret title", clear_fields=["alarms"])
    world.call("reminders.complete", id=created["id"])
    assert len(captured_logs.lines) > 10  # the check is not vacuous: pyicloud's own debug lines were captured
    for fragment in ("Secret", "secret", "plombier", "Numéro", "carnet", "example.com"):
        assert fragment not in captured_logs.text
