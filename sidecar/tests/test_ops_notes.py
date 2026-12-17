"""Notes operations against the in-process fake Apple (CloudKit), through the real pyicloud NotesService."""

from __future__ import annotations

import pytest

from icloud_mcp_sidecar.errors import SidecarError
from tests.fake_apple.services import notes as fake
from tests.ops_harness_cloudkit import captured_logs, world, world_pcs_never  # noqa: F401 - fixtures

SHOPPING, IDEA, SHARED, ATTACHED, LOCKED, TRASHED, FORMATTED = (
    fake.NOTE_SHOPPING, fake.NOTE_IDEA, fake.NOTE_SHARED, fake.NOTE_ATTACHMENT, fake.NOTE_LOCKED, fake.NOTE_TRASHED, fake.NOTE_FORMATTED,
)


def kind_of(w, method, **params):
    with pytest.raises(SidecarError) as caught:
        w.call(method, **params)
    return caught.value.kind


def writes(w):
    return list(w.notes["write_log"])


# ---- folders and listing ----------------------------------------------------------------------------------------------
def test_list_folders_skips_recently_deleted_and_counts_live_notes(world):
    result = world.call("notes.list_folders")
    by_name = {f["name"]: f for f in result["folders"]}
    assert set(by_name) == {"Notes", "Projets"}
    assert by_name["Projets"] == {"id": fake.PROJECTS_FOLDER, "name": "Projets", "count": 1}
    assert by_name["Notes"]["count"] == 4  # idea, shared, attachment, formatted (the locked note is not in the changes feed; the trashed one is not counted)


def test_list_is_newest_first_and_hides_recently_deleted(world):
    notes = world.call("notes.list")["notes"]
    assert [n["id"] for n in notes] == [SHOPPING, IDEA, SHARED, ATTACHED, LOCKED, FORMATTED]
    assert notes[0] == {
        "id": SHOPPING, "title": "Liste de courses", "folder_id": fake.PROJECTS_FOLDER, "folder": "Projets",
        "modified": "2026-12-11T14:40:05.000Z", "snippet": "Lait Pain Oeufs", "locked": False,
    }
    locked = next(n for n in notes if n["id"] == LOCKED)
    assert locked["locked"] is True and "snippet" not in locked
    assert TRASHED not in [n["id"] for n in notes]


def test_list_by_folder_name_or_id(world):
    by_name = world.call("notes.list", folder="projets")
    by_id = world.call("notes.list", folder=fake.PROJECTS_FOLDER)
    assert [n["id"] for n in by_name["notes"]] == [SHOPPING] == [n["id"] for n in by_id["notes"]]
    assert by_name["truncated"] is False
    assert kind_of(world, "notes.list", folder="Nope") == "not_found"
    assert kind_of(world, "notes.list", folder="Recently Deleted") == "not_found"


def test_list_limit_truncates_and_pages(world):
    world.notes["page_size"] = 2  # three CloudKit pages for six notes
    page = world.call("notes.list", limit=3)
    assert [n["id"] for n in page["notes"]] == [SHOPPING, IDEA, SHARED]
    assert page["truncated"] is True
    everything = world.call("notes.list", limit=200)
    assert len(everything["notes"]) == 6 and everything["truncated"] is False
    assert len(world.call("notes.list", limit=5000)["notes"]) == 6  # clamped to 200, not refused
    assert kind_of(world, "notes.list", limit=0) == "invalid_params"
    assert kind_of(world, "notes.list", limit="3") == "invalid_params"


# ---- search -------------------------------------------------------------------------------------------------------------
def test_search_title_and_snippet(world):
    assert [n["id"] for n in world.call("notes.search", query="COURSES")["notes"]] == [SHOPPING]
    assert [n["id"] for n in world.call("notes.search", query="tickets")["notes"]] == [IDEA]  # snippet
    nothing = world.call("notes.search", query="introuvable")
    assert nothing == {"notes": [], "scanned": 7, "truncated": False}  # 7 index entries, one of them in Recently Deleted
    assert kind_of(world, "notes.search", query="  ") == "invalid_params"


def test_search_in_body_reaches_text_past_the_snippet(world):
    created = world.call("notes.create", title="Long", body="mot " * 80 + "zanzibar")
    assert world.call("notes.search", query="zanzibar")["notes"] == []
    hit = world.call("notes.search", query="zanzibar", in_body=True)
    assert [n["id"] for n in hit["notes"]] == [created["id"]]
    # a locked note's body is never looked at (it is encrypted)
    assert LOCKED not in [n["id"] for n in world.call("notes.search", query="x", in_body=True)["notes"]]


def test_search_scan_limit_bounds_the_work(world):
    result = world.call("notes.search", query="Liste", scan_limit=2)
    assert result["scanned"] == 2 and result["truncated"] is True
    assert [n["id"] for n in result["notes"]] == [SHOPPING]
    deep = world.call("notes.search", query="Compte rendu", scan_limit=2)
    assert deep["notes"] == [] and deep["truncated"] is True  # the match is past the scan limit: the caller is told it may exist
    assert world.call("notes.search", query="Compte rendu", scan_limit=2000)["notes"][0]["id"] == FORMATTED


def test_search_limit(world):
    result = world.call("notes.search", query="e", limit=2)
    assert len(result["notes"]) == 2 and result["truncated"] is True


# ---- read ---------------------------------------------------------------------------------------------------------------
def test_read_returns_plain_text(world):
    note = world.call("notes.read", id=SHOPPING)
    assert note["text"] == "Liste de courses\n\nLait\nPain\nOeufs\n"
    assert note["truncated"] is False and note["attachments"] == []
    assert note["shared"] is False and note["locked"] is False and note["has_attachments"] is False
    assert note["folder"] == "Projets" and note["modified"] == "2026-12-11T14:40:05.000Z"


def test_read_truncates_at_max_chars(world):
    note = world.call("notes.read", id=SHOPPING, max_chars=10)
    assert note["text"] == "Liste de c" and note["truncated"] is True
    assert kind_of(world, "notes.read", id=SHOPPING, max_chars=0) == "invalid_params"


def test_read_lists_attachments_and_marks_shared(world):
    attached = world.call("notes.read", id=ATTACHED)
    assert attached["has_attachments"] is True
    assert attached["attachments"] == [{"id": fake.ATTACHMENT_ID, "type": "public.jpeg"}]
    assert "[attachment]" in attached["text"] and "\ufffc" not in attached["text"]
    assert world.call("notes.read", id=SHARED)["shared"] is True


def test_read_refuses_locked_and_unknown_notes(world):
    assert kind_of(world, "notes.read", id=LOCKED) == "unsupported"
    assert kind_of(world, "notes.read", id="no-such-note") == "not_found"
    assert kind_of(world, "notes.read", id=fake.DEFAULT_FOLDER) == "not_found"  # a folder is not a note
    assert kind_of(world, "notes.read") == "invalid_params"


def test_read_a_note_in_recently_deleted_is_allowed(world):
    note = world.call("notes.read", id=TRASHED)
    assert note["folder"] == "Recently Deleted" and note["text"].startswith("Vieille note")


# ---- create -------------------------------------------------------------------------------------------------------------
def test_create_then_read_round_trip(world):
    created = world.call("notes.create", title="  Menu de la semaine ", body="Lundi: pâtes\r\nMardi: riz")
    assert created["title"] == "Menu de la semaine" and created["folder"] == "Notes" and created["folder_id"] == fake.DEFAULT_FOLDER
    assert created["shared"] is False and created["locked"] is False and created["has_attachments"] is False
    read = world.call("notes.read", id=created["id"])
    assert read["text"] == "Menu de la semaine\n\nLundi: pâtes\nMardi: riz\n"
    assert read["modified"] == created["modified"]
    assert world.call("notes.list")["notes"][0]["id"] == created["id"]
    assert world.call("notes.search", query="semaine")["notes"][0]["id"] == created["id"]
    assert writes(world) == [("create", created["id"])]


def test_create_in_a_named_folder_and_without_body(world):
    created = world.call("notes.create", title="Idée", folder="Projets")
    assert created["folder"] == "Projets"
    assert world.call("notes.read", id=created["id"])["text"] == "Idée\n"
    assert world.call("notes.list", folder="Projets")["notes"][0]["id"] == created["id"]


def test_create_validates_before_writing(world):
    assert kind_of(world, "notes.create", title="") == "invalid_params"
    assert kind_of(world, "notes.create", title="deux\nlignes") == "invalid_params"
    assert kind_of(world, "notes.create", title="ok", body="bell \x07") == "invalid_params"
    assert kind_of(world, "notes.create", title="ok", body="x" * 70_000) == "too_large"
    assert kind_of(world, "notes.create", title="ok", folder="Nope") == "not_found"
    assert kind_of(world, "notes.create", title="ok", folder="Recently Deleted") == "not_found"
    assert kind_of(world, "notes.create", title=12) == "invalid_params"
    assert writes(world) == []


# ---- update -------------------------------------------------------------------------------------------------------------
def test_update_body_keeps_the_title(world):
    before = world.call("notes.read", id=SHOPPING)
    updated = world.call("notes.update", id=SHOPPING, body="Café\nThé")
    assert updated["title"] == "Liste de courses" and updated["id"] == SHOPPING
    assert world.call("notes.read", id=SHOPPING)["text"] == "Liste de courses\n\nCafé\nThé\n"
    assert updated["modified"] != before["modified"]
    assert writes(world) == [("update", SHOPPING)]


def test_update_title_keeps_the_body(world):
    world.call("notes.update", id=SHOPPING, title="Courses du samedi")
    assert world.call("notes.read", id=SHOPPING)["text"] == "Courses du samedi\n\nLait\nPain\nOeufs\n"
    world.call("notes.update", id=SHOPPING, title="Courses", body="")
    assert world.call("notes.read", id=SHOPPING)["text"] == "Courses\n"


def test_update_with_matching_expected_modified(world):
    note = world.call("notes.read", id=SHOPPING)
    world.call("notes.update", id=SHOPPING, body="v2", expected_modified=note["modified"])
    assert world.call("notes.read", id=SHOPPING)["text"].endswith("\n\nv2\n")
    # a second update with the old stamp now conflicts, and writes nothing
    assert kind_of(world, "notes.update", id=SHOPPING, body="v3", expected_modified=note["modified"]) == "conflict"
    assert world.call("notes.read", id=SHOPPING)["text"].endswith("\n\nv2\n")
    assert len(writes(world)) == 1
    # second precision is enough
    fresh = world.call("notes.read", id=SHOPPING)["modified"]
    world.call("notes.update", id=SHOPPING, body="v4", expected_modified=fresh[:19] + "Z")
    assert kind_of(world, "notes.update", id=SHOPPING, body="x", expected_modified="not a date") == "invalid_params"


def test_update_conflicts_when_the_change_tag_moves_between_read_and_write(world):
    fake.bump_on_next_lookup(world.apple, SHOPPING)  # another device saves right after our read
    assert kind_of(world, "notes.update", id=SHOPPING, body="mine") == "conflict"
    assert writes(world) == []
    assert world.call("notes.read", id=SHOPPING)["text"].endswith("Oeufs\n")


def test_update_refuses_what_it_cannot_rewrite_without_writing(world):
    cases = {SHARED: "shared", ATTACHED: "attachment", LOCKED: "locked", FORMATTED: "formatting", TRASHED: "trash"}
    for note_id in cases:
        assert kind_of(world, "notes.update", id=note_id, body="nope") == "unsupported", cases[note_id]
    assert writes(world) == []
    assert world.call("notes.read", id=SHARED)["text"].startswith("Budget partagé")
    assert world.call("notes.read", id=FORMATTED)["text"].startswith("Compte rendu")


def test_update_argument_errors(world):
    assert kind_of(world, "notes.update", id=SHOPPING) == "invalid_params"
    assert kind_of(world, "notes.update", id=SHOPPING, title="a\nb") == "invalid_params"
    assert kind_of(world, "notes.update", id="missing", body="x") == "not_found"
    assert kind_of(world, "notes.update", body="x") == "invalid_params"
    assert writes(world) == []


def test_a_note_created_here_can_be_updated_then_trashed(world):
    created = world.call("notes.create", title="Brouillon", body="v1")
    world.call("notes.update", id=created["id"], body="v2", expected_modified=created["modified"])
    assert world.call("notes.read", id=created["id"])["text"] == "Brouillon\n\nv2\n"
    assert world.call("notes.trash", id=created["id"])["trashed"] is True
    assert kind_of(world, "notes.update", id=created["id"], body="v3") == "unsupported"   # in Recently Deleted now
    assert [k for k, _ in writes(world)] == ["create", "update", "update"]


# ---- trash --------------------------------------------------------------------------------------------------------------
def test_trash_moves_to_recently_deleted_and_never_deletes_for_good(world):
    assert world.call("notes.trash", id=IDEA) == {"id": IDEA, "trashed": True}
    assert IDEA not in [n["id"] for n in world.call("notes.list")["notes"]]
    assert IDEA not in [n["id"] for n in world.call("notes.search", query="carnet")["notes"]]
    still = world.call("notes.read", id=IDEA)
    assert still["folder"] == "Recently Deleted" and still["text"].startswith("Idée appli")
    assert IDEA in world.notes["records"]
    assert all(kind != "forceDelete" and kind != "delete" for kind, _ in writes(world))
    assert world.notes["records"][IDEA]["fields"]["Folder"]["value"]["recordName"] == fake.TRASH_FOLDER


def test_trash_is_idempotent(world):
    world.call("notes.trash", id=IDEA)
    count = len(writes(world))
    assert world.call("notes.trash", id=IDEA) == {"id": IDEA, "trashed": True}
    assert world.call("notes.trash", id=TRASHED) == {"id": TRASHED, "trashed": True}
    assert len(writes(world)) == count


def test_trash_refuses_shared_locked_and_unknown(world):
    assert kind_of(world, "notes.trash", id=SHARED) == "unsupported"
    assert kind_of(world, "notes.trash", id=LOCKED) == "unsupported"
    assert kind_of(world, "notes.trash", id="missing") == "not_found"
    assert writes(world) == []
    assert SHARED in [n["id"] for n in world.call("notes.list")["notes"]]


def test_trash_conflicts_when_the_note_moves_under_us(world):
    fake.bump_on_next_lookup(world.apple, IDEA)
    assert kind_of(world, "notes.trash", id=IDEA) == "conflict"
    assert writes(world) == []


# ---- Apple failures -----------------------------------------------------------------------------------------------------
@pytest.mark.parametrize("method,params", [
    ("notes.list_folders", {}), ("notes.list", {}), ("notes.search", {"query": "a"}), ("notes.read", {"id": SHOPPING}),
    ("notes.create", {"title": "t"}), ("notes.update", {"id": SHOPPING, "body": "b"}), ("notes.trash", {"id": SHOPPING}),
])
def test_503_is_apple_unavailable_and_421_needs_login(world, method, params):
    world.apple.state["ck_fail"] = 503
    with pytest.raises(SidecarError) as down:
        world.call(method, **params)
    assert down.value.kind == "apple_unavailable" and down.value.status == 503 and down.value.retry_after == 300
    world.apple.state["ck_fail"] = 421
    assert kind_of(world, method, **params) == "needs_login"
    world.apple.state["ck_fail"] = 0
    world.call("notes.list")  # recovers by itself


@pytest.mark.parametrize("method,params", [("notes.list", {}), ("notes.read", {"id": SHOPPING}), ("notes.create", {"title": "t"})])
def test_pcs_never_approved_is_adp_approval_required(world_pcs_never, method, params):
    with pytest.raises(SidecarError) as caught:
        world_pcs_never.call(method, **params)
    assert caught.value.kind == "adp_approval_required"
    assert "Access iCloud Data on the Web" in caught.value.message
    assert writes(world_pcs_never) == []


# ---- hygiene ------------------------------------------------------------------------------------------------------------
def test_no_note_content_reaches_the_logs(world, captured_logs):
    world.call("notes.list")
    world.call("notes.read", id=SHOPPING)
    world.call("notes.search", query="Pain", in_body=True)
    created = world.call("notes.create", title="Secret title", body="Secret body text")
    world.call("notes.update", id=created["id"], body="Other secret words")
    with pytest.raises(SidecarError):
        world.call("notes.update", id=SHARED, body="x")
    assert len(captured_logs.lines) > 10  # the check is not vacuous: pyicloud's own debug lines were captured
    for fragment in ("Secret", "Lait", "Pain", "Oeufs", "Liste de courses", "Budget", "secret words"):
        assert fragment not in captured_logs.text
