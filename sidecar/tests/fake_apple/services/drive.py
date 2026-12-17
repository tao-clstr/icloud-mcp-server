"""Fake iCloud Drive: drivews (``retrieveItemDetailsInFolders``, ``createFolders``, ``moveItemsToTrash`` ...), docws
(``download/by_id``, ``upload/web``, ``update/documents``) and the content hosts, as pyicloud 2026.12.3 reads them.

The tree lives in ``apple.state["drive"]`` (a ``DriveFake``). Knobs: ``fail_status`` makes drivews / docws answer that status,
``force_trash_status`` makes ``moveItemsToTrash`` report a per-item status other than OK, ``fail_update_status`` /
``fail_content_status`` make ``update/documents`` / the content host answer that status. A zero-byte file refuses
``download/by_id`` with 400, as Apple does (pyicloud avoids calling it).
"""

from __future__ import annotations

import hashlib
import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

DRIVE_ROOT = "https://p00-drivews.icloud.com:443"
DOC_ROOT = "https://p00-docws.icloud.com:443"
UPLOAD_HOST = "p00-contentws.icloud.com"
CONTENT_HOST = "cvws.icloud-content.com"
ZONE = "com.apple.CloudDocs"
ROOT_ID = f"FOLDER::{ZONE}::root"
TRASH_ID = f"FOLDER::{ZONE}::TRASH_ROOT"

WEBSERVICES = {
    "drivews": {"url": DRIVE_ROOT, "status": "active"},
    "docws": {"url": DOC_ROOT, "status": "active"},
}

_PDF = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\x00\x00<< >>\nendobj\n"
_PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00"


def _stamp(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass
class Node:
    doc: str
    kind: str  # FILE | FOLDER | APP_LIBRARY
    name: str  # without extension
    extension: str | None = None
    zone: str = ZONE
    parent: "Node | None" = None
    data: bytes = b""
    children: list["Node"] = field(default_factory=list)
    etag: str = "e1"
    modified: datetime = field(default_factory=lambda: datetime(2026, 11, 20, 9, 30, tzinfo=timezone.utc))
    trashed: bool = False

    @property
    def drivewsid(self) -> str:
        if self.doc == "root":
            return ROOT_ID
        return f"{'FILE' if self.kind == 'FILE' else 'FOLDER'}::{self.zone}::{self.doc}"

    @property
    def full_name(self) -> str:
        return f"{self.name}.{self.extension}" if self.extension else self.name

    def summary(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "drivewsid": self.drivewsid, "docwsid": self.doc, "zone": self.zone, "name": self.name, "type": self.kind,
            "parentId": self.parent.drivewsid if self.parent else None, "etag": self.etag,
            "dateCreated": _stamp(self.modified), "dateModified": _stamp(self.modified), "dateChanged": _stamp(self.modified),
            "lastOpenTime": self.modified.astimezone(timezone(timedelta(hours=-8))).strftime("%Y-%m-%dT%H:%M:%S-08:00"),
        }
        if self.extension:
            out["extension"] = self.extension
        if self.kind == "FILE":
            out["size"] = len(self.data)
            out["isChainedToParent"] = True
        else:
            live = [c for c in self.children if not c.trashed]
            out.update({"assetQuota": 0, "fileCount": len(live), "shareCount": 0, "shareAliasCount": 0, "directChildrenCount": len(live)})
        if self.parent is None:
            out.pop("parentId")
            out.pop("name")
        return out

    def details(self) -> dict[str, Any]:
        out = self.summary()
        if self.kind != "FILE":
            out["items"] = [c.summary() for c in self.children if not c.trashed]
            out["numberOfItems"] = len(out["items"])
        out["status"] = "OK"
        return out


def _split(filename: str) -> tuple[str, str | None]:
    stem, ext = os.path.splitext(filename)
    return (stem, ext[1:]) if ext and stem else (filename, None)


@dataclass
class DriveFake:
    fail_status: int | None = None
    force_trash_status: str | None = None
    fail_update_status: int | None = None
    fail_content_status: int | None = None
    root: Node = field(default_factory=lambda: Node("root", "FOLDER", "", None))
    pending: dict[str, dict[str, Any]] = field(default_factory=dict)
    uploaded: dict[str, bytes] = field(default_factory=dict)
    counter: int = 0
    log: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        r = self.root
        docs = self.add(r, "FOLDER", "Documents")
        self.add(docs, "FILE", "notes.txt", "Liste de courses\n- pain\n- café\n- thé\n".encode("utf-8"))
        self.add(docs, "FILE", "report.pdf", _PDF)
        projets = self.add(docs, "FOLDER", "Projets")
        self.add(projets, "FILE", "plan.md", b"# Plan\n\nCoffee first.\n")
        archive = self.add(projets, "FOLDER", "Archive")
        self.add(archive, "FILE", "vieux.txt", b"old notes about coffee\n")
        self.add(r, "FILE", "ReadMe.md", b"# Hello\n")
        self.add(r, "FILE", "data.bin", bytes(range(256)) * 4)
        self.add(r, "FILE", "empty.txt", b"")
        self.add(r, "FILE", "mislabeled.txt", b"looks like text\x00but is not")
        self.add(r, "FILE", "photo.png", _PNG)
        self.add(r, "FILE", "latin1.txt", "caf\xe9 cr\xe8me\n".encode("latin-1"))
        self.add(r, "FILE", "long.txt", ("0123456789" * 100 + "\n").encode("ascii") * 3)
        self.add(r, "APP_LIBRARY", "Pages").zone = "com.apple.Pages"

    # ----- tree helpers
    def add(self, parent: Node, kind: str, name: str, data: bytes = b"") -> Node:
        self.counter += 1
        stem, ext = _split(name) if kind == "FILE" else (name, None)
        node = Node(f"DOC{self.counter}", kind, stem, ext, parent=parent, data=data)
        parent.children.append(node)
        return node

    def by_drivewsid(self, drivewsid: str) -> Node | None:
        stack = [self.root]
        while stack:
            node = stack.pop()
            if node.drivewsid == drivewsid:
                return node
            stack.extend(node.children)
        return None

    def by_doc(self, doc: str) -> Node | None:
        stack = [self.root]
        while stack:
            node = stack.pop()
            if node.doc == doc:
                return node
            stack.extend(node.children)
        return None

    def find(self, path: str) -> Node | None:
        node = self.root
        for seg in [s for s in path.split("/") if s]:
            node = next((c for c in node.children if c.full_name == seg and not c.trashed), None)
            if node is None:
                return None
        return node

    def names(self, path: str = "/") -> list[str]:
        node = self.find(path)
        return sorted(c.full_name for c in node.children if not c.trashed) if node else []

    def trashed_names(self) -> list[str]:
        out: list[str] = []
        stack = [self.root]
        while stack:
            node = stack.pop()
            out += [c.full_name for c in node.children if c.trashed]
            stack.extend(c for c in node.children if not c.trashed)
        return sorted(out)

    def content(self, path: str) -> bytes | None:
        node = self.find(path)
        return node.data if node and node.kind == "FILE" else None


def _multipart_file(body: bytes, content_type: str) -> bytes:
    """The bytes of the first part of a multipart/form-data body."""
    match = re.search(r"boundary=(?:\"([^\"]+)\"|([^;]+))", content_type)
    boundary = ("--" + (match.group(1) or match.group(2))).encode()
    first = body.split(boundary)[1]
    head, _, rest = first.partition(b"\r\n\r\n")
    return rest[:-2] if rest.endswith(b"\r\n") else rest


def register(apple: Any) -> None:
    fake = DriveFake()
    apple.state["drive"] = fake

    def failing() -> tuple[int, Any] | None:
        return (fake.fail_status, "fake outage") if fake.fail_status is not None else None

    @apple.route("POST", "*", r"/retrieveItemDetailsInFolders")
    def details(req: Any) -> tuple[int, Any]:
        if (bad := failing()):
            return bad
        out = []
        for want in req.json():
            node = fake.by_drivewsid(want["drivewsid"])
            if want["drivewsid"] == TRASH_ID:
                out.append({"drivewsid": TRASH_ID, "docwsid": "TRASH_ROOT", "zone": ZONE, "type": "FOLDER", "status": "OK",
                            "items": [c.summary() for c in _trashed_nodes(fake)]})
            elif node is None or node.trashed:
                out.append({"drivewsid": want["drivewsid"], "status": "ID_INVALID"})
            else:
                out.append(node.details())
        return 200, out

    @apple.route("POST", "*", r"/createFolders")
    def create_folders(req: Any) -> tuple[int, Any]:
        if (bad := failing()):
            return bad
        body = req.json()
        parent = fake.by_drivewsid(body["destinationDrivewsId"])
        if parent is None or parent.kind == "FILE":
            return 200, {"folders": [{"clientId": f["clientId"], "status": "ID_INVALID"} for f in body["folders"]]}
        made = []
        for f in body["folders"]:
            if any(c.full_name == f["name"] and not c.trashed for c in parent.children):
                made.append({"clientId": f["clientId"], "status": "NAME_CONFLICT"})
                continue
            node = fake.add(parent, "FOLDER", f["name"])
            made.append({**node.details(), "clientId": f["clientId"]})
        return 200, {"folders": made}

    @apple.route("POST", "*", r"/moveItemsToTrash")
    def trash(req: Any) -> tuple[int, Any]:
        if (bad := failing()):
            return bad
        out = []
        for item in req.json()["items"]:
            node = fake.by_drivewsid(item["drivewsid"])
            if node is None or node.parent is None:
                out.append({"drivewsid": item["drivewsid"], "status": "ID_INVALID"})
            elif fake.force_trash_status or node.etag != item.get("etag"):
                out.append({"drivewsid": item["drivewsid"], "status": fake.force_trash_status or "STALE_ETAG"})
            else:
                node.trashed = True
                node.etag += "t"
                out.append({"drivewsid": node.drivewsid, "etag": node.etag, "status": "OK"})
        fake.log.append("trash")
        return 200, {"items": out}

    @apple.route("POST", "*", r"/putBackItemsFromTrash")
    def put_back(req: Any) -> tuple[int, Any]:
        out = []
        for item in req.json()["items"]:
            node = fake.by_drivewsid(item["drivewsid"])
            if node is None:
                out.append({"drivewsid": item["drivewsid"], "status": "ID_INVALID"})
                continue
            node.trashed = False
            out.append({"drivewsid": node.drivewsid, "etag": node.etag, "status": "OK"})
        fake.log.append("put_back")
        return 200, {"items": out}

    @apple.route("GET", "*", r"/ws/[\w.]+/download/by_id")
    def download_by_id(req: Any) -> tuple[int, Any]:
        if (bad := failing()):
            return bad
        doc = req.query.get("document_id", [""])[0]
        node = fake.by_doc(doc)
        if node is None or node.kind != "FILE" or node.trashed:
            return 404, {"error_message": "document not found"}
        if not node.data:
            return 400, {"error_message": "empty file"}
        return 200, {"document_id": doc, "data_token": {
            "url": f"https://{CONTENT_HOST}/drive/{doc}", "token": "t", "signature": "s", "wrapping_key": "w",
            "reference_signature": "r", "size": len(node.data)}, "double_etag": node.etag}

    @apple.route("GET", CONTENT_HOST, r"/drive/(?P<doc>[\w-]+)")
    def content(req: Any) -> tuple[int, Any, dict[str, str]]:
        if fake.fail_content_status is not None:
            return fake.fail_content_status, "fake outage", {}
        node = fake.by_doc(req.match.group("doc"))
        if node is None:
            return 404, "not found", {}
        return 200, node.data, {"Content-Type": "application/octet-stream"}

    @apple.route("POST", "*", r"/ws/[\w.]+/upload/web")
    def upload_web(req: Any) -> tuple[int, Any]:
        if (bad := failing()):
            return bad
        if "token" not in req.query:
            return 401, {"error_message": "missing upload token"}
        body = req.json()
        fake.counter += 1
        uid = f"UP{fake.counter}"
        fake.pending[uid] = {"filename": body["filename"], "size": body["size"], "content_type": body["content_type"]}
        return 200, [{"document_id": uid, "url": f"https://{UPLOAD_HOST}/ws/upload/{uid}", "owner": "o", "owner_id": "1"}]

    @apple.route("POST", UPLOAD_HOST, r"/ws/upload/(?P<uid>[\w-]+)")
    def upload_content(req: Any) -> tuple[int, Any]:
        uid = req.match.group("uid")
        data = _multipart_file(req.body, req.headers.get("Content-Type", ""))
        fake.uploaded[uid] = data
        return 200, {"singleFile": {"referenceChecksum": "ref", "size": len(data), "fileChecksum": hashlib.sha1(data).hexdigest(),
                                    "wrappingKey": "wk", "receipt": uid}}

    @apple.route("POST", "*", r"/ws/[\w.]+/update/documents")
    def update_documents(req: Any) -> tuple[int, Any]:
        if (bad := failing()):
            return bad
        if fake.fail_update_status is not None:
            return fake.fail_update_status, "fake outage"
        body = req.json()
        uid = body["document_id"]
        folder = fake.by_doc(body["path"]["starting_document_id"])
        data = fake.uploaded.get(uid)
        if folder is None or data is None or body.get("command") != "add_file":
            return 200, {"status": {"status_code": 1, "error_message": "bad request"}, "results": []}
        name = body["path"]["path"]
        if any(c.full_name == name and not c.trashed for c in folder.children):
            if not body.get("allow_conflict"):
                return 200, {"status": {"status_code": 0, "error_message": "ok"}, "results": [{"status": {"status_code": 2, "error_message": "conflict"}}]}
            stem, ext = _split(name)
            name = f"{stem} 2" + (f".{ext}" if ext else "")
        node = fake.add(folder, "FILE", name, data)
        node.doc = uid  # the document id the client was given
        fake.log.append(f"add_file:{name}")
        return 200, {"status": {"status_code": 0, "error_message": "ok"},
                     "results": [{"status": {"status_code": 0, "error_message": "ok"}, "document": {"document_id": uid, "name": name}}]}


def _trashed_nodes(fake: DriveFake) -> list[Node]:
    out: list[Node] = []
    stack = [fake.root]
    while stack:
        node = stack.pop()
        out += [c for c in node.children if c.trashed]
        stack.extend(c for c in node.children if not c.trashed)
    return out
