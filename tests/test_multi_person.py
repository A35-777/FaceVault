"""Multi-person, accuracy-upgrade and migration tests for FaceVault."""
from __future__ import annotations

import shutil
import sqlite3
import tempfile
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageFilter

from backend.api import create_app
from backend.config import AppPaths
from backend.engine import EMBEDDING_VERSION, FaceEngine, embedding_to_bytes, load_pil, pil_to_bgr
from backend.indexer import face_id_for, photo_id_for

FIXTURES = Path(__file__).resolve().parent / "fixtures"
FIXTURE_NAMES = ["obama.jpg", "obama2.jpg", "obama_small.jpg", "biden.jpg", "two_people.jpg"]


def _make_app(tmp_path: Path):
    data_dir = tmp_path / "data"
    export_dir = tmp_path / "export"
    photos_dir = tmp_path / "photos"
    photos_dir.mkdir(parents=True, exist_ok=True)
    for name in FIXTURE_NAMES:
        shutil.copy(FIXTURES / name, photos_dir / name)
    paths = AppPaths(resource_dir=Path(__file__).resolve().parent.parent, data_dir=data_dir, export_dir=export_dir)
    paths.ensure()
    app = create_app(paths, local_mode=True)
    return app, TestClient(app), photos_dir, paths


def _index(client: TestClient) -> dict:
    r = client.post("/api/sources", json={"kind": "local", "path": str(client.app.state.paths.data_dir.parent / "photos"), "name": "Fixtures"})
    assert r.status_code == 200, r.text
    r = client.post("/api/index/start", json={})
    assert r.status_code == 200, r.text
    for _ in range(200):
        s = client.get("/api/index/status").json()
        if not s["running"]:
            return s
        time.sleep(0.1)
    raise AssertionError("indexing did not finish")


def _enroll(client: TestClient, url: str, filename: str, face_index: int | None = None):
    with open(FIXTURES / filename, "rb") as fh:
        data = {"face_index": str(face_index)} if face_index is not None else None
        return client.post(url, files={"file": (filename, fh, "image/jpeg")}, data=data)


def test_multi_person_enrollment_classification_cleanup_and_export(tmp_path):
    app, client, photos_dir, paths = _make_app(tmp_path)
    s = _index(client)
    assert s["phase"] == "done" and s["added"] == 5 and s["errors"] == 0

    r = _enroll(client, "/api/profile/enroll", "obama.jpg")
    assert r.status_code == 200, r.text
    owner_id = r.json()["profile"]["owner_id"]

    r = client.post("/api/people", json={"name": "Biden"})
    assert r.status_code == 200, r.text
    biden_id = r.json()["id"]
    r = _enroll(client, f"/api/people/{biden_id}/samples", "biden.jpg")
    assert r.status_code == 200, r.text

    profile = client.get("/api/profile").json()
    assert profile["enrolled"] is True and profile["any_enrolled"] is True
    assert {p["name"] for p in profile["people"]} == {"Me", "Biden"}
    assert profile["accuracy"]["embedding_version"] == EMBEDDING_VERSION
    assert profile["accuracy"]["pending_upgrade"] is False

    # Owner view: 4 photos with Obama, Biden-only photo is "without me".
    owner_photos = client.get("/api/photos", params={"person_id": owner_id, "page_size": 50}).json()
    assert owner_photos["counts"]["with_me"] == 4
    assert owner_photos["counts"]["without_me"] == 1
    assert owner_photos["view_person"]["name"] == "Me"

    # Biden view: 2 photos (biden.jpg + two_people.jpg).
    biden_photos = client.get("/api/photos", params={"person_id": biden_id, "page_size": 50}).json()
    assert biden_photos["counts"]["with_me"] == 2
    assert biden_photos["counts"]["without_me"] == 3
    assert {it["filename"] for it in biden_photos["items"] if it["classification"] == "with_me"} == {"biden.jpg", "two_people.jpg"}

    # Union view: every photo contains at least one enrolled person.
    any_photos = client.get("/api/photos", params={"person_id": "any", "page_size": 50}).json()
    assert any_photos["counts"]["with_me"] == 5
    assert any_photos["view_person"]["is_any"] is True

    # A group photo matches both people at once.
    two = next(it for it in any_photos["items"] if it["filename"] == "two_people.jpg")
    detail = client.get(f"/api/photos/{two['id']}").json()
    assert detail["face_count"] == 2
    assert {p["name"] for p in detail["people"]} == {"Me", "Biden"}
    assert all(p["classification"] == "with_person" for p in detail["people"])
    assert detail["primary_person"]["is_owner"] is True
    assert len(detail["faces"]) == 2
    assert all(f["matches"] for f in detail["faces"])

    # Cleanup for owner only selects the Biden-only photo; keeping both selects nothing.
    r = client.post("/api/cleanup/preview", json={"options": {"person_ids": [owner_id]}})
    assert r.status_code == 200, r.text
    assert r.json()["total"] == 1
    assert r.json()["items"][0]["filename"] == "biden.jpg"
    r = client.post("/api/cleanup/preview", json={"options": {"person_ids": [owner_id, biden_id]}})
    assert r.status_code == 200, r.text
    assert r.json()["total"] == 0

    # Export for both people gathers all 5 photos.
    r = client.post("/api/export/preview", json={"options": {"person_ids": [owner_id, biden_id]}})
    assert r.status_code == 200, r.text
    assert r.json()["total"] == 5

    # Execute cleanup for owner only, then restore from Vault Trash.
    r = client.post("/api/cleanup/execute", json={"options": {"person_ids": [owner_id]}, "expected_count": 1})
    assert r.status_code == 200, r.text
    assert r.json()["moved"] == 1
    assert not (photos_dir / "biden.jpg").exists()
    batch_id = r.json()["batch"]["id"]
    r = client.post(f"/api/trash/{batch_id}/restore")
    assert r.status_code == 200, r.text
    assert r.json()["restored"] == 1
    assert (photos_dir / "biden.jpg").exists()


def test_multi_face_picker_and_face_index(tmp_path):
    app, client, photos_dir, paths = _make_app(tmp_path)
    _index(client)
    r = client.post("/api/people", json={"name": "Biden"})
    biden_id = r.json()["id"]

    # A group photo is not rejected: the API returns face choices with thumbnails.
    r = _enroll(client, f"/api/people/{biden_id}/samples", "two_people.jpg")
    assert r.status_code == 422
    body = r.json()
    assert body["code"] == "MultipleFacesError"
    assert len(body["faces"]) == 2
    assert all(f["thumb"].startswith("data:image/jpeg;base64,") for f in body["faces"])

    # Pick the second face (Biden) and enroll it.
    r = _enroll(client, f"/api/people/{biden_id}/samples", "two_people.jpg", face_index=1)
    assert r.status_code == 200, r.text
    assert r.json()["person"]["sample_count"] == 1
    photos = client.get("/api/photos", params={"person_id": biden_id, "page_size": 50}).json()
    assert photos["counts"]["with_me"] == 2
    assert {it["filename"] for it in photos["items"] if it["classification"] == "with_me"} == {"biden.jpg", "two_people.jpg"}


def test_cluster_promote_to_enrolled_person(tmp_path):
    app, client, photos_dir, paths = _make_app(tmp_path)
    _index(client)
    _enroll(client, "/api/profile/enroll", "obama.jpg")

    r = client.post("/api/people/recompute")
    assert r.status_code == 200, r.text
    assert r.json()["clusters"] == 1
    people = client.get("/api/people").json()
    assert len(people["enrolled_people"]) == 1
    assert len(people["people"]) == 1
    cluster = people["people"][0]
    assert cluster["photo_count"] == 2

    r = client.post(f"/api/people/clusters/{cluster['id']}/promote", json={"name": "Biden"})
    assert r.status_code == 200, r.text
    assert r.json()["person"]["name"] == "Biden"
    assert r.json()["person"]["sample_count"] >= 1
    people = client.get("/api/people").json()
    assert {p["name"] for p in people["enrolled_people"]} == {"Me", "Biden"}
    assert people["people"] == []
    biden = next(p for p in people["enrolled_people"] if p["name"] == "Biden")
    assert biden["photo_count"] == 2


def test_person_crud_validation(tmp_path):
    app, client, photos_dir, paths = _make_app(tmp_path)
    r = client.post("/api/people", json={"name": "Mom"})
    assert r.status_code == 200
    mom = r.json()
    assert mom["enrolled"] is False
    # Duplicate names are rejected with a friendly 400.
    r = client.post("/api/people", json={"name": "mom"})
    assert r.status_code == 400
    # Rename.
    r = client.patch(f"/api/people/{mom['id']}", json={"name": "Mum"})
    assert r.status_code == 200 and r.json()["name"] == "Mum"
    # Owner cannot be deleted.
    owner_id = client.get("/api/profile").json()["owner_id"]
    r = client.delete(f"/api/people/{owner_id}")
    assert r.status_code == 400
    # Non-owner can be deleted.
    r = client.delete(f"/api/people/{mom['id']}")
    assert r.status_code == 200
    assert all(p["id"] != mom["id"] for p in client.get("/api/profile").json()["people"])


def test_migration_from_single_profile_database(tmp_path):
    """An old single-profile DB keeps its enrolled face and upgrades on next scan."""
    data_dir = tmp_path / "data"
    export_dir = tmp_path / "export"
    data_dir.mkdir(parents=True, exist_ok=True)
    export_dir.mkdir(parents=True, exist_ok=True)
    db_path = data_dir / "facevault.db"

    # Build the old schema (no people/person_samples, no faces.embedding_version).
    old_schema = """
    CREATE TABLE sources (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'local',
      provider TEXT NOT NULL DEFAULT 'local', path TEXT NOT NULL, cache_path TEXT, created_at REAL NOT NULL,
      last_scan REAL, status TEXT NOT NULL DEFAULT 'ready', error TEXT, UNIQUE(kind, path));
    CREATE TABLE photos (id TEXT PRIMARY KEY, source_id INTEGER NOT NULL, rel_path TEXT NOT NULL, path TEXT NOT NULL,
      remote_path TEXT, filename TEXT NOT NULL, ext TEXT, size INTEGER NOT NULL DEFAULT 0, mtime REAL NOT NULL DEFAULT 0,
      taken_at REAL, indexed_at REAL, width INTEGER, height INTEGER, face_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'indexed', error TEXT, missing INTEGER NOT NULL DEFAULT 0,
      indexed_mtime REAL, indexed_size INTEGER, UNIQUE(source_id, rel_path));
    CREATE TABLE faces (id TEXT PRIMARY KEY, photo_id TEXT NOT NULL, face_index INTEGER NOT NULL DEFAULT 0,
      x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL, det_score REAL NOT NULL DEFAULT 0,
      quality REAL NOT NULL DEFAULT 0, blur REAL NOT NULL DEFAULT 0, embedding BLOB NOT NULL, thumb TEXT);
    CREATE TABLE profile (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL DEFAULT 'Me',
      threshold REAL NOT NULL DEFAULT 0.42, soft_threshold REAL NOT NULL DEFAULT 0.34, created_at REAL, updated_at REAL,
      version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE profile_samples (id TEXT PRIMARY KEY, profile_id INTEGER NOT NULL DEFAULT 1, image_path TEXT,
      thumb_path TEXT, quality REAL NOT NULL DEFAULT 0, det_score REAL NOT NULL DEFAULT 0, embedding BLOB NOT NULL,
      metrics TEXT, created_at REAL NOT NULL);
    CREATE TABLE batches (id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at REAL NOT NULL, item_count INTEGER NOT NULL DEFAULT 0,
      total_size INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', restored_at REAL, purged_at REAL, note TEXT);
    CREATE TABLE batch_items (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, photo_id TEXT, action TEXT NOT NULL,
      filename TEXT, original_path TEXT, trash_path TEXT, remote_original TEXT, remote_trash TEXT, restored INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE clusters (id TEXT PRIMARY KEY, name TEXT, cover_face_id TEXT, face_count INTEGER NOT NULL DEFAULT 0, updated_at REAL);
    CREATE TABLE cluster_members (cluster_id TEXT NOT NULL, face_id TEXT NOT NULL, PRIMARY KEY (cluster_id, face_id));
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    """
    conn = sqlite3.connect(db_path)
    conn.executescript(old_schema)
    now = time.time()
    conn.execute("INSERT INTO profile(id, name, threshold, soft_threshold, created_at, updated_at, version) VALUES (1,'Me',0.42,0.34,?,?,1)", (now, now))
    conn.execute("INSERT INTO sources(id, name, kind, provider, path, created_at, status) VALUES (1,'Fixtures','local','local',?,?,'ready')", (str(FIXTURES), now))

    paths = AppPaths(resource_dir=Path(__file__).resolve().parent.parent, data_dir=data_dir, export_dir=export_dir)
    paths.ensure()
    engine = FaceEngine(paths)
    im, _ = load_pil(FIXTURES / "obama.jpg")
    face = engine.detect_pil(im)[0]
    conn.execute(
        "INSERT INTO profile_samples(id, profile_id, quality, det_score, embedding, metrics, created_at) VALUES ('legacy-sample',1,?,?,?,?,?)",
        (face.quality, face.det_score, embedding_to_bytes(face.embedding), "{}", now),
    )
    pid = photo_id_for(1, "obama.jpg")
    fid = face_id_for(pid, 0)
    conn.execute(
        "INSERT INTO photos(id, source_id, rel_path, path, filename, ext, size, mtime, taken_at, indexed_at, width, height, face_count, status, missing, indexed_mtime, indexed_size) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,'indexed',0,?,?)",
        (pid, 1, "obama.jpg", str(FIXTURES / "obama.jpg"), "obama.jpg", ".jpg", (FIXTURES / "obama.jpg").stat().st_size, now, now, now, im.width, im.height, now, (FIXTURES / "obama.jpg").stat().st_size),
    )
    conn.execute(
        "INSERT INTO faces(id, photo_id, face_index, x, y, w, h, det_score, quality, blur, embedding, thumb) VALUES (?,?,0,?,?,?,?,?,?,?,?,NULL)",
        (fid, pid, face.x, face.y, face.w, face.h, face.det_score, face.quality, face.blur, embedding_to_bytes(face.embedding)),
    )
    conn.commit()
    conn.close()

    app = create_app(paths, local_mode=True)
    client = TestClient(app)
    profile = client.get("/api/profile").json()
    assert profile["enrolled"] is True
    assert profile["samples"][0]["id"] == "legacy-sample"
    assert profile["people"][0]["is_owner"] is True
    assert profile["accuracy"]["pending_upgrade"] is True

    # Old face still matches the migrated sample immediately.
    photos = client.get("/api/photos", params={"filter": "with_me"}).json()
    assert photos["total"] == 1
    assert photos["items"][0]["filename"] == "obama.jpg"

    # A scan re-indexes the old face with the new flip-enhanced embedding.
    r = client.post("/api/index/start", json={})
    assert r.status_code == 200, r.text
    for _ in range(200):
        s = client.get("/api/index/status").json()
        if not s["running"]:
            break
        time.sleep(0.1)
    assert s["phase"] == "done"
    profile = client.get("/api/profile").json()
    assert profile["accuracy"]["pending_upgrade"] is False
    assert profile["accuracy"]["pending_faces"] == 0


def test_flip_enhanced_embeddings_are_more_stable(tmp_path):
    """Flip TTA makes a mirrored photo of the same face much closer to the original."""
    paths = AppPaths(resource_dir=Path(__file__).resolve().parent.parent, data_dir=tmp_path / "data", export_dir=tmp_path / "export")
    paths.ensure()
    engine = FaceEngine(paths)
    im, _ = load_pil(FIXTURES / "obama.jpg")
    flipped = im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    plain_a = engine.detect(pil_to_bgr(im), use_tta=False, use_tiles=False)[0].embedding
    plain_b = engine.detect(pil_to_bgr(flipped), use_tta=False, use_tiles=False)[0].embedding
    tta_a = engine.detect(pil_to_bgr(im), use_tta=True, use_tiles=False)[0].embedding
    tta_b = engine.detect(pil_to_bgr(flipped), use_tta=True, use_tiles=False)[0].embedding
    assert float(tta_a @ tta_b) > 0.99
    assert float(tta_a @ tta_b) > float(plain_a @ plain_b) + 0.02


def test_review_feedback_confirm_reject_and_undo(tmp_path):
    app, client, photos_dir, paths = _make_app(tmp_path)
    # A tilted photo lands in the "Maybe" zone when the threshold is strict.
    im, _ = load_pil(FIXTURES / "obama2.jpg")
    im.rotate(50, expand=True, fillcolor=(128, 128, 128)).save(photos_dir / "obama_tilt.jpg", "JPEG", quality=92)
    _index(client)
    r = _enroll(client, "/api/profile/enroll", "obama.jpg")
    owner_id = r.json()["profile"]["owner_id"]
    r = client.patch("/api/profile", json={"threshold": 0.75, "soft_threshold": 0.34})
    assert r.status_code == 200, r.text

    queue = client.get("/api/review/queue", params={"person_id": owner_id}).json()
    assert queue["total"] >= 1
    item = next(it for it in queue["items"] if it["filename"] == "obama_tilt.jpg")
    assert item["best_face_id"]

    # Confirm: adds a new sample and removes the photo from the Maybe queue.
    r = client.post("/api/feedback", json={"person_id": owner_id, "photo_id": item["id"], "face_id": item["best_face_id"], "label": "confirm"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["sample_id"] and body["label"] == "confirm"
    assert body["profile"]["feedback"]["confirm"] == 1
    queue2 = client.get("/api/review/queue", params={"person_id": owner_id}).json()
    assert all(it["id"] != item["id"] for it in queue2["items"])

    # Undo restores the queue and removes the added sample.
    r = client.delete(f"/api/feedback/{body['feedback_id']}")
    assert r.status_code == 200, r.text
    assert r.json()["profile"]["feedback"]["confirm"] == 0
    queue3 = client.get("/api/review/queue", params={"person_id": owner_id}).json()
    assert any(it["id"] == item["id"] for it in queue3["items"])

    # Reject: hard negative removes it from the queue without adding a sample.
    r = client.post("/api/feedback", json={"person_id": owner_id, "photo_id": item["id"], "face_id": item["best_face_id"], "label": "reject"})
    assert r.status_code == 200, r.text
    reject = r.json()
    assert reject["sample_id"] is None
    assert reject["profile"]["feedback"]["reject"] == 1
    queue4 = client.get("/api/review/queue", params={"person_id": owner_id}).json()
    assert all(it["id"] != item["id"] for it in queue4["items"])
    r = client.delete(f"/api/feedback/{reject['feedback_id']}")
    assert r.status_code == 200, r.text


def test_duplicates_blurry_and_cleanup(tmp_path):
    app, client, photos_dir, paths = _make_app(tmp_path)
    # Exact duplicate + a deliberately blurry photo.
    shutil.copy(photos_dir / "obama.jpg", photos_dir / "obama_copy.jpg")
    im, _ = load_pil(photos_dir / "obama_small.jpg")
    im.filter(ImageFilter.GaussianBlur(9)).save(photos_dir / "obama_blur.jpg", "JPEG", quality=85)
    _index(client)
    _enroll(client, "/api/profile/enroll", "obama.jpg")

    dups = client.get("/api/duplicates").json()
    assert dups["total_groups"] >= 1
    group = next(g for g in dups["groups"] if any(i["filename"] == "obama_copy.jpg" for i in g["items"]))
    assert group["count"] >= 2
    assert sum(1 for i in group["items"] if i["is_best"]) == 1
    assert any(i["filename"] == "obama_copy.jpg" and not i["is_best"] for i in group["items"])

    blurry = client.get("/api/photos", params={"filter": "blurry", "page_size": 50}).json()
    assert blurry["counts"]["blurry"] >= 1
    assert any(it["filename"] == "obama_blur.jpg" for it in blurry["items"])

    owner_id = client.get("/api/profile").json()["owner_id"]
    r = client.post("/api/cleanup/preview", json={"options": {"person_ids": [owner_id], "include_without_me": False, "include_blurry": True}})
    assert r.status_code == 200, r.text
    assert r.json()["blurry_count"] >= 1
    assert any(it["filename"] == "obama_blur.jpg" for it in r.json()["items"])


def test_cluster_split_and_merge(tmp_path):
    app, client, photos_dir, paths = _make_app(tmp_path)
    _index(client)
    _enroll(client, "/api/profile/enroll", "obama.jpg")
    r = client.post("/api/people/recompute")
    assert r.status_code == 200, r.text
    people = client.get("/api/people").json()
    cluster = people["people"][0]
    faces = client.get(f"/api/people/clusters/{cluster['id']}/faces").json()["faces"]
    assert len(faces) == 2
    r = client.post(f"/api/people/clusters/{cluster['id']}/split", json={"face_ids": [faces[0]["id"]], "name": "Split person"})
    assert r.status_code == 200, r.text
    assert r.json()["moved"] == 1 and r.json()["remaining"] == 1
    people = client.get("/api/people").json()
    assert len(people["people"]) == 2
    new_id = r.json()["new_cluster"]
    r = client.post("/api/people/clusters/merge", json={"source_id": new_id, "target_id": cluster["id"]})
    assert r.status_code == 200, r.text
    people = client.get("/api/people").json()
    assert len(people["people"]) == 1


def test_per_person_sensitivity_override(tmp_path):
    app, client, photos_dir, paths = _make_app(tmp_path)
    _index(client)
    r = client.post("/api/people", json={"name": "Mom"})
    mom = r.json()
    r = client.patch(f"/api/people/{mom['id']}", json={"threshold": 0.55, "soft_threshold": 0.30})
    assert r.status_code == 200, r.text
    assert r.json()["threshold"] == 0.55 and r.json()["soft_threshold"] == 0.30
    profile = client.get("/api/profile").json()
    saved = next(p for p in profile["people"] if p["id"] == mom["id"])
    assert saved["threshold"] == 0.55 and saved["soft_threshold"] == 0.30
