"""Fake iCloud Photos: the CloudKit ``com.apple.photos.cloud`` container as pyicloud 2026.12.3 reads it.

Wire shapes follow what pyicloud parses: ``records/query`` answers ``{"records": [...], "syncToken"}`` with CPLMaster /
CPLAsset pairs (typed fields: ENCRYPTED_BYTES filenames, ASSETID resources with a ``downloadURL``, TIMESTAMP dates in
milliseconds), ``internal/records/query/batch`` answers the Hyperion item counts, ``records/lookup`` answers records or
``NOT_FOUND`` items, ``records/modify`` accepts CPLContainerRelation creates, and the upload goes through
``photosupload/createUploadUrl`` -> content host POST -> ``photosupload/putAsset``. Picture bytes are real JPEG / PNG files
generated with Pillow (deterministic), served from ``cvws.icloud-content.com``.

State and knobs live in ``apple.state["photos"]`` (a ``PhotosFake``): ``fail_status`` makes every CloudKit route answer that
HTTP status, ``hide_uploads`` keeps uploaded assets out of lookups, ``indexing_state`` is what CheckIndexingState says.
"""

from __future__ import annotations

import base64
import hashlib
import io
import random
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from typing import Any

from PIL import Image

CK_ROOT = "https://p00-ckdatabasews.icloud.com:443"
UPLOAD_ROOT = "https://p00-photosupload.icloud.com:443"
SHARED_STREAMS_ROOT = "https://p00-sharedstreams.icloud.com:443"
CONTENT_HOST = "cvws.icloud-content.com"
UPLOAD_CONTENT_URL = "https://p00-content.icloud.com/photos-upload/"
ZONE = {"zoneName": "PrimarySync", "zoneType": "REGULAR_CUSTOM_ZONE", "ownerRecordName": "_owner"}

WEBSERVICES = {
    "ckdatabasews": {"url": CK_ROOT, "status": "active"},
    "photosupload": {"url": UPLOAD_ROOT, "status": "active"},
    "sharedstreams": {"url": SHARED_STREAMS_ROOT, "status": "active"},
}

UTI_JPEG, UTI_PNG, UTI_HEIC, UTI_MOV = "public.jpeg", "public.png", "public.heic", "com.apple.quicktime-movie"
FAKE_HEIC = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic" + bytes(range(256)) * 8
FAKE_MOV = b"\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  " + bytes(range(256)) * 16

# (resource prefix, field prefix of width/height/type) per version key
_PREFIX = {
    "original": "resOriginal", "medium": "resJPEGMed", "thumb": "resJPEGThumb",
    "video_medium": "resVidMed", "live_video": "resOriginalVidCompl",
}


def _ms(moment: datetime) -> int:
    return int(moment.timestamp() * 1000)


def _b64(text: str) -> str:
    return base64.b64encode(text.encode("utf-8")).decode("ascii")


@lru_cache(maxsize=None)
def make_image(width: int, height: int, seed: int = 1, noise: int = 0, fmt: str = "JPEG") -> bytes:
    """A real picture: a colour gradient, plus ``noise`` (0-255) of deterministic random pixels (noisy pictures compress badly,
    which is what the view-budget tests want)."""
    gradient = Image.linear_gradient("L").resize((width, height))
    rotated = gradient.transpose(Image.Transpose.ROTATE_90).resize((width, height))
    img = Image.merge("RGB", (gradient, rotated, Image.new("L", (width, height), (seed * 53) % 256)))
    if noise:
        rng = random.Random(seed)
        grain = Image.frombytes("L", (width, height), rng.randbytes(width * height)).convert("RGB")
        img = Image.blend(img, grain, noise / 255)
    buf = io.BytesIO()
    if fmt == "PNG":
        img.save(buf, format="PNG")
    else:
        img.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


@dataclass
class FakePhoto:
    n: int
    filename: str
    kind: str  # photo | video | live | screenshot
    taken: datetime
    favorite: bool = False
    hidden: bool = False
    deleted: bool = False
    item_type: str = UTI_JPEG
    subtype: int = 0
    albums: list[str] = field(default_factory=list)
    # version key -> ("img", width, height, seed, noise, fmt) | ("raw", bytes)
    variants: dict[str, tuple] = field(default_factory=dict)

    @property
    def asset_name(self) -> str:
        return f"ASSET-{self.n}"

    @property
    def master_name(self) -> str:
        return f"MASTER-{self.n}"

    def blob(self, version: str) -> bytes | None:
        spec = self.variants.get(version)
        if spec is None:
            return None
        if spec[0] == "raw":
            return spec[1]
        _, w, h, seed, noise, fmt = spec
        return make_image(w, h, seed, noise, fmt)


def _jpeg_set(n: int, size: tuple[int, int], *, noise: int = 0, medium: bool = True, thumb: bool = True) -> dict[str, tuple]:
    w, h = size
    out: dict[str, tuple] = {"original": ("img", w, h, n, noise, "JPEG")}
    if medium:
        out["medium"] = ("img", w // 2, h // 2, n, noise, "JPEG")
    if thumb:
        out["thumb"] = ("img", max(1, w // 8), max(1, h // 8), n, 0, "JPEG")
    return out


def default_photos() -> list[FakePhoto]:
    utc = timezone.utc
    p = FakePhoto
    photos = [
        p(1, "IMG_0001.JPG", "photo", datetime(2026, 1, 15, 10, 0, tzinfo=utc), variants=_jpeg_set(1, (1600, 1200))),
        p(2, "IMG_0002.JPG", "photo", datetime(2026, 3, 2, 9, 30, tzinfo=utc), favorite=True, albums=["ALBUM-JAPAN"], variants=_jpeg_set(2, (1600, 1200))),
        p(3, "IMG_0003.MOV", "video", datetime(2026, 4, 10, 18, 45, tzinfo=utc), item_type=UTI_MOV, albums=[],
          variants={"original": ("raw", FAKE_MOV), "video_medium": ("raw", FAKE_MOV[:400]),
                    "medium": ("img", 640, 360, 3, 0, "JPEG"), "thumb": ("img", 160, 90, 3, 0, "JPEG")}),
        p(4, "IMG_0004.JPG", "live", datetime(2026, 5, 20, 7, 15, tzinfo=utc), albums=["ALBUM-JAPAN"],
          variants={**_jpeg_set(4, (1600, 1200)), "live_video": ("raw", FAKE_MOV)}),
        p(5, "IMG_0005.PNG", "screenshot", datetime(2026, 6, 11, 21, 0, tzinfo=utc), item_type=UTI_PNG, subtype=4,
          variants={"original": ("img", 750, 1334, 5, 0, "PNG"), "thumb": ("img", 94, 167, 5, 0, "JPEG")}),
        p(6, "IMG_0006.HEIC", "photo", datetime(2026, 7, 4, 12, 0, tzinfo=utc), item_type=UTI_HEIC, albums=["ALBUM-JAPAN"],
          variants={"original": ("raw", FAKE_HEIC), "medium": ("img", 800, 600, 6, 0, "JPEG"), "thumb": ("img", 200, 150, 6, 0, "JPEG")}),
        p(7, "IMG_0007.JPG", "photo", datetime(2026, 9, 9, 15, 0, tzinfo=utc), variants=_jpeg_set(7, (640, 480), medium=False, thumb=False)),
        p(8, "IMG_0008.HEIC", "photo", datetime(2026, 10, 21, 8, 0, tzinfo=utc), item_type=UTI_HEIC, variants={"original": ("raw", FAKE_HEIC)}),
        p(9, "IMG_0009.JPG", "photo", datetime(2026, 12, 1, 8, 0, tzinfo=utc), favorite=True, albums=["ALBUM-NOEL"], variants=_jpeg_set(9, (1600, 1200))),
        p(10, "IMG_0010.JPG", "photo", datetime(2026, 12, 10, 14, 0, tzinfo=utc), variants=_jpeg_set(10, (1600, 1200), noise=200)),
        p(11, "IMG_0011.JPG", "photo", datetime(2026, 12, 11, 14, 0, tzinfo=utc), hidden=True, variants=_jpeg_set(11, (640, 480))),
    ]
    return photos


# ---------------------------------------------------------------------------------------------------------------------
@dataclass
class PhotosFake:
    photos: list[FakePhoto] = field(default_factory=default_photos)
    fail_status: int | None = None
    fail_json: bool = False
    hide_uploads: bool = False
    indexing_state: str = "FINISHED"
    fail_download_status: int | None = None
    uploads: dict[str, bytes] = field(default_factory=dict)
    upload_log: list[dict[str, Any]] = field(default_factory=list)
    albums: list[dict[str, Any]] = field(default_factory=lambda: [
        {"id": "ALBUM-JAPAN", "name": "Voyage Japon", "type": 0, "parent": None, "deleted": False, "position": 1},
        {"id": "FOLDER-ARCH", "name": "Archives 2025", "type": 3, "parent": None, "deleted": False, "position": 2},
        {"id": "ALBUM-NOEL", "name": "Noel 2025", "type": 0, "parent": "FOLDER-ARCH", "deleted": False, "position": 3},
        {"id": "ALBUM-OLD", "name": "Ancien Test", "type": 0, "parent": None, "deleted": True, "position": 4},
    ])

    # ----- data helpers
    def add_filler(self, count: int, start: datetime | None = None, end: datetime | None = None) -> None:
        """Cheap photos without picture bytes (for scan / early-stop tests), spread between ``start`` and ``end``."""
        start = start or datetime(2020, 1, 1, tzinfo=timezone.utc)
        end = end or datetime(2025, 12, 31, tzinfo=timezone.utc)
        step = (end - start) / max(count, 1)
        base = 1000 + len(self.photos)
        for i in range(count):
            self.photos.append(FakePhoto(base + i, f"FILL_{i:05d}.JPG", "photo", start + step * i))

    def by_asset(self, name: str) -> FakePhoto | None:
        return next((p for p in self.photos if p.asset_name == name or p.master_name == name), None)

    def visible(self) -> list[FakePhoto]:
        return sorted((p for p in self.photos if not p.hidden and not p.deleted), key=lambda p: (p.taken, p.n))

    def members(self, record_type: str, filters: dict[str, Any]) -> list[FakePhoto]:
        base = self.visible()
        if record_type == "CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted":
            out = base
        elif record_type == "CPLAssetAndMasterInSmartAlbumByAssetDate":
            smart = filters.get("smartAlbum")
            out = {
                "FAVORITE": [p for p in base if p.favorite], "VIDEO": [p for p in base if p.kind == "video"],
                "SCREENSHOT": [p for p in base if p.kind == "screenshot"], "LIVE": [p for p in base if p.kind == "live"],
            }.get(smart, [])
        elif record_type == "CPLContainerRelationLiveByAssetDate":
            out = [p for p in base if filters.get("parentId") in p.albums]
        elif record_type == "CPLAssetAndMasterHiddenByAssetDate":
            out = sorted((p for p in self.photos if p.hidden and not p.deleted), key=lambda p: p.taken)
        else:
            out = []
        if "recordName" in filters:
            out = [p for p in out if p.asset_name == filters["recordName"]]
        return out

    def count_for(self, container_id: str) -> int:
        smart = {"Favorite": "FAVORITE", "Video": "VIDEO", "Screenshot": "SCREENSHOT", "Live": "LIVE"}
        if container_id == "CPLAssetByAssetDateWithoutHiddenOrDeleted":
            return len(self.visible())
        if container_id.startswith("CPLAssetInSmartAlbumByAssetDate:"):
            key = smart.get(container_id.split(":", 1)[1])
            return len(self.members("CPLAssetAndMasterInSmartAlbumByAssetDate", {"smartAlbum": key})) if key else 0
        if container_id.startswith("CPLContainerRelationNotDeletedByAssetDate:"):
            return len(self.members("CPLContainerRelationLiveByAssetDate", {"parentId": container_id.split(":", 1)[1]}))
        if container_id == "CPLAssetHiddenByAssetDate":
            return sum(1 for p in self.photos if p.hidden)
        return 0

    # ----- record builders
    def download_url(self, p: FakePhoto, version: str) -> str:
        return f"https://{CONTENT_HOST}/photos/{p.n}/{version}/content"

    def _resource_fields(self, p: FakePhoto) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for version, spec in p.variants.items():
            prefix = _PREFIX.get(version)
            blob = p.blob(version)
            if prefix is None or blob is None:
                continue
            if spec[0] == "img":
                width, height = spec[1], spec[2]
                uti = UTI_PNG if spec[5] == "PNG" else UTI_JPEG
            else:  # raw bytes: a video, a HEIC, or an uploaded file
                width, height = (4032, 3024) if p.item_type == UTI_HEIC else (1920, 1080)
                uti = p.item_type if version == "original" else UTI_MOV
            out[f"{prefix}Res"] = {"type": "ASSETID", "value": {
                "fileChecksum": hashlib.sha1(blob).hexdigest(), "referenceChecksum": "ref-" + hashlib.sha1(blob).hexdigest()[:8],
                "wrappingKey": "wk", "size": len(blob), "downloadURL": self.download_url(p, version)}}
            out[f"{prefix}Width"] = {"type": "INT64", "value": width or 1}
            out[f"{prefix}Height"] = {"type": "INT64", "value": height or 1}
            out[f"{prefix}FileType"] = {"type": "STRING", "value": uti}
            out[f"{prefix}Fingerprint"] = {"type": "STRING", "value": hashlib.md5(blob).hexdigest()}
        return out

    def master_record(self, p: FakePhoto) -> dict[str, Any]:
        fields = {
            "filenameEnc": {"type": "ENCRYPTED_BYTES", "value": _b64(p.filename)},
            "itemType": {"type": "STRING", "value": p.item_type},
            "dataClassType": {"type": "INT64", "value": 1},
            **self._resource_fields(p),
        }
        return {"recordName": p.master_name, "recordType": "CPLMaster", "recordChangeTag": f"m{p.n}", "fields": fields, "zoneID": ZONE}

    def asset_record(self, p: FakePhoto) -> dict[str, Any]:
        fields = {
            "masterRef": {"type": "REFERENCE", "value": {"recordName": p.master_name, "action": "DELETE_SELF", "zoneID": ZONE}},
            "assetDate": {"type": "TIMESTAMP", "value": _ms(p.taken)},
            "addedDate": {"type": "TIMESTAMP", "value": _ms(p.taken + timedelta(hours=1))},
            "isFavorite": {"type": "INT64", "value": 1 if p.favorite else 0},
            "isHidden": {"type": "INT64", "value": 1 if p.hidden else 0},
            "assetSubtypeV2": {"type": "INT64", "value": p.subtype},
        }
        return {"recordName": p.asset_name, "recordType": "CPLAsset", "recordChangeTag": f"a{p.n}", "fields": fields, "zoneID": ZONE}

    def album_record(self, a: dict[str, Any]) -> dict[str, Any]:
        fields: dict[str, Any] = {
            "albumNameEnc": {"type": "ENCRYPTED_BYTES", "value": _b64(a["name"])},
            "albumType": {"type": "INT64", "value": a["type"]},
            "isDeleted": {"type": "INT64", "value": 1 if a["deleted"] else 0},
            "sortAscending": {"type": "INT64", "value": 1},
            "position": {"type": "INT64", "value": a["position"]},
        }
        if a["parent"]:
            fields["parentId"] = {"type": "STRING", "value": a["parent"]}
        return {"recordName": a["id"], "recordType": "CPLAlbum", "recordChangeTag": f"al{a['position']}", "fields": fields, "zoneID": ZONE}

    # ----- handlers
    def query(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        query = body["query"]
        record_type = query["recordType"]
        filters = {f["fieldName"]: f["fieldValue"]["value"] for f in query.get("filterBy") or []}
        if record_type == "CheckIndexingState":
            return 200, {"records": [{"recordName": "_state", "recordType": "CheckIndexingState",
                                      "fields": {"state": {"type": "STRING", "value": self.indexing_state}}}], "syncToken": "tok"}
        if record_type == "CPLAlbumByPositionLive":
            parent = filters.get("parentId")
            records = [self.album_record(a) for a in self.albums if a["parent"] == parent]
            return 200, {"records": records, "syncToken": "tok"}
        members = self.members(record_type, filters)
        count = len(members)
        limit = max(1, (body.get("resultsLimit") or 200) // 2)
        rank = max(0, int(filters.get("startRank", 0)))
        if count == 0:
            page: list[FakePhoto] = []
        elif filters.get("direction") == "DESCENDING":
            top = min(rank, count - 1)
            page = [members[i] for i in range(top, max(top - limit, -1), -1)]
        else:
            page = members[rank:rank + limit]
        records: list[dict[str, Any]] = []
        for p in page:
            records += [self.master_record(p), self.asset_record(p)]
        return 200, {"records": records, "syncToken": "tok"}

    def lookup(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for desc in body["records"]:
            name = desc["recordName"]
            p = self.by_asset(name)
            hidden_upload = p is not None and self.hide_uploads and p.n >= 5000
            if p is None or p.deleted or hidden_upload:
                out.append({"recordName": name, "reason": "Record not found", "serverErrorCode": "NOT_FOUND"})
            elif name == p.master_name:
                out.append(self.master_record(p))
            else:
                out.append(self.asset_record(p))
        return 200, {"records": out, "syncToken": "tok"}

    def count(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        batch = []
        for entry in body["batch"]:
            container = entry["query"]["filterBy"]["fieldValue"]["value"][0]
            batch.append({"records": [{"fields": {"itemCount": {"type": "INT64", "value": self.count_for(container)}}}]})
        return 200, {"batch": batch}

    def modify(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        records: list[dict[str, Any]] = []
        for op in body["operations"]:
            record = op["record"]
            fields = {k: v["value"] for k, v in record["fields"].items()}
            album = next((a for a in self.albums if a["id"] == fields.get("containerId") and not a["deleted"]), None)
            photo = self.by_asset(str(fields.get("itemId")))
            if op["operationType"] != "create" or record["recordType"] != "CPLContainerRelation" or album is None or photo is None:
                records.append({"recordName": record["recordName"], "reason": "Record not found", "serverErrorCode": "NOT_FOUND"})
                continue
            if album["id"] not in photo.albums:
                photo.albums.append(album["id"])
            records.append({"recordName": record["recordName"], "recordType": "CPLContainerRelation", "recordChangeTag": "r1",
                            "fields": record["fields"], "zoneID": ZONE})
        return 200, {"records": records, "syncToken": "tok"}

    def put_asset(self, body: dict[str, Any]) -> tuple[int, list[dict[str, Any]]]:
        results = []
        for file in body["files"]:
            receipt = file["singleFileUploadRequest"].get("receipt")
            data = self.uploads.get(receipt, b"")
            digest = hashlib.sha256(data).hexdigest()
            twin = next((p for p in self.photos if p.n >= 5000 and p.variants["original"][0] == "raw" and hashlib.sha256(p.variants["original"][1]).hexdigest() == digest), None)
            self.upload_log.append({"filename": file["fileName"], "size": len(data), "zone": body["zoneName"], "duplicate": twin is not None})
            if twin is not None:
                results.append({"cplMaster": twin.master_name, "cplAsset": twin.asset_name,
                                "response": {"status": 409, "errorMessage": "Duplicate"}})
                continue
            n = 5000 + sum(1 for p in self.photos if p.n >= 5000)
            ext = file["fileName"].rsplit(".", 1)[-1].lower()
            item_type = {"png": UTI_PNG, "heic": UTI_HEIC, "mov": UTI_MOV}.get(ext, UTI_JPEG)
            now = datetime.now(timezone.utc)
            self.photos.append(FakePhoto(n, file["fileName"], "photo", now, item_type=item_type,
                                         variants={"original": ("raw", data), "medium": ("raw", data), "thumb": ("raw", data)}))
            results.append({"uploadJobId": f"JOB-{n}", "cplMaster": f"MASTER-{n}", "cplAsset": f"ASSET-{n}",
                            "response": {"status": 200, "isRetryable": False}})
        return 200, results


def register(apple: Any) -> None:
    fake = PhotosFake()
    apple.state["photos"] = fake
    ck = r"/database/1/com\.apple\.photos\.cloud/production/(?:private|shared)"

    def failing() -> tuple[int, Any] | None:
        if fake.fail_status is None:
            return None
        if fake.fail_json:
            return fake.fail_status, {"serverErrorCode": "TRY_AGAIN_LATER", "reason": "fake outage"}
        return fake.fail_status, "fake outage"

    def guarded(handler: Any) -> Any:
        def run(req: Any) -> tuple[int, Any]:
            return failing() or handler(req.json())
        return run

    apple.route("POST", "*", ck + r"/records/query")(guarded(fake.query))
    apple.route("POST", "*", ck + r"/records/lookup")(guarded(fake.lookup))
    apple.route("POST", "*", ck + r"/records/modify")(guarded(fake.modify))
    apple.route("POST", "*", ck + r"/internal/records/query/batch")(guarded(fake.count))

    @apple.route("POST", "*", ck + r"/zones/list")
    def zones(req: Any) -> tuple[int, Any]:
        if "/shared/" in req.path:
            return 200, {"zones": []}
        return failing() or (200, {"zones": [{"zoneID": ZONE, "syncToken": "tok"}]})

    @apple.route("POST", "*", r"/photosupload/createUploadUrl")
    def create_upload_url(req: Any) -> tuple[int, Any]:
        body = req.json()
        return failing() or (200, {"uploadUrls": {uid: UPLOAD_CONTENT_URL + uid for uid in body["assets"]}})

    @apple.route("POST", "p00-content.icloud.com", r"/photos-upload/(?P<uid>[\w-]+)")
    def upload_content(req: Any) -> tuple[int, Any]:
        uid = req.match.group("uid")
        fake.uploads[uid] = req.body
        return 200, {"singleFile": {"referenceChecksum": "ref", "size": len(req.body), "fileChecksum": hashlib.sha1(req.body).hexdigest(),
                                    "wrappingKey": "wk", "receipt": uid}}

    @apple.route("POST", "*", r"/photosupload/putAsset")
    def put_asset(req: Any) -> tuple[int, Any]:
        body = req.json()
        # the receipt echoes the upload id: find the bytes the content host stored
        for file in body["files"]:
            receipt = file["singleFileUploadRequest"].get("receipt")
            if receipt not in fake.uploads:
                return 400, {"error": "unknown receipt"}
        return failing() or fake.put_asset(body)

    @apple.route("POST", "*", r"/photosupload/uploadStatus")
    def upload_status(req: Any) -> tuple[int, Any]:
        return 200, {job: {"progress": 100} for job in req.json()["uploadJobIds"]}

    @apple.route("GET", CONTENT_HOST, r"/photos/(?P<n>\d+)/(?P<version>[a-z_]+)/.*")
    def download(req: Any) -> tuple[int, Any, dict[str, str]]:
        if fake.fail_download_status is not None:
            return fake.fail_download_status, "fake outage", {}
        p = next((x for x in fake.photos if x.n == int(req.match.group("n"))), None)
        blob = p.blob(req.match.group("version")) if p else None
        if blob is None:
            return 404, "not found", {}
        return 200, blob, {"Content-Type": "application/octet-stream"}

    @apple.route("POST", "*", r"/\d+/sharedstreams/webgetalbumslist")
    def shared_albums(req: Any) -> tuple[int, Any]:
        return 200, {"albums": [{
            "attributes": {"name": "Famille", "creationDate": "1700000000000", "allowcontributions": True, "ispublic": False},
            "albumlocation": SHARED_STREAMS_ROOT + "/ABC/sharedstreams/", "albumctag": "ctag", "albumguid": "GUID-FAMILLE",
            "ownerdsid": "1", "sharingtype": "owned", "iswebuploadsupported": True}]}
