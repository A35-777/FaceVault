"""SQLite storage for FaceVault (thread-local connections, WAL mode)."""
from __future__ import annotations

import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterable, Iterator, Sequence

SCHEMA = """
CREATE TABLE IF NOT EXISTS sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'local',
    provider TEXT NOT NULL DEFAULT 'local',
    path TEXT NOT NULL,
    cache_path TEXT,
    created_at REAL NOT NULL,
    last_scan REAL,
    status TEXT NOT NULL DEFAULT 'ready',
    error TEXT,
    UNIQUE(kind, path)
);

CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    path TEXT NOT NULL,
    remote_path TEXT,
    filename TEXT NOT NULL,
    ext TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    mtime REAL NOT NULL DEFAULT 0,
    taken_at REAL,
    indexed_at REAL,
    width INTEGER,
    height INTEGER,
    face_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'indexed',
    error TEXT,
    missing INTEGER NOT NULL DEFAULT 0,
    indexed_mtime REAL,
    indexed_size INTEGER,
    phash TEXT,
    blur_score REAL,
    quality_score REAL,
    UNIQUE(source_id, rel_path)
);
CREATE INDEX IF NOT EXISTS idx_photos_source ON photos(source_id);
CREATE INDEX IF NOT EXISTS idx_photos_missing ON photos(missing, status);
CREATE INDEX IF NOT EXISTS idx_photos_taken ON photos(taken_at);

CREATE TABLE IF NOT EXISTS faces (
    id TEXT PRIMARY KEY,
    photo_id TEXT NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    face_index INTEGER NOT NULL DEFAULT 0,
    x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
    det_score REAL NOT NULL DEFAULT 0,
    quality REAL NOT NULL DEFAULT 0,
    blur REAL NOT NULL DEFAULT 0,
    embedding BLOB NOT NULL,
    thumb TEXT,
    embedding_version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_faces_photo ON faces(photo_id);

CREATE TABLE IF NOT EXISTS profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL DEFAULT 'Me',
    threshold REAL NOT NULL DEFAULT 0.42,
    soft_threshold REAL NOT NULL DEFAULT 0.34,
    created_at REAL,
    updated_at REAL,
    version INTEGER NOT NULL DEFAULT 1
);
INSERT OR IGNORE INTO profile (id, name, created_at, updated_at) VALUES (1, 'Me', strftime('%s','now'), strftime('%s','now'));

CREATE TABLE IF NOT EXISTS profile_samples (
    id TEXT PRIMARY KEY,
    profile_id INTEGER NOT NULL DEFAULT 1 REFERENCES profile(id) ON DELETE CASCADE,
    image_path TEXT,
    thumb_path TEXT,
    quality REAL NOT NULL DEFAULT 0,
    det_score REAL NOT NULL DEFAULT 0,
    embedding BLOB NOT NULL,
    metrics TEXT,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS people (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_owner INTEGER NOT NULL DEFAULT 0,
    color TEXT NOT NULL DEFAULT '#534CF5',
    threshold REAL,
    soft_threshold REAL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_people_owner ON people(is_owner);

CREATE TABLE IF NOT EXISTS person_samples (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    image_path TEXT,
    thumb_path TEXT,
    quality REAL NOT NULL DEFAULT 0,
    det_score REAL NOT NULL DEFAULT 0,
    embedding BLOB NOT NULL,
    metrics TEXT,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_person_samples_person ON person_samples(person_id);

CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    photo_id TEXT,
    face_id TEXT,
    label TEXT NOT NULL,
    sample_id TEXT,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_person ON feedback(person_id);
CREATE INDEX IF NOT EXISTS idx_feedback_face ON feedback(face_id);

CREATE TABLE IF NOT EXISTS batches (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    created_at REAL NOT NULL,
    item_count INTEGER NOT NULL DEFAULT 0,
    total_size INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    restored_at REAL,
    purged_at REAL,
    note TEXT
);

CREATE TABLE IF NOT EXISTS batch_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    photo_id TEXT,
    action TEXT NOT NULL,
    filename TEXT,
    original_path TEXT,
    trash_path TEXT,
    remote_original TEXT,
    remote_trash TEXT,
    restored INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_batch_items_batch ON batch_items(batch_id);

CREATE TABLE IF NOT EXISTS clusters (
    id TEXT PRIMARY KEY,
    name TEXT,
    cover_face_id TEXT,
    face_count INTEGER NOT NULL DEFAULT 0,
    updated_at REAL
);

CREATE TABLE IF NOT EXISTS cluster_members (
    cluster_id TEXT NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
    face_id TEXT NOT NULL REFERENCES faces(id) ON DELETE CASCADE,
    PRIMARY KEY (cluster_id, face_id)
);
CREATE INDEX IF NOT EXISTS idx_cluster_members_face ON cluster_members(face_id);

CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
);
"""


class Database:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._local = threading.local()
        self._write_lock = threading.RLock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.path), timeout=30.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 30000")
        conn.execute("PRAGMA synchronous = NORMAL")
        return conn

    @property
    def conn(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = self._connect()
            self._local.conn = conn
        return conn

    def _init_schema(self) -> None:
        conn = self._connect()
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(SCHEMA)
            self._migrate(conn)
            conn.commit()
        finally:
            conn.close()

    def _migrate(self, conn: sqlite3.Connection) -> None:
        """Bring databases created by older FaceVault versions up to date.

        The original app only knew one face profile ("Me").  Multi-person support
        stores every enrolled person in ``people`` and their samples in
        ``person_samples``.  Existing profile samples are copied once, so users
        keep their enrolled face and every existing photo match after upgrading.
        """
        face_cols = {row[1] for row in conn.execute("PRAGMA table_info(faces)").fetchall()}
        if "embedding_version" not in face_cols:
            conn.execute("ALTER TABLE faces ADD COLUMN embedding_version INTEGER NOT NULL DEFAULT 1")
        photo_cols = {row[1] for row in conn.execute("PRAGMA table_info(photos)").fetchall()}
        for col, ddl in (
            ("phash", "ALTER TABLE photos ADD COLUMN phash TEXT"),
            ("blur_score", "ALTER TABLE photos ADD COLUMN blur_score REAL"),
            ("quality_score", "ALTER TABLE photos ADD COLUMN quality_score REAL"),
        ):
            if col not in photo_cols:
                conn.execute(ddl)

        owner = conn.execute("SELECT * FROM people WHERE is_owner = 1 ORDER BY created_at LIMIT 1").fetchone()
        if owner is None:
            profile = conn.execute("SELECT * FROM profile WHERE id = 1").fetchone()
            name = (profile["name"] if profile else None) or "Me"
            now_ts = time.time()
            conn.execute(
                "INSERT OR IGNORE INTO people(id, name, is_owner, color, created_at, updated_at, version) "
                "VALUES ('p_owner', ?, 1, '#534CF5', ?, ?, 1)",
                (name, now_ts, now_ts),
            )
            owner = conn.execute("SELECT * FROM people WHERE id = 'p_owner'").fetchone()
        owner_id = owner["id"]
        # Copy legacy samples that have not been migrated yet.  INSERT OR IGNORE
        # makes this safe to run on every startup.
        conn.execute(
            "INSERT OR IGNORE INTO person_samples(id, person_id, image_path, thumb_path, quality, det_score, embedding, metrics, created_at) "
            "SELECT id, ?, image_path, thumb_path, quality, det_score, embedding, metrics, created_at "
            "FROM profile_samples WHERE profile_id = 1",
            (owner_id,),
        )
        conn.execute(
            "INSERT INTO meta(key, value) VALUES('owner_person_id', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (owner_id,),
        )

    def execute(self, sql: str, params: Sequence[Any] | dict[str, Any] = ()) -> sqlite3.Cursor:
        with self._write_lock:
            conn = self.conn
            cur = conn.execute(sql, params)
            conn.commit()
            return cur

    def executemany(self, sql: str, seq: Iterable[Sequence[Any]]) -> None:
        with self._write_lock:
            conn = self.conn
            conn.executemany(sql, seq)
            conn.commit()

    def query(self, sql: str, params: Sequence[Any] | dict[str, Any] = ()) -> list[sqlite3.Row]:
        return self.conn.execute(sql, params).fetchall()

    def query_one(self, sql: str, params: Sequence[Any] | dict[str, Any] = ()) -> sqlite3.Row | None:
        return self.conn.execute(sql, params).fetchone()

    def scalar(self, sql: str, params: Sequence[Any] | dict[str, Any] = (), default: Any = None) -> Any:
        row = self.query_one(sql, params)
        if row is None:
            return default
        return row[0]

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        """Serialized write transaction. Keep the block short and free of slow I/O."""
        with self._write_lock:
            conn = self.conn
            try:
                conn.execute("BEGIN IMMEDIATE")
                yield conn
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    # meta helpers
    def get_meta(self, key: str, default: str | None = None) -> str | None:
        row = self.query_one("SELECT value FROM meta WHERE key = ?", (key,))
        return row["value"] if row else default

    def set_meta(self, key: str, value: str) -> None:
        self.execute(
            "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )

    def close_thread_connection(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            conn.close()
            self._local.conn = None


def now() -> float:
    return time.time()
