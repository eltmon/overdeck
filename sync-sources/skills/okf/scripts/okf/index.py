"""The derived search index: <bundle>/.okf-index/okf.db, refreshed before every query.

open_index compares the stored (mtime_ns, size) of each concept file with the
disk and re-reads only what changed (PRD OKF-3 §5.2, D4). A file whose mtime is
within RACY_WINDOW_NS of the last refresh is re-hashed anyway, because an edit
inside the same clock tick keeps the mtime (git's "racily clean" rule). A
re-read file is re-parsed only when its SHA-256 changed.

Repair rules: an index without schema_version "2", or one SQLite cannot read
("file is not a database"), is deleted and rebuilt. An OperationalError (locked,
busy, read-only, disk I/O) never deletes anything; like an unwritable bundle, it
gets an in-memory index for that call (IndexRefresh.path is None).

The index stores every concept, Sources included (is_source = 1); queries
exclude Sources in SQL (PRD D3).
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
from pathlib import Path
import sqlite3
import time
from typing import Any, Sequence

from okf.config import load_config
from okf.frontmatter import normalized_content_hash
from okf.model import _status, trust_tier
from okf.walk import WalkError, iter_concept_paths, parse_file

INDEX_DIR = ".okf-index"
INDEX_NAME = "okf.db"
SCHEMA_VERSION = "2"
RACY_WINDOW_NS = 2_000_000_000
BUSY_TIMEOUT_S = 10.0

SCHEMA = f"""
BEGIN IMMEDIATE;
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE files (path TEXT PRIMARY KEY, mtime_ns INTEGER NOT NULL, size INTEGER NOT NULL,
                    sha256 TEXT NOT NULL, error_code TEXT, error_message TEXT);
CREATE TABLE concepts (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
                       type TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
                       status TEXT NOT NULL, trust_tier TEXT NOT NULL, is_source INTEGER NOT NULL,
                       body TEXT NOT NULL, content_hash TEXT NOT NULL);
CREATE VIRTUAL TABLE concepts_fts USING fts5(id, title, description, body, tokenize='porter unicode61');
INSERT INTO meta (key, value) VALUES ('schema_version', '{SCHEMA_VERSION}');
COMMIT;
"""


@dataclass(frozen=True)
class IndexRefresh:
    path: Path | None  # None: in-memory index (bundle not writable, or the DB is locked)
    rebuilt: bool  # the DB was created from scratch
    added: int
    updated: int
    removed: int
    hashed: int  # files whose bytes were read and hashed in this refresh
    errors: tuple[WalkError, ...]  # files currently in the index that do not parse


def index_path(bundle_root: Path) -> Path:
    return bundle_root / INDEX_DIR / INDEX_NAME


def concept_title(frontmatter: dict[str, Any], concept_id: str) -> str:
    return str(frontmatter.get("title") or concept_id.rsplit("/", 1)[-1].replace("-", " ").title())


def concept_description(frontmatter: dict[str, Any]) -> str:
    return str(frontmatter.get("description") or "")


def is_source(frontmatter: dict[str, Any]) -> bool:
    return str(frontmatter.get("type") or "").strip().casefold() == "source"


def _connect(target: str | Path) -> sqlite3.Connection:
    conn = sqlite3.connect(target, timeout=BUSY_TIMEOUT_S, isolation_level=None)
    conn.row_factory = sqlite3.Row
    return conn


def _schema_version(conn: sqlite3.Connection) -> str | None:
    if conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").fetchone() is None:
        return None
    row = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
    return None if row is None else str(row[0])


def _open_file(path: Path) -> tuple[sqlite3.Connection, bool]:
    """Open the on-disk index, deleting it when its schema is old or SQLite cannot read it.

    OperationalError and OSError propagate (the caller falls back to memory).
    """
    for _attempt in range(2):
        fresh = not path.exists()
        conn = _connect(path)
        try:
            if fresh:
                conn.executescript(SCHEMA)
                return conn, True
            if _schema_version(conn) == SCHEMA_VERSION:
                return conn, False
        except sqlite3.OperationalError:  # before DatabaseError: it is a subclass
            conn.close()
            raise
        except sqlite3.DatabaseError:
            pass
        conn.close()
        path.unlink()
    raise sqlite3.OperationalError(f"cannot recreate {path}")


def _upsert_concept(conn: sqlite3.Connection, relative: str, document: Any) -> None:
    frontmatter = document.frontmatter
    title = concept_title(frontmatter, document.concept_id)
    description = concept_description(frontmatter)
    values = (
        document.concept_id,
        relative,
        str(frontmatter.get("type") or ""),
        title,
        description,
        _status(frontmatter.get("status")),
        trust_tier(frontmatter),
        int(is_source(frontmatter)),
        document.body,
        normalized_content_hash(frontmatter, document.body),
    )
    row = conn.execute("SELECT rowid FROM concepts WHERE path = ?", (relative,)).fetchone()
    if row is None:
        rowid = conn.execute(
            "INSERT INTO concepts (id, path, type, title, description, status, trust_tier, is_source, body, content_hash)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            values,
        ).lastrowid
    else:
        rowid = row[0]
        conn.execute(
            "UPDATE concepts SET id = ?, path = ?, type = ?, title = ?, description = ?, status = ?, trust_tier = ?,"
            " is_source = ?, body = ?, content_hash = ? WHERE rowid = ?",
            (*values, rowid),
        )
        conn.execute("DELETE FROM concepts_fts WHERE rowid = ?", (rowid,))
    conn.execute(
        "INSERT INTO concepts_fts (rowid, id, title, description, body) VALUES (?, ?, ?, ?, ?)",
        (rowid, document.concept_id, title, description, document.body),
    )


def _delete_concept(conn: sqlite3.Connection, relative: str) -> None:
    row = conn.execute("SELECT rowid FROM concepts WHERE path = ?", (relative,)).fetchone()
    if row is not None:
        conn.execute("DELETE FROM concepts_fts WHERE rowid = ?", (row[0],))
        conn.execute("DELETE FROM concepts WHERE rowid = ?", (row[0],))


def _refresh(conn: sqlite3.Connection, root: Path, globs: Sequence[str], path: Path | None, rebuilt: bool) -> IndexRefresh:
    added = updated = removed = hashed = 0
    conn.execute("BEGIN IMMEDIATE")
    try:
        row = conn.execute("SELECT value FROM meta WHERE key = 'refreshed_at_ns'").fetchone()
        refreshed_at_ns = int(row[0]) if row is not None else 0
        stored = {
            item["path"]: item
            for item in conn.execute("SELECT path, mtime_ns, size, sha256 FROM files").fetchall()
        }
        current = {candidate.relative_to(root).as_posix(): candidate for candidate in iter_concept_paths(root, ignore_globs=globs)}

        for relative in sorted(set(stored) - set(current)):
            conn.execute("DELETE FROM files WHERE path = ?", (relative,))
            _delete_concept(conn, relative)
            removed += 1

        for relative, file_path in sorted(current.items()):
            previous = stored.get(relative)
            try:
                st = file_path.stat()
                if (
                    previous is not None
                    and previous["mtime_ns"] == st.st_mtime_ns
                    and previous["size"] == st.st_size
                    and st.st_mtime_ns < refreshed_at_ns - RACY_WINDOW_NS
                ):
                    continue
                data = file_path.read_bytes()
            except OSError as error:
                parsed: Any = WalkError("E_READ", relative, error.strerror or str(error))
                st_values = (0, 0)
                sha = ""
            else:
                hashed += 1
                sha = hashlib.sha256(data).hexdigest()
                st_values = (st.st_mtime_ns, st.st_size)
                if previous is not None and previous["sha256"] == sha:
                    conn.execute("UPDATE files SET mtime_ns = ?, size = ? WHERE path = ?", (*st_values, relative))
                    continue
                parsed = parse_file(root, file_path)

            if isinstance(parsed, WalkError):
                error_fields: tuple[str | None, str | None] = (parsed.code, parsed.message)
                _delete_concept(conn, relative)
            else:
                error_fields = (None, None)
                _upsert_concept(conn, relative, parsed)
            conn.execute(
                "INSERT OR REPLACE INTO files (path, mtime_ns, size, sha256, error_code, error_message) VALUES (?, ?, ?, ?, ?, ?)",
                (relative, *st_values, sha, *error_fields),
            )
            if previous is None:
                added += 1
            else:
                updated += 1

        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('refreshed_at_ns', ?)",
            (str(time.time_ns()),),
        )
        errors = tuple(
            WalkError(item["error_code"], item["path"], item["error_message"] or "")
            for item in conn.execute(
                "SELECT path, error_code, error_message FROM files WHERE error_code IS NOT NULL ORDER BY path"
            ).fetchall()
        )
        conn.execute("COMMIT")
    except BaseException:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    return IndexRefresh(path=path, rebuilt=rebuilt, added=added, updated=updated, removed=removed, hashed=hashed, errors=errors)


def _memory_index(root: Path, globs: Sequence[str]) -> tuple[sqlite3.Connection, IndexRefresh]:
    conn = _connect(":memory:")
    conn.executescript(SCHEMA)
    return conn, _refresh(conn, root, globs, None, True)


def open_index(
    bundle_root: Path,
    *,
    ignore_globs: Sequence[str] | None = None,
    force_rebuild: bool = False,
) -> tuple[sqlite3.Connection, IndexRefresh]:
    """Open (creating or repairing) the index, refresh it, return a connection with row_factory=sqlite3.Row.

    The caller closes the connection.
    """
    root = bundle_root.resolve()
    globs = load_config(root).ignore if ignore_globs is None else ignore_globs
    path = index_path(root)
    for attempt in range(2):
        conn: sqlite3.Connection | None = None
        try:
            if force_rebuild and attempt == 0 and path.exists():
                path.unlink()
            path.parent.mkdir(parents=True, exist_ok=True)
            conn, rebuilt = _open_file(path)
            return conn, _refresh(conn, root, globs, path, rebuilt)
        except (OSError, sqlite3.OperationalError):  # before DatabaseError: never delete a locked or read-only DB
            if conn is not None:
                conn.close()
            break
        except sqlite3.DatabaseError:  # SQLite cannot read the file: delete it and build again once
            if conn is not None:
                conn.close()
            try:
                path.unlink()
            except OSError:
                break
    return _memory_index(root, globs)
