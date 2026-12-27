"""Multi-person enrollment, face matching and photo queries.

Every enrolled person has their own sample bank.  A face is scored against all
people at once using a quality-weighted centroid plus the best individual
samples (multi-prototype matching).  A small margin rule keeps lookalikes from
being marked as a confident match.  Photos can therefore contain several
enrolled people, and every view (My Photos, Library, Clean Up, Export) can be
scoped to one person or to a group of people.
"""
from __future__ import annotations

import json
import math
import shutil
import threading
from collections import defaultdict
import time
import uuid
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image

from .config import AppPaths
from .db import Database
from .engine import (
    EMBEDDING_VERSION, EngineProvider, FaceError, analyze_enrollment, bytes_to_embedding,
    embedding_to_bytes, load_pil,
)

DEFAULT_THRESHOLD = 0.42
DEFAULT_SOFT_THRESHOLD = 0.34
PRESETS = {
    "strict": {"threshold": 0.48, "soft_threshold": 0.40},
    "balanced": {"threshold": 0.42, "soft_threshold": 0.34},
    "lenient": {"threshold": 0.36, "soft_threshold": 0.28},
}
# If the best and second-best people are closer than this, the face is marked
# "possible" instead of a confident match.  This is the main guard against
# lookalike false positives when several people are enrolled.
MARGIN = 0.06
BLURRY_THRESHOLD = 55.0
PERSON_COLORS = [
    "#534CF5", "#0E9F7A", "#E2533F", "#C77A08", "#0E86C9", "#8B5CF6",
    "#D93A45", "#2563EB", "#B45309", "#0F766E", "#7C3AED", "#BE185D",
]


class ConflictError(Exception):
    pass


def _normalize(vec: np.ndarray) -> np.ndarray:
    arr = np.asarray(vec, dtype=np.float32).reshape(-1)
    norm = float(np.linalg.norm(arr))
    return arr / norm if norm > 1e-8 else arr


class MatchService:
    def __init__(self, paths: AppPaths, db: Database, provider: EngineProvider):
        self.paths = paths
        self.db = db
        self.provider = provider
        self._cache_lock = threading.Lock()
        self._cache: dict[str, Any] | None = None

    # ------------------------------------------------------------------ people / profile rows
    def invalidate(self) -> None:
        with self._cache_lock:
            self._cache = None

    def profile_row(self) -> dict[str, Any]:
        row = self.db.query_one("SELECT * FROM profile WHERE id = 1")
        if row is None:
            now = time.time()
            self.db.execute(
                "INSERT OR IGNORE INTO profile (id, name, created_at, updated_at) VALUES (1, 'Me', ?, ?)",
                (now, now),
            )
            row = self.db.query_one("SELECT * FROM profile WHERE id = 1")
        return dict(row)

    def owner_row(self) -> dict[str, Any]:
        row = self.db.query_one("SELECT * FROM people WHERE is_owner = 1 ORDER BY created_at LIMIT 1")
        if row is None:
            profile = self.profile_row()
            now = time.time()
            self.db.execute(
                "INSERT OR IGNORE INTO people(id, name, is_owner, color, created_at, updated_at, version) "
                "VALUES ('p_owner', ?, 1, ?, ?, ?, 1)",
                (profile["name"] or "Me", PERSON_COLORS[0], now, now),
            )
            row = self.db.query_one("SELECT * FROM people WHERE id = 'p_owner'")
        return dict(row)

    def person_row(self, person_id: str) -> dict[str, Any]:
        row = self.db.query_one("SELECT * FROM people WHERE id = ?", (person_id,))
        if not row:
            raise KeyError("Person not found")
        return dict(row)

    def _effective_thresholds(self, row: dict[str, Any]) -> tuple[float, float]:
        profile = self.profile_row()
        thr = float(row["threshold"]) if row.get("threshold") is not None else float(profile["threshold"])
        soft = float(row["soft_threshold"]) if row.get("soft_threshold") is not None else float(profile["soft_threshold"])
        soft = min(soft, thr - 0.03)
        return thr, max(0.10, soft)

    def _samples_for(self, person_id: str) -> list[dict[str, Any]]:
        rows = self.db.query(
            "SELECT id, person_id, quality, det_score, metrics, created_at, thumb_path, image_path "
            "FROM person_samples WHERE person_id = ? ORDER BY created_at ASC",
            (person_id,),
        )
        out = []
        for r in rows:
            d = dict(r)
            try:
                d["metrics"] = json.loads(d["metrics"]) if d["metrics"] else {}
            except Exception:
                d["metrics"] = {}
            d["thumb_url"] = f"/api/people/{person_id}/samples/{d['id']}/thumb"
            d["image_url"] = f"/api/people/{person_id}/samples/{d['id']}/image"
            d.pop("thumb_path", None)
            d.pop("image_path", None)
            out.append(d)
        return out

    def _person_public(self, row: dict[str, Any], samples: list[dict[str, Any]] | None = None,
                       summary: dict[str, Any] | None = None, include_samples: bool = True) -> dict[str, Any]:
        samples = samples if samples is not None else self._samples_for(row["id"])
        thr, soft = self._effective_thresholds(row)
        summary = summary or {"total": 0, "with_me": 0, "possible": 0, "without_me": 0, "no_face": 0}
        d: dict[str, Any] = {
            "id": row["id"], "name": row["name"], "is_owner": bool(row["is_owner"]),
            "color": row["color"], "threshold": round(thr, 3), "soft_threshold": round(soft, 3),
            "version": int(row["version"]), "enrolled": bool(samples), "sample_count": len(samples),
            "photo_count": int(summary.get("with_me") or 0),
            "possible_count": int(summary.get("possible") or 0),
            "summary": summary,
            "cover_url": samples[0]["thumb_url"] if samples else None,
        }
        if include_samples:
            d["samples"] = samples
        return d

    def person_info(self, person_id: str, include_samples: bool = True) -> dict[str, Any]:
        row = self.person_row(person_id)
        samples = self._samples_for(person_id)
        summary = self.summary_for_person(person_id) if samples else {
            "total": self._active_photo_count(), "with_me": 0, "possible": 0, "without_me": 0,
            "no_face": 0, "enrolled": False,
        }
        return self._person_public(row, samples, summary, include_samples=include_samples)

    def people_list(self, include_samples: bool = True) -> list[dict[str, Any]]:
        data = self._compute()
        rows = self.db.query("SELECT * FROM people ORDER BY is_owner DESC, created_at ASC")
        out = []
        for r in rows:
            row = dict(r)
            samples = self._samples_for(row["id"])
            summary = data["summaries"].get(row["id"]) if samples else {
                "total": self._active_photo_count(), "with_me": 0, "possible": 0, "without_me": 0, "no_face": 0,
            }
            d = self._person_public(row, samples, summary, include_samples=include_samples)
            d["feedback"] = self.feedback_counts(row["id"])
            out.append(d)
        return out

    def profile_info(self) -> dict[str, Any]:
        profile = self.profile_row()
        owner = self.owner_row()
        samples = self._samples_for(owner["id"])
        enrolled = bool(samples)
        people = self.people_list(include_samples=True)
        summary = self.summary()
        pending_faces = int(self.db.scalar(
            "SELECT COUNT(*) FROM faces f JOIN photos p ON p.id = f.photo_id "
            "WHERE p.missing = 0 AND p.status = 'indexed' AND f.embedding_version != ?",
            (EMBEDDING_VERSION,), 0,
        ) or 0)
        pending_photos = int(self.db.scalar(
            "SELECT COUNT(*) FROM photos WHERE missing = 0 AND status = 'indexed' "
            "AND (phash IS NULL OR phash = '')", default=0,
        ) or 0)
        return {
            "name": owner["name"],
            "threshold": round(float(profile["threshold"]), 3),
            "soft_threshold": round(float(profile["soft_threshold"]), 3),
            "version": int(profile["version"]),
            "owner_id": owner["id"],
            "enrolled": enrolled,
            "any_enrolled": any(p["enrolled"] for p in people),
            "samples": samples,
            "summary": summary,
            "people": people,
            "presets": PRESETS,
            "feedback": self.feedback_counts(),
            "accuracy": {
                "embedding_version": EMBEDDING_VERSION,
                "pending_upgrade": pending_faces > 0 or pending_photos > 0,
                "pending_faces": pending_faces,
                "pending_photos": pending_photos,
            },
        }

    # ------------------------------------------------------------------ people management
    def create_person(self, name: str) -> dict[str, Any]:
        clean = (name or "").strip()[:40]
        if not clean:
            raise ValueError("Enter a name for this person.")
        existing = self.db.query_one("SELECT id FROM people WHERE lower(name) = lower(?)", (clean,))
        if existing:
            raise ValueError(f"A person named “{clean}” already exists. Pick a different name.")
        count = int(self.db.scalar("SELECT COUNT(*) FROM people", default=0) or 0)
        pid = "p_" + uuid.uuid4().hex[:12]
        now = time.time()
        self.db.execute(
            "INSERT INTO people(id, name, is_owner, color, created_at, updated_at, version) VALUES (?,?,?,?,?,?,1)",
            (pid, clean, 0, PERSON_COLORS[count % len(PERSON_COLORS)], now, now),
        )
        self.invalidate()
        return self.person_info(pid)

    def update_person(self, person_id: str, name: str | None = None, threshold: float | None = None,
                      soft_threshold: float | None = None, color: str | None = None) -> dict[str, Any]:
        row = self.person_row(person_id)
        clean_name = row["name"]
        if name is not None:
            clean_name = (name or "").strip()[:40]
            if not clean_name:
                raise ValueError("A person needs a name.")
            dup = self.db.query_one(
                "SELECT id FROM people WHERE lower(name) = lower(?) AND id != ?", (clean_name, person_id)
            )
            if dup:
                raise ValueError(f"A person named “{clean_name}” already exists. Pick a different name.")
        cur_thr, cur_soft = self._effective_thresholds(row)
        thr = cur_thr if threshold is None else float(threshold)
        soft = cur_soft if soft_threshold is None else float(soft_threshold)
        if not (0.20 <= thr <= 0.75):
            raise ValueError("Match threshold must be between 0.20 and 0.75.")
        soft = max(0.10, min(soft, thr - 0.03))
        clean_color = row["color"]
        if color is not None:
            c = str(color).strip()
            if c.startswith("#") and len(c) in (4, 7):
                clean_color = c
        now = time.time()
        with self.db.transaction() as conn:
            conn.execute(
                "UPDATE people SET name = ?, threshold = ?, soft_threshold = ?, color = ?, updated_at = ?, "
                "version = version + 1 WHERE id = ?",
                (clean_name, round(thr, 4), round(soft, 4), clean_color, now, person_id),
            )
            if row["is_owner"]:
                conn.execute(
                    "UPDATE profile SET name = ?, updated_at = ?, version = version + 1 WHERE id = 1",
                    (clean_name, now),
                )
        self.invalidate()
        return self.person_info(person_id)

    def delete_person(self, person_id: str) -> dict[str, Any]:
        row = self.person_row(person_id)
        if row["is_owner"]:
            raise ValueError("Your own profile can't be deleted. Reset its face samples instead.")
        samples = self.db.query("SELECT image_path, thumb_path FROM person_samples WHERE person_id = ?", (person_id,))
        for s in samples:
            for key in ("image_path", "thumb_path"):
                if s[key]:
                    try:
                        Path(s[key]).unlink(missing_ok=True)
                    except OSError:
                        pass
        self.db.execute("DELETE FROM people WHERE id = ?", (person_id,))
        self.invalidate()
        return {"deleted": person_id, "name": row["name"]}

    def reset_person(self, person_id: str) -> dict[str, Any]:
        row = self.person_row(person_id)
        samples = self.db.query("SELECT image_path, thumb_path FROM person_samples WHERE person_id = ?", (person_id,))
        for s in samples:
            for key in ("image_path", "thumb_path"):
                if s[key]:
                    try:
                        Path(s[key]).unlink(missing_ok=True)
                    except OSError:
                        pass
        now = time.time()
        with self.db.transaction() as conn:
            conn.execute("DELETE FROM person_samples WHERE person_id = ?", (person_id,))
            conn.execute("UPDATE people SET updated_at = ?, version = version + 1 WHERE id = ?", (now, person_id))
            if row["is_owner"]:
                conn.execute("UPDATE profile SET updated_at = ?, version = version + 1 WHERE id = 1", (now,))
        self.invalidate()
        return self.person_info(person_id)

    # ------------------------------------------------------------------ enrollment
    def enroll_person(self, person_id: str, image_bytes: bytes, face_index: int | None = None,
                      name: str | None = None) -> dict[str, Any]:
        row = self.person_row(person_id)
        engine = self.provider.get()
        result = analyze_enrollment(engine, image_bytes, face_index=face_index)
        face = result["face"]
        quality = result["quality"]
        metrics = result["metrics"]
        warnings = list(result["warnings"])
        self.paths.selfies_dir.mkdir(parents=True, exist_ok=True)
        sid = uuid.uuid4().hex[:16]
        image_path = self.paths.selfies_dir / f"{sid}.jpg"
        thumb_path = self.paths.selfies_dir / f"{sid}_face.jpg"
        try:
            im, _ = load_pil(image_bytes)
            im.thumbnail((1000, 1000), Image.Resampling.LANCZOS)
            im.save(image_path, "JPEG", quality=88, optimize=True)
            ok, buf = cv2.imencode(".jpg", face.aligned, [int(cv2.IMWRITE_JPEG_QUALITY), 90])
            if ok:
                thumb_path.write_bytes(buf.tobytes())
        except Exception:
            image_path = None  # type: ignore[assignment]
            thumb_path = None  # type: ignore[assignment]

        # Helpful feedback: too similar to an existing sample, or too close to
        # another enrolled person (a common mistake when picking from a group shot).
        existing = self.db.query("SELECT embedding FROM person_samples WHERE person_id = ?", (person_id,))
        sim_note = None
        if existing:
            mat = np.stack([bytes_to_embedding(r["embedding"]) for r in existing]).astype(np.float32)
            sims = mat @ face.embedding
            if float(np.max(sims)) > 0.90:
                sim_note = "This looks very similar to a sample you already added. Try a different angle or expression for even better coverage."
            elif float(np.max(sims)) < 0.20:
                sim_note = "This sample looks quite different from the earlier ones. Make sure it is the right person and well lit."
                warnings.append(sim_note)
        others = self.db.query(
            "SELECT ps.embedding, p.name FROM person_samples ps JOIN people p ON p.id = ps.person_id "
            "WHERE ps.person_id != ?", (person_id,)
        )
        if others:
            other_mat = np.stack([bytes_to_embedding(r["embedding"]) for r in others]).astype(np.float32)
            other_sims = other_mat @ face.embedding
            best_i = int(np.argmax(other_sims))
            if float(other_sims[best_i]) > 0.72:
                other_name = others[best_i]["name"]
                msg = f"This face looks similar to {other_name}. Double-check you picked the right person."
                warnings.append(msg)
                sim_note = sim_note or msg

        now = time.time()
        with self.db.transaction() as conn:
            conn.execute(
                "INSERT INTO person_samples(id, person_id, image_path, thumb_path, quality, det_score, embedding, metrics, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?)",
                (sid, person_id, str(image_path) if image_path else None, str(thumb_path) if thumb_path else None,
                 quality, face.det_score, embedding_to_bytes(face.embedding), json.dumps(metrics), now),
            )
            conn.execute("UPDATE people SET updated_at = ?, version = version + 1 WHERE id = ?", (now, person_id))
            if row["is_owner"]:
                if name and name.strip():
                    conn.execute(
                        "UPDATE profile SET name = ?, updated_at = ?, version = version + 1 WHERE id = 1",
                        (name.strip()[:40], now),
                    )
                    conn.execute("UPDATE people SET name = ? WHERE id = ?", (name.strip()[:40], person_id))
                else:
                    conn.execute("UPDATE profile SET updated_at = ?, version = version + 1 WHERE id = 1", (now,))
        self.invalidate()
        person = self.person_info(person_id)
        profile = self.profile_info()
        return {
            "sample": {
                "id": sid, "quality": round(quality, 1), "metrics": metrics,
                "warnings": warnings, "thumb_url": f"/api/people/{person_id}/samples/{sid}/thumb",
            },
            "note": sim_note,
            "person": person,
            "profile": profile,
        }

    def enroll(self, image_bytes: bytes, name: str | None = None, face_index: int | None = None) -> dict[str, Any]:
        """Legacy single-profile enrollment (always targets the owner)."""
        owner = self.owner_row()
        res = self.enroll_person(owner["id"], image_bytes, face_index=face_index, name=name)
        return {"sample": res["sample"], "note": res["note"], "profile": res["profile"]}

    def remove_sample(self, sample_id: str, person_id: str | None = None) -> dict[str, Any]:
        row = self.db.query_one("SELECT * FROM person_samples WHERE id = ?", (sample_id,))
        if not row:
            raise KeyError("Sample not found")
        if person_id and row["person_id"] != person_id:
            raise KeyError("Sample not found for this person")
        for key in ("image_path", "thumb_path"):
            p = row[key]
            if p:
                try:
                    Path(p).unlink(missing_ok=True)
                except OSError:
                    pass
        now = time.time()
        with self.db.transaction() as conn:
            conn.execute("DELETE FROM person_samples WHERE id = ?", (sample_id,))
            conn.execute("UPDATE people SET updated_at = ?, version = version + 1 WHERE id = ?", (now, row["person_id"]))
            owner = conn.execute("SELECT id FROM people WHERE is_owner = 1 LIMIT 1").fetchone()
            if owner and owner["id"] == row["person_id"]:
                conn.execute("UPDATE profile SET updated_at = ?, version = version + 1 WHERE id = 1", (now,))
        self.invalidate()
        return self.profile_info()

    def reset_profile(self) -> dict[str, Any]:
        owner = self.owner_row()
        self.reset_person(owner["id"])
        return self.profile_info()

    def update_profile(self, name: str | None = None, threshold: float | None = None,
                       soft_threshold: float | None = None, preset: str | None = None) -> dict[str, Any]:
        current = self.profile_row()
        owner = self.owner_row()
        thr = float(current["threshold"])
        soft = float(current["soft_threshold"])
        if preset:
            if preset not in PRESETS:
                raise ValueError("Unknown sensitivity preset.")
            thr = PRESETS[preset]["threshold"]
            soft = PRESETS[preset]["soft_threshold"]
        if threshold is not None:
            thr = float(threshold)
        if soft_threshold is not None:
            soft = float(soft_threshold)
        if not (0.20 <= thr <= 0.75):
            raise ValueError("Match threshold must be between 0.20 and 0.75.")
        soft = max(0.10, min(soft, thr - 0.03))
        clean_name = (name.strip()[:40] if name and name.strip() else owner["name"])
        changed = (abs(thr - float(current["threshold"])) > 1e-6
                   or abs(soft - float(current["soft_threshold"])) > 1e-6
                   or clean_name != owner["name"])
        if changed:
            now = time.time()
            with self.db.transaction() as conn:
                conn.execute(
                    "UPDATE profile SET name = ?, threshold = ?, soft_threshold = ?, updated_at = ?, version = version + 1 WHERE id = 1",
                    (clean_name, round(thr, 4), round(soft, 4), now),
                )
                conn.execute(
                    "UPDATE people SET name = ?, updated_at = ?, version = version + 1 WHERE id = ?",
                    (clean_name, now, owner["id"]),
                )
            self.invalidate()
        return self.profile_info()

    # ------------------------------------------------------------------ feedback / active learning
    def feedback_counts(self, person_id: str | None = None) -> dict[str, int]:
        if person_id:
            rows = self.db.query("SELECT label, COUNT(*) AS n FROM feedback WHERE person_id = ? GROUP BY label", (person_id,))
        else:
            rows = self.db.query("SELECT label, COUNT(*) AS n FROM feedback GROUP BY label")
        counts = {"confirm": 0, "reject": 0}
        for r in rows:
            if r["label"] in counts:
                counts[r["label"]] = int(r["n"] or 0)
        return counts

    def add_feedback(self, person_id: str, photo_id: str | None = None, face_id: str | None = None,
                     label: str = "confirm") -> dict[str, Any]:
        """Learn from a user correction.

        confirm: add the face as a new sample for the person (so similar photos
        match better).  reject: remember the face as a hard negative so similar
        faces are suppressed for that person.
        """
        if label not in ("confirm", "reject"):
            raise ValueError("Unknown correction type.")
        person = self.person_row(person_id)
        if not face_id and photo_id:
            data = self._compute()
            m = data["photos"].get(photo_id)
            if m:
                info = m["people"].get(person_id)
                if info and info.get("best_face_id"):
                    face_id = info["best_face_id"]
                elif m["faces"]:
                    face_id = m["faces"][0]["id"]
        face = None
        if face_id:
            row = self.db.query_one("SELECT * FROM faces WHERE id = ?", (face_id,))
            if not row:
                raise KeyError("Face not found")
            face = dict(row)
            if photo_id and face["photo_id"] != photo_id:
                raise ValueError("That face does not belong to this photo.")
            photo_id = photo_id or face["photo_id"]
        if not photo_id:
            raise ValueError("Choose a photo or face first.")
        if label == "confirm" and not face:
            raise ValueError("Choose a face to confirm.")

        if label == "confirm" and face_id:
            existing = self.db.query_one(
                "SELECT * FROM feedback WHERE person_id = ? AND face_id = ? AND label = 'confirm'",
                (person_id, face_id),
            )
            if existing:
                return {
                    "feedback_id": int(existing["id"]), "label": "confirm", "person_id": person_id,
                    "photo_id": photo_id, "face_id": face_id, "sample_id": existing["sample_id"],
                    "already_confirmed": True, "person": self.person_info(person_id), "profile": self.profile_info(),
                }

        now = time.time()
        sample_id = None
        if label == "confirm":
            sample_id = uuid.uuid4().hex[:16]
            thumb_path = self.paths.selfies_dir / f"{sample_id}_face.jpg"
            src_thumb = self.paths.faces_dir / f"{face_id}.jpg"
            try:
                self.paths.selfies_dir.mkdir(parents=True, exist_ok=True)
                if src_thumb.is_file():
                    shutil.copyfile(src_thumb, thumb_path)
                else:
                    thumb_path = None  # type: ignore[assignment]
            except OSError:
                thumb_path = None  # type: ignore[assignment]
            with self.db.transaction() as conn:
                conn.execute(
                    "INSERT INTO person_samples(id, person_id, image_path, thumb_path, quality, det_score, embedding, metrics, created_at) "
                    "VALUES (?,?,?,?,?,?,?,?,?)",
                    (sample_id, person_id, None, str(thumb_path) if thumb_path else None,
                     float(face["quality"] or 0), float(face["det_score"] or 0),
                     embedding_to_bytes(bytes_to_embedding(face["embedding"])),
                     json.dumps({"source": "feedback", "face_id": face_id}), now),
                )
                conn.execute("UPDATE people SET updated_at = ?, version = version + 1 WHERE id = ?", (now, person_id))
                if person["is_owner"]:
                    conn.execute("UPDATE profile SET updated_at = ?, version = version + 1 WHERE id = 1", (now,))
                cur = conn.execute(
                    "INSERT INTO feedback(person_id, photo_id, face_id, label, sample_id, created_at) VALUES (?,?,?,?,?,?)",
                    (person_id, photo_id, face_id, label, sample_id, now),
                )
                feedback_id = int(cur.lastrowid)
        else:
            with self.db.transaction() as conn:
                cur = conn.execute(
                    "INSERT INTO feedback(person_id, photo_id, face_id, label, sample_id, created_at) VALUES (?,?,?,?,?,?)",
                    (person_id, photo_id, face_id, label, None, now),
                )
                feedback_id = int(cur.lastrowid)
        self.invalidate()
        return {
            "feedback_id": feedback_id, "label": label, "person_id": person_id, "photo_id": photo_id,
            "face_id": face_id, "sample_id": sample_id, "already_confirmed": False,
            "person": self.person_info(person_id), "profile": self.profile_info(),
        }

    def undo_feedback(self, feedback_id: int) -> dict[str, Any]:
        row = self.db.query_one("SELECT * FROM feedback WHERE id = ?", (feedback_id,))
        if not row:
            raise KeyError("Correction not found")
        person_id = row["person_id"]
        sample_id = row["sample_id"]
        if sample_id:
            sample = self.db.query_one("SELECT * FROM person_samples WHERE id = ?", (sample_id,))
            if sample:
                for key in ("image_path", "thumb_path"):
                    if sample[key]:
                        try:
                            Path(sample[key]).unlink(missing_ok=True)
                        except OSError:
                            pass
        now = time.time()
        with self.db.transaction() as conn:
            if sample_id:
                conn.execute("DELETE FROM person_samples WHERE id = ?", (sample_id,))
            conn.execute("DELETE FROM feedback WHERE id = ?", (feedback_id,))
            conn.execute("UPDATE people SET updated_at = ?, version = version + 1 WHERE id = ?", (now, person_id))
            owner = conn.execute("SELECT id FROM people WHERE is_owner = 1 LIMIT 1").fetchone()
            if owner and owner["id"] == person_id:
                conn.execute("UPDATE profile SET updated_at = ?, version = version + 1 WHERE id = 1", (now,))
        self.invalidate()
        return {
            "undone": True, "feedback_id": feedback_id, "person_id": person_id,
            "person": self.person_info(person_id), "profile": self.profile_info(),
        }

    def review_queue(self, person_id: str | None = None, limit: int = 40) -> dict[str, Any]:
        data = self._compute()
        view = self._resolve_view(data, person_id=person_id)
        if not view["enrolled"]:
            return {"person": view, "items": [], "total": 0, "counts": {"all": 0, "with_me": 0, "possible": 0, "without_me": 0, "no_face": 0}}
        result = self.list_photos(filter="possible", person_id=person_id, sort="confidence", page=1, page_size=limit)
        return {
            "person": view, "items": result["items"], "total": result["total"],
            "counts": result["counts"], "feedback": self.feedback_counts(view["id"] if view["kind"] == "single" else None),
        }

    # ------------------------------------------------------------------ matching engine
    def _active_photo_count(self) -> int:
        return int(self.db.scalar("SELECT COUNT(*) FROM photos WHERE missing = 0 AND status = 'indexed'", default=0) or 0)

    def _compute(self) -> dict[str, Any]:
        profile = self.profile_row()
        owner = self.owner_row()
        owner_id = owner["id"]
        people_rows = [dict(r) for r in self.db.query("SELECT * FROM people ORDER BY is_owner DESC, created_at ASC")]
        sample_rows = self.db.query(
            "SELECT person_id, embedding, quality FROM person_samples ORDER BY created_at ASC"
        )
        samples_by_person: dict[str, list[Any]] = {}
        for r in sample_rows:
            samples_by_person.setdefault(r["person_id"], []).append(r)

        models: list[dict[str, Any]] = []
        for row in people_rows:
            srows = samples_by_person.get(row["id"], [])
            if not srows:
                continue
            mat = np.stack([bytes_to_embedding(r["embedding"]) for r in srows]).astype(np.float32)
            norms = np.linalg.norm(mat, axis=1, keepdims=True)
            norms[norms < 1e-8] = 1.0
            mat = mat / norms
            q = np.array([max(0.25, min(1.0, float(r["quality"] or 0) / 100.0)) for r in srows], dtype=np.float32)
            weights = q * q
            centroid = (mat * weights[:, None]).sum(axis=0)
            centroid = _normalize(centroid)
            thr, soft = self._effective_thresholds(row)
            models.append({
                "id": row["id"], "name": row["name"], "is_owner": bool(row["is_owner"]),
                "color": row["color"], "threshold": thr, "soft": soft,
                "matrix": mat, "centroid": centroid, "sample_count": len(srows),
            })

        # Hard negatives from the user's "No, that's not them" corrections.
        reject_by_person: dict[str, np.ndarray] = {}
        for r in self.db.query(
            "SELECT fb.person_id, f.embedding FROM feedback fb JOIN faces f ON f.id = fb.face_id "
            "WHERE fb.label = 'reject'"
        ):
            reject_by_person.setdefault(r["person_id"], []).append(bytes_to_embedding(r["embedding"]))
        reject_by_person = {
            pid: np.stack([_normalize(e) for e in embs]).astype(np.float32)
            for pid, embs in reject_by_person.items() if embs
        }
        feedback_sig = tuple(
            (int(r["id"]), r["person_id"], r["face_id"], r["label"])
            for r in self.db.query("SELECT id, person_id, face_id, label FROM feedback ORDER BY id")
        )

        people_sig = tuple(
            (r["id"], r["name"], int(r["is_owner"]), r["color"], r["threshold"], r["soft_threshold"], int(r["version"]))
            for r in people_rows
        )
        sample_sig = tuple(
            (r["person_id"], int(r["n"]), round(float(r["q"]), 3), int(r["l"]), int(r["r"]))
            for r in self.db.query(
                "SELECT person_id, COUNT(*) AS n, COALESCE(SUM(quality), 0) AS q, "
                "COALESCE(SUM(LENGTH(embedding)), 0) AS l, COALESCE(SUM(rowid), 0) AS r "
                "FROM person_samples GROUP BY person_id ORDER BY person_id"
            )
        )
        face_sig = self.db.query_one(
            "SELECT COUNT(*) AS n, COALESCE(SUM(f.quality), 0) AS q, COALESCE(SUM(f.embedding_version), 0) AS v, "
            "COALESCE(SUM(f.rowid), 0) AS r "
            "FROM faces f JOIN photos p ON p.id = f.photo_id WHERE p.missing = 0 AND p.status = 'indexed'"
        )
        signature = (
            int(profile["version"]), round(float(profile["threshold"]), 5), round(float(profile["soft_threshold"]), 5),
            people_sig, sample_sig, feedback_sig, int(face_sig["n"]), round(float(face_sig["q"]), 3),
            int(face_sig["v"]), int(face_sig["r"]),
        )
        with self._cache_lock:
            if self._cache and self._cache["signature"] == signature:
                return self._cache["data"]

        data: dict[str, Any] = {
            "enrolled": bool(models), "owner_id": owner_id, "signature": signature,
            "face_count": int(face_sig["n"]),
            "people": {
                m["id"]: {
                    "id": m["id"], "name": m["name"], "is_owner": m["is_owner"], "color": m["color"],
                    "threshold": round(m["threshold"], 3), "soft_threshold": round(m["soft"], 3),
                    "sample_count": m["sample_count"],
                } for m in models
            },
            "people_all": {
                r["id"]: {
                    "id": r["id"], "name": r["name"], "is_owner": bool(r["is_owner"]), "color": r["color"],
                    "enrolled": r["id"] in samples_by_person,
                } for r in people_rows
            },
            "photos": {}, "summaries": {},
        }
        photo_rows = self.db.query("SELECT id, face_count FROM photos WHERE missing = 0 AND status = 'indexed'")
        if models:
            rows = self.db.query(
                "SELECT f.id, f.photo_id, f.x, f.y, f.w, f.h, f.quality, f.embedding FROM faces f "
                "JOIN photos p ON p.id = f.photo_id WHERE p.missing = 0 AND p.status = 'indexed'"
            )
            by_photo: dict[str, list[Any]] = {}
            for r in rows:
                by_photo.setdefault(r["photo_id"], []).append(r)

            for prow in photo_rows:
                pid = prow["id"]
                face_rows = by_photo.get(pid, [])
                if not face_rows:
                    data["photos"][pid] = {
                        "score": None, "classification": "no_face", "best_face_id": None, "faces": [],
                        "people": {
                            m["id"]: {
                                "id": m["id"], "name": m["name"], "is_owner": m["is_owner"], "color": m["color"],
                                "score": None, "classification": "no_face", "best_face_id": None,
                            } for m in models
                        },
                        "matched_people": [], "possible_people": [],
                    }
                    continue

                faces: list[dict[str, Any]] = []
                for row in face_rows:
                    emb = _normalize(bytes_to_embedding(row["embedding"]))
                    scored: list[tuple[float, dict[str, Any]]] = []
                    for m in models:
                        sims = m["matrix"] @ emb
                        sim_centroid = float(m["centroid"] @ emb)
                        sim_max = float(np.max(sims))
                        k = min(2, len(sims))
                        topk = float(np.sort(sims)[-k:].mean())
                        score = 0.55 * sim_centroid + 0.30 * sim_max + 0.15 * topk
                        rejects = reject_by_person.get(m["id"])
                        if rejects is not None:
                            max_reject = float(np.max(rejects @ emb))
                            if max_reject >= 0.62:
                                # Very close to a face the user explicitly rejected:
                                # never let it become a confident match.
                                score = min(score, m["soft"] - 0.02)
                            elif max_reject >= 0.50:
                                score = max(0.0, score - (max_reject - 0.50) * 0.6)
                        scored.append((score, m))
                    scored.sort(key=lambda x: x[0], reverse=True)
                    matches: list[dict[str, Any]] = []
                    for rank, (score, m) in enumerate(scored):
                        if score < m["soft"]:
                            continue
                        if rank == 0:
                            second = scored[1][0] if len(scored) > 1 else -1.0
                            margin_ok = second < m["soft"] or (score - second) >= MARGIN
                            cls = "strong" if score >= m["threshold"] and margin_ok else "possible"
                        else:
                            cls = "possible"
                        matches.append({
                            "person_id": m["id"], "name": m["name"], "is_owner": m["is_owner"],
                            "color": m["color"], "score": round(float(score), 4), "classification": cls,
                        })
                    top = matches[0] if matches else None
                    faces.append({
                        "id": row["id"], "x": float(row["x"]), "y": float(row["y"]),
                        "w": float(row["w"]), "h": float(row["h"]),
                        "quality": round(float(row["quality"]), 1),
                        "score": float(top["score"]) if top else 0.0,
                        "matched": bool(top and top["classification"] == "strong"),
                        "person_id": top["person_id"] if top else None,
                        "person_name": top["name"] if top else None,
                        "person_color": top["color"] if top else None,
                        "classification": top["classification"] if top else "none",
                        "matches": matches,
                    })

                # Best face for each enrolled person in this photo.
                best_by_person: dict[str, tuple[float, dict[str, Any], dict[str, Any]]] = {}
                for face in faces:
                    for match in face["matches"]:
                        pid_person = match["person_id"]
                        prev = best_by_person.get(pid_person)
                        if prev is None or match["score"] > prev[0]:
                            best_by_person[pid_person] = (match["score"], face, match)
                photo_people: dict[str, dict[str, Any]] = {}
                for m in models:
                    best = best_by_person.get(m["id"])
                    if best is None:
                        photo_people[m["id"]] = {
                            "id": m["id"], "name": m["name"], "is_owner": m["is_owner"], "color": m["color"],
                            "score": None, "classification": "without_person", "best_face_id": None,
                        }
                    else:
                        score, face, match = best
                        photo_people[m["id"]] = {
                            "id": m["id"], "name": m["name"], "is_owner": m["is_owner"], "color": m["color"],
                            "score": round(float(score), 4),
                            "classification": "with_person" if match["classification"] == "strong" else "possible_person",
                            "best_face_id": face["id"],
                        }
                matched_people = [pid_p for pid_p, info in photo_people.items() if info["classification"] == "with_person"]
                possible_people = [pid_p for pid_p, info in photo_people.items() if info["classification"] == "possible_person"]
                if owner_id in photo_people:
                    o = photo_people[owner_id]
                    legacy_cls = {"with_person": "with_me", "possible_person": "possible",
                                  "without_person": "without_me", "no_face": "no_face"}[o["classification"]]
                    legacy_score, legacy_best = o["score"], o["best_face_id"]
                else:
                    legacy_cls, legacy_score, legacy_best = "unmatched", None, None
                data["photos"][pid] = {
                    "score": legacy_score, "classification": legacy_cls, "best_face_id": legacy_best,
                    "faces": faces, "people": photo_people,
                    "matched_people": matched_people, "possible_people": possible_people,
                }

        # Per-person and union summaries (used by dashboard, people cards and Clean Up).
        for m in models:
            counts = {"total": len(photo_rows), "with_me": 0, "possible": 0, "without_me": 0, "no_face": 0}
            for prow in photo_rows:
                info = data["photos"].get(prow["id"], {}).get("people", {}).get(m["id"])
                if not info:
                    counts["without_me"] += 1
                    continue
                c = info["classification"]
                if c == "with_person":
                    counts["with_me"] += 1
                elif c == "possible_person":
                    counts["possible"] += 1
                elif c == "no_face":
                    counts["no_face"] += 1
                else:
                    counts["without_me"] += 1
            data["summaries"][m["id"]] = counts
        if models:
            counts = {"total": len(photo_rows), "with_me": 0, "possible": 0, "without_me": 0, "no_face": 0}
            for prow in photo_rows:
                m = data["photos"].get(prow["id"])
                if not m:
                    counts["without_me"] += 1
                    continue
                if m["matched_people"]:
                    counts["with_me"] += 1
                elif m["possible_people"]:
                    counts["possible"] += 1
                elif int(prow["face_count"] or 0) == 0:
                    counts["no_face"] += 1
                else:
                    counts["without_me"] += 1
            data["summaries"]["any"] = counts

        with self._cache_lock:
            self._cache = {"signature": signature, "data": data}
        return data

    def matches(self) -> dict[str, Any]:
        return self._compute()

    def _resolve_view(self, data: dict[str, Any], person_id: str | None = None,
                      person_ids: list[str] | None = None) -> dict[str, Any]:
        models = data["people"]
        all_people = data["people_all"]
        owner_id = data["owner_id"]

        def single(pid: str) -> dict[str, Any]:
            info = all_people.get(pid) or {"id": pid, "name": "Person", "is_owner": False, "color": "#534CF5"}
            return {
                "kind": "single", "ids": [pid], "id": pid, "name": info["name"],
                "is_owner": bool(info.get("is_owner")), "color": info.get("color", "#534CF5"),
                "enrolled": pid in models, "is_any": False,
            }

        if person_ids is not None:
            ids = [pid for pid in person_ids if pid in models]
            if not ids:
                return single(owner_id)
            if len(ids) == 1:
                return single(ids[0])
            names = [models[pid]["name"] for pid in ids]
            return {
                "kind": "union", "ids": ids, "id": "any", "name": " + ".join(names[:3]) + ("…" if len(names) > 3 else ""),
                "is_owner": False, "color": "#534CF5", "enrolled": True, "is_any": False,
            }
        if person_id == "any":
            ids = list(models.keys())
            if len(ids) == 1:
                v = single(ids[0])
                v["is_any"] = True
                v["name"] = "Anyone I know"
                return v
            return {
                "kind": "union", "ids": ids, "id": "any", "name": "Anyone I know",
                "is_owner": False, "color": "#534CF5", "enrolled": bool(ids), "is_any": True,
            }
        if person_id:
            return single(person_id)
        return single(owner_id)

    def classification_for(self, photo_id: str, face_count: int, data: dict[str, Any] | None = None,
                           person_id: str | None = None, person_ids: list[str] | None = None,
                           view: dict[str, Any] | None = None) -> dict[str, Any]:
        data = data or self._compute()
        view = view or self._resolve_view(data, person_id=person_id, person_ids=person_ids)
        base = {"view": view}
        if face_count == 0:
            return {**base, "score": None, "classification": "no_face", "best_face_id": None}
        if not view["enrolled"]:
            return {**base, "score": None, "classification": "unmatched", "best_face_id": None}
        m = data["photos"].get(photo_id)
        if not m:
            return {**base, "score": None, "classification": "without_me", "best_face_id": None}
        if view["kind"] == "union":
            strong = [m["people"][pid] for pid in view["ids"]
                      if m["people"].get(pid, {}).get("classification") == "with_person"]
            possible = [m["people"][pid] for pid in view["ids"]
                        if m["people"].get(pid, {}).get("classification") == "possible_person"]
            if strong:
                best = max(strong, key=lambda x: x["score"] or 0)
                return {**base, "score": best["score"], "classification": "with_me", "best_face_id": best["best_face_id"]}
            if possible:
                best = max(possible, key=lambda x: x["score"] or 0)
                return {**base, "score": best["score"], "classification": "possible", "best_face_id": best["best_face_id"]}
            return {**base, "score": None, "classification": "without_me", "best_face_id": None}
        info = m["people"].get(view["id"])
        if not info:
            return {**base, "score": None, "classification": "without_me", "best_face_id": None}
        cls = {"with_person": "with_me", "possible_person": "possible",
               "without_person": "without_me", "no_face": "no_face"}[info["classification"]]
        return {**base, "score": info["score"], "classification": cls, "best_face_id": info["best_face_id"]}

    def summary(self) -> dict[str, Any]:
        data = self._compute()
        total = self._active_photo_count()
        owner_id = data["owner_id"]
        if owner_id in data["summaries"]:
            s = dict(data["summaries"][owner_id])
            enrolled = True
        else:
            s = {"total": total, "with_me": 0, "possible": 0, "without_me": 0, "no_face": 0}
            enrolled = False
        return {
            **s, "total": total, "enrolled": enrolled, "any_enrolled": bool(data["enrolled"]),
            "faces": int(data["face_count"]),
        }

    def summary_for_person(self, person_id: str) -> dict[str, Any]:
        data = self._compute()
        total = self._active_photo_count()
        if person_id in data["summaries"]:
            return {**data["summaries"][person_id], "total": total, "enrolled": True}
        return {"total": total, "with_me": 0, "possible": 0, "without_me": 0, "no_face": 0, "enrolled": False}

    def summary_for_people(self, person_ids: list[str]) -> dict[str, Any]:
        data = self._compute()
        view = self._resolve_view(data, person_ids=person_ids)
        rows = self.db.query("SELECT id, face_count, blur_score FROM photos WHERE missing = 0 AND status = 'indexed'")
        counts = {"total": len(rows), "with_me": 0, "possible": 0, "without_me": 0, "no_face": 0, "blurry": 0}
        for r in rows:
            cls = self.classification_for(r["id"], int(r["face_count"] or 0), data, view=view)["classification"]
            if cls in counts:
                counts[cls] += 1
            if r["blur_score"] is not None and float(r["blur_score"]) < BLURRY_THRESHOLD:
                counts["blurry"] += 1
        return {**counts, "enrolled": view["enrolled"], "view": view}

    # ------------------------------------------------------------------ duplicates / quality
    def duplicate_groups(self, threshold: int = 8, max_groups: int = 80) -> dict[str, Any]:
        """Group near-duplicate photos by 64-bit perceptual hash (Hamming distance)."""
        threshold = max(0, min(20, int(threshold)))
        rows = self.db.query(
            "SELECT p.id, p.filename, p.phash, p.blur_score, p.quality_score, p.width, p.height, p.size, "
            "p.taken_at, p.source_id, s.name AS source_name "
            "FROM photos p JOIN sources s ON s.id = p.source_id "
            "WHERE p.missing = 0 AND p.status = 'indexed' AND p.phash IS NOT NULL AND p.phash != '' "
            "ORDER BY p.taken_at DESC"
        )
        if len(rows) < 2:
            return {"groups": [], "total_groups": 0, "total_duplicates": 0, "threshold": threshold}
        hashes: list[int] = []
        valid: list[Any] = []
        for r in rows:
            try:
                hashes.append(int(r["phash"], 16))
                valid.append(r)
            except (TypeError, ValueError):
                continue
        n = len(valid)
        if n < 2:
            return {"groups": [], "total_groups": 0, "total_duplicates": 0, "threshold": threshold}

        # Multi-index hashing: with 16 four-bit chunks, any pair within Hamming
        # distance <= 8 must share at least one exact chunk.  This keeps large
        # libraries fast without comparing every pair.
        buckets: dict[tuple[int, int], list[int]] = defaultdict(list)
        for i, h in enumerate(hashes):
            for k in range(16):
                buckets[(k, (h >> (4 * k)) & 0xF)].append(i)
        candidates: set[tuple[int, int]] = set()
        for bucket in buckets.values():
            if len(bucket) < 2:
                continue
            for a in range(len(bucket)):
                ia = bucket[a]
                for b in range(a + 1, len(bucket)):
                    ib = bucket[b]
                    candidates.add((ia, ib) if ia < ib else (ib, ia))

        parent = list(range(n))

        def find(x: int) -> int:
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        def union(a: int, b: int) -> None:
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra

        for ia, ib in candidates:
            if (hashes[ia] ^ hashes[ib]).bit_count() <= threshold:
                union(ia, ib)
        groups_map: dict[int, list[int]] = defaultdict(list)
        for i in range(n):
            groups_map[find(i)].append(i)
        groups = []
        for members in groups_map.values():
            if len(members) < 2:
                continue
            items = []
            for idx in members:
                r = valid[idx]
                items.append({
                    "id": r["id"], "filename": r["filename"], "size": int(r["size"] or 0),
                    "taken_at": float(r["taken_at"] or 0), "width": r["width"], "height": r["height"],
                    "blur_score": round(float(r["blur_score"] or 0), 1),
                    "quality_score": round(float(r["quality_score"] or 0), 1),
                    "source_name": r["source_name"], "thumb_url": f"/api/photos/{r['id']}/thumb",
                })
            items.sort(key=lambda x: (-(x["quality_score"] or 0), -(x["blur_score"] or 0), -(x["size"] or 0)))
            best = items[0]
            for it in items:
                it["is_best"] = it["id"] == best["id"]
            groups.append({
                "id": f"dup_{best['id']}", "best_id": best["id"], "count": len(items),
                "total_size": sum(it["size"] for it in items),
                "wasted_size": sum(it["size"] for it in items[1:]),
                "best": best, "items": items[:24],
            })
        groups.sort(key=lambda g: (-g["wasted_size"], -g["count"]))
        total_duplicates = sum(g["count"] - 1 for g in groups)
        return {
            "groups": groups[:max_groups], "total_groups": len(groups),
            "total_duplicates": total_duplicates, "threshold": threshold,
        }

    # ------------------------------------------------------------------ photo queries
    @staticmethod
    def _photo_people_list(m: dict[str, Any] | None) -> list[dict[str, Any]]:
        if not m:
            return []
        out = []
        for info in m.get("people", {}).values():
            if info["classification"] in ("with_person", "possible_person"):
                out.append({
                    "id": info["id"], "name": info["name"], "is_owner": info["is_owner"],
                    "color": info["color"], "score": info["score"], "classification": info["classification"],
                })
        out.sort(key=lambda x: (0 if x["classification"] == "with_person" else 1, -(x["score"] or 0)))
        return out

    def _photo_dict(self, row: Any, data: dict[str, Any], view: dict[str, Any]) -> dict[str, Any]:
        d = dict(row)
        cls = self.classification_for(d["id"], int(d.get("face_count") or 0), data, view=view)
        cls.pop("view", None)
        d.update(cls)
        m = data["photos"].get(d["id"])
        d["people"] = self._photo_people_list(m)
        d["matched_people"] = list(m["matched_people"]) if m else []
        d["possible_people"] = list(m["possible_people"]) if m else []
        d["thumb_url"] = f"/api/photos/{d['id']}/thumb"
        d["image_url"] = f"/api/photos/{d['id']}/image"
        d.pop("path", None)
        d.pop("remote_path", None)
        d.pop("indexed_mtime", None)
        d.pop("indexed_size", None)
        if d.get("taken_at"):
            d["taken_at"] = float(d["taken_at"])
        d["size"] = int(d.get("size") or 0)
        return d

    def list_photos(self, filter: str = "all", source_id: int | None = None, year: int | None = None,
                    q: str | None = None, sort: str = "newest", page: int = 1, page_size: int = 60,
                    cluster_id: str | None = None, person_id: str | None = None,
                    person_ids: str | None = None) -> dict[str, Any]:
        data = self._compute()
        ids_list = [x.strip() for x in person_ids.split(",") if x.strip()] if person_ids else None
        view = self._resolve_view(data, person_id=person_id, person_ids=ids_list)
        where = ["p.missing = 0", "p.status = 'indexed'"]
        params: list[Any] = []
        if source_id:
            where.append("p.source_id = ?")
            params.append(int(source_id))
        if year:
            where.append("CAST(strftime('%Y', p.taken_at, 'unixepoch', 'localtime') AS INTEGER) = ?")
            params.append(int(year))
        if q:
            where.append("p.filename LIKE ? ESCAPE '\\'")
            safe = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            params.append(f"%{safe}%")
        if cluster_id:
            where.append("p.id IN (SELECT f.photo_id FROM cluster_members cm JOIN faces f ON f.id = cm.face_id WHERE cm.cluster_id = ?)")
            params.append(cluster_id)
        rows = self.db.query(
            "SELECT p.id, p.source_id, s.name AS source_name, s.provider AS source_provider, p.filename, p.rel_path, "
            "p.ext, p.size, p.taken_at, p.width, p.height, p.face_count, p.status, p.error, p.mtime, p.indexed_at, "
            "p.phash, p.blur_score, p.quality_score "
            "FROM photos p JOIN sources s ON s.id = p.source_id WHERE " + " AND ".join(where),
            tuple(params),
        )
        items = [self._photo_dict(r, data, view) for r in rows]
        allowed = {"all", "with_me", "possible", "without_me", "no_face", "without_faces", "blurry"}
        if filter not in allowed:
            filter = "all"
        counts: dict[str, int] = {"all": len(items), "with_me": 0, "possible": 0, "without_me": 0, "no_face": 0, "blurry": 0}
        for it in items:
            c = it["classification"]
            if c in counts:
                counts[c] += 1
            if it.get("blur_score") is not None and float(it["blur_score"]) < BLURRY_THRESHOLD:
                counts["blurry"] += 1
        counts["without_faces"] = counts["without_me"] + counts["no_face"]
        if filter == "without_faces":
            items = [it for it in items if it["classification"] in ("without_me", "no_face")]
        elif filter == "blurry":
            items = [it for it in items if it.get("blur_score") is not None and float(it["blur_score"]) < BLURRY_THRESHOLD]
        elif filter != "all":
            items = [it for it in items if it["classification"] == filter]
        if sort == "oldest":
            items.sort(key=lambda x: (x.get("taken_at") or 0, x["filename"].lower()))
        elif sort == "confidence":
            items.sort(key=lambda x: (-(x.get("score") if x.get("score") is not None else -1), -(x.get("taken_at") or 0)))
        elif sort == "name":
            items.sort(key=lambda x: x["filename"].lower())
        else:
            items.sort(key=lambda x: (-(x.get("taken_at") or 0), x["filename"].lower()))
        total = len(items)
        page = max(1, int(page))
        page_size = max(1, min(200, int(page_size)))
        start = (page - 1) * page_size
        page_items = items[start:start + page_size]
        return {
            "items": page_items, "total": total, "page": page, "page_size": page_size,
            "pages": max(1, math.ceil(total / page_size)), "counts": counts,
            "enrolled": data["enrolled"], "view_enrolled": view["enrolled"], "view_person": view,
            "people": list(data["people"].values()), "filter": filter,
        }

    def photo_detail(self, photo_id: str) -> dict[str, Any]:
        data = self._compute()
        row = self.db.query_one(
            "SELECT p.*, s.name AS source_name, s.provider AS source_provider, s.kind AS source_kind, s.path AS source_path "
            "FROM photos p JOIN sources s ON s.id = p.source_id WHERE p.id = ?", (photo_id,)
        )
        if not row:
            raise KeyError("Photo not found")
        d = dict(row)
        m = data["photos"].get(photo_id)
        owner_view = self._resolve_view(data, None)
        owner_cls = self.classification_for(photo_id, int(d.get("face_count") or 0), data, view=owner_view)
        owner_cls.pop("view", None)
        d.update(owner_cls)
        d["faces"] = m["faces"] if m else []
        d["people"] = self._photo_people_list(m)
        d["matched_people"] = list(m["matched_people"]) if m else []
        d["possible_people"] = list(m["possible_people"]) if m else []
        d["face_count"] = int(d.get("face_count") or 0)
        d["thumb_url"] = f"/api/photos/{photo_id}/thumb"
        d["image_url"] = f"/api/photos/{photo_id}/image"
        d["missing"] = bool(d.get("missing"))
        d["profile_name"] = data["people_all"].get(data["owner_id"], {}).get("name", "you")
        d["owner_id"] = data["owner_id"]

        # Primary person for the lightbox: owner first, then the strongest match.
        strong = [p for p in d["people"] if p["classification"] == "with_person"]
        possible = [p for p in d["people"] if p["classification"] == "possible_person"]
        primary = None
        if strong:
            primary = next((p for p in strong if p["is_owner"]), strong[0])
        elif possible:
            primary = next((p for p in possible if p["is_owner"]), possible[0])
        d["primary_person"] = primary
        if primary:
            d["display_classification"] = "with_me" if primary["classification"] == "with_person" else "possible"
            d["display_score"] = primary["score"]
        else:
            d["display_classification"] = d["classification"]
            d["display_score"] = d["score"]
        if primary and primary["classification"] == "with_person":
            thr = data["people"].get(primary["id"], {}).get("threshold", 0.42)
            d["match_label"] = "Very strong match" if (primary["score"] or 0) >= thr + 0.10 else "Strong match"
        elif primary:
            d["match_label"] = "Possible match — worth a look"
        elif d["classification"] == "no_face":
            d["match_label"] = "No face detected"
        elif d["classification"] == "without_me":
            d["match_label"] = "No enrolled person matched"
        else:
            d["match_label"] = "Scan a face to match"
        return d

    def sample_file(self, sample_id: str, kind: str) -> Path:
        row = self.db.query_one("SELECT image_path, thumb_path FROM person_samples WHERE id = ?", (sample_id,))
        if not row:
            raise KeyError("Sample not found")
        p = row["thumb_path"] if kind == "thumb" else row["image_path"]
        if not p:
            p = row["image_path"] or row["thumb_path"]
        if not p or not Path(p).is_file():
            raise KeyError("Sample image not found")
        return Path(p)
