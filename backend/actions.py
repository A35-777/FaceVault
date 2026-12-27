"""Safe actions: organize/export photos, move non-matches to recoverable trash, restore & purge."""
from __future__ import annotations

import os
import re
import secrets
import shutil
import time
from pathlib import Path
from typing import Any

from .config import AppPaths
from .db import Database
from .matching import BLURRY_THRESHOLD, ConflictError, MatchService
from .storage import (
    RcloneAdapter, StorageError, cache_path_for, is_same_path, is_within, join_remote, norm_path,
    normalize_remote_path, split_remote,
)

UNSAFE_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def safe_filename(name: str) -> str:
    cleaned = UNSAFE_CHARS.sub("_", name).strip().rstrip(".")
    return cleaned[:180] or "photo"


def _new_batch_id() -> str:
    return time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2)


def _month_parts(taken_at: float | None, mtime: float | None = None) -> tuple[str, str]:
    ts = taken_at or mtime or time.time()
    lt = time.localtime(ts)
    year = f"{lt.tm_year:04d}"
    return year, f"{year}-{lt.tm_mon:02d}"


class ActionService:
    def __init__(self, paths: AppPaths, db: Database, matches: MatchService, rclone: RcloneAdapter):
        self.paths = paths
        self.db = db
        self.matches = matches
        self.rclone = rclone

    # ------------------------------------------------------------------ candidate selection
    def _active_rows(self, where: str = "", params: tuple = ()) -> list[Any]:
        sql = (
            "SELECT p.id, p.source_id, s.name AS source_name, s.provider AS source_provider, s.kind AS source_kind, "
            "s.path AS source_path, p.filename, p.rel_path, p.path, p.remote_path, p.ext, p.size, p.taken_at, "
            "p.width, p.height, p.face_count, p.status, p.mtime, p.indexed_at, p.blur_score, p.quality_score, p.phash "
            "FROM photos p JOIN sources s ON s.id = p.source_id "
            "WHERE p.missing = 0 AND p.status = 'indexed'" + (" AND " + where if where else "")
        )
        return self.db.query(sql, params)

    @staticmethod
    def _selected_person_ids(options: dict[str, Any]) -> list[str] | None:
        raw = options.get("person_ids")
        if raw is None and options.get("person_id"):
            raw = [options["person_id"]]
        if raw is None:
            return None
        if isinstance(raw, str):
            raw = [x.strip() for x in raw.split(",") if x.strip()]
        return [str(x) for x in raw if str(x).strip()]

    def _select(self, options: dict[str, Any], for_cleanup: bool) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        data = self.matches.matches()
        selected_ids = self._selected_person_ids(options)
        if not selected_ids:
            selected_ids = [data["owner_id"]]
        photo_ids = options.get("photo_ids")
        rows: list[Any]
        if photo_ids is not None:
            ids = [str(x) for x in photo_ids]
            if not ids:
                return [], data
            placeholders = ",".join("?" for _ in ids)
            rows = self._active_rows(f"p.id IN ({placeholders})", tuple(ids))
            selected = [dict(r) for r in rows]
            for d in selected:
                cls = self.matches.classification_for(
                    d["id"], int(d.get("face_count") or 0), data, person_ids=selected_ids,
                )
                cls.pop("view", None)
                d.update(cls)
            return selected, data

        if not any(pid in data["people"] for pid in selected_ids):
            raise ValueError("Scan at least one person first — cleanup needs to know whose photos to keep.")
        source_ids = options.get("source_ids") or []
        where = ""
        params: list[Any] = []
        if source_ids:
            where = "p.source_id IN (" + ",".join("?" for _ in source_ids) + ")"
            params = [int(x) for x in source_ids]
        rows = self._active_rows(where, tuple(params))
        include_blurry = bool(options.get("include_blurry", False))
        if for_cleanup:
            wanted = set()
            if options.get("include_without_me", True):
                wanted.add("without_me")
            if options.get("include_possible", False):
                wanted.add("possible")
            if options.get("include_no_face", False):
                wanted.add("no_face")
            if not wanted and not include_blurry:
                raise ValueError("Choose at least one group of photos to clean up.")
        else:
            wanted = {"with_me"}
            if options.get("include_possible", False):
                wanted.add("possible")
        selected = []
        for r in rows:
            d = dict(r)
            cls = self.matches.classification_for(
                d["id"], int(d.get("face_count") or 0), data, person_ids=selected_ids,
            )
            cls.pop("view", None)
            d.update(cls)
            is_blurry = d.get("blur_score") is not None and float(d["blur_score"]) < BLURRY_THRESHOLD
            if d["classification"] in wanted or (for_cleanup and include_blurry and is_blurry):
                selected.append(d)
        return selected, data

    # ------------------------------------------------------------------ cleanup preview/execute
    def preview_cleanup(self, options: dict[str, Any]) -> dict[str, Any]:
        selected, _ = self._select(options, for_cleanup=True)
        return self._cleanup_summary(selected)

    def _cleanup_summary(self, selected: list[dict[str, Any]], limit: int = 24) -> dict[str, Any]:
        by_class: dict[str, int] = {}
        total_size = 0
        blurry_count = 0
        for d in selected:
            by_class[d["classification"]] = by_class.get(d["classification"], 0) + 1
            total_size += int(d.get("size") or 0)
            if d.get("blur_score") is not None and float(d["blur_score"]) < BLURRY_THRESHOLD:
                blurry_count += 1
        sample = []
        for d in sorted(selected, key=lambda x: (-(x.get("taken_at") or 0)))[:limit]:
            sample.append({
                "id": d["id"], "filename": d["filename"], "size": int(d.get("size") or 0),
                "classification": d["classification"], "score": d.get("score"),
                "source_name": d.get("source_name"), "thumb_url": f"/api/photos/{d['id']}/thumb",
                "source_kind": d.get("source_kind"),
                "blur_score": d.get("blur_score"), "quality_score": d.get("quality_score"),
            })
        return {
            "total": len(selected), "total_size": total_size, "counts": by_class,
            "blurry_count": blurry_count, "items": sample,
            "cloud_count": sum(1 for d in selected if d.get("source_kind") == "rclone"),
        }

    def execute_cleanup(self, options: dict[str, Any], expected_count: int | None = None) -> dict[str, Any]:
        selected, _ = self._select(options, for_cleanup=True)
        if expected_count is not None and len(selected) != int(expected_count):
            raise ConflictError(
                f"Your library changed since the preview (now {len(selected)} photos instead of {expected_count}). "
                "Please review the updated list."
            )
        if not selected:
            return {"batch": None, "moved": 0, "failed": [], "requested": 0}
        batch_id = _new_batch_id()
        now = time.time()
        self.db.execute(
            "INSERT INTO batches(id, kind, created_at, item_count, total_size, status, note) VALUES (?,?,?,?,?,?,?)",
            (batch_id, "cleanup", now, 0, 0, "active", "Photos moved to Vault Trash"),
        )
        moved = 0
        moved_size = 0
        failed: list[dict[str, str]] = []
        batch_dir = self.paths.trash_dir / batch_id
        for photo in selected:
            pid = photo["id"]
            fname = safe_filename(photo["filename"])
            local_trash = batch_dir / pid / fname
            remote_original = None
            remote_trash = None
            original_path = str(photo["path"])
            try:
                if photo["source_kind"] == "rclone":
                    remote_original = photo["remote_path"]
                    if not remote_original:
                        raise RuntimeError("Missing cloud path")
                    remote_name, _ = split_remote(photo["source_path"])
                    remote_trash = f"{remote_name}:.facevault-trash/{batch_id}/{pid[:10]}_{fname}"
                    cache_file = Path(photo["path"])
                    local_moved = False
                    if cache_file.exists():
                        local_trash.parent.mkdir(parents=True, exist_ok=True)
                        shutil.move(str(cache_file), str(local_trash))
                        local_moved = True
                    try:
                        self.rclone.move_remote(remote_original, remote_trash)
                    except StorageError as exc:
                        if local_moved and local_trash.exists():
                            cache_file.parent.mkdir(parents=True, exist_ok=True)
                            try:
                                shutil.move(str(local_trash), str(cache_file))
                            except OSError:
                                pass
                        raise RuntimeError(f"Cloud move failed: {exc}") from exc
                else:
                    src = Path(photo["path"])
                    root = Path(photo["source_path"])
                    if is_same_path(src, root) or not is_within(root, src):
                        raise RuntimeError("Refusing to touch a file outside its photo source")
                    if not src.exists():
                        raise RuntimeError("File is no longer at its source location")
                    local_trash.parent.mkdir(parents=True, exist_ok=True)
                    shutil.move(str(src), str(local_trash))
                with self.db.transaction() as conn:
                    conn.execute("UPDATE photos SET missing = 1, indexed_at = ? WHERE id = ?", (time.time(), pid))
                    conn.execute(
                        "INSERT INTO batch_items(batch_id, photo_id, action, filename, original_path, trash_path, "
                        "remote_original, remote_trash) VALUES (?,?,?,?,?,?,?,?)",
                        (batch_id, pid, "trash", photo["filename"], original_path, str(local_trash),
                         remote_original, remote_trash),
                    )
                    conn.execute(
                        "UPDATE batches SET item_count = item_count + 1, total_size = total_size + ? WHERE id = ?",
                        (int(photo.get("size") or 0), batch_id),
                    )
                moved += 1
                moved_size += int(photo.get("size") or 0)
            except Exception as exc:
                failed.append({"filename": photo["filename"], "error": str(exc)[:240]})
        if moved == 0:
            self.db.execute("UPDATE batches SET status = 'empty' WHERE id = ?", (batch_id,))
        else:
            self.db.set_meta("clusters_stale", "1")
        self.matches.invalidate()
        batch = self.get_batch(batch_id)
        return {"batch": batch, "moved": moved, "moved_size": moved_size, "failed": failed, "requested": len(selected)}

    # ------------------------------------------------------------------ trash
    def get_batch(self, batch_id: str) -> dict[str, Any] | None:
        row = self.db.query_one("SELECT * FROM batches WHERE id = ?", (batch_id,))
        if not row:
            return None
        return self._batch_dict(dict(row))

    def _batch_dict(self, batch: dict[str, Any], include_items: bool = True) -> dict[str, Any]:
        items = self.db.query(
            "SELECT * FROM batch_items WHERE batch_id = ? AND restored = 0 ORDER BY id", (batch["id"],)
        ) if include_items else []
        remaining = self.db.scalar(
            "SELECT COUNT(*) FROM batch_items WHERE batch_id = ? AND restored = 0", (batch["id"],), 0
        )
        d = dict(batch)
        d["remaining"] = int(remaining or 0)
        d["items"] = [{
            "id": it["id"], "photo_id": it["photo_id"], "filename": it["filename"],
            "original_path": it["original_path"], "remote_original": it["remote_original"],
            "action": it["action"], "thumb_url": f"/api/photos/{it['photo_id']}/thumb" if it["photo_id"] else None,
        } for it in items]
        return d

    def list_batches(self) -> list[dict[str, Any]]:
        rows = self.db.query(
            "SELECT * FROM batches WHERE kind = 'cleanup' AND status IN ('active', 'partial') ORDER BY created_at DESC"
        )
        out = []
        for r in rows:
            d = self._batch_dict(dict(r))
            if d["remaining"] > 0:
                out.append(d)
        return out

    def restore_batch(self, batch_id: str) -> dict[str, Any]:
        batch = self.db.query_one("SELECT * FROM batches WHERE id = ? AND kind = 'cleanup'", (batch_id,))
        if not batch:
            raise KeyError("Cleanup batch not found")
        if batch["status"] not in ("active", "partial"):
            raise ValueError("This batch has already been fully restored or deleted.")
        items = self.db.query("SELECT * FROM batch_items WHERE batch_id = ? AND restored = 0 ORDER BY id", (batch_id,))
        restored = 0
        failed: list[dict[str, str]] = []
        for it in items:
            try:
                original = Path(it["original_path"])
                if it["remote_trash"]:
                    self.rclone.move_remote(it["remote_trash"], it["remote_original"])
                    local_trash = Path(it["trash_path"])
                    if local_trash.exists():
                        original.parent.mkdir(parents=True, exist_ok=True)
                        if original.exists():
                            alt = original.with_name(original.stem + " (restored)" + original.suffix)
                            shutil.move(str(local_trash), str(alt))
                        else:
                            shutil.move(str(local_trash), str(original))
                else:
                    local_trash = Path(it["trash_path"])
                    if not local_trash.exists():
                        raise RuntimeError("The trashed copy is missing")
                    if original.exists():
                        raise RuntimeError("A file already exists at the original location")
                    original.parent.mkdir(parents=True, exist_ok=True)
                    shutil.move(str(local_trash), str(original))
                with self.db.transaction() as conn:
                    conn.execute("UPDATE batch_items SET restored = 1 WHERE id = ?", (it["id"],))
                    if it["photo_id"]:
                        conn.execute("UPDATE photos SET missing = 0 WHERE id = ?", (it["photo_id"],))
                restored += 1
            except Exception as exc:
                failed.append({"filename": it["filename"], "error": str(exc)[:240]})
        remaining = int(self.db.scalar(
            "SELECT COUNT(*) FROM batch_items WHERE batch_id = ? AND restored = 0", (batch_id,), 0
        ) or 0)
        if remaining == 0:
            self.db.execute("UPDATE batches SET status = 'restored', restored_at = ? WHERE id = ?", (time.time(), batch_id))
        else:
            self.db.execute("UPDATE batches SET status = 'partial' WHERE id = ?", (batch_id,))
        if restored:
            self.db.set_meta("clusters_stale", "1")
        self.matches.invalidate()
        return {"batch": self.get_batch(batch_id), "restored": restored, "failed": failed, "remaining": remaining}

    def purge_batch(self, batch_id: str) -> dict[str, Any]:
        batch = self.db.query_one("SELECT * FROM batches WHERE id = ? AND kind = 'cleanup'", (batch_id,))
        if not batch:
            raise KeyError("Cleanup batch not found")
        items = self.db.query("SELECT * FROM batch_items WHERE batch_id = ? AND restored = 0 ORDER BY id", (batch_id,))
        purged = 0
        failed: list[dict[str, str]] = []
        for it in items:
            try:
                if it["remote_trash"]:
                    self.rclone.delete_remote_file(it["remote_trash"])
                trash_path = Path(it["trash_path"]) if it["trash_path"] else None
                if trash_path and trash_path.exists():
                    trash_path.unlink()
                pid = it["photo_id"]
                if pid:
                    self._purge_photo_record(pid)
                with self.db.transaction() as conn:
                    conn.execute("UPDATE batch_items SET restored = 2 WHERE id = ?", (it["id"],))
                purged += 1
            except Exception as exc:
                failed.append({"filename": it["filename"], "error": str(exc)[:240]})
        remaining = int(self.db.scalar(
            "SELECT COUNT(*) FROM batch_items WHERE batch_id = ? AND restored = 0", (batch_id,), 0
        ) or 0)
        if remaining == 0:
            self.db.execute("UPDATE batches SET status = 'purged', purged_at = ? WHERE id = ?", (time.time(), batch_id))
            shutil.rmtree(self.paths.trash_dir / batch_id, ignore_errors=True)
        else:
            self.db.execute("UPDATE batches SET status = 'partial' WHERE id = ?", (batch_id,))
        if purged:
            self.db.set_meta("clusters_stale", "1")
            self.matches.invalidate()
        return {"purged": purged, "failed": failed, "remaining": remaining, "batch": self.get_batch(batch_id)}

    def _purge_photo_record(self, pid: str) -> None:
        faces = self.db.query("SELECT id, thumb FROM faces WHERE photo_id = ?", (pid,))
        self.db.execute("DELETE FROM photos WHERE id = ?", (pid,))
        try:
            (self.paths.thumbs_dir / f"{pid}.jpg").unlink(missing_ok=True)
        except OSError:
            pass
        for f in faces:
            try:
                (self.paths.faces_dir / f"{f['id']}.jpg").unlink(missing_ok=True)
            except OSError:
                pass

    def empty_trash(self) -> dict[str, Any]:
        total_purged = 0
        failed: list[dict[str, str]] = []
        for batch in self.list_batches():
            res = self.purge_batch(batch["id"])
            total_purged += res["purged"]
            failed.extend(res["failed"])
        return {"purged": total_purged, "failed": failed}

    # ------------------------------------------------------------------ export / organize
    def _validate_destination(self, dest: str) -> Path:
        if not dest or not str(dest).strip():
            raise ValueError("Choose a destination folder.")
        target = Path(norm_path(dest))
        if target.exists() and not target.is_dir():
            raise ValueError("The destination path is a file, not a folder.")
        default_export = self.paths.export_dir
        if not is_same_path(target, default_export) and not is_within(default_export, target):
            for s in self.db.query("SELECT path FROM sources WHERE kind = 'local'"):
                if is_within(s["path"], target):
                    raise ValueError("Choose a destination outside your photo sources so exported copies are not indexed again.")
        return target

    def _validate_remote_destination(self, remote_dest: str | None) -> str | None:
        if not remote_dest or not str(remote_dest).strip():
            return None
        if not self.rclone.available:
            raise ValueError("rclone is not available for cloud upload.")
        remote = normalize_remote_path(remote_dest)
        remotes = {r["name"].lower() for r in self.rclone.list_remotes()}
        name, path = split_remote(remote)
        if name.lower() not in remotes:
            raise ValueError(f"Cloud remote '{name}:' was not found in rclone.")
        target_norm = f"{name.lower()}:{path}".rstrip("/")
        for s in self.db.query("SELECT path FROM sources WHERE kind = 'rclone'"):
            try:
                sname, spath = split_remote(s["path"])
            except StorageError:
                continue
            base_norm = f"{sname.lower()}:{spath}".rstrip("/")
            if target_norm == base_norm or target_norm.startswith(base_norm + "/"):
                raise ValueError("Choose a cloud destination outside your scanned cloud source folders.")
        return remote

    def preview_export(self, options: dict[str, Any]) -> dict[str, Any]:
        selected, _ = self._select(options, for_cleanup=False)
        dest = options.get("destination") or str(self.paths.export_dir)
        remote_dest = options.get("remote_destination") or None
        by_year: dict[str, int] = {}
        total_size = 0
        for d in selected:
            year, _ = _month_parts(d.get("taken_at"), d.get("mtime"))
            by_year[year] = by_year.get(year, 0) + 1
            total_size += int(d.get("size") or 0)
        sample = [{
            "id": d["id"], "filename": d["filename"], "thumb_url": f"/api/photos/{d['id']}/thumb",
            "classification": d["classification"], "score": d.get("score"),
            "year": _month_parts(d.get("taken_at"), d.get("mtime"))[0],
            "source_name": d.get("source_name"), "source_kind": d.get("source_kind"),
        } for d in sorted(selected, key=lambda x: -(x.get("taken_at") or 0))[:18]]
        return {
            "total": len(selected), "total_size": total_size, "by_year": by_year, "items": sample,
            "destination": dest, "remote_destination": remote_dest,
            "cloud_copy_only": sum(1 for d in selected if d.get("source_kind") == "rclone"),
            "destination_is_default": is_same_path(dest, self.paths.export_dir),
        }

    def execute_export(self, options: dict[str, Any]) -> dict[str, Any]:
        dest = self._validate_destination(str(options.get("destination") or self.paths.export_dir))
        remote_dest = self._validate_remote_destination(options.get("remote_destination"))
        selected, _ = self._select(options, for_cleanup=False)
        if not selected:
            return {"exported": 0, "failed": [], "remote_uploaded": 0, "remote_failed": [], "destination": str(dest), "moved": 0}
        move_mode = bool(options.get("mode") == "move")
        dest.mkdir(parents=True, exist_ok=True)
        batch_id = _new_batch_id()
        now = time.time()
        self.db.execute(
            "INSERT INTO batches(id, kind, created_at, item_count, total_size, status, note) VALUES (?,?,?,?,?,?,?)",
            (batch_id, "export", now, 0, 0, "active", "Organized export"),
        )
        used: set[str] = set()
        exported = 0
        moved = 0
        cloud_copy_only = 0
        failed: list[dict[str, str]] = []
        remote_uploaded = 0
        remote_failed: list[dict[str, str]] = []
        for photo in selected:
            pid = photo["id"]
            src = Path(photo["path"])
            try:
                if not src.exists():
                    if photo["source_kind"] == "rclone" and photo.get("remote_path"):
                        self.rclone.copy_to(photo["remote_path"], src)
                    else:
                        raise RuntimeError("Source file is no longer available")
                year, month = _month_parts(photo.get("taken_at"), photo.get("mtime"))
                folder = dest / year / month
                folder.mkdir(parents=True, exist_ok=True)
                stem, ext = os.path.splitext(safe_filename(photo["filename"]))
                candidate = folder / f"{stem}{ext}"
                counter = 2
                while True:
                    key = os.path.normcase(str(candidate))
                    if key not in used and not candidate.exists():
                        break
                    candidate = folder / f"{stem} ({counter}){ext}"
                    counter += 1
                used.add(os.path.normcase(str(candidate)))
                tmp = candidate.with_name(candidate.name + ".fvpart")
                shutil.copy2(src, tmp)
                os.replace(tmp, candidate)
                did_move = False
                if move_mode and photo["source_kind"] == "local":
                    root = Path(photo["source_path"])
                    if is_within(root, src) and not is_same_path(root, src):
                        try:
                            src.unlink()
                            did_move = True
                            moved += 1
                        except OSError:
                            did_move = False
                elif move_mode:
                    cloud_copy_only += 1
                uploaded_remote = None
                if remote_dest:
                    uploaded_remote = join_remote(remote_dest, f"{year}/{month}/{candidate.name}")
                    try:
                        self.rclone.upload_file(candidate, uploaded_remote)
                        remote_uploaded += 1
                    except StorageError as exc:
                        remote_failed.append({"filename": photo["filename"], "error": str(exc)[:240]})
                        uploaded_remote = None
                with self.db.transaction() as conn:
                    if did_move:
                        conn.execute("UPDATE photos SET missing = 1, indexed_at = ? WHERE id = ?", (time.time(), pid))
                    conn.execute(
                        "INSERT INTO batch_items(batch_id, photo_id, action, filename, original_path, trash_path, remote_trash) "
                        "VALUES (?,?,?,?,?,?,?)",
                        (batch_id, pid, "export", photo["filename"], str(src), str(candidate), uploaded_remote),
                    )
                    conn.execute(
                        "UPDATE batches SET item_count = item_count + 1, total_size = total_size + ? WHERE id = ?",
                        (int(photo.get("size") or 0), batch_id),
                    )
                exported += 1
            except Exception as exc:
                failed.append({"filename": photo["filename"], "error": str(exc)[:240]})
        self.db.execute("UPDATE batches SET status = ? WHERE id = ?", ("done" if exported else "empty", batch_id))
        if moved:
            self.db.set_meta("clusters_stale", "1")
            self.matches.invalidate()
        return {
            "exported": exported, "moved": moved, "cloud_copy_only": cloud_copy_only, "failed": failed,
            "remote_uploaded": remote_uploaded, "remote_failed": remote_failed,
            "destination": str(dest), "remote_destination": remote_dest, "batch_id": batch_id,
        }

    # ------------------------------------------------------------------ source management
    def add_local_source(self, path: str, name: str | None = None, provider: str = "local") -> dict[str, Any]:
        if not path or not str(path).strip():
            raise ValueError("Enter a folder path.")
        resolved = norm_path(path)
        p = Path(resolved)
        if not p.exists():
            raise ValueError("That folder does not exist on this computer.")
        if not p.is_dir():
            raise ValueError("That path is a file. Choose a folder.")
        if is_same_path(resolved, self.paths.data_dir) or is_within(resolved, self.paths.data_dir):
            raise ValueError("That folder is FaceVault's private data folder.")
        if is_same_path(resolved, self.paths.export_dir):
            raise ValueError("That's the FaceVault export folder. Choose your original photos instead.")
        existing = self.db.query_one("SELECT * FROM sources WHERE kind = 'local' AND path = ?", (resolved,))
        if existing:
            raise ConflictError("That folder is already a photo source.")
        # Avoid adding a subfolder of an existing source (duplicate photos).
        for s in self.db.query("SELECT * FROM sources WHERE kind = 'local'"):
            if is_within(s["path"], resolved):
                raise ConflictError(f"This folder is already inside the source '{s['name']}'.")
        label = (name or "").strip()[:60] or (p.name or resolved)
        now = time.time()
        cur = self.db.execute(
            "INSERT INTO sources(name, kind, provider, path, created_at, status) VALUES (?,?,?,?,?,?)",
            (label, "local", provider if provider else "local", resolved, now, "ready"),
        )
        return self.source_dict(self.db.query_one("SELECT * FROM sources WHERE id = ?", (cur.lastrowid,)))

    def add_rclone_source(self, remote_path: str, name: str | None = None) -> dict[str, Any]:
        if not self.rclone.available:
            raise ValueError("rclone is not available. Install rclone or use a synced folder.")
        remote = normalize_remote_path(remote_path)
        remotes = {r["name"].lower(): r["name"] for r in self.rclone.list_remotes()}
        remote_name, sub = split_remote(remote)
        if remote_name.lower() not in remotes:
            raise ValueError(f"Cloud remote '{remote_name}:' was not found. Set it up with rclone first.")
        canonical = f"{remotes[remote_name.lower()]}:{sub}"
        existing = self.db.query_one("SELECT * FROM sources WHERE kind = 'rclone' AND lower(path) = lower(?)", (canonical,))
        if existing:
            raise ConflictError("That cloud folder is already a photo source.")
        for s in self.db.query("SELECT * FROM sources WHERE kind = 'rclone'"):
            try:
                sname, spath = split_remote(s["path"])
            except StorageError:
                continue
            if sname.lower() == remote_name.lower() and (spath == sub or spath == "" or sub.startswith(spath.rstrip("/") + "/")):
                if sub != spath:
                    raise ConflictError(f"This cloud folder is already inside the source '{s['name']}'.")
        label = (name or "").strip()[:60] or (f"{remotes[remote_name.lower()]} / {sub}" if sub else f"{remotes[remote_name.lower()]} / All files")
        now = time.time()
        cur = self.db.execute(
            "INSERT INTO sources(name, kind, provider, path, cache_path, created_at, status) VALUES (?,?,?,?,?,?,?)",
            (label, "rclone", "rclone", canonical, str(self.paths.cache_dir), now, "ready"),
        )
        source = dict(self.db.query_one("SELECT * FROM sources WHERE id = ?", (cur.lastrowid,)))
        try:
            (self.paths.cache_dir / str(source["id"])).mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
        return self.source_dict(source)

    def source_dict(self, row: Any) -> dict[str, Any]:
        d = dict(row)
        d["photo_count"] = int(self.db.scalar(
            "SELECT COUNT(*) FROM photos WHERE source_id = ? AND missing = 0 AND status = 'indexed'", (d["id"],), 0
        ) or 0)
        d["error_count"] = int(self.db.scalar(
            "SELECT COUNT(*) FROM photos WHERE source_id = ? AND missing = 0 AND status = 'error'", (d["id"],), 0
        ) or 0)
        d["missing_count"] = int(self.db.scalar(
            "SELECT COUNT(*) FROM photos WHERE source_id = ? AND missing = 1", (d["id"],), 0
        ) or 0)
        return d

    def list_sources(self) -> list[dict[str, Any]]:
        return [self.source_dict(r) for r in self.db.query("SELECT * FROM sources ORDER BY id")]

    def remove_source(self, source_id: int, indexing_running: bool = False) -> dict[str, Any]:
        row = self.db.query_one("SELECT * FROM sources WHERE id = ?", (source_id,))
        if not row:
            raise KeyError("Source not found")
        if indexing_running:
            raise ConflictError("Stop the running scan before removing a source.")
        photos = self.db.query("SELECT id FROM photos WHERE source_id = ?", (source_id,))
        faces = self.db.query(
            "SELECT f.id FROM faces f JOIN photos p ON p.id = f.photo_id WHERE p.source_id = ?", (source_id,)
        )
        self.db.execute("DELETE FROM sources WHERE id = ?", (source_id,))
        for p in photos:
            try:
                (self.paths.thumbs_dir / f"{p['id']}.jpg").unlink(missing_ok=True)
            except OSError:
                pass
        for f in faces:
            try:
                (self.paths.faces_dir / f"{f['id']}.jpg").unlink(missing_ok=True)
            except OSError:
                pass
        if row["kind"] == "rclone":
            shutil.rmtree(self.paths.cache_dir / str(source_id), ignore_errors=True)
        self.db.set_meta("clusters_stale", "1")
        self.matches.invalidate()
        return {"removed": source_id, "name": row["name"], "note": "Only the index was removed. Your original files were not touched."}
