"""ops/drive.py against the in-process fake Apple (real PyiCloudService and DriveService). No network."""

from __future__ import annotations

import base64

import pytest

from icloud_mcp_sidecar.ops import downloads as downloads_ops
from icloud_mcp_sidecar.ops import drive as drive_ops
from tests.ops_harness import Harness

MIB = 1024 * 1024


@pytest.fixture
def h(tmp_path, monkeypatch):
    monkeypatch.setattr("pyicloud.base.PCS_SLEEP_TIME", 0)
    monkeypatch.setattr(drive_ops, "_sleep", lambda _s: None)
    harness = Harness(tmp_path)
    yield harness
    assert harness.apple.unhandled == []
    harness.close()


def names(result):
    return [i["name"] for i in result["items"]]


def read_all(h: Harness, handle: dict) -> bytes:
    out, offset = b"", 0
    while True:
        chunk = h.call("download.read", handle=handle["handle"], offset=offset, length=1024)
        raw = base64.b64decode(chunk["data_base64"])
        out += raw
        offset += len(raw)
        if chunk["eof"]:
            return out


# ------------------------------------------------------------------------------------------------------ list / info
def test_list_root(h):
    result = h.call("drive.list")
    assert result["truncated"] is False
    assert result["folder"]["path"] == "/" and result["folder"]["type"] == "folder" and result["folder"]["name"] == "iCloud Drive"
    assert names(result) == ["Documents", "ReadMe.md", "data.bin", "empty.txt", "mislabeled.txt", "photo.png", "latin1.txt", "long.txt", "Pages"]
    by_name = {i["name"]: i for i in result["items"]}
    assert by_name["Documents"]["type"] == "folder" and by_name["Documents"]["path"] == "/Documents"
    assert by_name["Pages"]["type"] == "app_library"
    readme = by_name["ReadMe.md"]
    assert readme["type"] == "file" and readme["size"] == 8 and readme["extension"] == "md" and readme["path"] == "/ReadMe.md"
    assert readme["modified"] == "2026-11-20T09:30:00Z" and readme["etag"] == "e1" and readme["id"].startswith("FILE::com.apple.CloudDocs::")
    assert "size" not in by_name["Documents"]


def test_list_a_subfolder_by_path_in_any_spelling(h):
    expected = ["Archive", "plan.md"]
    for path in ("/Documents/Projets", "Documents/Projets", "/Documents//Projets/", "/documents/PROJETS", "/./Documents/Projets"):
        result = h.call("drive.list", path=path)
        assert sorted(names(result)) == expected, path
        assert result["folder"]["path"] == "/Documents/Projets"  # canonical spelling


def test_list_by_id(h):
    projets = h.call("drive.info", path="/Documents/Projets")
    result = h.call("drive.list", id=projets["id"])
    assert sorted(names(result)) == ["Archive", "plan.md"] and result["folder"]["path"] == "/Documents/Projets"
    assert result["items"][0]["path"].startswith("/Documents/Projets/")


def test_list_limit_and_truncated(h):
    result = h.call("drive.list", limit=2)
    assert len(result["items"]) == 2 and result["truncated"] is True
    assert h.call("drive.list", limit=9)["truncated"] is False  # nine entries in the root: exactly the limit


def test_list_errors(h):
    assert h.error("drive.list", path="/Nope").kind == "not_found"
    assert h.error("drive.list", path="/Documents/Nope/deeper").kind == "not_found"
    assert h.error("drive.list", path="/ReadMe.md").kind == "unsupported"  # a file
    assert h.error("drive.list", path="/ReadMe.md/child").kind == "not_found"
    assert h.error("drive.list", id="FOLDER::com.apple.CloudDocs::NOPE").kind == "not_found"
    assert h.error("drive.list", path="/Documents/../etc").kind == "invalid_params"
    assert h.error("drive.list", path="/a\x00b").kind == "invalid_params"
    assert h.error("drive.list", path=5).kind == "invalid_params"
    assert h.error("drive.list", id="").kind == "invalid_params"
    assert h.error("drive.list", limit="x").kind == "invalid_params"


def test_case_insensitive_match_only_when_unambiguous(h):
    docs = h.drive.find("/Documents")
    h.drive.add(docs, "FILE", "a.txt", b"lower")
    h.drive.add(docs, "FILE", "A.txt", b"upper")
    assert h.call("drive.read_text", path="/Documents/a.txt")["text"] == "lower"  # exact match wins
    assert h.call("drive.read_text", path="/Documents/A.txt")["text"] == "upper"
    assert h.error("drive.read_text", path="/Documents/A.TXT").kind == "invalid_params"  # two candidates ignoring case
    assert h.call("drive.read_text", path="/documents/NOTES.TXT")["item"]["name"] == "notes.txt"  # a single candidate


def test_info_for_files_folders_root_and_ids(h):
    file_info = h.call("drive.info", path="/Documents/notes.txt")
    assert file_info["type"] == "file" and file_info["extension"] == "txt" and file_info["name"] == "notes.txt"
    assert file_info["size"] == len("Liste de courses\n- pain\n- café\n- thé\n".encode("utf-8"))
    assert file_info["path"] == "/Documents/notes.txt"
    folder = h.call("drive.info", path="/Documents")
    assert folder["type"] == "folder" and "size" not in folder
    assert h.call("drive.info")["path"] == "/" and h.call("drive.info", path="/")["type"] == "folder"
    by_id = h.call("drive.info", id=h.call("drive.info", path="/Documents/Projets/Archive/vieux.txt")["id"])
    assert by_id["path"] == "/Documents/Projets/Archive/vieux.txt" and by_id["name"] == "vieux.txt"  # the path is rebuilt from parent links
    assert h.call("drive.info", id="FOLDER::com.apple.CloudDocs::root")["path"] == "/"
    assert h.error("drive.info", path="/Nope").kind == "not_found"


def test_the_date_with_a_utc_offset_is_converted_to_utc(h):
    node = h.drive.find("/ReadMe.md")
    node.modified = node.modified.replace(hour=23, minute=59)
    assert h.call("drive.info", path="/ReadMe.md")["modified"] == "2026-11-20T23:59:00Z"


# ------------------------------------------------------------------------------------------------------ search
def test_search_by_name_across_folders(h):
    result = h.call("drive.search", query="PLAN")
    assert [i["path"] for i in result["items"]] == ["/Documents/Projets/plan.md"]
    assert result["truncated"] is False and result["scanned"] > 5
    txt = {i["path"] for i in h.call("drive.search", query=".txt")["items"]}
    assert {"/Documents/notes.txt", "/Documents/Projets/Archive/vieux.txt", "/empty.txt", "/long.txt"} <= txt


def test_search_is_breadth_first(h):
    paths = [i["path"] for i in h.call("drive.search", query=".txt")["items"]]
    depth = [p.count("/") for p in paths]
    assert depth == sorted(depth)


def test_search_max_depth(h):
    deep = h.call("drive.search", query="vieux")
    assert [i["path"] for i in deep["items"]] == ["/Documents/Projets/Archive/vieux.txt"]
    shallow = h.call("drive.search", query="vieux", max_depth=2)
    assert shallow["items"] == [] and shallow["truncated"] is True  # a deeper level exists and was not read
    assert [i["name"] for i in h.call("drive.search", query="vieux", max_depth=3)["items"]] == ["vieux.txt"]


def test_search_scoped_to_a_folder(h):
    result = h.call("drive.search", query="txt", path="/Documents")
    assert {i["path"] for i in result["items"]} == {"/Documents/notes.txt", "/Documents/Projets/Archive/vieux.txt"}


def test_search_limit_and_scan_limit_truncate(h):
    few = h.call("drive.search", query="txt", limit=2)
    assert len(few["items"]) == 2 and few["truncated"] is True
    scan = h.call("drive.search", query="txt", scan_limit=3)
    assert scan["scanned"] == 3 and scan["truncated"] is True


def test_search_no_match_is_empty_and_complete(h):
    result = h.call("drive.search", query="zzzzzz")
    assert result["items"] == [] and result["truncated"] is False


def test_search_never_reads_more_folders_than_the_cap(h, monkeypatch):
    monkeypatch.setattr(drive_ops, "MAX_FOLDER_LISTINGS", 3)
    before = sum(1 for c in h.apple.calls if c[1].endswith("retrieveItemDetailsInFolders"))
    result = h.call("drive.search", query="zzzzzz")
    reads = sum(1 for c in h.apple.calls if c[1].endswith("retrieveItemDetailsInFolders")) - before
    assert reads <= 3 + 2 and result["truncated"] is True  # the root plus at most three listings (+ path lookup)


@pytest.mark.parametrize("params", [{"query": ""}, {"query": "  "}, {"query": 3}, {}, {"query": "a", "max_depth": "deep"}])
def test_search_rejects_bad_params(h, params):
    assert h.error("drive.search", **params).kind == "invalid_params"


def test_search_in_a_file_or_missing_folder(h):
    assert h.error("drive.search", query="a", path="/ReadMe.md").kind == "unsupported"
    assert h.error("drive.search", query="a", path="/Nope").kind == "not_found"


# ------------------------------------------------------------------------------------------------------ read_text
def test_read_text(h):
    result = h.call("drive.read_text", path="/Documents/notes.txt")
    assert result["text"] == "Liste de courses\n- pain\n- café\n- thé\n"
    assert result["truncated"] is False and result["encoding"] == "utf-8"
    assert result["item"]["path"] == "/Documents/notes.txt" and result["item"]["extension"] == "txt"


def test_read_text_by_id(h):
    node = h.call("drive.info", path="/ReadMe.md")
    assert h.call("drive.read_text", id=node["id"])["text"] == "# Hello\n"


def test_read_text_max_bytes_truncates_without_splitting_a_character(h):
    full = "Liste de courses\n- pain\n- café".encode("utf-8")
    cut = len(full) - 1  # stops in the middle of the two bytes of é
    result = h.call("drive.read_text", path="/Documents/notes.txt", max_bytes=cut)
    assert result["truncated"] is True and result["text"] == "Liste de courses\n- pain\n- caf"
    exact = h.call("drive.read_text", path="/ReadMe.md", max_bytes=8)
    assert exact["text"] == "# Hello\n" and exact["truncated"] is False
    assert h.call("drive.read_text", path="/ReadMe.md", max_bytes=7)["truncated"] is True


def test_read_text_default_and_maximum_sizes(h):
    big = h.drive.find("/long.txt")
    big.data = b"x" * 300_000
    default = h.call("drive.read_text", path="/long.txt")
    assert len(default["text"]) == 200_000 and default["truncated"] is True
    huge = h.call("drive.read_text", path="/long.txt", max_bytes=5_000_000)  # capped at 1 000 000
    assert len(huge["text"]) == 300_000 and huge["truncated"] is False
    big.data = b"y" * 1_500_000
    assert len(h.call("drive.read_text", path="/long.txt", max_bytes=5_000_000)["text"]) == 1_000_000


@pytest.mark.parametrize("path", ["/data.bin", "/Documents/report.pdf", "/photo.png", "/mislabeled.txt"])
def test_read_text_refuses_binary_files(h, path):
    err = h.error("drive.read_text", path=path)
    assert err.kind == "unsupported" and "download" in err.message


def test_a_binary_extension_is_refused_without_fetching_the_file(h):
    h.error("drive.read_text", path="/photo.png")
    assert not any("cvws.icloud-content.com" in c[1] for c in h.apple.calls)


def test_read_text_replaces_invalid_utf8_and_strips_a_bom(h):
    assert h.call("drive.read_text", path="/latin1.txt")["text"] == "caf\ufffd cr\ufffdme\n"
    h.drive.add(h.drive.root, "FILE", "bom.txt", b"\xef\xbb\xbfhello")
    assert h.call("drive.read_text", path="/bom.txt")["text"] == "hello"


def test_read_text_of_an_empty_file(h):
    result = h.call("drive.read_text", path="/empty.txt")
    assert result["text"] == "" and result["truncated"] is False and result["item"]["size"] == 0


def test_read_text_errors(h):
    assert h.error("drive.read_text", path="/Documents").kind == "unsupported"
    assert h.error("drive.read_text", path="/Nope.txt").kind == "not_found"
    assert h.error("drive.read_text", path="/ReadMe.md", max_bytes=0.5).kind == "invalid_params"
    assert h.error("drive.read_text").kind == "unsupported"  # no path = the root folder


def test_read_text_leaves_nothing_on_disk(h):
    h.call("drive.read_text", path="/Documents/notes.txt")
    assert h.tmp_files() == []


# ------------------------------------------------------------------------------------------------------ download
def test_download_text_and_binary(h):
    text = h.call("drive.download", path="/Documents/notes.txt")
    assert text["filename"] == "notes.txt" and text["mime_type"] == "text/plain"
    assert read_all(h, text) == h.drive.content("/Documents/notes.txt") and text["size"] == len(h.drive.content("/Documents/notes.txt"))
    binary = h.call("drive.download", path="/data.bin")
    assert binary["mime_type"] == "application/octet-stream" and read_all(h, binary) == bytes(range(256)) * 4
    pdf = h.call("drive.download", path="/Documents/report.pdf")
    assert pdf["mime_type"] == "application/pdf"
    assert len(h.tmp_files()) == 3
    for handle in (text, binary, pdf):
        h.call("download.close", handle=handle["handle"])
    assert h.tmp_files() == []


def test_download_by_id_and_empty_file(h):
    node = h.call("drive.info", path="/empty.txt")
    handle = h.call("drive.download", id=node["id"])
    assert handle["size"] == 0 and read_all(h, handle) == b""


def test_download_errors(h):
    assert h.error("drive.download", path="/Documents").kind == "unsupported"
    assert h.error("drive.download", path="/Nope").kind == "not_found"
    assert h.tmp_files() == []


def test_download_over_the_cap_is_too_large(h, monkeypatch):
    monkeypatch.setattr(downloads_ops, "MAX_DOWNLOAD_BYTES", 100)
    monkeypatch.setattr(drive_ops, "MAX_DOWNLOAD_BYTES", 100)
    assert h.error("drive.download", path="/data.bin").kind == "too_large"
    assert h.tmp_files() == [] and len(h.downloads) == 0


def test_download_cap_is_enforced_while_streaming(h, monkeypatch):
    monkeypatch.setattr(downloads_ops, "MAX_DOWNLOAD_BYTES", 300)
    # the listing says the file is small (the size Apple reported), the bytes are not
    h.drive.find("/data.bin").data = b"z" * 2000
    original = h.drive.find("/data.bin").summary
    h.drive.find("/data.bin").summary = lambda: {**original(), "size": 10}
    assert h.error("drive.download", path="/data.bin").kind == "too_large"
    assert h.tmp_files() == []


def test_download_filename_is_a_plain_name(h):
    h.drive.add(h.drive.root, "FILE", "we:ird*.txt", b"x")
    handle = h.call("drive.download", path="/we:ird*.txt")
    assert handle["filename"] == "we_ird_.txt"


# ------------------------------------------------------------------------------------------------------ write_text
def test_write_text_creates_a_file(h):
    item = h.call("drive.write_text", path="/Documents/nouveau.txt", text="Bonjour — café\n")
    assert item["type"] == "file" and item["name"] == "nouveau.txt" and item["path"] == "/Documents/nouveau.txt"
    assert item["extension"] == "txt" and item["size"] == len("Bonjour — café\n".encode("utf-8"))
    assert h.drive.content("/Documents/nouveau.txt") == "Bonjour — café\n".encode("utf-8")
    assert "nouveau.txt" in h.drive.names("/Documents")
    assert h.call("drive.read_text", path="/Documents/nouveau.txt")["text"] == "Bonjour — café\n"
    assert h.drive.trashed_names() == []


def test_write_text_sends_a_bare_file_name_to_apple(h):
    h.call("drive.write_text", path="/Documents/Projets/idée.md", text="x")
    assert [p["filename"] for p in h.drive.pending.values()] == ["idée.md"]
    assert h.drive.names("/Documents/Projets") == ["Archive", "idée.md", "plan.md"]


def test_write_text_in_the_root_and_empty_text(h):
    item = h.call("drive.write_text", path="/vide.txt", text="")
    assert item["path"] == "/vide.txt" and h.drive.content("/vide.txt") == b""


def test_write_text_existing_file_is_a_conflict_unless_overwrite(h):
    before = h.drive.content("/Documents/notes.txt")
    for flag in ({}, {"overwrite": False}):
        assert h.error("drive.write_text", path="/Documents/notes.txt", text="NEW", **flag).kind == "conflict"
    assert h.error("drive.write_text", path="/documents/NOTES.TXT", text="NEW").kind == "conflict"  # same file, other case
    assert h.drive.content("/Documents/notes.txt") == before and h.drive.trashed_names() == []
    assert "add_file:notes.txt" not in h.drive.log


def test_write_text_overwrite_replaces_the_file_and_trashes_only_the_old_one(h):
    others_before = {p: h.drive.content(p) for p in ("/Documents/report.pdf", "/ReadMe.md", "/Documents/Projets/plan.md")}
    names_before = h.drive.names("/Documents")
    item = h.call("drive.write_text", path="/Documents/notes.txt", text="remplacé", overwrite=True)
    assert item["name"] == "notes.txt" and item["size"] == len("remplacé".encode())
    assert h.drive.content("/Documents/notes.txt") == "remplacé".encode()
    assert h.drive.names("/Documents") == names_before  # no "notes 2.txt" left behind
    assert h.drive.trashed_names() == ["notes.txt"]  # the old version is recoverable from Recently Deleted
    assert {p: h.drive.content(p) for p in others_before} == others_before


def test_write_text_overwrite_of_an_existing_file_keeps_apples_spelling(h):
    item = h.call("drive.write_text", path="/readme.MD", text="# v2", overwrite=True)
    assert item["name"] == "ReadMe.md" and h.drive.content("/ReadMe.md") == b"# v2"


def test_write_text_overwrite_that_fails_puts_the_old_file_back(h):
    before = h.drive.content("/Documents/notes.txt")
    h.drive.fail_update_status = 503
    assert h.error("drive.write_text", path="/Documents/notes.txt", text="NEW", overwrite=True).kind == "apple_unavailable"
    assert h.drive.log[-1] == "put_back"
    assert h.drive.content("/Documents/notes.txt") == before and h.drive.trashed_names() == []


def test_write_text_overwrite_of_a_changed_file_is_a_conflict_and_changes_nothing(h):
    h.drive.force_trash_status = "STALE_ETAG"
    before = h.drive.content("/Documents/notes.txt")
    err = h.error("drive.write_text", path="/Documents/notes.txt", text="NEW", overwrite=True)
    assert err.kind == "conflict"
    assert h.drive.content("/Documents/notes.txt") == before and h.drive.trashed_names() == []
    assert not any(entry.startswith("add_file") for entry in h.drive.log)


def test_write_text_errors(h):
    assert h.error("drive.write_text", path="/Documents/Projets", text="x").kind == "conflict"  # a folder is in the way
    assert h.error("drive.write_text", path="/Documents/Projets", text="x", overwrite=True).kind == "conflict"
    assert h.error("drive.write_text", path="/Nope/x.txt", text="x").kind == "not_found"  # parent folders are not created
    assert h.error("drive.write_text", path="/ReadMe.md/x.txt", text="x").kind == "not_found"
    assert h.error("drive.write_text", path="/", text="x").kind == "invalid_params"
    assert h.error("drive.write_text", path="/a/../b.txt", text="x").kind == "invalid_params"
    assert h.error("drive.write_text", path="/ok.txt", text=5).kind == "invalid_params"
    assert h.error("drive.write_text", path="/ok.txt", text="x", overwrite="yes").kind == "invalid_params"
    assert h.error("drive.write_text", path="/ ", text="x").kind == "invalid_params"
    assert h.error("drive.write_text", path="/" + "n" * 300, text="x").kind == "invalid_params"
    assert h.drive.names("/") .count("ok.txt") == 0 and h.drive.trashed_names() == []


def test_write_text_too_large(h):
    assert h.error("drive.write_text", path="/big.txt", text="a" * (5 * MIB + 1)).kind == "too_large"
    assert h.call("drive.write_text", path="/big.txt", text="a" * (5 * MIB))["size"] == 5 * MIB


def test_write_text_never_deletes_other_files(h):
    before = sorted(h.drive.names("/") + h.drive.names("/Documents"))
    h.call("drive.write_text", path="/Documents/a.txt", text="1")
    h.call("drive.write_text", path="/Documents/a.txt", text="2", overwrite=True)
    h.call("drive.write_text", path="/b.txt", text="3")
    after = sorted(h.drive.names("/") + h.drive.names("/Documents"))
    assert [n for n in before if n not in after] == []
    assert h.drive.trashed_names() == ["a.txt"]  # only the file that was replaced


def test_write_text_without_an_upload_token_is_needs_login(h):
    h.api.session.cookies.clear()
    err = h.error("drive.write_text", path="/x.txt", text="x")
    assert err.kind == "needs_login"


def test_write_text_not_listed_after_the_upload_is_apple_unavailable(h, monkeypatch):
    monkeypatch.setattr(drive_ops, "_find_uploaded", lambda *a, **k: None)
    assert h.error("drive.write_text", path="/x.txt", text="x").kind == "apple_unavailable"


# ------------------------------------------------------------------------------------------------------ make_folder
def test_make_folder_creates_nested_folders_like_mkdir_p(h):
    item = h.call("drive.make_folder", path="/Documents/Nouveau/Sous/Niveau")
    assert item["type"] == "folder" and item["name"] == "Niveau" and item["path"] == "/Documents/Nouveau/Sous/Niveau"
    assert h.drive.find("/Documents/Nouveau/Sous/Niveau") is not None
    assert h.drive.names("/Documents") == ["Nouveau", "Projets", "notes.txt", "report.pdf"]
    assert h.call("drive.list", path="/Documents/Nouveau/Sous")["items"][0]["name"] == "Niveau"


def test_make_folder_is_idempotent_and_matches_existing_folders_ignoring_case(h):
    first = h.call("drive.make_folder", path="/Documents/Projets")
    assert first["path"] == "/Documents/Projets" and first["id"] == h.call("drive.info", path="/Documents/Projets")["id"]
    deeper = h.call("drive.make_folder", path="/documents/projets/Neuf")
    assert deeper["path"] == "/Documents/Projets/Neuf"
    assert h.drive.names("/Documents") == ["Projets", "notes.txt", "report.pdf"]  # no second "projets"


def test_make_folder_in_the_root(h):
    assert h.call("drive.make_folder", path="Archives")["path"] == "/Archives"


def test_make_folder_errors(h):
    assert h.error("drive.make_folder", path="/ReadMe.md").kind == "conflict"
    assert h.error("drive.make_folder", path="/Documents/notes.txt/sub").kind == "conflict"
    assert h.error("drive.make_folder", path="/").kind == "invalid_params"
    assert h.error("drive.make_folder", path="/a/../b").kind == "invalid_params"
    assert h.error("drive.make_folder", path=None).kind == "invalid_params"
    assert h.drive.names("/") .count("a") == 0


# ------------------------------------------------------------------------------------------------------ errors
CALLS = [
    ("drive.list", {}),
    ("drive.search", {"query": "x"}),
    ("drive.info", {"path": "/Documents"}),
    ("drive.read_text", {"path": "/ReadMe.md"}),
    ("drive.download", {"path": "/ReadMe.md"}),
    ("drive.write_text", {"path": "/x.txt", "text": "x"}),
    ("drive.make_folder", {"path": "/Nouveau"}),
]


@pytest.mark.parametrize("method,params", CALLS)
def test_a_503_from_apple_is_apple_unavailable(h, method, params):
    h.drive.fail_status = 503
    err = h.error(method, **params)
    assert err.kind == "apple_unavailable" and err.status == 503


@pytest.mark.parametrize("method,params", CALLS)
def test_a_421_from_apple_is_needs_login(h, method, params):
    h.drive.fail_status = 421
    assert h.error(method, **params).kind == "needs_login"


def test_a_failing_content_host_leaves_no_file(h):
    h.drive.fail_content_status = 503
    assert h.error("drive.download", path="/Documents/notes.txt").kind == "apple_unavailable"
    assert h.error("drive.read_text", path="/Documents/notes.txt").kind == "apple_unavailable"
    assert h.tmp_files() == [] and len(h.downloads) == 0


@pytest.mark.parametrize("method,params", CALLS[:5])
def test_adp_consent_never_given_is_adp_approval_required(h, method, params):
    h.apple.state["pcs"]["mode"] = "adp_never"
    assert h.error(method, **params).kind == "adp_approval_required"


def test_the_drive_is_untouched_when_consent_is_missing(h):
    h.apple.state["pcs"]["mode"] = "adp_never"
    h.error("drive.write_text", path="/x.txt", text="x")
    assert h.drive.names("/").count("x.txt") == 0 and h.drive.pending == {}


def test_module_exposes_exactly_the_drive_methods():
    assert set(drive_ops.METHODS) == {
        "drive.list", "drive.search", "drive.info", "drive.read_text", "drive.download", "drive.write_text", "drive.make_folder",
    }
