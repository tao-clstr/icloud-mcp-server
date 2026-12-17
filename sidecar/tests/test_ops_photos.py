"""ops/photos.py against the in-process fake Apple (real PyiCloudService, typed CloudKit client, real JPEGs). No network."""

from __future__ import annotations

import base64
import io
import os

import pytest
from PIL import Image

from icloud_mcp_sidecar.ops import downloads as downloads_ops
from icloud_mcp_sidecar.ops import photos as photos_ops
from tests.fake_apple.services import photos as fake_photos
from tests.ops_harness import Harness

MIB = 1024 * 1024


@pytest.fixture
def h(tmp_path, monkeypatch):
    monkeypatch.setattr("pyicloud.base.PCS_SLEEP_TIME", 0)
    harness = Harness(tmp_path)
    yield harness
    assert harness.apple.unhandled == []  # the code under test never asked the fake for a route it does not have
    harness.close()


def ids(result):
    return [p["id"] for p in result["photos"]]


def read_all(h: Harness, handle: dict) -> bytes:
    out, offset = b"", 0
    while True:
        chunk = h.call("download.read", handle=handle["handle"], offset=offset, length=64 * 1024)
        raw = base64.b64decode(chunk["data_base64"])
        out += raw
        offset += len(raw)
        if chunk["eof"]:
            return out


def decode(image: dict) -> Image.Image:
    raw = base64.b64decode(image["data_base64"])
    assert raw[:3] == b"\xff\xd8\xff", "not a JPEG"
    assert len(raw) == image["bytes"]
    img = Image.open(io.BytesIO(raw))
    img.load()
    assert (img.width, img.height) == (image["width"], image["height"])
    return img


# ------------------------------------------------------------------------------------------------------ list_albums
def test_list_albums_has_smart_and_user_albums_with_kinds_and_counts(h):
    albums = {a["name"]: a for a in h.call("photos.list_albums")["albums"]}
    assert albums["All Photos"] == {"id": "Library", "name": "All Photos", "kind": "smart", "count": 10}
    assert albums["Favorites"]["count"] == 2 and albums["Videos"]["count"] == 1
    assert albums["Screenshots"]["count"] == 1 and albums["Live"]["count"] == 1
    assert albums["Voyage Japon"] == {"id": "ALBUM-JAPAN", "name": "Voyage Japon", "kind": "user", "count": 3}
    assert albums["Archives 2025"]["kind"] == "folder" and "count" not in albums["Archives 2025"]
    assert albums["Archives 2025/Noel 2025"] == {"id": "ALBUM-NOEL", "name": "Archives 2025/Noel 2025", "kind": "user", "count": 1}
    assert "Ancien Test" not in albums  # a deleted album is not listed
    assert not any(a["kind"] == "shared" for a in albums.values())


def test_list_albums_include_shared_adds_shared_streams(h):
    albums = h.call("photos.list_albums", include_shared=True)["albums"]
    assert {"id": "GUID-FAMILLE", "name": "Famille", "kind": "shared"} in albums


def test_list_albums_rejects_a_non_boolean_include_shared(h):
    assert h.error("photos.list_albums", include_shared="yes").kind == "invalid_params"


# ------------------------------------------------------------------------------------------------------ search
def test_search_default_is_all_photos_newest_first_without_hidden_ones(h):
    result = h.call("photos.search")
    assert ids(result) == [f"ASSET-{n}" for n in (10, 9, 8, 7, 6, 5, 4, 3, 2, 1)]
    assert result["scanned"] == 10 and result["truncated"] is False
    first = result["photos"][0]
    assert first == {
        "id": "ASSET-10", "filename": "IMG_0010.JPG", "media_type": "photo", "created": "2026-12-10T14:00:00Z",
        "added": "2026-12-10T15:00:00Z", "width": 1600, "height": 1200, "size": first["size"], "favorite": False,
    }
    by_id = {p["id"]: p for p in result["photos"]}
    assert by_id["ASSET-3"]["media_type"] == "video"
    assert by_id["ASSET-4"]["media_type"] == "live_photo"
    assert by_id["ASSET-2"]["favorite"] is True
    assert "ASSET-11" not in by_id  # hidden


def test_search_limit_and_truncated(h):
    three = h.call("photos.search", limit=3)
    assert ids(three) == ["ASSET-10", "ASSET-9", "ASSET-8"] and three["truncated"] is True
    exact = h.call("photos.search", limit=10)
    assert len(exact["photos"]) == 10 and exact["truncated"] is False  # exactly as many matches as the limit


def test_search_limit_is_capped_at_200_and_defaults_to_50(h):
    h.photos.add_filler(300)
    default = h.call("photos.search", scan_limit=5000)
    assert len(default["photos"]) == 50 and default["truncated"] is True
    capped = h.call("photos.search", limit=9999, scan_limit=5000)
    assert len(capped["photos"]) == 200 and capped["truncated"] is True


def test_search_date_window(h):
    result = h.call("photos.search", start_date="2026-06-01", end_date="2026-09-30")
    assert ids(result) == ["ASSET-7", "ASSET-6", "ASSET-5"]


def test_search_date_only_end_date_includes_that_whole_day(h):
    assert ids(h.call("photos.search", start_date="2026-09-09", end_date="2026-09-09")) == ["ASSET-7"]  # taken at 15:00 UTC


def test_search_date_with_offset_and_naive_times(h):
    # 2026-12-01T08:00Z is ASSET-9; 10:00+02:00 is exactly 08:00Z (included), 10:01+02:00 is after it
    assert "ASSET-9" in ids(h.call("photos.search", start_date="2026-12-01T10:00:00+02:00"))
    assert "ASSET-9" not in ids(h.call("photos.search", start_date="2026-12-01T10:01:00+02:00"))
    assert "ASSET-9" in ids(h.call("photos.search", start_date="2026-12-01T08:00:00"))  # no offset: UTC
    assert ids(h.call("photos.search", start_date="2026-12-01T08:00:00Z", end_date="2026-12-01T08:00:00Z")) == []  # [start, end)


def test_search_stops_early_when_the_walk_leaves_the_date_window(h):
    h.photos.add_filler(400)  # 400 older pictures, which a newest-first walk must never visit
    result = h.call("photos.search", start_date="2026-06-01")
    assert ids(result) == [f"ASSET-{n}" for n in (10, 9, 8, 7, 6, 5)]
    assert result["scanned"] == 7  # six matches and the first older picture, which ends the walk
    assert result["truncated"] is False
    queries = [c for c in h.apple.calls if c[1].endswith("/records/query")]
    assert len(queries) <= 4  # indexing check, album list, one page of pictures


def test_search_without_a_window_walks_pages_and_reports_scanned(h):
    h.photos.add_filler(400)
    result = h.call("photos.search", filename="FILL_00000", scan_limit=5000, limit=5)
    assert [p["filename"] for p in result["photos"]] == ["FILL_00000.JPG"]
    assert result["scanned"] == 410 and result["truncated"] is False  # 410 pictures, three pages of 100


def test_search_scan_limit_truncates(h):
    h.photos.add_filler(400)
    result = h.call("photos.search", filename="FILL_00000", scan_limit=100)
    assert result["photos"] == [] and result["scanned"] == 100 and result["truncated"] is True


def test_search_scan_limit_default_is_500(h):
    h.photos.add_filler(700)
    result = h.call("photos.search", filename="NEVER-MATCHES")
    assert result["scanned"] == 500 and result["truncated"] is True


def test_search_scan_limit_when_nothing_is_left_is_not_truncated(h):
    result = h.call("photos.search", scan_limit=10)
    assert result["scanned"] == 10 and result["truncated"] is False


def test_search_by_album_name_id_fullname_and_case(h):
    expected = ["ASSET-6", "ASSET-4", "ASSET-2"]
    assert ids(h.call("photos.search", album="Voyage Japon")) == expected
    assert ids(h.call("photos.search", album="ALBUM-JAPAN")) == expected
    assert ids(h.call("photos.search", album="voyage japon")) == expected
    assert ids(h.call("photos.search", album="Archives 2025/Noel 2025")) == ["ASSET-9"]
    assert ids(h.call("photos.search", album="Noel 2025")) == ["ASSET-9"]
    assert ids(h.call("photos.search", album="Favorites")) == ["ASSET-9", "ASSET-2"]
    assert len(ids(h.call("photos.search", album="All Photos"))) == 10
    assert len(ids(h.call("photos.search", album="library"))) == 10


def test_search_album_with_a_date_window_stops_early_too(h):
    result = h.call("photos.search", album="Voyage Japon", start_date="2026-05-01")
    assert ids(result) == ["ASSET-6", "ASSET-4"] and result["scanned"] == 3 and result["truncated"] is False


def test_search_unknown_or_deleted_album_is_not_found(h):
    assert h.error("photos.search", album="Nope").kind == "not_found"
    assert h.error("photos.search", album="Ancien Test").kind == "not_found"


def test_search_ambiguous_album_name_asks_for_an_id(h):
    h.photos.albums.append({"id": "ALBUM-DUP", "name": "voyage japon", "type": 0, "parent": None, "deleted": False, "position": 9})
    assert h.error("photos.search", album="VOYAGE JAPON").kind == "invalid_params"
    assert ids(h.call("photos.search", album="Voyage Japon")) == ["ASSET-6", "ASSET-4", "ASSET-2"]  # exact name still wins
    assert h.call("photos.search", album="ALBUM-DUP")["photos"] == []


def test_search_a_new_album_is_found_after_a_refresh(h):
    h.call("photos.search", album="Voyage Japon")  # fills the album cache
    h.photos.albums.append({"id": "ALBUM-NEW", "name": "Nouvel Album", "type": 0, "parent": None, "deleted": False, "position": 9})
    h.photos.by_asset("ASSET-1").albums.append("ALBUM-NEW")
    assert ids(h.call("photos.search", album="Nouvel Album")) == ["ASSET-1"]


@pytest.mark.parametrize("media_type,expected", [
    ("video", ["ASSET-3"]),
    ("live_photo", ["ASSET-4"]),
    ("screenshot", ["ASSET-5"]),
    ("photo", ["ASSET-10", "ASSET-9", "ASSET-8", "ASSET-7", "ASSET-6", "ASSET-5", "ASSET-2", "ASSET-1"]),
])
def test_search_media_type(h, media_type, expected):
    assert ids(h.call("photos.search", media_type=media_type)) == expected


def test_search_media_type_any_is_everything(h):
    assert len(ids(h.call("photos.search", media_type="any"))) == 10


def test_search_screenshots_inside_an_album_use_the_subtype_heuristic(h):
    assert h.call("photos.search", media_type="screenshot", album="Voyage Japon")["photos"] == []
    h.photos.by_asset("ASSET-6").subtype = 4
    assert ids(h.call("photos.search", media_type="screenshot", album="Voyage Japon")) == ["ASSET-6"]


def test_search_screenshot_by_filename_when_the_subtype_is_missing(h):
    shot = h.photos.by_asset("ASSET-2")
    shot.filename = "Screenshot 2026-03-02 at 09.30.00.png"
    assert ids(h.call("photos.search", media_type="screenshot", album="Voyage Japon")) == ["ASSET-2"]


def test_search_favorites_only_and_filename(h):
    assert ids(h.call("photos.search", favorites_only=True)) == ["ASSET-9", "ASSET-2"]
    assert ids(h.call("photos.search", filename="0004")) == ["ASSET-4"]
    assert ids(h.call("photos.search", filename="img_000")) == [f"ASSET-{n}" for n in (9, 8, 7, 6, 5, 4, 3, 2, 1)]


def test_search_filters_combine(h):
    result = h.call("photos.search", favorites_only=True, start_date="2026-12-01", album="Voyage Japon")
    assert result["photos"] == []
    assert ids(h.call("photos.search", favorites_only=True, start_date="2026-12-01")) == ["ASSET-9"]


@pytest.mark.parametrize("params", [
    {"media_type": "gif"}, {"limit": "ten"}, {"limit": True}, {"start_date": "yesterday"}, {"end_date": 5},
    {"favorites_only": "yes"}, {"filename": 3}, {"album": 4}, {"scan_limit": 1.5},
])
def test_search_rejects_bad_params(h, params):
    assert h.error("photos.search", **params).kind == "invalid_params"


# ------------------------------------------------------------------------------------------------------ get
def test_get_returns_the_asset_with_its_versions(h):
    got = h.call("photos.get", id="ASSET-4")
    assert got["id"] == "ASSET-4" and got["media_type"] == "live_photo" and got["filename"] == "IMG_0004.JPG"
    versions = {v["name"]: v for v in got["versions"]}
    assert set(versions) == {"original", "medium", "thumb", "original_video"}
    assert versions["medium"] == {"name": "medium", "width": 800, "height": 600, "size": versions["medium"]["size"], "type": "public.jpeg"}
    assert versions["original_video"]["type"] == "com.apple.quicktime-movie"
    assert h.call("photos.get", id="ASSET-2")["favorite"] is True
    assert {v["name"] for v in h.call("photos.get", id="ASSET-3")["versions"]} >= {"original", "medium_image", "thumb_image"}


def test_get_with_an_album_validates_the_album(h):
    assert h.call("photos.get", id="ASSET-2", album="Voyage Japon")["id"] == "ASSET-2"
    assert h.error("photos.get", id="ASSET-2", album="Nope").kind == "not_found"


def test_get_unknown_deleted_or_malformed_ids(h):
    assert h.error("photos.get", id="ASSET-999").kind == "not_found"
    assert h.error("photos.get", id="MASTER-1").kind == "not_found"  # a master id is not an asset id
    h.photos.by_asset("ASSET-1").deleted = True
    assert h.error("photos.get", id="ASSET-1").kind == "not_found"
    for bad in (None, "", 5, "x" * 300):
        assert h.error("photos.get", id=bad).kind == "invalid_params"


def test_get_an_unknown_id_does_not_scan_the_library(h):
    h.photos.add_filler(300)
    before = len(h.apple.calls)
    assert h.error("photos.get", id="ASSET-404").kind == "not_found"
    assert len(h.apple.calls) - before <= 2  # one lookup, not a walk over 310 pictures


# ------------------------------------------------------------------------------------------------------ view
def test_view_one_photo_uses_the_medium_version_without_upscaling(h):
    result = h.call("photos.view", ids=["ASSET-1"])
    assert result["reduced"] is False and result["max_dimension"] == 1568 and result["quality"] == 0.8
    (image,) = result["images"]
    assert image["ok"] and image["id"] == "ASSET-1" and image["source"] == "medium"
    assert image["filename"] == "IMG_0001.JPG" and image["created"] == "2026-01-15T10:00:00Z"
    img = decode(image)
    assert img.size == (800, 600) and image["bytes"] == result["total_bytes"]
    assert h.tmp_files() == []  # nothing left on disk


def test_view_resizes_to_max_dimension(h):
    result = h.call("photos.view", ids=["ASSET-1", "ASSET-10"], max_dimension=200)
    for image in result["images"]:
        assert max(decode(image).size) == 200
    assert (result["images"][0]["width"], result["images"][0]["height"]) == (200, 150)
    assert result["reduced"] is False and result["max_dimension"] == 200


def test_view_max_dimension_is_capped_at_2048(h):
    assert h.call("photos.view", ids=["ASSET-1"], max_dimension=99999)["max_dimension"] == 2048


def test_view_quality_changes_the_size(h):
    low = h.call("photos.view", ids=["ASSET-10"], quality=0.3)
    high = h.call("photos.view", ids=["ASSET-10"], quality=0.95)
    assert low["images"][0]["bytes"] < high["images"][0]["bytes"]
    assert low["quality"] == 0.3 and high["quality"] == 0.95


def test_view_reduces_progressively_to_fit_the_budget(h):
    result = h.call("photos.view", ids=["ASSET-10", "ASSET-2", "ASSET-9"], max_total_bytes=40_000)
    assert result["reduced"] is True and result["total_bytes"] <= 40_000
    assert result["quality"] < 0.8 and result["max_dimension"] < 1568
    assert sum(i["bytes"] for i in result["images"]) == result["total_bytes"]
    for image in result["images"]:
        assert image["ok"] and max(decode(image).size) <= result["max_dimension"]


def test_view_the_default_budget_is_4_mib(h):
    result = h.call("photos.view", ids=[f"ASSET-{n}" for n in (1, 2, 3, 4, 9, 10)])
    assert result["total_bytes"] <= 4 * MIB and result["reduced"] is False
    assert all(i["ok"] for i in result["images"])


def test_view_drops_pictures_that_cannot_fit_even_at_the_floor(h):
    result = h.call("photos.view", ids=["ASSET-1", "ASSET-10"], max_total_bytes=1024)
    assert result["total_bytes"] <= 1024 and result["reduced"] is True
    failed = [i for i in result["images"] if not i["ok"]]
    assert failed and all(i["error_kind"] == "too_large" for i in failed)
    assert [i["id"] for i in result["images"]] == ["ASSET-1", "ASSET-10"]


def test_view_one_bad_id_does_not_fail_the_others(h):
    result = h.call("photos.view", ids=["ASSET-1", "ASSET-404", "ASSET-9"])
    ok = [i["ok"] for i in result["images"]]
    assert ok == [True, False, True]
    assert result["images"][1]["error_kind"] == "not_found" and "data_base64" not in result["images"][1]
    assert result["total_bytes"] == result["images"][0]["bytes"] + result["images"][2]["bytes"]


def test_view_source_selection(h):
    sources = {i["id"]: i for i in h.call("photos.view", ids=["ASSET-6", "ASSET-5", "ASSET-7", "ASSET-3"])["images"]}
    assert sources["ASSET-6"]["source"] == "medium"        # a HEIC original is never decoded: the JPEG preview is used
    assert sources["ASSET-5"]["source"] == "thumb"         # no medium: the thumbnail
    assert sources["ASSET-7"]["source"] == "original"      # no previews, original is a JPEG
    assert sources["ASSET-3"]["source"] == "video_poster"  # a video is shown by its poster
    assert all(i["ok"] for i in sources.values())


def test_view_a_png_original_is_converted_to_jpeg(h):
    del h.photos.by_asset("ASSET-5").variants["thumb"]
    (image,) = h.call("photos.view", ids=["ASSET-5"])["images"]
    assert image["ok"] and image["source"] == "original"
    assert decode(image).format == "JPEG"


def test_view_a_heic_with_no_preview_is_unsupported(h):
    (image,) = h.call("photos.view", ids=["ASSET-8"])["images"]
    assert image["ok"] is False and image["error_kind"] == "unsupported"
    assert h.call("photos.view", ids=["ASSET-8"])["total_bytes"] == 0


def test_view_a_huge_source_is_too_large_not_decoded(h, monkeypatch):
    monkeypatch.setattr(photos_ops, "MAX_VIEW_SOURCE_BYTES", 1000)
    (image,) = h.call("photos.view", ids=["ASSET-1"])["images"]
    assert image["ok"] is False and image["error_kind"] == "too_large"


def test_view_a_corrupt_preview_falls_back_to_the_next_source(h):
    photo = h.photos.by_asset("ASSET-1")
    photo.variants["medium"] = ("raw", b"this is not an image")
    (image,) = h.call("photos.view", ids=["ASSET-1"])["images"]
    assert image["ok"] and image["source"] == "thumb"


def test_view_a_transparent_png_is_flattened_on_white(h):
    buf = io.BytesIO()
    Image.new("RGBA", (40, 40), (255, 0, 0, 0)).save(buf, format="PNG")  # fully transparent
    photo = h.photos.by_asset("ASSET-5")
    photo.variants = {"original": ("raw", buf.getvalue())}
    photo.item_type = "public.png"
    (image,) = h.call("photos.view", ids=["ASSET-5"])["images"]
    assert image["ok"] and decode(image).convert("RGB").getpixel((5, 5))[0] > 240


@pytest.mark.parametrize("bad_ids", [[], ["a"] * 7, "ASSET-1", None, [1], [""]])
def test_view_validates_ids(h, bad_ids):
    assert h.error("photos.view", ids=bad_ids).kind == "invalid_params"


def test_view_six_ids_are_accepted(h):
    result = h.call("photos.view", ids=["ASSET-1", "ASSET-2", "ASSET-4", "ASSET-6", "ASSET-9", "ASSET-3"])
    assert len(result["images"]) == 6 and all(i["ok"] for i in result["images"])


# ------------------------------------------------------------------------------------------------------ download
def test_download_defaults_to_the_original_and_streams_through_the_registry(h):
    handle = h.call("photos.download", id="ASSET-2")
    assert set(handle) == {"handle", "filename", "size", "mime_type"}
    assert handle["filename"] == "IMG_0002.JPG" and handle["mime_type"] == "image/jpeg"
    expected = h.photos.by_asset("ASSET-2").blob("original")
    assert handle["size"] == len(expected) and read_all(h, handle) == expected
    assert len(h.tmp_files()) == 1
    h.call("download.close", handle=handle["handle"])
    assert h.tmp_files() == []


def test_download_versions_and_mime_types(h):
    medium = h.call("photos.download", id="ASSET-2", version="medium")
    assert read_all(h, medium) == h.photos.by_asset("ASSET-2").blob("medium")
    thumb = h.call("photos.download", id="ASSET-2", version="thumb")
    assert thumb["size"] == len(h.photos.by_asset("ASSET-2").blob("thumb"))
    heic = h.call("photos.download", id="ASSET-6")
    assert heic["mime_type"] == "image/heic" and heic["filename"].lower().endswith(".heic")
    mov = h.call("photos.download", id="ASSET-3")
    assert mov["mime_type"] == "video/quicktime" and read_all(h, mov) == h.photos.by_asset("ASSET-3").blob("original")
    png = h.call("photos.download", id="ASSET-5")
    assert png["mime_type"] == "image/png"


def test_download_errors(h):
    assert h.error("photos.download", id="ASSET-404").kind == "not_found"
    assert h.error("photos.download", id="ASSET-7", version="medium").kind == "not_found"  # that picture has no medium version
    assert h.error("photos.download", id="ASSET-2", version="huge").kind == "invalid_params"
    assert h.error("photos.download", id=None).kind == "invalid_params"
    assert h.tmp_files() == []


def test_download_over_the_cap_is_too_large_and_leaves_nothing(h, monkeypatch):
    monkeypatch.setattr(downloads_ops, "MAX_DOWNLOAD_BYTES", 1000)
    assert h.error("photos.download", id="ASSET-2").kind == "too_large"  # known size is checked before any byte is fetched
    assert h.tmp_files() == [] and len(h.downloads) == 0


def test_download_cap_is_enforced_while_streaming_when_the_size_is_unknown(h, monkeypatch):
    monkeypatch.setattr(downloads_ops, "MAX_DOWNLOAD_BYTES", 5000)
    h.photos.by_asset("ASSET-1").variants["original"] = ("raw", b"z" * 20000)
    # a record that carries no size for the original (the token has only a URL): the cap must still hold while streaming
    original = h.photos.master_record

    def without_size(p):
        record = original(p)
        record["fields"]["resOriginalRes"] = {"type": "ASSETID", "value": {"downloadURL": h.photos.download_url(p, "original"), "fileChecksum": "x"}}
        return record

    h.photos.master_record = without_size
    assert h.error("photos.download", id="ASSET-1").kind == "too_large"
    assert h.tmp_files() == []


def test_download_filename_cannot_escape_the_private_folder(h):
    h.photos.by_asset("ASSET-1").filename = "../../evil name.JPG"
    handle = h.call("photos.download", id="ASSET-1")
    assert handle["filename"] == "evil name.JPG"
    assert all(os.path.commonpath([p, h.tmpdir]) == h.tmpdir for p in h.tmp_files())


# ------------------------------------------------------------------------------------------------------ import
def jpeg_b64(seed: int = 77, size=(64, 48)) -> tuple[bytes, str]:
    raw = fake_photos.make_image(size[0], size[1], seed)
    return raw, base64.b64encode(raw).decode("ascii")


def test_import_uploads_and_returns_the_new_id(h):
    raw, b64 = jpeg_b64()
    result = h.call("photos.import", filename="vacances.jpg", data_base64=b64)
    assert result["filename"] == "vacances.jpg" and result["id"].startswith("ASSET-5")
    assert "album" not in result
    assert h.photos.upload_log == [{"filename": "vacances.jpg", "size": len(raw), "zone": "PrimarySync", "duplicate": False}]
    found = h.call("photos.search", filename="vacances")
    assert ids(found) == [result["id"]]
    assert os.listdir(h.tmpdir) == []  # the staging folder is gone


def test_import_sanitizes_the_filename(h):
    _raw, b64 = jpeg_b64()
    result = h.call("photos.import", filename="../../etc/pass wd?.jpg", data_base64=b64)
    assert result["filename"] == "pass wd_.jpg"
    assert h.photos.upload_log[0]["filename"] == "pass wd_.jpg"


def test_import_into_a_user_album(h):
    _raw, b64 = jpeg_b64(seed=78)
    result = h.call("photos.import", filename="japon.jpg", data_base64=b64, album="Voyage Japon")
    assert result["album"] == "Voyage Japon"
    assert "ALBUM-JAPAN" in h.photos.by_asset(result["id"]).albums
    assert result["id"] in ids(h.call("photos.search", album="Voyage Japon"))


def test_import_into_all_photos_is_the_same_as_no_album(h):
    _raw, b64 = jpeg_b64(seed=79)
    assert "album" not in h.call("photos.import", filename="x.jpg", data_base64=b64, album="All Photos")


def test_import_album_errors(h):
    _raw, b64 = jpeg_b64()
    assert h.error("photos.import", filename="x.jpg", data_base64=b64, album="Nope").kind == "not_found"
    assert h.error("photos.import", filename="x.jpg", data_base64=b64, album="Favorites").kind == "unsupported"
    assert h.error("photos.import", filename="x.jpg", data_base64=b64, album="Archives 2025").kind == "unsupported"
    assert h.photos.upload_log == []  # refused before anything was sent


def test_import_the_same_file_twice_returns_the_existing_asset(h):
    _raw, b64 = jpeg_b64(seed=80)
    first = h.call("photos.import", filename="a.jpg", data_base64=b64)
    second = h.call("photos.import", filename="b.jpg", data_base64=b64)
    assert second["id"] == first["id"] and h.photos.upload_log[1]["duplicate"] is True


def test_import_too_large(h):
    big = base64.b64encode(b"\x00" * (25 * MIB + 1)).decode("ascii")
    assert h.error("photos.import", filename="big.jpg", data_base64=big).kind == "too_large"
    huge = "A" * (40 * MIB)  # refused on its length, before any decoding
    assert h.error("photos.import", filename="big.jpg", data_base64=huge).kind == "too_large"
    assert h.photos.upload_log == []


def test_import_exactly_25_mb_is_accepted(h):
    raw = b"\xff\xd8\xff" + b"\x00" * (25 * MIB - 3)
    result = h.call("photos.import", filename="max.jpg", data_base64=base64.b64encode(raw).decode("ascii"))
    assert result["filename"] == "max.jpg" and h.photos.upload_log[0]["size"] == 25 * MIB


@pytest.mark.parametrize("params,kind", [
    ({"filename": "x.jpg", "data_base64": "!!!not base64!!!"}, "invalid_params"),
    ({"filename": "x.jpg", "data_base64": ""}, "invalid_params"),
    ({"filename": "x.jpg"}, "invalid_params"),
    ({"filename": "", "data_base64": "AAAA"}, "invalid_params"),
    ({"filename": "x.exe", "data_base64": "AAAA"}, "unsupported"),
    ({"filename": "noextension", "data_base64": "AAAA"}, "unsupported"),
    ({"filename": "x.jpg", "data_base64": "AAAA", "album": 3}, "invalid_params"),
])
def test_import_rejects_bad_input(h, params, kind):
    assert h.error("photos.import", **params).kind == kind
    assert h.photos.upload_log == []


def test_import_before_apple_indexes_the_upload(h, monkeypatch):
    h.photos.hide_uploads = True
    h.api._upload_hydration_timeout = 0.2
    _raw, b64 = jpeg_b64(seed=81)
    assert h.call("photos.import", filename="slow.jpg", data_base64=b64) == {"filename": "slow.jpg"}  # uploaded, no id yet
    h2 = h.error("photos.import", filename="slow2.jpg", data_base64=jpeg_b64(seed=82)[1], album="Voyage Japon")
    assert h2.kind == "apple_unavailable" and h2.retry_after == 60  # cannot add to an album before it is indexed


def test_import_without_the_photosupload_service_is_unsupported(h):
    h.api._webservices.pop("photosupload")
    _raw, b64 = jpeg_b64()
    assert h.error("photos.import", filename="x.jpg", data_base64=b64).kind == "unsupported"


# ------------------------------------------------------------------------------------------------------ errors
CALLS = [
    ("photos.list_albums", {}),
    ("photos.search", {}),
    ("photos.get", {"id": "ASSET-1"}),
    ("photos.view", {"ids": ["ASSET-1"]}),
    ("photos.download", {"id": "ASSET-1"}),
]


@pytest.mark.parametrize("method,params", CALLS)
@pytest.mark.parametrize("as_json", [False, True])
def test_a_503_from_apple_is_apple_unavailable(h, method, params, as_json):
    h.photos.fail_status, h.photos.fail_json = 503, as_json
    err = h.error(method, **params)
    assert err.kind == "apple_unavailable" and err.status == 503 and err.retry_after == 300


@pytest.mark.parametrize("method,params", CALLS)
def test_a_421_from_apple_is_needs_login(h, method, params):
    h.photos.fail_status, h.photos.fail_json = 421, True
    assert h.error(method, **params).kind == "needs_login"


@pytest.mark.parametrize("status,kind", [(401, "needs_login"), (410, "endpoint_gone"), (500, "apple_unavailable"), (502, "apple_unavailable")])
def test_other_statuses_map_through_map_exception(h, status, kind):
    h.photos.fail_status = status
    assert h.error("photos.search").kind == kind


def test_the_503_happens_on_the_first_call_after_the_service_is_up_too(h):
    assert h.call("photos.search", limit=1)["photos"]
    h.photos.fail_status = 503
    assert h.error("photos.get", id="ASSET-2").kind == "apple_unavailable"
    h.photos.fail_status = None
    assert h.call("photos.get", id="ASSET-2")["id"] == "ASSET-2"


def test_a_failing_content_host_is_apple_unavailable_and_leaves_no_file(h):
    h.photos.fail_download_status = 503
    assert h.error("photos.download", id="ASSET-2").kind == "apple_unavailable"
    assert h.tmp_files() == [] and len(h.downloads) == 0


def test_view_fails_as_a_whole_when_apple_is_down_but_not_for_one_missing_picture(h):
    h.photos.fail_download_status = 503
    assert h.error("photos.view", ids=["ASSET-1", "ASSET-2"]).kind == "apple_unavailable"
    h.photos.fail_download_status = 404  # one picture's file is gone: reported on that picture only
    result = h.call("photos.view", ids=["ASSET-1"])
    assert result["images"][0]["ok"] is False and result["images"][0]["error_kind"] == "not_found"


def test_photos_not_indexed_yet_is_service_not_activated(h):
    h.photos.indexing_state = "RUNNING"
    assert h.error("photos.search").kind == "service_not_activated"


@pytest.mark.parametrize("method,params", CALLS[:2])
def test_adp_consent_never_given_is_adp_approval_required(h, method, params):
    h.apple.state["pcs"]["mode"] = "adp_never"
    err = h.error(method, **params)
    assert err.kind == "adp_approval_required" and "Access iCloud Data on the Web" in err.message
    assert h.photos.upload_log == []


def test_adp_consent_given_after_a_few_polls_works(h):
    h.apple.state["pcs"]["mode"] = "adp_then_ok"
    assert h.call("photos.search", limit=1)["photos"]
    assert h.apple.state["pcs"]["polls"] >= 3


def test_error_messages_carry_no_content_or_urls(h):
    h.photos.fail_status = 503
    err = h.error("photos.download", id="ASSET-2")
    text = err.message + str(err.to_data())
    assert "icloud.com" not in text and "IMG_" not in text and "ASSET-2" not in text


def test_module_exposes_exactly_the_photos_methods():
    assert set(photos_ops.METHODS) == {
        "photos.list_albums", "photos.search", "photos.get", "photos.view", "photos.download", "photos.import",
    }
