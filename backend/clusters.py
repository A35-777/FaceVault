"""Group recurring faces into people, and promote a group into an enrolled person."""
from __future__ import annotations

import hashlib
import json
import shutil
import time
import uuid
from typing import Any

import numpy as np

from .db import Database
from .engine import bytes_to_embedding, embedding_to_bytes
from .matching import MatchService

CLUSTER_THRESHOLD = 0.46
MERGE_THRESHOLD = 0.56
MIN_CLUSTER_SIZE = 2
MAX_CLUSTERS = 800
MAX_CLUSTER_MEMBERS = 600
MAX_PROMOTE_SAMPLES = 6


def cluster_id_for(cover_face_id: str) -> str:
    return "c_" + hashlib.sha1(cover_face_id.encode("utf-8")).hexdigest()[:12]


def _normalize(vec: np.ndarray) -> np.ndarray:
    norm = float(np.linalg.norm(vec))
    return vec / norm if norm > 1e-8 else vec


def recompute_clusters(db: Database, matches: MatchService) -> dict[str, Any]:
    data = matches.matches()
    # Faces that confidently belong to any enrolled person are never shown as
    # unnamed "other people".  This now covers every enrolled person, not just
    # the original single owner profile.
    excluded_ids: set[str] = set()
    for m in data["photos"].values():
        for f in m["faces"]:
            if any(x["classification"] == "strong" for x in f.get("matches", [])):
                excluded_ids.add(f["id"])

    rows = db.query(
        "SELECT f.id, f.quality, f.embedding FROM faces f JOIN photos p ON p.id = f.photo_id "
        "WHERE p.missing = 0 AND p.status = 'indexed' ORDER BY f.quality DESC"
    )
    candidates = [
        (r["id"], bytes_to_embedding(r["embedding"]), float(r["quality"] or 0))
        for r in rows if r["id"] not in excluded_ids
    ]

    clusters: list[dict[str, Any]] = []
    for fid, emb, quality in candidates:
        weight = max(0.25, min(1.0, quality / 100.0))
        best_j, best_sim = -1, -1.0
        if clusters:
            cents = np.stack([_normalize(c["sum"]) for c in clusters]).astype(np.float32)
            sims = cents @ emb
            best_j = int(np.argmax(sims))
            best_sim = float(sims[best_j])
        if best_j >= 0 and best_sim >= CLUSTER_THRESHOLD and clusters[best_j]["count"] < MAX_CLUSTER_MEMBERS:
            c = clusters[best_j]
            c["sum"] = c["sum"] + emb * weight
            c["weight"] += weight
            c["count"] += 1
            c["members"].append(fid)
            if quality > c["cover_quality"]:
                c["cover"], c["cover_quality"] = fid, quality
        elif len(clusters) < MAX_CLUSTERS:
            clusters.append({
                "sum": emb * weight, "weight": weight, "count": 1, "members": [fid],
                "cover": fid, "cover_quality": quality,
            })

    # Second pass: merge clusters whose centroids are very close.  This repairs
    # the common "same person split into two groups" problem from greedy passes.
    merged_any = True
    while merged_any and len(clusters) > 1:
        merged_any = False
        cents = np.stack([_normalize(c["sum"]) for c in clusters]).astype(np.float32)
        sims = cents @ cents.T
        np.fill_diagonal(sims, -1.0)
        order = np.dstack(np.unravel_index(np.argsort(-sims, axis=None), sims.shape))[0]
        for i, j in order:
            i, j = int(i), int(j)
            if i >= j:
                continue
            if sims[i, j] < MERGE_THRESHOLD:
                break
            if clusters[i]["count"] + clusters[j]["count"] > MAX_CLUSTER_MEMBERS:
                continue
            a, b = clusters[i], clusters[j]
            a["sum"] = a["sum"] + b["sum"]
            a["weight"] += b["weight"]
            a["count"] += b["count"]
            a["members"].extend(b["members"])
            if b["cover_quality"] > a["cover_quality"]:
                a["cover"], a["cover_quality"] = b["cover"], b["cover_quality"]
            clusters.pop(j)
            merged_any = True
            break

    kept = [c for c in clusters if c["count"] >= MIN_CLUSTER_SIZE]
    kept.sort(key=lambda c: -c["count"])

    # Preserve names and stable IDs by member overlap, not by cover face alone.
    old_rows = db.query(
        "SELECT c.id, c.name, cm.face_id FROM clusters c LEFT JOIN cluster_members cm ON cm.cluster_id = c.id"
    )
    old_members: dict[str, set[str]] = {}
    old_names: dict[str, str | None] = {}
    for r in old_rows:
        old_members.setdefault(r["id"], set())
        old_names[r["id"]] = r["name"]
        if r["face_id"]:
            old_members[r["id"]].add(r["face_id"])

    used_ids: set[str] = set()
    now = time.time()
    with db.transaction() as conn:
        conn.execute("DELETE FROM cluster_members")
        conn.execute("DELETE FROM clusters")
        for c in kept:
            new_set = set(c["members"])
            best_old, best_overlap = None, 0
            for old_id, old_set in old_members.items():
                overlap = len(new_set & old_set)
                if overlap > best_overlap:
                    best_old, best_overlap = old_id, overlap
            inherit = False
            if best_old and best_overlap >= 2:
                inherit = True
            elif best_old and best_overlap >= 1 and best_overlap >= 0.3 * min(len(new_set), len(old_members[best_old])):
                inherit = True
            cid = best_old if (inherit and best_old not in used_ids) else cluster_id_for(c["cover"])
            if cid in used_ids:
                cid = cluster_id_for(c["cover"])
            used_ids.add(cid)
            name = old_names.get(best_old) if inherit and best_old else None
            conn.execute(
                "INSERT INTO clusters(id, name, cover_face_id, face_count, updated_at) VALUES (?,?,?,?,?)",
                (cid, name, c["cover"], c["count"], now),
            )
            conn.executemany(
                "INSERT OR IGNORE INTO cluster_members(cluster_id, face_id) VALUES (?,?)",
                [(cid, fid) for fid in c["members"]],
            )
    db.set_meta("clusters_stale", "0")
    db.set_meta("clusters_updated_at", str(now))
    return {
        "clusters": len(kept),
        "faces_grouped": sum(c["count"] for c in kept),
        "faces_unassigned": len(candidates) - sum(c["count"] for c in kept),
        "owner_faces_excluded": len(excluded_ids),
        "enrolled_faces_excluded": len(excluded_ids),
        "updated_at": now,
    }


def list_people(db: Database, matches: MatchService | None = None) -> dict[str, Any]:
    enrolled_people: list[dict[str, Any]] = []
    if matches is not None:
        data = matches.matches()
        for p in matches.people_list(include_samples=False):
            if not p["enrolled"]:
                continue
            # Count strong faces for this person (for the card subtitle).
            face_count = 0
            for m in data["photos"].values():
                for f in m["faces"]:
                    if any(x["person_id"] == p["id"] and x["classification"] == "strong" for x in f.get("matches", [])):
                        face_count += 1
            enrolled_people.append({
                "id": p["id"], "name": p["name"], "display_name": p["name"], "named": True,
                "kind": "enrolled", "is_owner": p["is_owner"], "color": p["color"],
                "cover_url": p["cover_url"], "face_count": face_count,
                "photo_count": p["photo_count"], "possible_count": p["possible_count"],
                "sample_count": p["sample_count"], "summary": p["summary"],
                "feedback": p.get("feedback", {}),
            })

    rows = db.query(
        """SELECT c.id, c.name, c.updated_at,
                  COUNT(f.id) AS active_faces,
                  (SELECT cm2.face_id FROM cluster_members cm2
                     JOIN faces f2 ON f2.id = cm2.face_id
                     JOIN photos p2 ON p2.id = f2.photo_id
                    WHERE cm2.cluster_id = c.id AND p2.missing = 0 AND p2.status = 'indexed'
                    ORDER BY f2.quality DESC LIMIT 1) AS cover_face_id,
                  (SELECT COUNT(DISTINCT f2.photo_id) FROM cluster_members cm2
                     JOIN faces f2 ON f2.id = cm2.face_id
                     JOIN photos p2 ON p2.id = f2.photo_id
                    WHERE cm2.cluster_id = c.id AND p2.missing = 0 AND p2.status = 'indexed') AS photo_count
             FROM clusters c
             JOIN cluster_members cm ON cm.cluster_id = c.id
             JOIN faces f ON f.id = cm.face_id
             JOIN photos p ON p.id = f.photo_id AND p.missing = 0 AND p.status = 'indexed'
            GROUP BY c.id
            HAVING active_faces > 0
            ORDER BY active_faces DESC, c.updated_at DESC"""
    )
    people = []
    for i, r in enumerate(rows):
        d = dict(r)
        d["display_name"] = d["name"] or f"Person {i + 1}"
        d["named"] = bool(d["name"])
        d["kind"] = "cluster"
        d["is_owner"] = False
        d["cover_url"] = f"/api/faces/{d['cover_face_id']}/thumb" if d["cover_face_id"] else None
        d["face_count"] = int(d.pop("active_faces"))
        d["photo_count"] = int(d["photo_count"] or 0)
        d.pop("cover_face_id", None)
        people.append(d)
    updated_raw = db.get_meta("clusters_updated_at")
    return {
        "people": people,
        "enrolled_people": enrolled_people,
        "stale": db.get_meta("clusters_stale", "1") == "1",
        "updated_at": float(updated_raw) if updated_raw else None,
    }


def rename_person(db: Database, cluster_id: str, name: str | None) -> dict[str, Any]:
    row = db.query_one("SELECT id FROM clusters WHERE id = ?", (cluster_id,))
    if not row:
        raise KeyError("Person not found")
    clean = (name or "").strip()[:40] or None
    db.execute("UPDATE clusters SET name = ?, updated_at = ? WHERE id = ?", (clean, time.time(), cluster_id))
    return {"id": cluster_id, "name": clean}


def delete_cluster(db: Database, cluster_id: str) -> dict[str, Any]:
    row = db.query_one("SELECT id, name FROM clusters WHERE id = ?", (cluster_id,))
    if not row:
        raise KeyError("Person not found")
    db.execute("DELETE FROM clusters WHERE id = ?", (cluster_id,))
    return {"deleted": cluster_id, "name": row["name"]}


def cluster_faces(db: Database, cluster_id: str) -> dict[str, Any]:
    cluster = db.query_one("SELECT id, name FROM clusters WHERE id = ?", (cluster_id,))
    if not cluster:
        raise KeyError("Person not found")
    rows = db.query(
        "SELECT f.id, f.quality, f.photo_id, p.filename FROM cluster_members cm "
        "JOIN faces f ON f.id = cm.face_id JOIN photos p ON p.id = f.photo_id "
        "WHERE cm.cluster_id = ? AND p.missing = 0 AND p.status = 'indexed' "
        "ORDER BY f.quality DESC",
        (cluster_id,),
    )
    return {
        "id": cluster_id, "name": cluster["name"],
        "faces": [{
            "id": r["id"], "quality": round(float(r["quality"] or 0), 1), "photo_id": r["photo_id"],
            "filename": r["filename"], "thumb_url": f"/api/faces/{r['id']}/thumb",
        } for r in rows],
    }


def split_cluster(db: Database, cluster_id: str, face_ids: list[str], name: str | None = None) -> dict[str, Any]:
    """Move selected faces out of a cluster into a new cluster."""
    cluster = db.query_one("SELECT * FROM clusters WHERE id = ?", (cluster_id,))
    if not cluster:
        raise KeyError("Person not found")
    members = {r["face_id"] for r in db.query("SELECT face_id FROM cluster_members WHERE cluster_id = ?", (cluster_id,))}
    selected = {str(f) for f in face_ids if str(f) in members}
    if not selected:
        raise ValueError("Choose at least one face to split off.")
    remaining = members - selected
    if not remaining:
        raise ValueError("Leave at least one face in the original group.")
    placeholders = ",".join("?" for _ in selected)
    cover_row = db.query_one(
        f"SELECT id FROM faces WHERE id IN ({placeholders}) ORDER BY quality DESC LIMIT 1", tuple(selected)
    )
    cover = cover_row["id"] if cover_row else next(iter(selected))
    new_id = "c_" + hashlib.sha1(f"split:{cluster_id}:{uuid.uuid4().hex}".encode("utf-8")).hexdigest()[:12]
    clean = (name or "").strip()[:40] or None
    now = time.time()
    with db.transaction() as conn:
        conn.executemany(
            "DELETE FROM cluster_members WHERE cluster_id = ? AND face_id = ?",
            [(cluster_id, fid) for fid in selected],
        )
        conn.execute(
            "INSERT INTO clusters(id, name, cover_face_id, face_count, updated_at) VALUES (?,?,?,?,?)",
            (new_id, clean, cover, len(selected), now),
        )
        conn.executemany(
            "INSERT OR IGNORE INTO cluster_members(cluster_id, face_id) VALUES (?,?)",
            [(new_id, fid) for fid in selected],
        )
        conn.execute(
            "UPDATE clusters SET face_count = ?, updated_at = ? WHERE id = ?",
            (len(remaining), now, cluster_id),
        )
    return {"source": cluster_id, "new_cluster": new_id, "moved": len(selected), "remaining": len(remaining)}


def merge_clusters(db: Database, source_id: str, target_id: str) -> dict[str, Any]:
    if source_id == target_id:
        raise ValueError("Choose two different people to merge.")
    source = db.query_one("SELECT id, name FROM clusters WHERE id = ?", (source_id,))
    target = db.query_one("SELECT id, name FROM clusters WHERE id = ?", (target_id,))
    if not source or not target:
        raise KeyError("Person not found")
    now = time.time()
    with db.transaction() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO cluster_members(cluster_id, face_id) "
            "SELECT ?, face_id FROM cluster_members WHERE cluster_id = ?",
            (target_id, source_id),
        )
        conn.execute("DELETE FROM clusters WHERE id = ?", (source_id,))
        count = conn.execute("SELECT COUNT(*) FROM cluster_members WHERE cluster_id = ?", (target_id,)).fetchone()[0]
        conn.execute("UPDATE clusters SET face_count = ?, updated_at = ? WHERE id = ?", (int(count), now, target_id))
    return {"merged": source_id, "into": target_id, "name": target["name"], "face_count": int(count)}


def promote_cluster(db: Database, matches: MatchService, cluster_id: str, name: str | None = None) -> dict[str, Any]:
    """Turn a discovered cluster into an enrolled person with its best faces as samples."""
    cluster = db.query_one("SELECT * FROM clusters WHERE id = ?", (cluster_id,))
    if not cluster:
        raise KeyError("Person not found")
    clean = (name or cluster["name"] or "").strip()[:40]
    if not clean:
        raise ValueError("Enter a name for this person.")
    dup = db.query_one("SELECT id FROM people WHERE lower(name) = lower(?)", (clean,))
    if dup:
        raise ValueError(f"A person named “{clean}” already exists. Pick a different name.")
    members = db.query(
        "SELECT f.id, f.quality, f.det_score, f.embedding, f.thumb FROM cluster_members cm "
        "JOIN faces f ON f.id = cm.face_id JOIN photos p ON p.id = f.photo_id "
        "WHERE cm.cluster_id = ? AND p.missing = 0 AND p.status = 'indexed' "
        "ORDER BY f.quality DESC LIMIT ?",
        (cluster_id, MAX_PROMOTE_SAMPLES),
    )
    if not members:
        raise ValueError("This person has no available faces to enroll.")
    person = matches.create_person(clean)
    pid = person["id"]
    now = time.time()
    paths = matches.paths
    paths.selfies_dir.mkdir(parents=True, exist_ok=True)
    rows = []
    for m in members:
        sid = uuid.uuid4().hex[:16]
        thumb_path = paths.selfies_dir / f"{sid}_face.jpg"
        src_thumb = paths.faces_dir / f"{m['id']}.jpg"
        try:
            if src_thumb.is_file():
                shutil.copyfile(src_thumb, thumb_path)
            else:
                thumb_path = None  # type: ignore[assignment]
        except OSError:
            thumb_path = None  # type: ignore[assignment]
        rows.append((
            sid, pid, None, str(thumb_path) if thumb_path else None,
            float(m["quality"] or 0), float(m["det_score"] or 0), embedding_to_bytes(bytes_to_embedding(m["embedding"])),
            json.dumps({"source": "cluster", "face_id": m["id"]}), now,
        ))
    with db.transaction() as conn:
        conn.executemany(
            "INSERT INTO person_samples(id, person_id, image_path, thumb_path, quality, det_score, embedding, metrics, created_at) "
            "VALUES (?,?,?,?,?,?,?,?,?)", rows,
        )
        conn.execute("UPDATE people SET updated_at = ?, version = version + 1 WHERE id = ?", (now, pid))
        conn.execute("DELETE FROM clusters WHERE id = ?", (cluster_id,))
    matches.invalidate()
    stats = recompute_clusters(db, matches)
    return {"person": matches.person_info(pid), "clusters": stats}
