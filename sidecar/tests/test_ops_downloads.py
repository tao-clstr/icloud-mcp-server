"""ops/downloads.py: the registry of prepared downloads (chunked reads, close, close_all, expiry), no network."""

from __future__ import annotations

import base64
import os
import time
from types import SimpleNamespace

import pytest

from icloud_mcp_sidecar.errors import SidecarError
from icloud_mcp_sidecar.ops import downloads as dl

MIB = 1024 * 1024


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def folder(tmp_path):
    d = tmp_path / "sidecar-tmp"
    d.mkdir(mode=0o700)
    return str(d)


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def registry(folder, clock):
    d = dl.Downloads(folder, clock=clock, sweep_interval=None)
    yield d
    d.close_all()


def make_file(registry: dl.Downloads, data: bytes, name: str = "report.bin") -> dict:
    path = registry.new_path(name)
    with open(path, "wb") as fh:
        fh.write(data)
    return registry.register(path, name, "application/octet-stream")


def rpc(registry: dl.Downloads, method: str, **params):
    return dl.METHODS[method](SimpleNamespace(downloads=registry), params)


def files_under(folder: str) -> list[str]:
    return [os.path.join(r, f) for r, _d, fs in os.walk(folder) for f in fs]


def test_register_returns_a_download_handle_with_a_random_urlsafe_16_byte_handle(registry):
    data = os.urandom(1000)
    first = make_file(registry, data, "a.bin")
    second = make_file(registry, data, "b.bin")
    assert set(first) == {"handle", "filename", "size", "mime_type"}
    assert first["filename"] == "a.bin" and first["size"] == 1000 and first["mime_type"] == "application/octet-stream"
    assert first["handle"] != second["handle"]
    raw = base64.urlsafe_b64decode(first["handle"] + "==")
    assert len(raw) == 16
    assert "/" not in first["handle"] and "+" not in first["handle"]


def test_read_in_chunks_reassembles_the_file_and_flags_eof(registry):
    data = os.urandom(2 * MIB + 1234)
    handle = make_file(registry, data)["handle"]
    out = b""
    offset = 0
    eofs = []
    while True:
        chunk = rpc(registry, "download.read", handle=handle, offset=offset, length=MIB)
        raw = base64.b64decode(chunk["data_base64"])
        out += raw
        offset += len(raw)
        eofs.append(chunk["eof"])
        if chunk["eof"]:
            break
    assert out == data
    assert eofs == [False, False, True]


def test_a_read_that_ends_exactly_at_the_end_is_eof_and_reading_past_the_end_is_empty(registry):
    handle = make_file(registry, b"x" * 100)["handle"]
    exact = rpc(registry, "download.read", handle=handle, offset=0, length=100)
    assert exact["eof"] is True and len(base64.b64decode(exact["data_base64"])) == 100
    past = rpc(registry, "download.read", handle=handle, offset=500, length=10)
    assert past == {"data_base64": "", "eof": True}


def test_an_empty_file_is_eof_at_once(registry):
    handle = make_file(registry, b"")["handle"]
    assert rpc(registry, "download.read", handle=handle, offset=0, length=10) == {"data_base64": "", "eof": True}


@pytest.mark.parametrize("offset,length", [(-1, 10), (0, 0), (0, MIB + 1), (0, -5), ("0", 10), (0, "10"), (True, 10), (0, 1.5)])
def test_read_validates_offset_and_length(registry, offset, length):
    handle = make_file(registry, b"abc")["handle"]
    with pytest.raises(SidecarError) as exc:
        rpc(registry, "download.read", handle=handle, offset=offset, length=length)
    assert exc.value.kind == "invalid_params"


def test_the_maximum_length_is_one_mebibyte_exactly(registry):
    handle = make_file(registry, b"a" * (MIB + 10))["handle"]
    chunk = rpc(registry, "download.read", handle=handle, offset=0, length=MIB)
    assert len(base64.b64decode(chunk["data_base64"])) == MIB and chunk["eof"] is False


@pytest.mark.parametrize("handle", [None, "", 7, "never-issued"])
def test_read_and_close_of_unknown_handles(registry, handle):
    with pytest.raises(SidecarError) as exc:
        rpc(registry, "download.read", handle=handle, offset=0, length=1)
    assert exc.value.kind in ("not_found", "invalid_params")
    if isinstance(handle, str) and handle:
        assert rpc(registry, "download.close", handle=handle) == {"ok": True}  # closing an unknown handle is not an error


def test_close_deletes_the_file_and_its_folder_and_later_reads_fail(registry, folder):
    handle = make_file(registry, b"secret-ish bytes")["handle"]
    assert len(files_under(folder)) == 1
    assert rpc(registry, "download.close", handle=handle) == {"ok": True}
    assert files_under(folder) == []
    assert os.listdir(folder) == []  # the private dl-* folder is gone too
    assert rpc(registry, "download.close", handle=handle) == {"ok": True}  # twice is fine
    with pytest.raises(SidecarError) as exc:
        rpc(registry, "download.read", handle=handle, offset=0, length=1)
    assert exc.value.kind == "not_found"


def test_close_all_deletes_every_file(registry, folder):
    handles = [make_file(registry, b"x" * n)["handle"] for n in (1, 10, 100)]
    assert len(registry) == 3 and len(files_under(folder)) == 3
    registry.close_all()
    assert len(registry) == 0 and files_under(folder) == []
    with pytest.raises(SidecarError):
        rpc(registry, "download.read", handle=handles[0], offset=0, length=1)


def test_a_download_expires_15_minutes_after_the_last_read(registry, clock, folder):
    handle = make_file(registry, b"hello")["handle"]
    clock.now += 14 * 60
    assert registry.expire() == 0
    rpc(registry, "download.read", handle=handle, offset=0, length=5)  # a read restarts the 15 minutes
    clock.now += 14 * 60
    assert registry.expire() == 0 and len(files_under(folder)) == 1
    clock.now += 61
    assert registry.expire() == 1
    assert files_under(folder) == []
    with pytest.raises(SidecarError) as exc:
        rpc(registry, "download.read", handle=handle, offset=0, length=5)
    assert exc.value.kind == "not_found"


def test_expiry_is_also_applied_lazily_on_the_next_call(registry, clock, folder):
    old = make_file(registry, b"old")["handle"]
    clock.now += 15 * 60
    fresh = make_file(registry, b"new")  # registering sweeps the stale one
    assert len(registry) == 1 and len(files_under(folder)) == 1
    with pytest.raises(SidecarError):
        rpc(registry, "download.read", handle=old, offset=0, length=1)
    assert rpc(registry, "download.read", handle=fresh["handle"], offset=0, length=3)["eof"] is True


def test_the_sweeper_thread_deletes_idle_files_without_any_call(folder):
    registry = dl.Downloads(folder, ttl_seconds=0.05, sweep_interval=0.02)
    try:
        make_file(registry, b"data")
        assert len(files_under(folder)) == 1
        deadline = time.time() + 3
        while files_under(folder) and time.time() < deadline:
            time.sleep(0.02)
        assert files_under(folder) == []
    finally:
        registry.close_all()


def test_register_refuses_a_file_outside_the_private_folder(registry, tmp_path):
    outside = tmp_path / "elsewhere.txt"
    outside.write_text("x")
    with pytest.raises(SidecarError) as exc:
        registry.register(str(outside), "elsewhere.txt", "text/plain")
    assert exc.value.kind == "internal"
    assert outside.exists()  # never touched
    with pytest.raises(SidecarError):
        registry.register(registry.tmpdir, "dir", "text/plain")


def test_close_never_removes_anything_but_the_registered_file(registry, folder):
    path = registry.new_path("mine.bin")
    with open(path, "wb") as fh:
        fh.write(b"mine")
    neighbour = os.path.join(os.path.dirname(path), "other.txt")
    with open(neighbour, "w") as fh:
        fh.write("not registered")
    handle = registry.register(path, "mine.bin", "application/octet-stream")["handle"]
    registry.close(handle)
    assert not os.path.exists(path) and os.path.exists(neighbour)


def test_store_chunks_writes_registers_and_enforces_the_cap(registry, folder):
    handle = registry.store_chunks(iter([b"ab", b"cd", b"ef"]), "x.txt", "text/plain")
    assert handle["size"] == 6 and handle["mime_type"] == "text/plain"
    with pytest.raises(SidecarError) as exc:
        registry.store_chunks(iter([b"a" * 10, b"b" * 10]), "big.bin", "application/octet-stream", max_bytes=15)
    assert exc.value.kind == "too_large"
    assert len(files_under(folder)) == 1  # only the first download remains; the partial file is gone
    assert len(os.listdir(folder)) == 1


def test_store_chunks_cleans_up_when_the_source_fails(registry, folder):
    def broken():
        yield b"partial"
        raise RuntimeError("connection reset")

    with pytest.raises(RuntimeError):
        registry.store_chunks(broken(), "x.bin", "application/octet-stream")
    assert files_under(folder) == [] and os.listdir(folder) == []


def test_default_cap_is_read_at_call_time(registry, monkeypatch):
    monkeypatch.setattr(dl, "MAX_DOWNLOAD_BYTES", 5)
    with pytest.raises(SidecarError) as exc:
        registry.store_chunks(iter([b"123456"]), "x.bin", "application/octet-stream")
    assert exc.value.kind == "too_large"


@pytest.mark.parametrize("raw,expected", [
    ("IMG_0001.JPG", "IMG_0001.JPG"),
    ("../../etc/passwd", "passwd"),
    ("a/b\\c.txt", "c.txt"),
    ('we:ird*na?me".txt', "we_ird_na_me_.txt"),
    ("  .hidden.jpg ", "hidden.jpg"),
    ("", "file"),
    ("...", "file"),
    ("tab\tname\x00.png", "tab_name_.png"),
])
def test_safe_filename(raw, expected):
    assert dl.safe_filename(raw) == expected


def test_safe_filename_bounds_the_length_and_keeps_the_extension():
    name = dl.safe_filename("x" * 500 + ".jpeg")
    assert len(name) <= 120 and name.endswith(".jpeg")


def test_guess_mime():
    assert dl.guess_mime("a.txt") == "text/plain"
    assert dl.guess_mime("a.unknownext") == "application/octet-stream"


def test_the_module_registers_exactly_the_two_methods():
    assert set(dl.METHODS) == {"download.read", "download.close"}
