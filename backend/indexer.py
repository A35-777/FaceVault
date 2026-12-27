"""Background, resumable photo indexing with on-device face embeddings."""
from __future__ import annotations

import hashlib
import os
import threading
import time
import traceback
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image

from .config import AppPaths
from .db import Database
from .engine import EMBEDDING_VERSION, EngineProvider, FaceEngine, embedding_to_bytes, load_pil
from .storage import (
    RcloneAdapter, StorageError, cache_path_for, iter_local_images, join_remote,
)


def photo_id_for(source_id: int, rel_path: str) -> str:
    return hashlib.sha1(f"{source_id}:{rel_path}".encode("utf-8", "replace")).hexdigest()[:24]


def face_id_for(photo_id: str, index: int) -> str:
    return hashlib.sha1(f"{photo_id}:{index}".encode("utf-8")).hexdigest()[:24]


def dhash_image(im: Image.Image, hash_size: int = 8) -> str:
    """64-bit difference hash for near-duplicate photo grouping."""
    try:
        gray = im.convert("L").resize((hash_size + 1, hash_size), Image.Resampling.LANCZOS)
        pixels = list(gray.get_flattened_data()) if hasattr(gray, "get_flattened_data") else list(gray.getdata())
        bits = 0
        for row in range(hash_size):
            base = row * (hash_size + 1)
            for col in range(hash_size):
                bits = (bits << 1) | (1 if pixels[base + col] > pixels[base + col + 1] else 0)
        return f"{bits:016x}"
    except Exception:
        return ""


def photo_sharpness(im: Image.Image) -> float:
    """Laplacian variance on a bounded grayscale copy (higher = sharper)."""
    try:
        gray = im.convert("L")
        gray.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
        arr = np.asarray(gray, dtype=np.uint8)
        return float(cv2.Laplacian(arr, cv2.CV_64F).var())
    except Exception:
        return 0.0


def photo_quality_score(width: int, height: int, blur: float, faces: list[Any]) -> float:
    megapixels = max(0.0, float(width * height) / 1_000_000.0)
    res_score = min(1.0, megapixels / 8.0)
    sharp_score = min(1.0, max(0.0, blur) / 260.0)
    face_score = max([float(f.quality) / 100.0 for f in faces], default=0.0)
    return round(100.0 * (0.35 * res_score + 0.35 * sharp_score + 0.30 * face_score), 1)


class IndexManager:
    def __init__(self, paths: AppPaths, db: Database, provider: EngineProvider, rclone: RcloneAdapter):
        self.paths = paths
        self.db = db
        self.provider = provider
        self.rclone = rclone
        self._lock = threading.RLock()
        self._thread: threading.Thread | None = None
        self._cancel = threading.Event()
        self._status: dict[str, Any] = self._idle_status()
        # A previous run may have been interrupted mid-index.
        try:
            self.db.execute("UPDATE sources SET status = 'ready' WHERE status = 'scanning'")
        except Exception:
            pass

    @staticmethod
    def _idle_status() -> dict[str, Any]:
        return {
            "running": False, "phase": "idle", "total": 0, "processed": 0, "added": 0, "updated": 0,
            "skipped": 0, "errors": 0, "missing": 0, "current": "", "current_source": "",
            "sources_total": 0, "sources_done": 0, "started_at": None, "finished_at": None,
            "cancel_requested": False, "message": "Ready to scan", "error_samples": [],
        }

    def status(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._status, error_samples=list(self._status.get("error_samples", [])))

    def _update(self, **kwargs: Any) -> None:
        with self._lock:
            self._status.update(kwargs)

    def start(self, source_ids: list[int] | None = None, force: bool = False) -> dict[str, Any]:
        with self._lock:
            if self._status.get("running"):
                raise RuntimeError("A scan is already running.")
            if source_ids:
                placeholders = ",".join("?" for _ in source_ids)
                rows = self.db.query(f"SELECT * FROM sources WHERE id IN ({placeholders}) ORDER BY id", tuple(source_ids))
            else:
                rows = self.db.query("SELECT * FROM sources ORDER BY id")
            if not rows:
                raise ValueError("Add a photo source before scanning.")
            sources = [dict(r) for r in rows]
            self._cancel.clear()
            self._status = self._idle_status()
            self._status.update({
                "running": True, "phase": "starting", "sources_total": len(sources),
                "started_at": time.time(), "message": "Preparing scan…",
            })
            self._thread = threading.Thread(target=self._run, args=(sources, force), name="facevault-indexer", daemon=True)
            self._thread.start()
            return self.status()

    def cancel(self) -> dict[str, Any]:
        with self._lock:
            if self._status.get("running"):
                self._cancel.set()
                self._status.update({"cancel_requested": True, "message": "Stopping after this photo…"})
            return self.status()

    def wait(self, timeout: float | None = None) -> None:
        t = self._thread
        if t is not None:
            t.join(timeout)

    # ------------------------------------------------------------------ worker
    def _run(self, sources: list[dict[str, Any]], force: bool) -> None:
        totals = {"added": 0, "updated": 0, "skipped": 0, "errors": 0, "missing": 0}
        faces_changed = False
        try:
            engine = self.provider.get()
            total = 0
            done_sources = 0
            for source in sources:
                if self._cancel.is_set():
                    break
                self._update(phase="listing", current_source=source["name"], current="",
                             sources_done=done_sources, message=f"Looking through {source['name']}…")
                entries, mark_missing, skip_reason = self._list_source(source)
                if entries is None:
                    done_sources += 1
                    self._update(sources_done=done_sources)
                    continue
                total += len(entries)
                self._update(phase="indexing", total=total,
                             message=f"Reading faces in {source['name']}…")
                self._index_source(engine, source, entries, mark_missing, force, totals)
                done_sources += 1
                self._update(sources_done=done_sources)
                if totals["added"] + totals["updated"] + totals["errors"] or mark_missing:
                    faces_changed = True

            if faces_changed and not self._cancel.is_set():
                self.db.set_meta("clusters_stale", "1")
            elif faces_changed:
                self.db.set_meta("clusters_stale", "1")

            cancelled = self._cancel.is_set()
            self.db.execute("UPDATE sources SET status = 'ready' WHERE status = 'scanning'")
            self._update(
                running=False, phase="cancelled" if cancelled else "done",
                finished_at=time.time(), cancel_requested=False, current="",
                message="Scan stopped. Your progress is saved." if cancelled else "Scan complete.",
                **totals,
            )
        except Exception as exc:  # keep the app alive even on unexpected errors
            traceback.print_exc()
            try:
                self.db.execute("UPDATE sources SET status = 'ready' WHERE status = 'scanning'")
            except Exception:
                pass
            self._update(
                running=False, phase="error", finished_at=time.time(),
                message=f"Scan failed: {exc}", error_samples=[str(exc)[:300]],
                **totals,
            )
        finally:
            try:
                self.db.close_thread_connection()
            except Exception:
                pass

    def _list_source(self, source: dict[str, Any]) -> tuple[list[dict[str, Any]] | None, bool, str]:
        if source["kind"] == "rclone":
            if not self.rclone.available:
                self._source_failed(source["id"], "rclone is not installed")
                return None, False, "rclone missing"
            try:
                remote_files = self.rclone.list_files(source["path"])
            except StorageError as exc:
                self._source_failed(source["id"], str(exc))
                return None, False, str(exc)
            entries: list[dict[str, Any]] = []
            for f in remote_files:
                rel = f["rel_path"]
                try:
                    local_path = cache_path_for(self.paths, source["id"], rel)
                except StorageError:
                    continue
                entries.append({
                    "rel_path": rel, "local_path": local_path, "filename": f["filename"], "ext": f["ext"],
                    "size": f["size"], "mtime": f["mtime"],
                    "remote_path": join_remote(source["path"], rel),
                })
            self.db.execute("UPDATE sources SET status = 'scanning', error = NULL WHERE id = ?", (source["id"],))
            return entries, True, ""

        root = Path(source["path"])
        if not root.is_dir():
            self._source_failed(source["id"], "Folder is not available. Reconnect the drive and rescan.")
            return None, False, "offline"
        skip = [self.paths.data_dir, self.paths.cache_dir, self.paths.trash_dir, self.paths.export_dir]
        entries = []
        try:
            for rel, full, size, mtime in iter_local_images(root, skip_roots=skip, max_files=None):
                entries.append({
                    "rel_path": rel, "local_path": full, "filename": full.name,
                    "ext": full.suffix.lower(), "size": size, "mtime": mtime, "remote_path": None,
                })
        except OSError as exc:
            self._source_failed(source["id"], f"Could not read folder: {exc}")
            return None, False, str(exc)
        self.db.execute("UPDATE sources SET status = 'scanning', error = NULL WHERE id = ?", (source["id"],))
        return entries, True, ""

    def _source_failed(self, source_id: int, message: str) -> None:
        try:
            self.db.execute(
                "UPDATE sources SET status = 'error', error = ?, last_scan = ? WHERE id = ?",
                (message[:400], time.time(), source_id),
            )
        except Exception:
            pass

    def _is_unchanged(self, existing: dict[str, Any] | None, entry: dict[str, Any], source: dict[str, Any], force: bool) -> bool:
        if force or not existing:
            return False
        if existing["missing"] or existing["status"] not in ("indexed", "error"):
            return False
        if existing["indexed_mtime"] is None:
            return False
        if float(existing["indexed_mtime"]) != float(entry["mtime"]) or int(existing["indexed_size"] or -1) != int(entry["size"]):
            return False
        # Older indexes have no perceptual hash / sharpness data.  Re-index once
        # so duplicate detection and blurry-photo cleanup work on the whole library.
        if not existing.get("phash"):
            return False
        # Older indexes used single-view embeddings.  Re-index them once so the
        # whole library benefits from flip-enhanced, multi-view accuracy.
        if int(existing.get("face_count") or 0) > 0:
            pid = photo_id_for(source["id"], entry["rel_path"])
            ver = self.db.scalar("SELECT embedding_version FROM faces WHERE photo_id = ? LIMIT 1", (pid,), 1)
            if int(ver or 1) != EMBEDDING_VERSION:
                return False
        if source["kind"] == "rclone" and existing["status"] == "indexed" and not entry["local_path"].exists():
            return False
        return existing["status"] in ("indexed", "error")

    def _index_source(self, engine: FaceEngine, source: dict[str, Any], entries: list[dict[str, Any]],
                      mark_missing: bool, force: bool, totals: dict[str, int]) -> None:
        existing_rows = self.db.query("SELECT * FROM photos WHERE source_id = ?", (source["id"],))
        existing = {r["rel_path"]: dict(r) for r in existing_rows}
        seen: set[str] = set()
        total_here = len(entries)
        for idx, entry in enumerate(entries):
            if self._cancel.is_set():
                return
            rel = entry["rel_path"]
            seen.add(rel)
            old = existing.get(rel)
            self._update(current=entry["filename"])
            if self._is_unchanged(old, entry, source, force):
                totals["skipped"] += 1
                self._advance(processed_delta=1, **totals)
                continue
            pid = photo_id_for(source["id"], rel)
            try:
                self._index_one(engine, source, entry, pid, old)
                if old is None:
                    totals["added"] += 1
                else:
                    totals["updated"] += 1
            except _DownloadError as exc:
                self._record_error(pid, source, entry, str(exc))
                totals["errors"] += 1
                self._add_error_sample(entry["filename"], str(exc))
            except _DecodeError as exc:
                self._record_error(pid, source, entry, str(exc))
                totals["errors"] += 1
                self._add_error_sample(entry["filename"], str(exc))
            except Exception as exc:
                self._record_error(pid, source, entry, str(exc))
                totals["errors"] += 1
                self._add_error_sample(entry["filename"], str(exc))
            self._advance(processed_delta=1, **totals)

        # Files that vanished from a healthy source are hidden from results, never deleted.
        if mark_missing:
            missing_rels = [r for r in existing.keys() if r not in seen and not existing[r]["missing"]]
            if missing_rels:
                now = time.time()
                with self.db.transaction() as conn:
                    conn.executemany(
                        "UPDATE photos SET missing = 1, indexed_at = ? WHERE source_id = ? AND rel_path = ?",
                        [(now, source["id"], r) for r in missing_rels],
                    )
                totals["missing"] += len(missing_rels)
                self._update(missing=totals["missing"])

        self.db.execute(
            "UPDATE sources SET status = 'ready', error = NULL, last_scan = ? WHERE id = ?",
            (time.time(), source["id"]),
        )

    def _advance(self, processed_delta: int = 0, **totals: Any) -> None:
        self._update(
            processed=self._status["processed"] + processed_delta,
            added=totals.get("added", self._status["added"]),
            updated=totals.get("updated", self._status["updated"]),
            skipped=totals.get("skipped", self._status["skipped"]),
            errors=totals.get("errors", self._status["errors"]),
            missing=totals.get("missing", self._status["missing"]),
        )

    def _add_error_sample(self, name: str, message: str) -> None:
        with self._lock:
            samples = list(self._status.get("error_samples", []))
            if len(samples) < 8:
                samples.append(f"{name}: {message[:140]}")
                self._status["error_samples"] = samples

    def _index_one(self, engine: FaceEngine, source: dict[str, Any], entry: dict[str, Any],
                   pid: str, old: dict[str, Any] | None) -> None:
        local_path: Path = entry["local_path"]
        remote_path = entry.get("remote_path")
        needs_download = source["kind"] == "rclone"
        if needs_download:
            need = True
            if local_path.exists() and old is not None and old.get("indexed_mtime") is not None and not old["missing"]:
                try:
                    if local_path.stat().st_size == int(entry["size"]) and float(old["indexed_mtime"]) == float(entry["mtime"]):
                        need = False
                except OSError:
                    need = True
            if need:
                try:
                    self.rclone.copy_to(remote_path, local_path)
                except StorageError as exc:
                    raise _DownloadError(str(exc)) from exc
        if not local_path.exists():
            raise _DownloadError("File is no longer available.")

        try:
            im, exif_taken = load_pil(local_path)
        except Exception as exc:
            raise _DecodeError(_friendly_decode_error(local_path, exc)) from exc

        width, height = im.size
        taken_at = exif_taken if exif_taken else float(entry["mtime"] or time.time())
        phash = dhash_image(im)
        blur_score = photo_sharpness(im)
        # Thumbnail (atomically replaced)
        thumb_path = self.paths.thumbs_dir / f"{pid}.jpg"
        try:
            thumb = im.copy()
            thumb.thumbnail((640, 640), Image.Resampling.LANCZOS)
            tmp_thumb = thumb_path.with_suffix(".tmp.jpg")
            thumb.save(tmp_thumb, "JPEG", quality=82, optimize=True, progressive=True)
            os.replace(tmp_thumb, thumb_path)
        except Exception:
            pass

        faces = engine.detect_pil(im)
        old_face_rows = self.db.query("SELECT id FROM faces WHERE photo_id = ?", (pid,))
        old_face_ids = {r["id"] for r in old_face_rows}
        new_face_ids: set[str] = set()
        face_rows = []
        for i, face in enumerate(faces):
            fid = face_id_for(pid, i)
            new_face_ids.add(fid)
            thumb_rel = f"faces/{fid}.jpg"
            face_thumb = self.paths.data_dir / thumb_rel
            try:
                ok, buf = cv2.imencode(".jpg", face.aligned, [int(cv2.IMWRITE_JPEG_QUALITY), 90])
                if ok:
                    tmp = face_thumb.with_suffix(".tmp")
                    tmp.write_bytes(buf.tobytes())
                    os.replace(tmp, face_thumb)
            except Exception:
                thumb_rel = None
            face_rows.append((
                fid, pid, i, face.x, face.y, face.w, face.h, face.det_score, face.quality,
                face.blur, embedding_to_bytes(face.embedding), thumb_rel, EMBEDDING_VERSION,
            ))

        quality_score = photo_quality_score(width, height, blur_score, faces)
        now = time.time()
        with self.db.transaction() as conn:
            # Upsert the photo first so faces can reference it on first index.
            conn.execute(
                """INSERT INTO photos(id, source_id, rel_path, path, remote_path, filename, ext, size, mtime,
                                       taken_at, indexed_at, width, height, face_count, status, error, missing,
                                       indexed_mtime, indexed_size, phash, blur_score, quality_score)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(id) DO UPDATE SET
                     path=excluded.path, remote_path=excluded.remote_path, filename=excluded.filename,
                     ext=excluded.ext, size=excluded.size, mtime=excluded.mtime, taken_at=excluded.taken_at,
                     indexed_at=excluded.indexed_at, width=excluded.width, height=excluded.height,
                     face_count=excluded.face_count, status=excluded.status, error=NULL, missing=0,
                     indexed_mtime=excluded.indexed_mtime, indexed_size=excluded.indexed_size,
                     phash=excluded.phash, blur_score=excluded.blur_score, quality_score=excluded.quality_score""",
                (pid, source["id"], entry["rel_path"], str(local_path), remote_path, entry["filename"],
                 entry["ext"], int(entry["size"]), float(entry["mtime"] or 0), float(taken_at), now, width, height,
                 len(face_rows), "indexed", None, 0, float(entry["mtime"] or 0), int(entry["size"]),
                 phash, blur_score, quality_score),
            )
            conn.execute("DELETE FROM faces WHERE photo_id = ?", (pid,))
            conn.executemany(
                "INSERT INTO faces(id, photo_id, face_index, x, y, w, h, det_score, quality, blur, embedding, thumb, embedding_version) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                face_rows,
            )
        # remove thumbnails of faces that disappeared
        for fid in old_face_ids - new_face_ids:
            try:
                (self.paths.faces_dir / f"{fid}.jpg").unlink(missing_ok=True)
            except OSError:
                pass

    def _record_error(self, pid: str, source: dict[str, Any], entry: dict[str, Any], message: str) -> None:
        now = time.time()
        is_download = message.startswith("Cloud download failed")
        # Permanent decode errors are not retried; transient download errors are retried next scan.
        indexed_mtime = None if is_download else float(entry["mtime"] or 0)
        indexed_size = None if is_download else int(entry["size"])
        try:
            with self.db.transaction() as conn:
                conn.execute("DELETE FROM faces WHERE photo_id = ?", (pid,))
                conn.execute(
                    """INSERT INTO photos(id, source_id, rel_path, path, remote_path, filename, ext, size, mtime,
                                           taken_at, indexed_at, width, height, face_count, status, error, missing,
                                           indexed_mtime, indexed_size)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                       ON CONFLICT(id) DO UPDATE SET
                         path=excluded.path, remote_path=excluded.remote_path, filename=excluded.filename,
                         ext=excluded.ext, size=excluded.size, mtime=excluded.mtime, taken_at=excluded.taken_at,
                         indexed_at=excluded.indexed_at, face_count=0, status='error', error=excluded.error,
                         missing=0, indexed_mtime=excluded.indexed_mtime, indexed_size=excluded.indexed_size""",
                    (pid, source["id"], entry["rel_path"], str(entry["local_path"]), entry.get("remote_path"),
                     entry["filename"], entry["ext"], int(entry["size"]), float(entry["mtime"] or 0),
                     float(entry["mtime"] or now), now, None, None, 0, "error", message[:300], 0,
                     indexed_mtime, indexed_size),
                )
        except Exception:
            pass


class _DownloadError(Exception):
    pass


class _DecodeError(Exception):
    pass


def _friendly_decode_error(path: Path, exc: Exception) -> str:
    ext = path.suffix.lower()
    name = type(exc).__name__
    if ext in (".heic", ".heif") and "heif" in str(exc).lower():
        return "HEIC decoder unavailable"
    if "UnidentifiedImageError" in name or isinstance(exc, Image.UnidentifiedImageError):
        return "Unsupported or damaged image"
    if isinstance(exc, Image.DecompressionBombError):
        return "Image is too large to process safely"
    if isinstance(exc, PermissionError):
        return "Permission denied"
    return f"Could not read image ({name})"
