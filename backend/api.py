"""FastAPI application: REST API + static PWA hosting."""
from __future__ import annotations

import hmac
import os
import secrets
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel, Field
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import __version__
from .actions import ActionService
from .clusters import (
    cluster_faces, delete_cluster, list_people, merge_clusters, promote_cluster, recompute_clusters, rename_person,
    split_cluster,
)
from .config import AppPaths
from .db import Database
from .engine import EngineProvider, FaceError, load_pil
from .indexer import IndexManager
from .matching import ConflictError, MatchService
from .storage import (
    RcloneAdapter, StorageError, discover_locations, is_same_path, is_within, norm_path,
    normalize_remote_path, split_remote,
)

IS_WINDOWS = sys.platform == "win32"


# --------------------------------------------------------------------------- request models
class StartRequest(BaseModel):
    source_ids: list[int] | None = None
    force: bool = False


class ProfileUpdate(BaseModel):
    name: str | None = None
    threshold: float | None = None
    soft_threshold: float | None = None
    preset: str | None = None


class SourceAdd(BaseModel):
    kind: str = "local"
    path: str
    name: str | None = None
    provider: str | None = None


class CleanupRequest(BaseModel):
    options: dict[str, Any] = Field(default_factory=dict)
    expected_count: int | None = None


class ExportRequest(BaseModel):
    options: dict[str, Any] = Field(default_factory=dict)


class PersonRename(BaseModel):
    name: str | None = None


class PersonCreate(BaseModel):
    name: str


class PersonUpdate(BaseModel):
    name: str | None = None
    threshold: float | None = None
    soft_threshold: float | None = None
    color: str | None = None


class ClusterPromote(BaseModel):
    name: str | None = None


class ClusterMerge(BaseModel):
    source_id: str
    target_id: str


class ClusterSplit(BaseModel):
    face_ids: list[str]
    name: str | None = None


class FeedbackRequest(BaseModel):
    person_id: str
    photo_id: str | None = None
    face_id: str | None = None
    label: str = "confirm"


class OpenRequest(BaseModel):
    path: str
    reveal: bool = False


class PickRequest(BaseModel):
    title: str | None = None


def _dir_size(path: Path, budget: float = 0.5, max_files: int = 30000) -> int:
    total = 0
    count = 0
    started = time.monotonic()
    try:
        for root, dirs, files in os.walk(path):
            for fn in files:
                try:
                    total += (Path(root) / fn).stat().st_size
                except OSError:
                    pass
                count += 1
                if count >= max_files or time.monotonic() - started > budget:
                    return total
    except OSError:
        pass
    return total


def _pick_folder_dialog(title: str | None = None) -> str | None:
    import tkinter as tk
    from tkinter import filedialog

    root = tk.Tk()
    try:
        root.withdraw()
        root.attributes("-topmost", True)
        root.update()
        chosen = filedialog.askdirectory(title=title or "Choose a folder", mustexist=True)
    finally:
        try:
            root.destroy()
        except Exception:
            pass
    return chosen or None


def create_app(paths: AppPaths, local_mode: bool = True, access_key: str | None = None) -> FastAPI:
    paths.ensure()
    db = Database(paths.db_path)
    provider = EngineProvider(paths)
    rclone = RcloneAdapter(paths)
    matches = MatchService(paths, db, provider)
    indexer = IndexManager(paths, db, provider, rclone)
    actions = ActionService(paths, db, matches, rclone)

    app = FastAPI(title="FaceVault", version=__version__, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.paths = paths
    app.state.db = db
    app.state.matches = matches
    app.state.indexer = indexer
    app.state.actions = actions
    app.state.rclone = rclone
    app.state.local_mode = local_mode
    app.state.access_key = access_key or None
    app.state.session_token = secrets.token_urlsafe(32)
    app.state.discovery_cache = None
    app.state.size_cache = None

    # ------------------------------------------------------------------ auth middleware
    PUBLIC_API = {"/api/health", "/api/auth/status", "/api/auth/login", "/api/auth/logout"}

    @app.middleware("http")
    async def auth_guard(request: Request, call_next):
        key = app.state.access_key
        if key and request.url.path.startswith("/api/") and request.url.path not in PUBLIC_API:
            cookie = request.cookies.get("fv_session", "")
            header = request.headers.get("x-access-key", "")
            ok = (cookie and hmac.compare_digest(cookie, app.state.session_token)) or hmac.compare_digest(header, key)
            if not ok:
                return JSONResponse({"detail": "Access key required"}, status_code=401)
        response = await call_next(request)
        if request.url.path == "/" or request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "same-origin")
        return response

    # ------------------------------------------------------------------ exception handlers
    @app.exception_handler(ValueError)
    async def _value_error(request: Request, exc: ValueError):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(ConflictError)
    async def _conflict(request: Request, exc: ConflictError):
        return JSONResponse({"detail": str(exc)}, status_code=409)

    @app.exception_handler(KeyError)
    async def _key_error(request: Request, exc: KeyError):
        msg = str(exc.args[0]) if exc.args else "Not found"
        return JSONResponse({"detail": msg}, status_code=404)

    @app.exception_handler(FaceError)
    async def _face_error(request: Request, exc: FaceError):
        payload: dict[str, Any] = {"detail": str(exc), "code": type(exc).__name__}
        faces = getattr(exc, "faces", None)
        if faces:
            payload["faces"] = faces
        return JSONResponse(payload, status_code=422)

    @app.exception_handler(StorageError)
    async def _storage_error(request: Request, exc: StorageError):
        return JSONResponse({"detail": str(exc)}, status_code=502)

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(request: Request, exc: StarletteHTTPException):
        return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)

    @app.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError):
        return JSONResponse({"detail": "Invalid request. Check the values and try again."}, status_code=422)

    # ------------------------------------------------------------------ health & auth
    @app.get("/api/health")
    def health():
        return {"status": "ok", "app": "facevault", "version": __version__}

    @app.get("/api/auth/status")
    def auth_status(request: Request):
        key = app.state.access_key
        if not key:
            return {"auth_required": False, "authenticated": True}
        cookie = request.cookies.get("fv_session", "")
        authed = bool(cookie and hmac.compare_digest(cookie, app.state.session_token))
        return {"auth_required": True, "authenticated": authed}

    @app.post("/api/auth/login")
    def auth_login(request: Request, payload: dict[str, Any] = Body(...)):
        key = app.state.access_key
        if not key:
            return {"ok": True}
        supplied = str(payload.get("key", ""))
        if not hmac.compare_digest(supplied, key):
            raise HTTPException(status_code=401, detail="That access key is not correct.")
        resp = JSONResponse({"ok": True})
        resp.set_cookie(
            "fv_session", app.state.session_token, httponly=True, samesite="lax",
            secure=(request.url.scheme == "https"), max_age=30 * 24 * 3600, path="/",
        )
        return resp

    @app.post("/api/auth/logout")
    def auth_logout():
        resp = JSONResponse({"ok": True})
        resp.delete_cookie("fv_session", path="/")
        return resp

    # ------------------------------------------------------------------ dashboard & system
    @app.get("/api/system/info")
    def system_info():
        return {
            "app": "FaceVault", "version": __version__, "local_mode": bool(local_mode),
            "platform": sys.platform, "data_dir": str(paths.data_dir), "export_dir": str(paths.export_dir),
            "auth_required": bool(app.state.access_key),
            "accuracy": {
                "embedding_version": 2, "flip_enhanced": True, "multi_prototype": True,
                "multi_view_detection": True, "multi_person": True,
            },
        }

    @app.get("/api/dashboard")
    def dashboard():
        info = matches.profile_info()
        summary = info["summary"]
        active = int(summary["total"])
        errors = int(db.scalar("SELECT COUNT(*) FROM photos WHERE missing = 0 AND status = 'error'", default=0) or 0)
        sources = actions.list_sources()
        last_scan = max([s["last_scan"] or 0 for s in sources], default=0) or None
        people_count = int(db.scalar(
            "SELECT COUNT(DISTINCT cm.cluster_id) FROM cluster_members cm JOIN faces f ON f.id = cm.face_id "
            "JOIN photos p ON p.id = f.photo_id WHERE p.missing = 0 AND p.status = 'indexed'", default=0
        ) or 0)
        enrolled_people = matches.people_list(include_samples=False)
        enrolled_count = sum(1 for p in enrolled_people if p["enrolled"])
        stale = db.get_meta("clusters_stale", "1") == "1"
        now = time.time()
        size_cache = app.state.size_cache
        if size_cache and now - size_cache[0] < 30:
            data_bytes = size_cache[1]
        else:
            data_bytes = _dir_size(paths.data_dir)
            app.state.size_cache = (now, data_bytes)
        recents = []
        if info["any_enrolled"] and active:
            if info["enrolled"]:
                recents = matches.list_photos(filter="with_me", sort="newest", page=1, page_size=8)["items"]
            else:
                recents = matches.list_photos(filter="with_me", person_id="any", sort="newest", page=1, page_size=8)["items"]
        trash_rows = db.query(
            "SELECT b.id, COUNT(bi.id) AS n, COALESCE(SUM(p.size), 0) AS sz FROM batches b "
            "JOIN batch_items bi ON bi.batch_id = b.id AND bi.restored = 0 "
            "LEFT JOIN photos p ON p.id = bi.photo_id "
            "WHERE b.kind = 'cleanup' AND b.status IN ('active', 'partial') GROUP BY b.id"
        )
        trash_items = sum(int(r["n"] or 0) for r in trash_rows)
        trash_batches = len(trash_rows)
        trash_bytes = sum(int(r["sz"] or 0) for r in trash_rows)
        return {
            "profile": {
                "name": info["name"], "enrolled": info["enrolled"], "any_enrolled": info["any_enrolled"],
                "threshold": info["threshold"], "owner_id": info["owner_id"], "people_count": enrolled_count,
            },
            "counts": {
                "total": active, "with_me": summary.get("with_me", 0), "possible": summary.get("possible", 0),
                "without_me": summary.get("without_me", 0), "no_face": summary.get("no_face", 0),
                "errors": errors, "people": people_count, "enrolled_people": enrolled_count,
                "faces": summary.get("faces", 0),
            },
            "people": enrolled_people, "accuracy": info.get("accuracy", {}),
            "feedback": info.get("feedback", {}),
            "sources": sources, "last_scan": last_scan, "data_bytes": data_bytes,
            "trash_items": trash_items, "trash_batches": trash_batches, "trash_bytes": trash_bytes,
            "clusters_stale": stale, "recents": recents, "index": indexer.status(),
            "local_mode": bool(local_mode), "data_dir": str(paths.data_dir), "export_dir": str(paths.export_dir),
        }

    @app.post("/api/system/pick-folder")
    def system_pick_folder(payload: PickRequest):
        if not local_mode:
            raise HTTPException(status_code=403, detail="Folder browsing is only available when FaceVault runs on this computer. Type the folder path instead.")
        try:
            chosen = _pick_folder_dialog(payload.title)
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"Could not open the folder picker: {exc}")
        return {"path": chosen}

    @app.post("/api/system/open")
    def system_open(payload: OpenRequest):
        if not local_mode:
            raise HTTPException(status_code=403, detail="Opening local folders is only available when FaceVault runs on this computer.")
        resolved = norm_path(payload.path)
        target = Path(resolved)
        if not target.exists():
            raise HTTPException(status_code=404, detail="That folder or file does not exist yet.")
        allowed = is_within(paths.data_dir, resolved) or is_within(paths.export_dir, resolved)
        if not allowed:
            for s in db.query("SELECT path FROM sources WHERE kind = 'local'"):
                if is_within(s["path"], resolved):
                    allowed = True
                    break
        if not allowed:
            raise HTTPException(status_code=403, detail="FaceVault can only open its own folders and your photo sources.")
        try:
            if IS_WINDOWS:
                if payload.reveal and target.is_file():
                    subprocess.Popen(["explorer", "/select,", str(target)])
                else:
                    os.startfile(str(target))  # type: ignore[attr-defined]
            elif sys.platform == "darwin":
                subprocess.Popen(["open", "-R", str(target)] if payload.reveal and target.is_file() else ["open", str(target)])
            else:
                subprocess.Popen(["xdg-open", str(target.parent if payload.reveal and target.is_file() else target)])
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"Could not open the folder: {exc}")
        return {"ok": True}

    # ------------------------------------------------------------------ profile
    @app.get("/api/profile")
    def get_profile():
        return matches.profile_info()

    @app.post("/api/profile/enroll")
    async def enroll(file: UploadFile = File(...), name: str | None = Form(None), face_index: int | None = Form(None)):
        data = await file.read()
        if len(data) > 25 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="That image is larger than 25 MB.")
        if not data:
            raise HTTPException(status_code=400, detail="The image was empty. Try again.")
        return matches.enroll(data, name=name, face_index=face_index)

    @app.delete("/api/profile/samples/{sample_id}")
    def delete_sample(sample_id: str):
        return matches.remove_sample(sample_id)

    @app.delete("/api/profile")
    def reset_profile():
        return matches.reset_profile()

    @app.patch("/api/profile")
    def patch_profile(payload: ProfileUpdate):
        return matches.update_profile(
            name=payload.name, threshold=payload.threshold, soft_threshold=payload.soft_threshold, preset=payload.preset,
        )

    @app.get("/api/profile/samples/{sample_id}/{kind}")
    def sample_file(sample_id: str, kind: str):
        if kind not in ("thumb", "image"):
            raise HTTPException(status_code=404, detail="Not found")
        path = matches.sample_file(sample_id, kind)
        return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})

    # ------------------------------------------------------------------ indexing
    @app.post("/api/index/start")
    def index_start(payload: StartRequest):
        if indexer.status().get("running"):
            raise HTTPException(status_code=409, detail="A scan is already running.")
        if not db.scalar("SELECT COUNT(*) FROM sources", default=0):
            raise ValueError("Add a photo source before scanning.")
        return indexer.start(payload.source_ids, force=payload.force)

    @app.post("/api/index/cancel")
    def index_cancel():
        return indexer.cancel()

    @app.get("/api/index/status")
    def index_status():
        s = indexer.status()
        total = int(s.get("total") or 0)
        processed = int(s.get("processed") or 0)
        s["percent"] = round(min(100.0, processed * 100.0 / total), 1) if total > 0 else (100.0 if s.get("phase") == "done" else 0.0)
        return s

    # ------------------------------------------------------------------ feedback / review / duplicates
    @app.post("/api/feedback")
    def feedback_add(payload: FeedbackRequest):
        return matches.add_feedback(
            payload.person_id, photo_id=payload.photo_id, face_id=payload.face_id, label=payload.label,
        )

    @app.delete("/api/feedback/{feedback_id}")
    def feedback_undo(feedback_id: int):
        return matches.undo_feedback(feedback_id)

    @app.get("/api/review/queue")
    def review_queue(person_id: str | None = None, limit: int = 40):
        return matches.review_queue(person_id=person_id, limit=max(1, min(100, int(limit))))

    @app.get("/api/duplicates")
    def duplicates(threshold: int = 8):
        return matches.duplicate_groups(threshold=threshold)

    # ------------------------------------------------------------------ photos
    @app.get("/api/photos")
    def photos(
        filter: str = "all", source_id: int | None = None, year: int | None = None, q: str | None = None,
        sort: str = "newest", page: int = 1, page_size: int = 60, cluster_id: str | None = None,
        person_id: str | None = None, person_ids: str | None = None,
    ):
        return matches.list_photos(
            filter=filter, source_id=source_id, year=year, q=q, sort=sort, page=page,
            page_size=page_size, cluster_id=cluster_id, person_id=person_id, person_ids=person_ids,
        )

    @app.get("/api/photos/{photo_id}")
    def photo_detail(photo_id: str):
        return matches.photo_detail(photo_id)

    @app.get("/api/photos/{photo_id}/thumb")
    def photo_thumb(photo_id: str):
        row = db.query_one("SELECT id, indexed_at FROM photos WHERE id = ?", (photo_id,))
        if not row:
            raise HTTPException(status_code=404, detail="Photo not found")
        path = paths.thumbs_dir / f"{photo_id}.jpg"
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Thumbnail not available")
        return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})

    def _ensure_local_file(photo: Any) -> Path:
        local = Path(photo["path"])
        if not local.exists():
            if photo["remote_path"] and photo["source_kind"] == "rclone":
                if not is_within(paths.cache_dir, local):
                    raise HTTPException(status_code=400, detail="Invalid cache path")
                rclone.copy_to(photo["remote_path"], local)
            else:
                raise HTTPException(status_code=404, detail="The original file is no longer available at its source location.")
        return local

    @app.get("/api/photos/{photo_id}/image")
    def photo_image(photo_id: str, download: int = 0):
        row = db.query_one(
            "SELECT p.*, s.kind AS source_kind, s.path AS source_path FROM photos p JOIN sources s ON s.id = p.source_id WHERE p.id = ?",
            (photo_id,),
        )
        if not row:
            raise HTTPException(status_code=404, detail="Photo not found")
        local = _ensure_local_file(row)
        filename = row["filename"] if download else None
        return FileResponse(local, filename=filename)

    @app.get("/api/photos/{photo_id}/preview")
    def photo_preview(photo_id: str):
        row = db.query_one(
            "SELECT p.*, s.kind AS source_kind, s.path AS source_path FROM photos p JOIN sources s ON s.id = p.source_id WHERE p.id = ?",
            (photo_id,),
        )
        if not row:
            raise HTTPException(status_code=404, detail="Photo not found")
        stamp = int(float(row["indexed_at"] or row["mtime"] or 0))
        out = paths.previews_dir / f"{photo_id}_{stamp}.jpg"
        if not out.is_file():
            local = _ensure_local_file(row)
            try:
                im, _ = load_pil(local)
                im.thumbnail((1800, 1800), Image.Resampling.LANCZOS)
                tmp = out.with_suffix(".tmp.jpg")
                im.save(tmp, "JPEG", quality=88, optimize=True)
                os.replace(tmp, out)
            except HTTPException:
                raise
            except Exception as exc:
                raise HTTPException(status_code=422, detail=f"Could not create a preview: {exc}")
        return FileResponse(out, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})

    @app.get("/api/faces/{face_id}/thumb")
    def face_thumb(face_id: str):
        row = db.query_one("SELECT id FROM faces WHERE id = ?", (face_id,))
        if not row:
            raise HTTPException(status_code=404, detail="Face not found")
        path = paths.faces_dir / f"{face_id}.jpg"
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Face thumbnail not available")
        return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})

    # ------------------------------------------------------------------ cleanup / export / trash
    @app.post("/api/cleanup/preview")
    def cleanup_preview(payload: CleanupRequest):
        return actions.preview_cleanup(payload.options)

    @app.post("/api/cleanup/execute")
    def cleanup_execute(payload: CleanupRequest):
        return actions.execute_cleanup(payload.options, expected_count=payload.expected_count)

    @app.post("/api/export/preview")
    def export_preview(payload: ExportRequest):
        return actions.preview_export(payload.options)

    @app.post("/api/export/execute")
    def export_execute(payload: ExportRequest):
        return actions.execute_export(payload.options)

    @app.get("/api/trash")
    def trash_list():
        return {"batches": actions.list_batches()}

    @app.post("/api/trash/{batch_id}/restore")
    def trash_restore(batch_id: str):
        return actions.restore_batch(batch_id)

    @app.post("/api/trash/{batch_id}/purge")
    def trash_purge(batch_id: str):
        return actions.purge_batch(batch_id)

    @app.post("/api/trash/empty")
    def trash_empty():
        return actions.empty_trash()

    # ------------------------------------------------------------------ people (multi-person)
    @app.get("/api/people")
    def people_get():
        return list_people(db, matches)

    @app.get("/api/people/selection-summary")
    def people_selection_summary(person_ids: str = Query("")):
        ids = [x.strip() for x in person_ids.split(",") if x.strip()]
        return matches.summary_for_people(ids)

    @app.post("/api/people")
    def people_create(payload: PersonCreate):
        return matches.create_person(payload.name)

    @app.post("/api/people/recompute")
    def people_recompute():
        if indexer.status().get("running"):
            raise HTTPException(status_code=409, detail="Wait for the scan to finish before regrouping faces.")
        return recompute_clusters(db, matches)

    @app.post("/api/people/clusters/merge")
    def people_cluster_merge(payload: ClusterMerge):
        return merge_clusters(db, payload.source_id, payload.target_id)

    @app.post("/api/people/clusters/{cluster_id}/promote")
    def people_cluster_promote(cluster_id: str, payload: ClusterPromote):
        if indexer.status().get("running"):
            raise HTTPException(status_code=409, detail="Wait for the scan to finish before enrolling a person.")
        return promote_cluster(db, matches, cluster_id, payload.name)

    @app.get("/api/people/clusters/{cluster_id}/faces")
    def people_cluster_faces(cluster_id: str):
        return cluster_faces(db, cluster_id)

    @app.post("/api/people/clusters/{cluster_id}/split")
    def people_cluster_split(cluster_id: str, payload: ClusterSplit):
        return split_cluster(db, cluster_id, payload.face_ids, payload.name)

    @app.post("/api/people/{person_id}/samples")
    async def person_enroll(person_id: str, file: UploadFile = File(...), face_index: int | None = Form(None)):
        data = await file.read()
        if len(data) > 25 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="That image is larger than 25 MB.")
        if not data:
            raise HTTPException(status_code=400, detail="The image was empty. Try again.")
        return matches.enroll_person(person_id, data, face_index=face_index)

    @app.delete("/api/people/{person_id}/samples/{sample_id}")
    def person_remove_sample(person_id: str, sample_id: str):
        info = matches.remove_sample(sample_id, person_id=person_id)
        person = next((p for p in info["people"] if p["id"] == person_id), None)
        return {"profile": info, "person": person}

    @app.post("/api/people/{person_id}/reset")
    def person_reset(person_id: str):
        matches.reset_person(person_id)
        return {"profile": matches.profile_info(), "person": matches.person_info(person_id)}

    @app.get("/api/people/{person_id}/samples/{sample_id}/{kind}")
    def person_sample_file(person_id: str, sample_id: str, kind: str):
        if kind not in ("thumb", "image"):
            raise HTTPException(status_code=404, detail="Not found")
        row = db.query_one("SELECT person_id FROM person_samples WHERE id = ?", (sample_id,))
        if not row or row["person_id"] != person_id:
            raise HTTPException(status_code=404, detail="Sample not found")
        path = matches.sample_file(sample_id, kind)
        return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})

    @app.patch("/api/people/{person_id}")
    def people_patch(person_id: str, payload: PersonUpdate):
        person = db.query_one("SELECT id FROM people WHERE id = ?", (person_id,))
        if person:
            return matches.update_person(
                person_id, name=payload.name, threshold=payload.threshold,
                soft_threshold=payload.soft_threshold, color=payload.color,
            )
        cluster = db.query_one("SELECT id FROM clusters WHERE id = ?", (person_id,))
        if cluster:
            return rename_person(db, person_id, payload.name)
        raise KeyError("Person not found")

    @app.delete("/api/people/{person_id}")
    def people_delete(person_id: str):
        person = db.query_one("SELECT id FROM people WHERE id = ?", (person_id,))
        if person:
            return matches.delete_person(person_id)
        cluster = db.query_one("SELECT id FROM clusters WHERE id = ?", (person_id,))
        if cluster:
            return delete_cluster(db, person_id)
        raise KeyError("Person not found")

    # ------------------------------------------------------------------ sources & cloud
    def _discovered(force: bool = False) -> list[dict[str, Any]]:
        now = time.time()
        cached = app.state.discovery_cache
        if not force and cached and now - cached[0] < 20:
            discovered = cached[1]
        else:
            discovered = discover_locations(skip_roots=[paths.data_dir, paths.trash_dir, paths.export_dir])
            app.state.discovery_cache = (now, discovered)
        existing_local = [r["path"] for r in db.query("SELECT path FROM sources WHERE kind = 'local'")]
        out = []
        for d in discovered:
            item = dict(d)
            item["already_added"] = any(is_same_path(d["path"], p) for p in existing_local)
            out.append(item)
        return out

    @app.get("/api/sources")
    def sources_get(refresh: bool = False):
        return {
            "sources": actions.list_sources(), "discovered": _discovered(force=refresh),
            "local_mode": bool(local_mode), "default_export": str(paths.export_dir),
        }

    @app.post("/api/sources")
    def sources_add(payload: SourceAdd):
        kind = payload.kind.lower().strip()
        if kind == "local":
            src = actions.add_local_source(payload.path, payload.name, payload.provider or "local")
        elif kind == "rclone":
            raise ValueError("Cloud remotes are disabled in this version. Add a local or synced folder instead.")
        else:
            raise ValueError("Unknown source type.")
        app.state.discovery_cache = None
        return src

    @app.delete("/api/sources/{source_id}")
    def sources_remove(source_id: int):
        return actions.remove_source(source_id, indexing_running=bool(indexer.status().get("running")))

    # ------------------------------------------------------------------ static PWA
    static_dir = paths.static_dir
    if static_dir.is_dir():
        app.mount("/static", StaticFiles(directory=str(static_dir)), name="static")

        def _static_file(name: str, media_type: str | None = None):
            p = static_dir / name
            if not p.is_file():
                raise HTTPException(status_code=404, detail="Not found")
            return FileResponse(p, media_type=media_type)

        @app.get("/", include_in_schema=False)
        def index():
            return _static_file("index.html", "text/html")

        @app.get("/sw.js", include_in_schema=False)
        def service_worker():
            resp = _static_file("sw.js", "application/javascript")
            resp.headers["Service-Worker-Allowed"] = "/"
            resp.headers["Cache-Control"] = "no-cache"
            return resp

        @app.get("/manifest.webmanifest", include_in_schema=False)
        def manifest():
            return _static_file("manifest.webmanifest", "application/manifest+json")

        @app.get("/favicon.ico", include_in_schema=False)
        def favicon():
            return _static_file("favicon.ico", "image/x-icon")

    return app
