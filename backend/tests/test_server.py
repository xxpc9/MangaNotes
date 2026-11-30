"""Backend server tests with a fake pipeline: no models, no GPU, no LLM.

Each test gets its own data folder under .scratch/tests/ (inside the project; never cleaned up automatically).
Run from backend/: .venv\\Scripts\\python.exe -m pytest tests -q
"""

from __future__ import annotations

import json
import time
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.config import DEFAULT_LLM_BASE_URL, Config, default_languages, load_config
from app.db import Database
from app.pipeline import BlockResult, JobCancelled, PageResult
from app.server import create_app

SCRATCH = Path(__file__).resolve().parents[2] / ".scratch" / "tests"


class FakePipeline:
    """Stands in for the real pipeline: records the order it ran images in, returns one block per image."""

    llm = None
    unload_before_translate = False  # settings → Models: set by the server like on the real pipeline

    def __init__(self, delay: float = 0.02, fail_translation: bool = False):
        self.delay = delay
        self.fail_translation = fail_translation
        self.ran: list[bytes] = []
        self.presets: list = []  # the resolved preset of each run (with the job's languages)

    def run(self, data, preset, translate=True, on_stage=None, cancelled=None, snip_crop=None, snip=False):
        self.presets.append(preset)
        for stage in ("detecting", "ocr", "translating"):
            if cancelled and cancelled():
                raise JobCancelled
            if on_stage:
                on_stage(stage)
            time.sleep(self.delay)
        self.ran.append(data)
        block = BlockResult(idx=1, box=(0.1, 0.1, 0.4, 0.5), vertical=True, label=None, ocr_a="あ", ocr_b="あ",
                            agree=True, at_limit=False, source="あ", translation=f"t:{data.decode()}")
        return PageResult(width=800, height=1200, blocks=[block], timings={"detect": 0.01}, llm_model="fake",
                          error="LLM server not reachable" if self.fail_translation else None)


@pytest.fixture
def data_dir() -> Path:
    path = SCRATCH / f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
    path.mkdir(parents=True)
    return path


def all_models_present(folder: Path) -> Path:
    """A models folder where every model looks downloaded: a 1-byte stand-in for each file (presence is all the
    server checks before a job; the fake pipeline loads nothing). Jobs then never stop at models_needed, on any
    computer, with or without the real models."""
    from app.models.download import load_manifest

    for name, entry in load_manifest().items():
        for f in entry["files"]:
            path = folder / name / f["path"]
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"x")
    return folder


def make_client(data_dir: Path, pipeline=None, models_dir: Path | None = None, offline: bool = False,
                downloader=None) -> tuple[TestClient, FakePipeline]:
    config = Config()  # the defaults: never the user's own config.toml
    # never the real backend/models either: a test that doesn't bring its own folder gets one with every model present
    models_dir = models_dir or all_models_present(data_dir / "models-present")
    paths = {"data_dir": data_dir, "models_dir": models_dir}
    config = config.model_copy(update={
        "paths": config.paths.model_copy(update=paths),
    })
    pipeline = pipeline or FakePipeline()
    app = create_app(config, pipeline=pipeline, downloader=downloader)
    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    if offline:  # settings → Models
        assert client.put("/settings", json={"offline": True}).json()["offline"] is True
    return client, pipeline


def submit(client: TestClient, image: bytes, url: str | None, **meta) -> dict:
    import json

    r = client.post("/jobs", files={"image": ("p.jpg", image)}, data={"meta": json.dumps({"image_url": url, **meta})})
    assert r.status_code == 200, r.text
    return r.json()


def wait(client: TestClient, job_id: str, timeout: float = 10) -> dict:
    end = time.time() + timeout
    while time.time() < end:
        job = client.get(f"/jobs/{job_id}").json()
        if job["state"] in ("done", "failed", "cancelled"):
            return job
        time.sleep(0.02)
    raise AssertionError(f"job {job_id} did not finish")


def test_config_toml_is_optional_and_names_moved_settings(data_dir):
    path = data_dir / "config.toml"
    assert load_config(path) == Config() and not path.exists()  # none: the defaults, and none is created
    assert DEFAULT_LLM_BASE_URL.startswith("http://127.0.0.1")  # local by default
    path.write_text('[server]\nport = 47999\n[model_manager]\ndevice = "cpu"\n[llm]\ntimeout_s = 60\n', encoding="utf-8")
    config = load_config(path)
    assert (config.server.port, config.model_manager.device, config.llm.timeout_s) == (47999, "cpu", 60)
    for moved, where in (('[translation]\ntarget_language = "German"', "settings → Languages"),
                         ('[presets.quality]\nllm_profile = "gemma4"', "settings → Presets"),
                         ('[llm]\nbase_url = "http://127.0.0.1:1234/v1"', "settings → LLM server"),
                         ("[model_manager]\noffline = true", "settings → Models")):
        path.write_text(moved + "\n", encoding="utf-8")
        with pytest.raises(ValueError, match=where):
            load_config(path)
    path.write_text("[server]\nprot = 1\n", encoding="utf-8")
    with pytest.raises(ValueError, match="prot"):  # a misspelt setting is an error, not silently ignored
        load_config(path)


def test_models_settings_are_stored_and_applied(data_dir):
    client, fake = make_client(data_dir)
    with client:
        s = client.get("/settings").json()
        assert (s["auto_download"], s["offline"], s["unload_before_translate"]) == (False, False, False)
        s = client.put("/settings", json={"offline": True, "unload_before_translate": True}).json()
        assert s["offline"] and s["unload_before_translate"] and not s["auto_download"]
        assert fake.unload_before_translate is True  # applied at once
        assert client.get("/models").json()["offline"] is True
    client, fake = make_client(data_dir)
    with client:  # kept across restarts
        assert client.get("/settings").json()["offline"] is True and fake.unload_before_translate is True


def test_token_required(data_dir):
    client, _ = make_client(data_dir)
    with client:
        assert client.get("/status").status_code == 200
        assert client.get("/status", headers={"Authorization": "Bearer wrong"}).status_code == 401
        assert client.get("/status", headers={"Authorization": ""}).status_code == 401
        # no API description pages: they'd be the only ones open without the token
        for path in ("/docs", "/redoc", "/openapi.json"):
            assert client.get(path, headers={"Authorization": ""}).status_code == 404, path


def test_uploaded_images_stay_in_memory(data_dir, monkeypatch):
    """Image bytes never go to disk: an upload well over Starlette's usual 1 MB in-memory limit isn't moved to a
    temporary file."""
    import starlette.formparsers as fp

    files = []

    class Watched(fp.SpooledTemporaryFile):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            files.append(self)

    monkeypatch.setattr(fp, "SpooledTemporaryFile", Watched)
    client, fake = make_client(data_dir)
    big = b"page" * (3 * 2**20 // 4)  # 3 MB
    with client:
        wait(client, submit(client, big, "https://site/big.jpg")["job"]["id"])
    assert files and not any(f._rolled for f in files), "the upload was written to a temporary file"
    assert fake.ran == [big]


def test_uploads_over_the_limit_are_refused_unread(data_dir, monkeypatch):
    import app.server as server

    monkeypatch.setattr(server, "MAX_UPLOAD_BYTES", 2048)
    client, fake = make_client(data_dir)
    with client:
        r = client.post("/jobs", files={"image": ("p.jpg", b"x" * 4096)}, data={"meta": json.dumps({"image_url": "https://s/a.jpg"})})
        assert r.status_code == 413
        ok = submit(client, b"small", "https://s/b.jpg")  # under the limit: as before
        wait(client, ok["job"]["id"])
    assert fake.ran == [b"small"]


def test_jobs_run_first_come_first_served(data_dir):
    client, fake = make_client(data_dir)
    with client:
        images = [f"img{i}".encode() for i in range(10)]
        ids = [submit(client, img, f"https://site/{i}.jpg")["job"]["id"] for i, img in enumerate(images)]
        jobs = [wait(client, i) for i in ids]
        assert [j["state"] for j in jobs] == ["done"] * 10
        assert fake.ran == images
        assert jobs[3]["result"]["blocks"][0]["translation"] == "t:img3"


PAGE_PRINT = int("a5" * 32, 16)  # a drawn page's fingerprint (half its bits set; all zeros would be a blank canvas)


def canvas_id(site: str, bits: int) -> str:
    """A canvas page id whose fingerprint differs from PAGE_PRINT in `bits` bits."""
    return f"canvas:{site}/{PAGE_PRINT ^ ((1 << bits) - 1):064x}"


def test_canvas_pages_are_saved_and_found_by_close_fingerprint(data_dir):
    client, fake = make_client(data_dir)
    with client:
        page = "https://sp.manga.example/watch/1"
        saved = canvas_id("sp.manga.example", 0)
        wait(client, submit(client, b"canvas-page", saved, page_url=page)["job"]["id"])  # the fake reads it as 800×1200

        def lookup(site: str, item_id: str, width: int = 400, height: int = 600) -> dict | None:
            r = client.post("/lookup/canvas", json={"site": site, "items": [{"id": item_id, "width": width, "height": height}]})
            assert r.status_code == 200, r.text
            return r.json()["results"][item_id]

        assert lookup("sp.manga.example", saved)["blocks"][0]["translation"] == "t:canvas-page"  # the same id
        near = canvas_id("sp.manga.example", 20)  # redrawn or captured: 20 of 256 bits differ
        assert lookup("sp.manga.example", near)["image_id"] == lookup("sp.manga.example", saved)["image_id"]
        assert lookup("sp.manga.example", canvas_id("sp.manga.example", 21)) is None  # another page
        assert lookup("sp.manga.example", near, 600, 400) is None  # another shape
        assert lookup("other.example", canvas_id("other.example", 0)) is None  # never another site's pages
        assert lookup("sp.manga.example", "https://sp.manga.example/a.jpg") is None  # not a canvas id
        assert client.post("/lookup/canvas", json={"site": "x", "items": []}).json() == {"results": {}}
        again = submit(client, b"canvas-page", saved, page_url=page)  # the same page sent again: the saved result
        assert again["cached"] and len(fake.ran) == 1

        sites = {s["site"]: s for s in client.get("/storage/sites").json()["sites"]}
        assert sites["sp.manga.example"]["images"] == 1  # counted under the reader's site
        image_id = lookup("sp.manga.example", saved)["image_id"]
        assert client.delete(f"/results/{image_id}").status_code == 200  # Forget
        assert lookup("sp.manga.example", saved) is None and lookup("sp.manga.example", near) is None

        wait(client, submit(client, b"canvas-2", saved, page_url=page)["job"]["id"])
        r = client.post("/storage/clear-site", json={"site": "sp.manga.example", "confirm": "DELETE NOTES FOR sp.manga.example"})
        assert r.status_code == 200, r.text
        assert lookup("sp.manga.example", saved) is None  # Clear notes for the site

        # a blank canvas (one plain colour: a fingerprint of almost all zeros) is no page, even if one was saved
        blank = "canvas:sp.manga.example/" + "0" * 63 + "f"
        wait(client, submit(client, b"blank", blank, page_url=page)["job"]["id"])
        assert lookup("sp.manga.example", blank) is None  # not by its own id
        assert lookup("sp.manga.example", "canvas:sp.manga.example/" + "0" * 64) is None  # nor as a close one
        later = canvas_id("sp.manga.example", 3)
        wait(client, submit(client, b"canvas-3", later, page_url=page)["job"]["id"])
        assert lookup("sp.manga.example", later)["blocks"][0]["translation"] == "t:canvas-3"  # pages still are


def test_canvas_lookup_leaves_out_bits_under_the_extensions_own_notes():
    """A screen capture with the extension's notes or chip on the page: the bits under them don't count."""
    from app.canvas import nearest

    saved = [{"url": canvas_id("s", 0), "image_id": 7, "width": 800, "height": 1200}]
    covered = (1 << 40) - 1  # the 40 lowest bits were under our notes
    capture = canvas_id("s", 40)  # ...and differ there only
    assert nearest(capture, 400, 600, saved) is None  # all bits counted: 40 apart, another page
    assert nearest(capture, 400, 600, saved, f"{covered:064x}") == 7  # those left out: the same page
    other = f"canvas:s/{PAGE_PRINT ^ (((1 << 30) - 1) << 100):064x}"  # 30 bits apart outside the covered ones
    assert nearest(other, 400, 600, saved, f"{covered:064x}") is None
    assert nearest(capture, 400, 600, saved, "f" * 60 + "0000") is None  # most covered: too little to tell


def test_repeated_url_and_same_image_are_cached(data_dir):
    client, fake = make_client(data_dir)
    with client:
        wait(client, submit(client, b"page", "https://site/a.jpg")["job"]["id"])
        again = submit(client, b"page", "https://site/a.jpg")
        assert again["cached"] and again["result"]["blocks"][0]["translation"] == "t:page"
        mirror = submit(client, b"page", "https://mirror/a.jpg")  # another URL, same bytes: the fingerprint matches
        assert mirror["cached"]
        assert client.post("/lookup", json={"urls": ["https://mirror/a.jpg", "https://x/none"]}).json()["results"][
            "https://x/none"] is None
        forced = submit(client, b"page", "https://site/a.jpg", force=True)
        assert not forced["cached"]
        wait(client, forced["job"]["id"])
        assert len(fake.ran) == 2


def test_results_and_forget(data_dir):
    client, _ = make_client(data_dir)
    with client:
        job = wait(client, submit(client, b"p1", "https://site/p1.jpg")["job"]["id"])
        image_id = job["image_id"]
        result = client.get(f"/results/{image_id}").json()
        assert result["width"] == 800 and result["blocks"][0]["box"] == [0.1, 0.1, 0.4, 0.5]
        assert client.delete(f"/results/{image_id}").status_code == 200
        assert client.get(f"/results/{image_id}").status_code == 404
        assert not submit(client, b"p1", "https://site/p1.jpg")["cached"]


def test_restart_marks_unfinished_jobs_interrupted(data_dir):
    db = Database(data_dir / "manga_notes.db")
    for job_id, state in (("old1", "queued"), ("old2", "running"), ("old3", "done")):
        db.insert_job({"id": job_id, "kind": "page", "image_url": None, "page_url": None, "page_title": None,
                       "state": state, "stage": state, "settings_json": "{}", "created": "2026-10-28T00:00:00+00:00"})
    client, _ = make_client(data_dir)
    with client:
        assert [db.job(i)["state"] for i in ("old1", "old2", "old3")] == ["interrupted", "interrupted", "done"]
        snapshot = client.get("/jobs").json()
        assert snapshot["queued"] == [] and snapshot["running"] is None


def test_cancel_and_run_next(data_dir):
    client, fake = make_client(data_dir)
    with client:
        client.post("/queue/pause")
        a, b, c = (submit(client, x, None)["job"]["id"] for x in (b"a", b"b", b"c"))
        assert client.post(f"/jobs/{b}/cancel").status_code == 200
        assert client.post(f"/jobs/{c}/prioritize").status_code == 200
        client.post("/queue/resume")
        assert wait(client, a)["state"] == "done" and wait(client, c)["state"] == "done"
        assert client.get(f"/jobs/{b}").json()["state"] == "cancelled"
        assert fake.ran == [b"c", b"a"]


def test_failed_translation_stores_nothing(data_dir):
    client, _ = make_client(data_dir, FakePipeline(fail_translation=True))
    with client:
        job = wait(client, submit(client, b"p", "https://site/p.jpg")["job"]["id"])
        assert job["state"] == "failed" and "LLM server not reachable" in job["error"]
        assert not submit(client, b"p", "https://site/p.jpg")["cached"]


class FakeLLM:
    def __init__(self, models: list[str]):
        self.models = models

    def list_models(self) -> list[str]:
        return self.models


def test_presets_and_llm_models(data_dir):
    fake = FakePipeline()
    fake.llm = FakeLLM(["model-a", "model-b"])
    client, _ = make_client(data_dir, fake)
    with client:
        listing = client.get("/presets").json()
        assert [p["key"] for p in listing["presets"]] == ["quality", "balanced", "light", "text"]
        assert listing["presets"][1]["ocr_b"] == "paddleocr_vl_manga" and listing["presets"][2]["ocr_b"] is None
        assert "detector" in listing["presets"][0]
        assert "ppocr" in listing["models"]["ocr"] and listing["models"]["detectors"] == ["ctbd", "ctd", "magi", "none"]
        bad = client.post("/jobs", files={"image": ("p.jpg", b"x")},
                          data={"meta": json.dumps({"overrides": {"ocr_b": "no_such_reader"}})})
        assert bad.status_code == 422
        assert client.get("/models/llm").json() == {"models": ["model-a", "model-b"], "error": None}


def test_clear_all_notes_is_contained(data_dir):
    import sqlite3

    client, _ = make_client(data_dir)
    with client:
        for i in range(2):
            wait(client, submit(client, f"c{i}".encode(), f"https://site/c{i}.jpg")["job"]["id"])
        db_path = data_dir / "manga_notes.db"
        with sqlite3.connect(db_path) as c:  # rows the user wrote, which Clear all must keep
            c.execute("INSERT INTO series (id, name) VALUES (1, 'S')")
            c.execute("INSERT INTO glossary (series_id, source, target) VALUES (1, 'あ', 'a')")
            c.execute("INSERT INTO presets (name, json) VALUES ('mine', '{}')")
            c.execute("INSERT INTO settings (key, json) VALUES ('k', '1')")
            c.execute("INSERT INTO snips (page_url, created) VALUES ('https://site/', 'now')")
        (data_dir / "unrelated.txt").write_bytes(b"must stay untouched")
        (data_dir / "sub").mkdir()
        (data_dir / "sub" / "other.bin").write_bytes(b"\x00\x01")

        def others() -> dict[str, bytes]:
            return {str(p.relative_to(data_dir)): p.read_bytes() for p in data_dir.rglob("*")
                    if p.is_file() and not p.name.startswith("manga_notes.db")}

        before = others()
        storage = client.get("/storage").json()
        assert storage["images"] == 2 and storage["notes"] == 2 and storage["snips"] == 1

        assert client.post("/storage/clear", json={}).status_code == 422
        assert client.post("/storage/clear", json={"confirm": "delete all notes"}).status_code == 422
        client.post("/queue/pause")
        queued = submit(client, b"busy", None)["job"]["id"]
        assert client.post("/storage/clear", json={"confirm": "DELETE ALL NOTES"}).status_code == 409
        client.post(f"/jobs/{queued}/cancel")
        client.post("/queue/resume")

        r = client.post("/storage/clear", json={"confirm": "DELETE ALL NOTES"})
        assert r.status_code == 200 and r.json()["deleted"]["images"] == 2
        after = client.get("/storage").json()
        assert [after[k] for k in ("images", "results", "notes", "jobs", "snips")] == [0, 0, 0, 0, 0]
        with sqlite3.connect(db_path) as c:
            for table in ("image_urls", "blocks", "page_context"):
                assert c.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 0
            for table in ("series", "glossary", "presets", "settings"):
                assert c.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 1
        assert others() == before  # every other file in the folder: same names, same bytes
        assert client.post("/lookup", json={"urls": ["https://site/c0.jpg"]}).json()["results"]["https://site/c0.jpg"] is None
        assert client.get("/jobs").json()["recent"] == []


def test_clear_one_site_is_contained(data_dir):
    import sqlite3

    client, _ = make_client(data_dir)
    with client:
        def run(image: bytes, url: str, page: str) -> None:
            reply = submit(client, image, url, page_url=page)
            if not reply.get("cached"):
                wait(client, reply["job"]["id"])

        run(b"only-a", "https://cdn.example/1.jpg", "https://a.test/ch1")
        run(b"both", "https://cdn.example/2.jpg", "https://a.test/ch1")
        run(b"both", "https://img.b.test/2.jpg", "https://b.test/view")  # same image, seen on another site
        run(b"only-b", "https://img.b.test/3.jpg", "https://b.test/view")
        db_path = data_dir / "manga_notes.db"
        with sqlite3.connect(db_path) as c:
            c.execute("INSERT INTO series (id, name) VALUES (1, 'S')")
            c.execute("INSERT INTO presets (name, json) VALUES ('mine', '{}')")
            c.execute("INSERT INTO snips (page_url, created) VALUES ('https://a.test/ch2', 'now')")
            c.execute("INSERT INTO snips (page_url, created) VALUES ('https://b.test/view', 'now')")
        (data_dir / "unrelated.txt").write_bytes(b"must stay untouched")

        def others() -> dict[str, bytes]:
            return {str(p.relative_to(data_dir)): p.read_bytes() for p in data_dir.rglob("*")
                    if p.is_file() and not p.name.startswith("manga_notes.db")}

        before = others()
        sites = {s["site"]: s for s in client.get("/storage/sites").json()["sites"]}
        assert set(sites) == {"a.test", "b.test"}
        assert [sites["a.test"][k] for k in ("images", "shared", "notes", "jobs", "snips")] == [1, 1, 1, 2, 1]
        assert [sites["b.test"][k] for k in ("images", "shared", "notes")] == [1, 1, 1]

        assert client.post("/storage/clear-site", json={"site": "a.test"}).status_code == 422
        assert client.post("/storage/clear-site", json={"site": "a.test", "confirm": "DELETE ALL NOTES"}).status_code == 422
        assert client.post("/storage/clear-site", json={"site": "a.test", "confirm": "DELETE NOTES FOR b.test"}).status_code == 422
        client.post("/queue/pause")
        queued = submit(client, b"busy", None)["job"]["id"]
        assert client.post("/storage/clear-site", json={"site": "a.test", "confirm": "DELETE NOTES FOR a.test"}).status_code == 409
        client.post(f"/jobs/{queued}/cancel")
        client.post("/queue/resume")

        r = client.post("/storage/clear-site", json={"site": "a.test", "confirm": "DELETE NOTES FOR a.test"})
        assert r.status_code == 200, r.text
        assert [r.json()["deleted"][k] for k in ("images", "shared", "snips")] == [1, 1, 1]
        found = client.post("/lookup", json={"urls": ["https://cdn.example/1.jpg", "https://cdn.example/2.jpg",
                                                      "https://img.b.test/2.jpg", "https://img.b.test/3.jpg"]}).json()["results"]
        assert found["https://cdn.example/1.jpg"] is None and found["https://cdn.example/2.jpg"] is None
        assert found["https://img.b.test/2.jpg"]["blocks"][0]["translation"] == "t:both"  # kept: also on b.test
        assert found["https://img.b.test/3.jpg"] is not None
        assert {s["site"] for s in client.get("/storage/sites").json()["sites"]} == {"b.test"}
        assert all("a.test" not in (j.get("page_url") or "") for j in client.get("/jobs").json()["recent"])
        with sqlite3.connect(db_path) as c:
            assert c.execute("SELECT COUNT(*) FROM images").fetchone()[0] == 2
            assert c.execute("SELECT page_url FROM snips").fetchall() == [("https://b.test/view",)]
            for table in ("series", "presets"):
                assert c.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 1
        assert others() == before


def test_backend_code_never_deletes_files():
    """Clear all and Forget delete database rows only: no module of the server may call a file-deleting function."""
    import ast

    app_dir = Path(__file__).resolve().parents[1] / "app"
    for name in ("db.py", "server.py", "jobs.py"):
        found = []
        for n in ast.walk(ast.parse((app_dir / name).read_text(encoding="utf-8"))):
            if isinstance(n, (ast.Import, ast.ImportFrom)):
                modules = [a.name for a in n.names] + ([n.module] if isinstance(n, ast.ImportFrom) else [])
                found += [m for m in modules if m and m.split(".")[0] in ("shutil", "send2trash")]
            elif isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute):
                owner = n.func.value.id if isinstance(n.func.value, ast.Name) else None
                # os.remove/unlink/rmdir/removedirs, Path.unlink/rmdir; list.remove (in-memory) is fine
                if n.func.attr in ("unlink", "rmdir", "removedirs", "rmtree") or (owner == "os" and n.func.attr == "remove"):
                    found.append(f"{owner or '…'}.{n.func.attr}")
        assert not found, f"{name} uses {found}"


def test_snip_region_maps_back_to_the_whole_image():
    from app.pipeline import ImageDecodeError, region_of, to_image_fractions

    assert region_of(1000, 2000, None) == (0, 0, 1000, 2000)
    region = region_of(1000, 2000, (0.5, 0.25, 1.0, 0.5))
    assert region == (500, 500, 1000, 1000)
    # a box at pixels (50, 100)-(150, 300) of the region is at (550, 600)-(650, 800) of the image
    assert to_image_fractions((50, 100, 150, 300), region, 1000, 2000) == (0.55, 0.3, 0.65, 0.4)
    with pytest.raises(ImageDecodeError):
        region_of(1000, 2000, (0.5, 0.5, 0.505, 0.6))  # 5 px wide


def test_merge_split_lines():
    from app.pipeline import Box, merge_split_lines

    # one vertical column the detector split into two overlapping pieces (from a real snip, in pixels)
    pieces = [Box(28, 207, 117, 397, vertical=True), Box(29, 330, 115, 529, vertical=True)]
    merged = merge_split_lines(pieces)
    assert [(b.x1, b.y1, b.x2, b.y2) for b in merged] == [(28, 207, 117, 529)]
    # two bubbles side by side whose boxes overlap (a narrow one partly over a wide one, as on a real page): apart
    assert len(merge_split_lines([Box(58, 520, 160, 800), Box(95, 560, 313, 1098)])) == 2
    # two columns side by side in one bubble, and two bubbles one above the other with a gap: kept apart
    assert len(merge_split_lines([Box(100, 0, 140, 300), Box(150, 0, 190, 300)])) == 2
    assert len(merge_split_lines([Box(100, 0, 140, 300), Box(100, 330, 140, 600)])) == 2
    # a title line inside a bigger box (lines of different sizes, as on a cover): kept apart
    assert len(merge_split_lines([Box(0, 0, 800, 600, vertical=False), Box(10, 100, 700, 300, vertical=False)])) == 2
    # pieces of one horizontal line touching end to end: joined; lines one below the other: apart
    assert len(merge_split_lines([Box(0, 0, 200, 30, vertical=False), Box(200, 2, 400, 31, vertical=False)])) == 1
    assert len(merge_split_lines([Box(0, 0, 400, 30, vertical=False), Box(0, 34, 400, 64, vertical=False)])) == 2


def test_whole_pages_keep_the_detectors_boxes():
    """The merge is for snips only: a page job runs without it."""
    calls = []

    class Recording(FakePipeline):
        def run(self, data, preset, translate=True, on_stage=None, cancelled=None, snip_crop=None, snip=False):
            calls.append(snip)
            return super().run(data, preset, translate, on_stage, cancelled, snip_crop, snip)

    client, _ = make_client(SCRATCH / f"merge-{uuid.uuid4().hex[:6]}", Recording())
    with client:
        wait(client, submit(client, b"pg", "https://site/pg.jpg")["job"]["id"])
        wait(client, submit(client, b"pg", "https://site/pg.jpg", kind="snip", crop=[0, 0, 0.5, 0.5])["job"]["id"])
        wait(client, submit(client, b"sc", None, kind="snip_screen")["job"]["id"])
    assert calls == [False, True, True]


def test_image_snip_joins_the_result_and_replaces_what_it_covers(data_dir):
    client, fake = make_client(data_dir)
    with client:
        first = wait(client, submit(client, b"page", "https://site/s.jpg")["job"]["id"])  # one note, centre (.25, .3)
        r = client.post("/jobs", files={"image": ("p.jpg", b"page")},
                        data={"meta": json.dumps({"kind": "snip", "image_url": "https://site/s.jpg"})})
        assert r.status_code == 422  # a snip needs its crop
        snip = submit(client, b"page", "https://site/s.jpg", kind="snip", crop=[0, 0, 0.5, 0.5])
        assert not snip.get("cached")  # snips always read the region again
        job = wait(client, snip["job"]["id"])
        assert job["state"] == "done" and job["image_id"] == first["image_id"]
        blocks = client.get(f"/results/{first['image_id']}").json()["blocks"]
        assert [(b["idx"], b["deleted"]) for b in blocks] == [(1, True), (2, False)]  # covered note replaced, restorable
        snip_outside = wait(client, submit(client, b"page", "https://site/s.jpg", kind="snip", crop=[0.6, 0.6, 1, 1])["job"]["id"])
        blocks = client.get(f"/results/{snip_outside['image_id']}").json()["blocks"]
        assert [(b["idx"], b["deleted"]) for b in blocks] == [(1, True), (2, False), (3, False)]


def test_screen_snip_is_temporary(data_dir):
    """A screenshot snip's result reaches its card through the job, and nothing of it is saved."""
    client, _ = make_client(data_dir)
    with client:
        job = wait(client, submit(client, b"shot", None, kind="snip_screen", anchor={"x": 10, "y": 20, "hint": "canvas#reader"},
                                  page_url="https://site/read")["job"]["id"])
        assert job["state"] == "done" and job["image_id"] is None
        storage = client.get("/storage").json()
        assert storage["snips"] == 0 and storage["images"] == 0  # no snip row, no image record, no fingerprint
        live = client.get("/jobs").json()["recent"][0]
        assert live["snip"]["blocks"][0]["translation"] == "t:shot"


def test_failed_snip_stores_nothing(data_dir):
    client, _ = make_client(data_dir)
    with client:
        image_id = wait(client, submit(client, b"page", "https://site/f.jpg")["job"]["id"])["image_id"]
    client, _ = make_client(data_dir, FakePipeline(fail_translation=True))
    with client:
        job = wait(client, submit(client, b"page", "https://site/f.jpg", kind="snip", crop=[0, 0, 0.5, 0.5])["job"]["id"])
        assert job["state"] == "failed"
        blocks = client.get(f"/results/{image_id}").json()["blocks"]
        assert [(b["idx"], b["deleted"]) for b in blocks] == [(1, False)]  # untouched


def test_model_status_and_needed(data_dir):
    """Against an empty models folder in the test's own data folder: nothing real is read or downloaded."""
    models_dir = data_dir / "models"
    (models_dir / "ctd").mkdir(parents=True)
    (models_dir / "ctd" / "comictextdetector.pt").write_bytes(b"x")  # its only file: downloaded (not verified)
    (models_dir / "ctbd").mkdir()
    (models_dir / "ctbd" / "config.json").write_text("{}")  # 1 of 3 files: partial
    client, _ = make_client(data_dir, models_dir=models_dir)
    with client:
        models = {m["name"]: m for m in client.get("/models").json()["models"]}
        assert models["ctd"]["status"] == "downloaded" and models["ctbd"]["status"] == "partial"
        assert models["hayai"]["status"] == "missing" and models["hayai"]["role"] == "ocr"
        assert models["ctbd"]["missing_bytes"] > 100_000_000 and "quality" in models["ctbd"]["used_by"]
        needed = client.post("/models/needed", json={}).json()  # the default preset
        assert {"ctbd", "hayai", "qwen3_vl_2b", "paddleocr_vl_manga"} <= set(needed["needed"])
        assert "ctd" not in needed["needed"] and {m["name"] for m in needed["missing"]} >= {"ctbd", "hayai"}
        with_ctd = client.post("/models/needed", json={"overrides": {"detector": "ctd", "ocr_b": None, "ocr_c_mode": "off"}}).json()
        assert "ctd" in with_ctd["needed"] and "ctd" not in {m["name"] for m in with_ctd["missing"]}


def test_download_button_with_a_fake_downloader(data_dir):
    models_dir = data_dir / "models"
    fetched = []

    def fake_download(name, folder, on_progress):
        from app.models.download import load_manifest

        on_progress(name, 0.5)
        for f in load_manifest()[name]["files"]:
            (folder / name).mkdir(parents=True, exist_ok=True)
            (folder / name / f["path"]).write_bytes(b"x")
        fetched.append(name)

    def failing(name, folder, on_progress):
        from app.models.download import DownloadFailed

        raise DownloadFailed("ConnectionError: no route to host")

    client, _ = make_client(data_dir, models_dir=models_dir, downloader=fake_download)
    with client:
        assert client.post("/models/ctd/download").status_code == 200
        for _ in range(100):
            ctd = next(m for m in client.get("/models").json()["models"] if m["name"] == "ctd")
            if ctd["download"]["done"]:
                break
            time.sleep(0.02)
        assert fetched == ["ctd"] and ctd["status"] == "downloaded" and ctd["download"]["fraction"] == 1.0
        assert client.post("/models/nope/download").status_code == 404
    client, _ = make_client(data_dir, models_dir=models_dir, downloader=failing)
    with client:
        client.post("/models/hayai/download")
        for _ in range(100):
            hayai = next(m for m in client.get("/models").json()["models"] if m["name"] == "hayai")
            if hayai["download"]["done"]:
                break
            time.sleep(0.02)
        assert hayai["download"]["error"].startswith("Couldn't download Hayai from Hugging Face (ConnectionError")
    client, _ = make_client(data_dir, models_dir=models_dir, offline=True, downloader=fake_download)
    with client:
        assert client.post("/models/hayai/download").status_code == 409  # offline: no downloads


def test_offline_missing_model_message(data_dir):
    from app.models import ModelManager, ModelUnavailable

    config = Config.model_validate({"paths": {"models_dir": data_dir / "models"}, "model_manager": {"device": "cpu"}})
    manager = ModelManager(config)
    manager.offline = True  # settings → Models
    with pytest.raises(ModelUnavailable, match=r"^Hayai isn't downloaded and offline mode is on \(settings → Models\)"):
        manager.get("hayai")


def test_jobs_wait_for_download_confirmation_unless_auto_download(data_dir):
    """auto_download off (the default): a job that needs a missing model is refused and names it; nothing downloads.
    The options page's switch turns it on, stored in the backend's settings table."""
    from app.models import ModelManager, ModelsNeeded

    models_dir = data_dir / "models"
    client, fake = make_client(data_dir, models_dir=models_dir)
    with client:
        assert client.get("/settings").json()["auto_download"] is False
        r = client.post("/jobs", files={"image": ("p.jpg", b"needs")}, data={"meta": "{}"})
        assert r.status_code == 409
        detail = r.json()["detail"]
        assert detail["code"] == "models_needed" and "hayai" in detail["models"]
        assert detail["message"].startswith("Needs ") and "toolbar popup" in detail["message"]
        assert fake.ran == []
        assert client.put("/settings", json={"auto_download": True}).json()["auto_download"] is True
        assert not submit(client, b"needs", None)["cached"]  # accepted: the job would download what it needs
    client, _ = make_client(data_dir, models_dir=models_dir)
    with client:
        assert client.get("/settings").json()["auto_download"] is True  # kept across restarts

    config = Config.model_validate({"paths": {"models_dir": models_dir}, "model_manager": {"device": "cpu"}})
    with pytest.raises(ModelsNeeded) as e:
        ModelManager(config).get("hayai")  # the model manager refuses too, before any download
    assert e.value.names == ["siglip2", "hayai"]


def test_download_progress_and_model_errors_reach_the_job(data_dir):
    from app.models import ModelUnavailable

    class Downloading(FakePipeline):
        def run(self, data, preset, translate=True, on_stage=None, cancelled=None, snip_crop=None, snip=False):
            if data == b"missing":
                raise ModelUnavailable("Couldn't download Hayai from Hugging Face (x). Check your connection, then try again.")
            on_stage("downloading", "Hayai · 45%")
            on_stage("detecting")
            return super().run(data, preset, translate, on_stage, cancelled, snip_crop, snip)

    client, _ = make_client(data_dir, Downloading())
    with client:
        token = client.app.state.token
        with client.websocket_connect(f"/events?token={token}") as ws:
            ws.receive_json()
            job_id = submit(client, b"dl", None)["job"]["id"]
            seen = []
            while True:
                event = ws.receive_json()
                if event["type"] == "job" and event["job"]["id"] == job_id:
                    seen.append((event["job"]["stage"], event["job"]["detail"]))
                    if event["job"]["state"] == "done":
                        break
        assert ("downloading", "Hayai · 45%") in seen and ("detecting", None) in seen
        failed = wait(client, submit(client, b"missing", None)["job"]["id"])
        assert failed["state"] == "failed" and failed["error"].startswith("Couldn't download Hayai")  # no type name


class RecordingLLM:
    """Stands in for the LLM in retranslate tests: records the notes it was sent, translates as "re:<text>"."""

    def __init__(self, fail: bool = False):
        self.fail = fail
        self.sent: list = []

    def translate(self, preset, inputs, image=None):
        from app.llm import LLMError, TranslationResult

        self.sent = list(inputs)
        self.preset = preset
        if self.fail:
            raise LLMError("LLM server not reachable")
        return TranslationResult(blocks={b.id: (b.ocr_a, f"re:{b.ocr_a}") for b in inputs})


class ThreeNotes(FakePipeline):
    """A page with three notes; retranslate goes through the real Pipeline.retranslate with a recording LLM."""

    def __init__(self, llm: RecordingLLM):
        super().__init__()
        self.retranslator = llm

    def run(self, data, preset, translate=True, on_stage=None, cancelled=None, snip_crop=None, snip=False):
        page = super().run(data, preset, translate, on_stage, cancelled, snip_crop, snip)
        page.blocks = [BlockResult(idx=i, box=(0.1 * i, 0.1, 0.1 * i + 0.05, 0.3), vertical=True, label=None,
                                   ocr_a=f"読{i}", ocr_b=f"読{i}", agree=True, at_limit=False,
                                   source=f"原{i}", translation=f"t{i}") for i in (1, 2, 3)]
        return page

    def retranslate(self, preset, blocks, block_id):
        from app.pipeline import Pipeline

        return Pipeline(None, None, self.retranslator).retranslate(preset, blocks, block_id)


def test_edit_delete_and_restore_notes(data_dir):
    client, _ = make_client(data_dir, ThreeNotes(RecordingLLM()))
    with client:
        image_id = wait(client, submit(client, b"pg", "https://site/e.jpg")["job"]["id"])["image_id"]
        ids = [b["id"] for b in client.get(f"/results/{image_id}").json()["blocks"]]
        r = client.patch(f"/blocks/{ids[0]}", json={"source": " 直した "}).json()
        assert r["blocks"][0]["source"] == "直した" and r["blocks"][0]["edited"]
        r = client.patch(f"/blocks/{ids[0]}", json={"source": ""}).json()  # back to the model's reading
        assert r["blocks"][0]["source"] == "原1" and not r["blocks"][0]["edited"]
        r = client.patch(f"/blocks/{ids[1]}", json={"deleted": True}).json()
        assert [b["deleted"] for b in r["blocks"]] == [False, True, False]
        r = client.patch(f"/blocks/{ids[1]}", json={"deleted": False}).json()  # Undo
        assert not r["blocks"][1]["deleted"]
        client.patch(f"/blocks/{ids[1]}", json={"deleted": True})
        client.patch(f"/blocks/{ids[2]}", json={"deleted": True})
        restored = client.post(f"/results/{image_id}/restore").json()
        assert restored["restored"] == 2 and not any(b["deleted"] for b in restored["result"]["blocks"])
        assert client.patch("/blocks/999999", json={"deleted": True}).status_code == 404


def test_retranslate_one_note_with_the_page_as_context(data_dir):
    llm = RecordingLLM()
    client, _ = make_client(data_dir, ThreeNotes(llm))
    with client:
        image_id = wait(client, submit(client, b"pg", "https://site/r.jpg")["job"]["id"])["image_id"]
        ids = [b["id"] for b in client.get(f"/results/{image_id}").json()["blocks"]]
        client.patch(f"/blocks/{ids[2]}", json={"deleted": True})  # a deleted note isn't context
        client.patch(f"/blocks/{ids[1]}", json={"source": "新しい"})
        job = client.post(f"/blocks/{ids[1]}/retranslate", json={}).json()["job"]
        assert job["kind"] == "retranslate"
        done = wait(client, job["id"])
        assert done["state"] == "done" and done["image_id"] == image_id
        blocks = client.get(f"/results/{image_id}").json()["blocks"]
        assert [b["translation"] for b in blocks] == ["t1", "re:新しい", "t3"]  # only the edited note changed
        assert [(b.id, b.ocr_a, b.ocr_b) for b in llm.sent] == [(1, "原1", None), (2, "新しい", "新しい")]

        llm.fail = True
        failed = wait(client, client.post(f"/blocks/{ids[0]}/retranslate", json={}).json()["job"]["id"])
        assert failed["state"] == "failed" and "LLM server not reachable" in failed["error"]
        assert client.get(f"/results/{image_id}").json()["blocks"][0]["translation"] == "t1"  # unchanged


def test_languages_are_per_job_and_recorded(data_dir):
    llm = RecordingLLM()
    client, fake = make_client(data_dir, ThreeNotes(llm))
    defaults = default_languages()
    with client:
        assert client.get("/presets").json()["languages"] == defaults == {"source_language": "auto", "target_language": "English", "language_notes": ""}
        # no languages sent: the defaults
        r = wait(client, submit(client, b"l1", None)["job"]["id"])["result"]
        assert (r["source_language"], r["target_language"]) == ("auto", "English")
        # the job's own; a target without notes gets none (notes belong to a language)
        languages = {"source_language": "Korean", "target_language": "Spanish (Español)", "language_notes": "Usa tú."}
        r = wait(client, submit(client, b"l2", None, languages=languages)["job"]["id"])["result"]
        assert (r["source_language"], r["target_language"]) == ("Korean", "Spanish (Español)")
        assert fake.presets[-1].language_notes == "Usa tú."
        wait(client, submit(client, b"l3", None, languages={"target_language": "German"})["job"]["id"])
        assert (fake.presets[-1].target_language, fake.presets[-1].language_notes) == ("German", "")
        # a note is translated again into its own result's language; notes only when asked for that language
        note = r["blocks"][0]["id"]
        wait(client, client.post(f"/blocks/{note}/retranslate", json={"languages": {"target_language": "German", "language_notes": "Du."}}).json()["job"]["id"])
        assert (llm.preset.source_language, llm.preset.target_language, llm.preset.language_notes) == ("Korean", "Spanish (Español)", "")
        wait(client, client.post(f"/blocks/{note}/retranslate", json={"languages": languages}).json()["job"]["id"])
        assert llm.preset.language_notes == "Usa tú."
        # presets don't carry languages: saved ones that name them are ignored, and listings leave them out
        mine = client.post("/presets", json={"name": "Old", "base": "quality", "fields": {"target_language": "French"}}).json()
        assert not set(mine["values"]) & {"source_language", "target_language", "language_notes"}
        wait(client, submit(client, b"l4", None, preset=mine["key"])["job"]["id"])
        assert fake.presets[-1].target_language == defaults["target_language"]


def test_an_older_database_gets_the_language_columns(data_dir):
    import sqlite3

    from app import db as dbmod

    v1 = dbmod.SCHEMA.split("created TEXT NOT NULL,", 1)
    v1 = v1[0] + "created TEXT NOT NULL\n);" + v1[1].split(");", 1)[1]  # results as schema 1 had it
    path = data_dir / "old.db"
    with sqlite3.connect(path) as c:
        c.executescript(v1)
        c.execute("PRAGMA user_version = 1")
        c.execute("INSERT INTO images (id, sha256, width, height, first_seen) VALUES (1, 'x', 10, 10, 'now')")
        c.execute("INSERT INTO results (image_id, created) VALUES (1, 'now')")
    db = Database(path)
    with sqlite3.connect(path) as c:
        assert c.execute("PRAGMA user_version").fetchone()[0] == dbmod.SCHEMA_VERSION
    result = db.latest_result(1)  # the old result is kept, with no languages recorded
    assert result["target_language"] is None and result["source_language"] is None


def test_presets_editor(data_dir):
    client, fake = make_client(data_dir)
    with client:
        # built-ins are read-only
        assert client.put("/presets/quality", json={"name": "Mine"}).status_code == 403
        assert client.delete("/presets/light").status_code == 403
        # duplicate Quality with two changes
        r = client.post("/presets", json={"name": "My CTD", "base": "quality", "fields": {"detector": "ctd", "temperature": 0.4}})
        assert r.status_code == 200, r.text
        mine = r.json()
        assert mine["key"] == "my-ctd" and not mine["builtin"] and mine["base"] == "quality"
        assert mine["detector"] == "ctd" and mine["values"]["temperature"] == 0.4 and mine["values"]["ocr_a"] == "hayai"
        # invalid values are refused with the reason, and nothing is saved
        bad = client.put("/presets/my-ctd", json={"fields": {"temperature": "warm"}})
        assert bad.status_code == 422 and "temperature" in bad.json()["detail"]
        assert client.put("/presets/my-ctd", json={"fields": {"ocr_b": "no_such"}}).status_code == 422
        assert client.post("/presets", json={"name": "X", "base": "quality", "fields": {"no_field": 1}}).status_code == 422
        # a field left out goes back to the base's value; rename
        r = client.put("/presets/my-ctd", json={"name": "My CTD 2", "fields": {"detector": "ctd"}}).json()
        assert r["name"] == "My CTD 2" and r["values"]["temperature"] is None
        # duplicating one of the user's keeps its changes; the same name gets a new key
        copy = client.post("/presets", json={"name": "My CTD", "base": "my-ctd"}).json()
        assert copy["key"] == "my-ctd-2" and copy["base"] == "quality" and copy["fields"] == {"detector": "ctd"}
        # jobs can use it
        job = wait(client, submit(client, b"pp", None, preset="my-ctd")["job"]["id"])
        assert job["state"] == "done"
        assert [p["key"] for p in client.get("/presets").json()["presets"]] == ["quality", "balanced", "light", "text", "my-ctd", "my-ctd-2"]
        assert client.delete("/presets/my-ctd-2").json() == {"ok": True}
    client, _ = make_client(data_dir)  # the user's presets are kept across restarts
    with client:
        listing = client.get("/presets").json()
        assert [p["key"] for p in listing["presets"]] == ["quality", "balanced", "light", "text", "my-ctd"]
        assert "generic" in listing["profiles"]


def test_thinking_field_picks_the_profiles_values():
    """engine: no-thinking values until a reply shows reasoning; off / on: fixed. Profiles are data; no engine names."""
    from app.config import builtin_presets
    from app.llm import LLMClient

    quality = builtin_presets()["quality"]
    client = LLMClient(f"http://localhost:1/{uuid.uuid4().hex}/v1")  # its own address: the remembered sets are per server
    model = "some-model"
    for thinking, expected in (("engine", "nothink"), ("off", "nothink"), ("on", "think")):
        assert client.sampling(quality.model_copy(update={"thinking": thinking}), model)["mode"] == expected
    LLMClient._thinking.add((client.display_url, model))  # a reply from this model contained reasoning
    assert client.sampling(quality, model)["mode"] == "think"
    assert client.sampling(quality.model_copy(update={"thinking": "off"}), model)["mode"] == "nothink"


def test_localhost_connects_to_ipv4_first():
    """'localhost' is tried as IPv6 first on Windows (~2 s per connection to an IPv4-only server): the client goes
    to 127.0.0.1, falls back to the address as written if nothing answers there, and reports the written one."""
    from app.llm import LLMClient, LLMUnavailable

    client = LLMClient("http://localhost:1/v1")  # port 1: nothing listens
    assert client.base_url == "http://127.0.0.1:1/v1" and client.display_url == "http://localhost:1/v1"
    assert not client.remote and not client.session.trust_env
    with pytest.raises(LLMUnavailable, match="localhost:1"):
        client.list_models()
    assert client.base_url == "http://localhost:1/v1"  # tried 127.0.0.1, then the written address
    other = LLMClient("https://openrouter.example/api/v1", api_key="k")
    assert other.base_url == other.display_url and other.remote
    assert other.session.headers["Authorization"] == "Bearer k"


def test_llm_server_setting_overrides_the_default_and_never_returns_the_key(data_dir):
    class RecordingLLM(FakeLLM):
        def set_endpoint(self, base_url, api_key=""):
            self.endpoint = (base_url, api_key)

    fake = FakePipeline()
    fake.llm = RecordingLLM(["m"])
    client, _ = make_client(data_dir, fake)
    with client:
        default = DEFAULT_LLM_BASE_URL
        s = client.get("/settings").json()["llm"]
        assert s == {"base_url": default, "default_base_url": default, "from_settings": False,
                     "api_key_set": False, "remote": False}
        assert fake.llm.endpoint[0] == default  # applied at startup
        s = client.put("/settings", json={"llm_base_url": "https://cloud.example/v1/", "llm_api_key": "secret"}).json()
        assert s["llm"]["base_url"] == "https://cloud.example/v1" and s["llm"]["remote"] and s["llm"]["api_key_set"]
        assert fake.llm.endpoint == ("https://cloud.example/v1", "secret")  # applied at once
        assert "secret" not in client.get("/settings").text and "secret" not in client.get("/status").text
        assert client.get("/status").json()["llm"]["remote"] is True
        assert client.put("/settings", json={"llm_base_url": "ftp://x"}).status_code == 422
        assert client.put("/settings", json={"llm_base_url": "127.0.0.1:1234/v1"}).status_code == 422
        s = client.put("/settings", json={"llm_reset": True}).json()["llm"]
        assert s["base_url"] == default and not s["from_settings"] and not s["remote"]
        assert fake.llm.endpoint == (default, "")
    client, _ = make_client(data_dir, fake)  # kept across restarts
    with client:
        client.put("/settings", json={"llm_base_url": "http://127.0.0.1:5001/v1"})
    client, _ = make_client(data_dir, fake)
    with client:
        assert client.get("/settings").json()["llm"]["base_url"] == "http://127.0.0.1:5001/v1"
        assert fake.llm.endpoint[0] == "http://127.0.0.1:5001/v1"


def test_events_websocket(data_dir):
    client, _ = make_client(data_dir)
    with client:
        token = client.app.state.token
        with client.websocket_connect(f"/events?token={token}") as ws:
            assert ws.receive_json()["type"] == "hello"
            job_id = submit(client, b"ev", None)["job"]["id"]
            stages = []
            while True:
                event = ws.receive_json()
                if event["type"] == "job" and event["job"]["id"] == job_id:
                    stages.append(event["job"]["stage"])
                    if event["job"]["state"] == "done":
                        break
            assert stages[0] == "queued" and stages[-1] == "done" and "translating" in stages
        with pytest.raises(Exception):
            with client.websocket_connect("/events?token=wrong") as ws:
                ws.receive_json()
