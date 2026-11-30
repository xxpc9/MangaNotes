"""SQLite storage: one file, data/manga_notes.db, WAL mode.

Only extracted data is stored: boxes (fractions of the image's natural size), readings, translations, URLs and the
image's SHA-256. Never image bytes. Each thread (the API's worker threads, the GPU worker) has its own connection,
opened on first use and kept: threads never share one. Opening and closing a connection per call was slow (about
8 ms each on Windows), because closing the last connection to a WAL database makes SQLite checkpoint and delete the
-wal and -shm files every time.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Iterator
from urllib.parse import urlsplit

SCHEMA_VERSION = 2

# Older databases are brought up to date on open. Each step only adds; nothing existing is changed or removed.
MIGRATIONS = {
    # 2: each result records the languages it was translated from and into (null for older results)
    2: "ALTER TABLE results ADD COLUMN source_language TEXT; ALTER TABLE results ADD COLUMN target_language TEXT;",
}

SCHEMA = """
CREATE TABLE images (
    id INTEGER PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    first_seen TEXT NOT NULL
);
CREATE TABLE image_urls (
    url TEXT PRIMARY KEY,
    image_id INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
    page_url TEXT,
    last_seen TEXT NOT NULL
);
CREATE TABLE results (
    id INTEGER PRIMARY KEY,
    image_id INTEGER NOT NULL REFERENCES images(id) ON DELETE CASCADE,
    detector TEXT, ocr_a TEXT, ocr_b TEXT, ocr_c TEXT,
    llm_model TEXT, llm_profile TEXT, prompt_version TEXT,
    timings_json TEXT,
    error TEXT,                      -- the LLM step failed: blocks keep their readings, translations stay empty
    created TEXT NOT NULL,
    source_language TEXT,            -- as chosen for the job ("auto": the LLM told it from the text)
    target_language TEXT
);
CREATE INDEX results_image ON results(image_id, id);
CREATE TABLE blocks (
    id INTEGER PRIMARY KEY,
    result_id INTEGER NOT NULL REFERENCES results(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,            -- reading order, from 1
    x1 REAL NOT NULL, y1 REAL NOT NULL, x2 REAL NOT NULL, y2 REAL NOT NULL,
    vertical INTEGER NOT NULL,
    label TEXT,
    speaker INTEGER,
    ocr_a_text TEXT, ocr_b_text TEXT, ocr_c_text TEXT,
    source_text TEXT, translation_text TEXT,
    failed INTEGER NOT NULL DEFAULT 0,
    edited_source TEXT, edited_at TEXT,
    deleted_at TEXT                  -- hidden by the user; restorable
);
CREATE INDEX blocks_result ON blocks(result_id, idx);
CREATE TABLE series (id INTEGER PRIMARY KEY, name TEXT NOT NULL, site_pattern TEXT);
CREATE TABLE glossary (
    id INTEGER PRIMARY KEY,
    series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    source TEXT NOT NULL, target TEXT NOT NULL, note TEXT
);
CREATE TABLE page_context (
    id INTEGER PRIMARY KEY,
    series_id INTEGER REFERENCES series(id) ON DELETE CASCADE,
    image_id INTEGER REFERENCES images(id) ON DELETE CASCADE,
    page_url TEXT, order_hint REAL, summary TEXT
);
CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    image_id INTEGER REFERENCES images(id) ON DELETE SET NULL,
    image_url TEXT, page_url TEXT, page_title TEXT,
    state TEXT NOT NULL,             -- queued, running, done, failed, cancelled, interrupted
    stage TEXT,
    settings_json TEXT,
    error TEXT,
    timings_json TEXT,
    created TEXT NOT NULL,
    finished TEXT
);
CREATE TABLE snips (
    id INTEGER PRIMARY KEY,
    page_url TEXT, anchor_json TEXT, blocks_json TEXT,
    created TEXT NOT NULL
);
CREATE TABLE presets (name TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, json TEXT NOT NULL);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def site_of(url: str | None) -> str:
    """The site an address belongs to: its host name, for http(s) addresses only (else "")."""
    if not url or not url[:5].lower().startswith(("http:", "https")):
        return ""
    try:
        return (urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""


class Database:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._local = threading.local()  # this database's connection in each thread
        with self._tx() as c:
            c.execute("PRAGMA journal_mode=WAL")
            version = c.execute("PRAGMA user_version").fetchone()[0]
            if version == 0:
                c.executescript(SCHEMA)
                c.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            elif version > SCHEMA_VERSION:
                raise RuntimeError(f"{self.path} has schema {version}, newer than this backend ({SCHEMA_VERSION})")
            else:
                for step in range(version + 1, SCHEMA_VERSION + 1):
                    for statement in filter(str.strip, MIGRATIONS[step].split(";")):
                        c.execute(statement)
                    c.execute(f"PRAGMA user_version = {step}")

    def _connection(self) -> sqlite3.Connection:
        """This thread's connection, opened on first use. It closes when the thread ends or the Database goes."""
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(self.path, timeout=30)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys = ON")
            # WAL's usual setting: a commit no longer waits for the disk each time; the database still can't be
            # corrupted, and only a power cut right after a commit could lose that last change
            conn.execute("PRAGMA synchronous = NORMAL")
            # with connections kept open, SQLite reuses the -wal file instead of deleting it: trimmed back to this
            # size after each checkpoint (otherwise it stays at its largest, ~4 MB, beside a much smaller database)
            conn.execute("PRAGMA journal_size_limit = 1048576")
            self._local.conn = conn
        return conn

    def checkpoint(self) -> None:
        """Folds the -wal file back into the database and empties it (the backend stopping): one tidy file on disk."""
        try:
            self._connection().execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.Error:
            pass  # best effort: SQLite does it on its own the next time the database opens

    @contextmanager
    def _tx(self) -> Iterator[sqlite3.Connection]:
        """One transaction: committed at the end, rolled back on any error."""
        conn = self._connection()
        try:
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise

    # ------------------------------------------------------------ images and lookups

    def image_for_url(self, url: str) -> int | None:
        with self._tx() as c:
            row = c.execute("SELECT image_id FROM image_urls WHERE url = ?", (url,)).fetchone()
            if row:
                c.execute("UPDATE image_urls SET last_seen = ? WHERE url = ?", (now(), url))
            return row["image_id"] if row else None

    def image_for_sha(self, sha256: str) -> int | None:
        with self._tx() as c:
            row = c.execute("SELECT id FROM images WHERE sha256 = ?", (sha256,)).fetchone()
            return row["id"] if row else None

    def add_url(self, url: str, image_id: int, page_url: str | None) -> None:
        """Remembers another URL for a known image (mirrors, CDN tokens)."""
        with self._tx() as c:
            c.execute(
                "INSERT INTO image_urls (url, image_id, page_url, last_seen) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(url) DO UPDATE SET image_id = excluded.image_id, page_url = excluded.page_url, "
                "last_seen = excluded.last_seen",
                (url, image_id, page_url, now()),
            )

    def canvas_images(self, site: str) -> list[dict[str, Any]]:
        """A site's saved canvas pages (ids canvas:<site>/<fingerprint>), with their images' sizes: loose lookups."""
        prefix = f"canvas:{site.strip().lower()}/"
        end = prefix[:-1] + chr(ord("/") + 1)  # every text starting with prefix sorts between prefix and this
        with self._tx() as c:
            # a range on the address, the table's key: read through its index, not a scan of every saved address
            rows = c.execute(
                "SELECT image_urls.url, image_urls.image_id, images.width, images.height FROM image_urls "
                "JOIN images ON images.id = image_urls.image_id WHERE image_urls.url >= ? AND image_urls.url < ?",
                (prefix, end),
            ).fetchall()
        return [dict(r) for r in rows]

    def has_result(self, image_id: int) -> bool:
        with self._tx() as c:
            return c.execute("SELECT 1 FROM results WHERE image_id = ? LIMIT 1", (image_id,)).fetchone() is not None

    # ------------------------------------------------------------ results

    def store_result(
        self, *, sha256: str, width: int, height: int, image_url: str | None, page_url: str | None,
        page, settings: dict[str, Any],
    ) -> tuple[int, int]:
        """Stores a pipeline PageResult as the image's newest result. Returns (image_id, result_id)."""
        with self._tx() as c:
            image_id = self._image(c, sha256, width, height, image_url, page_url)
            result_id = self._insert_result(c, image_id, page, settings)
            self._insert_blocks(c, result_id, page.blocks, first_idx=1)
        return image_id, result_id

    def store_snip(
        self, *, sha256: str, width: int, height: int, image_url: str | None, page_url: str | None,
        page, settings: dict[str, Any], crop: tuple[float, float, float, float],
    ) -> tuple[int, int]:
        """
        An image snip's notes join the image's newest result (a new result if it has none), after its other notes
        in reading order. That result's notes centred inside the snipped region are marked deleted (restorable,
        like the user's Delete): the snip read that region again. Returns (image_id, result_id).
        """
        x1, y1, x2, y2 = crop
        with self._tx() as c:
            image_id = self._image(c, sha256, width, height, image_url, page_url)
            row = c.execute("SELECT id FROM results WHERE image_id = ? ORDER BY id DESC LIMIT 1", (image_id,)).fetchone()
            if row is None:
                result_id = self._insert_result(c, image_id, page, settings)
                first = 1
            else:
                result_id = row["id"]
                c.execute(
                    "UPDATE blocks SET deleted_at = ? WHERE result_id = ? AND deleted_at IS NULL "
                    "AND (x1 + x2) / 2 BETWEEN ? AND ? AND (y1 + y2) / 2 BETWEEN ? AND ?",
                    (now(), result_id, x1, x2, y1, y2),
                )
                first = c.execute("SELECT COALESCE(MAX(idx), 0) + 1 FROM blocks WHERE result_id = ?", (result_id,)).fetchone()[0]
            self._insert_blocks(c, result_id, page.blocks, first_idx=first)
        return image_id, result_id

    @staticmethod
    def _image(c: sqlite3.Connection, sha256: str, width: int, height: int, image_url: str | None, page_url: str | None) -> int:
        c.execute(
            "INSERT INTO images (sha256, width, height, first_seen) VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING",
            (sha256, width, height, now()),
        )
        image_id = c.execute("SELECT id FROM images WHERE sha256 = ?", (sha256,)).fetchone()["id"]
        if image_url:
            c.execute(
                "INSERT INTO image_urls (url, image_id, page_url, last_seen) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(url) DO UPDATE SET image_id = excluded.image_id, last_seen = excluded.last_seen",
                (image_url, image_id, page_url, now()),
            )
        return image_id

    @staticmethod
    def _insert_result(c: sqlite3.Connection, image_id: int, page, settings: dict[str, Any]) -> int:
        stats = page.llm_stats or {}
        ocr_c = settings.get("ocr_c") if settings.get("ocr_c_mode") != "off" else None
        return c.execute(
            "INSERT INTO results (image_id, detector, ocr_a, ocr_b, ocr_c, llm_model, llm_profile, "
            "prompt_version, timings_json, error, created, source_language, target_language) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                image_id, settings.get("detector"), settings.get("ocr_a"), settings.get("ocr_b"), ocr_c,
                page.llm_model, stats.get("profile"), settings.get("prompt_version"),
                json.dumps(page.timings), page.error, now(),
                settings.get("source_language"), settings.get("target_language"),
            ),
        ).lastrowid

    @staticmethod
    def _insert_blocks(c: sqlite3.Connection, result_id: int, blocks, first_idx: int) -> None:
        c.executemany(
            "INSERT INTO blocks (result_id, idx, x1, y1, x2, y2, vertical, label, speaker, ocr_a_text, "
            "ocr_b_text, ocr_c_text, source_text, translation_text, failed) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                (
                    result_id, first_idx + i, *b.box, int(b.vertical), b.label, b.speaker, b.ocr_a, b.ocr_b, b.ocr_c,
                    b.source, b.translation, int(b.failed),
                )
                for i, b in enumerate(blocks)
            ],
        )

    def latest_result(self, image_id: int) -> dict[str, Any] | None:
        """The image's newest result with its blocks in reading order (deleted ones included, marked)."""
        with self._tx() as c:
            image = c.execute("SELECT * FROM images WHERE id = ?", (image_id,)).fetchone()
            res = c.execute(
                "SELECT * FROM results WHERE image_id = ? ORDER BY id DESC LIMIT 1", (image_id,)
            ).fetchone()
            if not image or not res:
                return None
            blocks = c.execute("SELECT * FROM blocks WHERE result_id = ? ORDER BY idx", (res["id"],)).fetchall()
        return {
            "image_id": image_id,
            "result_id": res["id"],
            "width": image["width"],
            "height": image["height"],
            "created": res["created"],
            "detector": res["detector"],
            "ocr": {"a": res["ocr_a"], "b": res["ocr_b"], "c": res["ocr_c"]},
            "llm_model": res["llm_model"],
            "llm_profile": res["llm_profile"],
            "source_language": res["source_language"],
            "target_language": res["target_language"],
            "error": res["error"],
            "blocks": [
                {
                    "id": b["id"],
                    "idx": b["idx"],
                    "box": [b["x1"], b["y1"], b["x2"], b["y2"]],
                    "vertical": bool(b["vertical"]),
                    "label": b["label"],
                    "speaker": b["speaker"],
                    "ocr_a": b["ocr_a_text"],
                    "ocr_b": b["ocr_b_text"],
                    "ocr_c": b["ocr_c_text"],
                    "source": b["edited_source"] or b["source_text"],
                    "translation": b["translation_text"],
                    "failed": bool(b["failed"]),
                    "edited": b["edited_source"] is not None,
                    "deleted": b["deleted_at"] is not None,
                }
                for b in blocks
            ],
        }

    # ------------------------------------------------------------ one note (the popup's Edit and Delete)

    def block(self, block_id: int) -> dict[str, Any] | None:
        """A note with the result and image it belongs to, and the result's languages."""
        with self._tx() as c:
            row = c.execute(
                "SELECT b.*, r.image_id, r.source_language, r.target_language "
                "FROM blocks b JOIN results r ON r.id = b.result_id WHERE b.id = ?", (block_id,)
            ).fetchone()
        return dict(row) if row else None

    def result_blocks(self, result_id: int) -> list[dict[str, Any]]:
        with self._tx() as c:
            return [dict(r) for r in c.execute("SELECT * FROM blocks WHERE result_id = ? ORDER BY idx", (result_id,))]

    def edit_block(self, block_id: int, *, source: str | None = None, clear_source: bool = False,
                   deleted: bool | None = None) -> None:
        """The user's correction of the original text (clear_source: back to the model's reading), and Delete/Undo.
        Deleted notes stay in the database, hidden; restorable."""
        with self._tx() as c:
            if source is not None or clear_source:
                c.execute("UPDATE blocks SET edited_source = ?, edited_at = ? WHERE id = ?",
                          (None if clear_source else source, None if clear_source else now(), block_id))
            if deleted is not None:
                c.execute("UPDATE blocks SET deleted_at = ? WHERE id = ?", (now() if deleted else None, block_id))

    def set_block_translation(self, block_id: int, translation: str) -> None:
        with self._tx() as c:
            c.execute("UPDATE blocks SET translation_text = ?, failed = 0 WHERE id = ?", (translation, block_id))

    def restore_notes(self, image_id: int) -> int:
        """Restore deleted notes: of the image's newest result. Returns how many came back."""
        with self._tx() as c:
            row = c.execute("SELECT id FROM results WHERE image_id = ? ORDER BY id DESC LIMIT 1", (image_id,)).fetchone()
            if row is None:
                return 0
            return c.execute("UPDATE blocks SET deleted_at = NULL WHERE result_id = ? AND deleted_at IS NOT NULL",
                             (row["id"],)).rowcount

    def forget_image(self, image_id: int) -> bool:
        """Deletes the image's results, blocks and URLs ("Forget", used before a re-run)."""
        with self._tx() as c:
            return c.execute("DELETE FROM images WHERE id = ?", (image_id,)).rowcount > 0

    # ------------------------------------------------------------ the user's presets (options → Presets)

    def user_presets(self) -> dict[str, dict[str, Any]]:
        """key -> {"name", "base", "fields"}: the fields the user changed, over a built-in preset."""
        with self._tx() as c:
            return {r["name"]: json.loads(r["json"]) for r in c.execute("SELECT name, json FROM presets ORDER BY rowid")}

    def save_user_preset(self, key: str, record: dict[str, Any]) -> None:
        with self._tx() as c:
            c.execute(
                "INSERT INTO presets (name, json) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET json = excluded.json",
                (key, json.dumps(record, ensure_ascii=False)),
            )

    def delete_user_preset(self, key: str) -> bool:
        with self._tx() as c:
            return c.execute("DELETE FROM presets WHERE name = ?", (key,)).rowcount > 0

    # ------------------------------------------------------------ backend settings (changed from the options page)

    def get_setting(self, key: str, default: Any = None) -> Any:
        with self._tx() as c:
            row = c.execute("SELECT json FROM settings WHERE key = ?", (key,)).fetchone()
        return json.loads(row["json"]) if row else default

    def set_setting(self, key: str, value: Any) -> None:
        with self._tx() as c:
            c.execute(
                "INSERT INTO settings (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json",
                (key, json.dumps(value)),
            )

    # ------------------------------------------------------------ storage (options page)

    def storage(self) -> dict[str, int]:
        """File size and row counts for the options page and the Clear all dialog."""
        size = sum(p.stat().st_size for p in (self.path, Path(f"{self.path}-wal")) if p.exists())
        with self._tx() as c:
            def count(sql: str) -> int:
                return c.execute(sql).fetchone()[0]

            return {
                "db_bytes": size,
                "images": count("SELECT COUNT(*) FROM images"),
                "results": count("SELECT COUNT(*) FROM results"),
                "notes": count("SELECT COUNT(*) FROM blocks WHERE deleted_at IS NULL"),
                "jobs": count("SELECT COUNT(*) FROM jobs"),
                "snips": count("SELECT COUNT(*) FROM snips"),
            }

    def clear_notes(self) -> dict[str, int]:
        """
        Clear all notes: deletes rows only, in this database file, in one transaction. Images (cascading to their URLs,
        results, blocks and image-linked page context), job history, snips and page context go; presets, settings,
        series and glossaries stay. Then the file is compacted in place. Returns what was deleted.
        """
        with self._tx() as c:
            deleted = {
                "images": c.execute("DELETE FROM images").rowcount,
                "jobs": c.execute("DELETE FROM jobs").rowcount,
                "snips": c.execute("DELETE FROM snips").rowcount,
                "page_context": c.execute("DELETE FROM page_context").rowcount,
            }
        self._compact()
        return deleted

    def _compact(self) -> None:
        # VACUUM can't run inside a transaction; it rewrites this same file (its temp files go to TEMP, which env.bat
        # points at .scratch\tmp). The checkpoint folds the WAL back in and empties it.
        conn = sqlite3.connect(self.path, timeout=30, isolation_level=None)
        try:
            conn.execute("VACUUM")
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        finally:
            conn.close()

    @staticmethod
    def _site_plan(c: sqlite3.Connection) -> dict[str, dict[str, set[int]]]:
        """Per site (host name): the images seen only there, and those also seen on another site."""
        hosts: dict[int, set[str]] = {}
        for r in c.execute("SELECT url, image_id, page_url FROM image_urls"):
            host = site_of(r["page_url"]) or site_of(r["url"])
            if host:
                hosts.setdefault(r["image_id"], set()).add(host)
        plan: dict[str, dict[str, set[int]]] = {}
        for image_id, sites in hosts.items():
            for host in sites:
                entry = plan.setdefault(host, {"only": set(), "shared": set()})
                entry["only" if len(sites) == 1 else "shared"].add(image_id)
        return plan

    @staticmethod
    def _site_rows(c: sqlite3.Connection, table: str, host: str, image_ids: set[int]) -> list[Any]:
        """Ids of the job or snip rows that belong to a site: its page address is there, or (jobs without one, such as
        a retranslate) the image it worked on is one of the site's images being cleared."""
        key = "id"
        if table == "jobs":
            rows = c.execute("SELECT id, image_id, image_url, page_url FROM jobs").fetchall()
            return [r[key] for r in rows if (site_of(r["page_url"]) or site_of(r["image_url"])) == host
                    or (not r["page_url"] and r["image_id"] in image_ids)]
        rows = c.execute(f"SELECT id, page_url FROM {table}").fetchall()
        return [r[key] for r in rows if site_of(r["page_url"]) == host]

    def sites(self) -> list[dict[str, Any]]:
        """Saved notes grouped by site, for options → Storage; the counts are what Clear notes for that site removes."""
        with self._tx() as c:
            plan = self._site_plan(c)
            seen = {site_of(r[0]) for r in c.execute("SELECT page_url FROM snips UNION SELECT page_url FROM jobs")}
            for host in seen - {""}:  # sites with only snips or job history
                plan.setdefault(host, {"only": set(), "shared": set()})
            # every job and snip row once, with its site (the counts below match _site_rows for each site)
            jobs = [(site_of(r["page_url"]) or site_of(r["image_url"]), r["page_url"], r["image_id"])
                    for r in c.execute("SELECT image_id, image_url, page_url FROM jobs")]
            snip_sites = [site_of(r["page_url"]) for r in c.execute("SELECT page_url FROM snips")]
            out = []
            for host, entry in plan.items():
                only = entry["only"]
                notes = 0
                if only:
                    marks = ",".join("?" * len(only))
                    notes = c.execute(
                        f"SELECT COUNT(*) FROM blocks JOIN results ON results.id = blocks.result_id "
                        f"WHERE blocks.deleted_at IS NULL AND results.image_id IN ({marks})", tuple(only),
                    ).fetchone()[0]
                out.append({
                    "site": host, "images": len(only), "shared": len(entry["shared"]), "notes": notes,
                    "jobs": sum(1 for site, page_url, image_id in jobs
                                if site == host or (not page_url and image_id in only)),
                    "snips": snip_sites.count(host),
                })
        return sorted(out, key=lambda s: (-s["images"], -s["shared"], s["site"]))

    def images_only_on(self, host: str) -> set[int]:
        with self._tx() as c:
            return set(self._site_plan(c).get(host.strip().lower(), {"only": set()})["only"])

    def clear_site(self, host: str) -> dict[str, int]:
        """
        Clear notes for one site: deletes rows only, in this database file, in one transaction. Images seen only on
        this site go (cascading to their URLs, results, blocks and image-linked page context); images also seen on
        another site keep their notes and lose only this site's addresses. The site's job history, snips and page
        context go too. Presets, settings, series and glossaries stay. Then the file is compacted in place.
        """
        host = host.strip().lower()
        with self._tx() as c:
            entry = self._site_plan(c).get(host, {"only": set(), "shared": set()})
            only, shared = entry["only"], entry["shared"]
            jobs = self._site_rows(c, "jobs", host, only)
            snips = self._site_rows(c, "snips", host, only)
            urls = [r["url"] for r in c.execute("SELECT url, page_url FROM image_urls").fetchall()
                    if (site_of(r["page_url"]) or site_of(r["url"])) == host]
            contexts = [r["id"] for r in c.execute("SELECT id, page_url FROM page_context").fetchall()
                        if site_of(r["page_url"]) == host]

            def delete(table: str, column: str, values: Iterable[Any]) -> int:
                return sum(c.execute(f"DELETE FROM {table} WHERE {column} = ?", (v,)).rowcount for v in values)

            deleted = {
                "addresses": delete("image_urls", "url", urls),
                "images": delete("images", "id", only),
                "shared": len(shared),
                "jobs": delete("jobs", "id", jobs),
                "snips": delete("snips", "id", snips),
                "page_context": delete("page_context", "id", contexts),
            }
        self._compact()
        return deleted

    # ------------------------------------------------------------ job history

    def insert_job(self, job: dict[str, Any]) -> None:
        with self._tx() as c:
            c.execute(
                "INSERT INTO jobs (id, kind, image_url, page_url, page_title, state, stage, settings_json, created) "
                "VALUES (:id, :kind, :image_url, :page_url, :page_title, :state, :stage, :settings_json, :created)",
                job,
            )

    def update_job(self, job_id: str, **fields: Any) -> None:
        if not fields:
            return
        cols = ", ".join(f"{k} = ?" for k in fields)
        with self._tx() as c:
            c.execute(f"UPDATE jobs SET {cols} WHERE id = ?", (*fields.values(), job_id))

    def job(self, job_id: str) -> dict[str, Any] | None:
        with self._tx() as c:
            row = c.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        return dict(row) if row else None

    def interrupt_unfinished_jobs(self) -> int:
        """At startup: jobs a previous run left queued or running can't continue (their bytes were only in RAM)."""
        with self._tx() as c:
            return c.execute(
                "UPDATE jobs SET state = 'interrupted', finished = ? WHERE state IN ('queued', 'running')", (now(),)
            ).rowcount
