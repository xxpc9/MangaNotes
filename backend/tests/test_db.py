"""The database: one kept connection per thread, and every thread sees the others' writes at once.

Run from backend/: .venv\\Scripts\\python.exe -m pytest tests -q
"""

from __future__ import annotations

import threading
import time
import uuid
from pathlib import Path

from app.db import Database
from app.pipeline import BlockResult, PageResult

SCRATCH = Path(__file__).resolve().parents[2] / ".scratch" / "tests"


def new_db() -> Database:
    folder = SCRATCH / f"db-{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
    folder.mkdir(parents=True)
    return Database(folder / "manga_notes.db")


def page(text: str) -> PageResult:
    block = BlockResult(idx=1, box=(0.1, 0.1, 0.4, 0.5), vertical=True, label=None, ocr_a="あ", ocr_b="あ",
                        agree=True, at_limit=False, source="あ", translation=text)
    return PageResult(width=800, height=1200, blocks=[block], timings={}, llm_model="fake")


def in_thread(fn):
    out: list = []
    t = threading.Thread(target=lambda: out.append(fn()))
    t.start()
    t.join()
    return out[0]


def test_each_thread_keeps_one_connection():
    db = new_db()
    assert db._connection() is db._connection()  # the same one for every call in this thread
    assert in_thread(db._connection) is not db._connection()  # another thread has its own


def test_writes_in_one_thread_are_seen_at_once_in_another():
    db = new_db()
    # this thread reads first, and leaves its read unfinished (fetchone on a query with more rows): a kept connection
    # must not keep serving that old snapshot
    db.store_result(sha256="a" * 64, width=800, height=1200, image_url="https://x/a.jpg", page_url=None,
                    page=page("first"), settings={})
    with db._tx() as c:
        c.execute("SELECT * FROM images").fetchone()
    assert db.image_for_url("https://x/b.jpg") is None

    image_id = in_thread(lambda: db.store_result(sha256="b" * 64, width=800, height=1200, image_url="https://x/b.jpg",
                                                 page_url=None, page=page("second"), settings={})[0])
    assert db.image_for_url("https://x/b.jpg") == image_id
    assert db.latest_result(image_id)["blocks"][0]["translation"] == "second"

    # and the other way round: an edit here is seen by another thread's kept connection
    block_id = db.latest_result(image_id)["blocks"][0]["id"]
    db.set_block_translation(block_id, "edited")
    assert in_thread(lambda: db.latest_result(image_id)["blocks"][0]["translation"]) == "edited"


def test_a_failed_transaction_leaves_the_connection_usable():
    db = new_db()
    try:
        with db._tx() as c:
            c.execute("INSERT INTO settings (key, json) VALUES ('k', '1')")
            raise RuntimeError("stop")
    except RuntimeError:
        pass
    assert db.get_setting("k") is None  # rolled back
    db.set_setting("k", 2)
    assert db.get_setting("k") == 2


def test_checkpoint_folds_the_wal_file_back_in():
    db = new_db()
    for i in range(30):
        db.store_result(sha256=f"{i:064x}", width=800, height=1200, image_url=f"https://x/{i}.jpg", page_url=None,
                        page=page("t"), settings={})
    wal = Path(f"{db.path}-wal")
    assert wal.exists() and wal.stat().st_size > 0  # kept connections reuse the -wal file
    db.checkpoint()
    assert wal.stat().st_size == 0  # emptied: everything is in the database file
    assert db.image_for_url("https://x/29.jpg") is not None  # and still there


def test_clear_all_works_while_other_threads_hold_connections():
    db = new_db()
    db.store_result(sha256="c" * 64, width=800, height=1200, image_url="https://x/c.jpg", page_url=None,
                    page=page("x"), settings={})
    # another thread that has used the database and is still alive, its connection open (like the API's threads)
    used, release = threading.Event(), threading.Event()

    def worker() -> None:
        db.image_for_url("https://x/c.jpg")
        used.set()
        release.wait(10)

    t = threading.Thread(target=worker)
    t.start()
    used.wait(10)
    try:
        assert db.clear_notes()["images"] == 1  # VACUUM still runs
        assert db.image_for_url("https://x/c.jpg") is None
    finally:
        release.set()
        t.join()
