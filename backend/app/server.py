"""HTTP API. FastAPI on 127.0.0.1; the browser extension is a thin client.

Every route needs the token from data/token.txt (Authorization: Bearer <token>; the WebSocket takes it as
?token=). CORS allows only the extension's own origins, so websites can't call the backend. Image bytes stay in
RAM: they are hashed, queued and dropped when their job ends.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
import secrets
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket
from fastapi import WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.formparsers import MultiPartParser

from . import canvas, settings
from .config import (DEFAULT_LLM_BASE_URL, LANGUAGE_FIELDS, Config, Languages, Preset, builtin_presets,
                     default_languages, load_config)
from .db import Database
from .jobs import EventHub, JobQueue
from .llm import LOCAL_HOSTS, LLMError, list_addons, list_prompt_versions, load_profiles
from .models import (
    DESCRIPTIONS, DETECTORS, OCR_READERS, ModelsNeeded, explain_download_error, missing_for, missing_sizes, needed_models,
)
from .models import title as model_title
from .models.download import download as download_model_files
from .models.download import load_manifest, model_status, requirements

VERSION = "0.9.1"
HEARTBEAT_S = 20

# Uploads (POST /jobs) larger than this are refused before they're read: far above any real page (the 100-megapixel
# decoding limit can't be reached by anything bigger), so it only stops absurd or broken uploads from filling memory.
MAX_UPLOAD_BYTES = 512 * 1024 * 1024

# Image bytes stay in RAM, never on disk: Starlette moves an uploaded file over 1 MB into a temporary file. Kept in
# memory up to the upload limit instead; anything bigger never gets that far (UploadLimit).
MultiPartParser.spool_max_size = MAX_UPLOAD_BYTES + 1024 * 1024


class UploadLimit:
    """Refuses an upload by its declared size (Content-Length) before any of it is read: over MAX_UPLOAD_BYTES gets
    413, and one without a declared size gets 411 (the extension always declares it), so no upload can grow past the
    in-memory limit above."""

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http" and scope.get("method") == "POST" and scope.get("path") == "/jobs":
            declared = dict(scope.get("headers") or []).get(b"content-length")
            if declared is None or not declared.isdigit():
                await JSONResponse({"detail": "an upload needs its size (Content-Length)"}, 411)(scope, receive, send)
                return
            if int(declared) > MAX_UPLOAD_BYTES:
                await JSONResponse({"detail": f"upload over {MAX_UPLOAD_BYTES // 2**20} MB"}, 413)(scope, receive, send)
                return
        await self.app(scope, receive, send)


class JobMeta(BaseModel):
    """The JSON part of POST /jobs."""

    model_config = ConfigDict(extra="forbid")
    # page: the whole image; snip: the region `crop` of the image; snip_screen: a cropped screenshot (text-only result)
    kind: Literal["page", "snip", "snip_screen"] = "page"
    crop: tuple[float, float, float, float] | None = None  # snip: x1, y1, x2, y2 as fractions of the image
    anchor: dict[str, Any] | None = None  # snip_screen: where on the page (position, element hint)
    image_url: str | None = None
    page_url: str | None = None
    page_title: str | None = None
    preset: str = "quality"
    overrides: dict[str, Any] = {}  # single preset fields for this job
    languages: Languages | None = None  # this job's languages; left out = the defaults
    force: bool = False  # run even if the URL or image already has a result
    priority: bool = False  # run next


class LookupRequest(BaseModel):
    urls: list[str]


class CanvasPage(BaseModel):
    id: str = Field(max_length=400)  # canvas:<site>/<fingerprint>
    width: int = Field(gt=0)  # the page's size inside the canvas, in pixels (the shape check)
    height: int = Field(gt=0)
    # fingerprint bits a screen capture had under the extension's own notes or chip: left out of the close match
    ignore: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")


class CanvasLookupRequest(BaseModel):
    site: str = Field(max_length=253)
    items: list[CanvasPage] = Field(max_length=50)


class PresetCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=80)
    base: str  # a built-in preset, or one of the user's (duplicated with its changes)
    fields: dict[str, Any] = {}


class PresetUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(None, min_length=1, max_length=80)
    fields: dict[str, Any] | None = None  # the whole set of changed fields; left-out ones follow the base


class BlockEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: str | None = None
    deleted: bool | None = None


class RetranslateRequest(BaseModel):
    preset: str | None = None
    overrides: dict[str, Any] = {}
    languages: Languages | None = None  # the note's own result's languages win (one result, one language)
    page_title: str | None = None


class BackendSettings(BaseModel):
    """PUT /settings: the settings page's backend settings (settings.py). None = unchanged."""

    model_config = ConfigDict(extra="forbid")
    auto_download: bool | None = None  # jobs download missing models themselves, without asking
    offline: bool | None = None  # never download
    unload_before_translate: bool | None = None  # free GPU memory before each LLM call
    # The LLM server (settings page → LLM server)
    llm_base_url: str | None = Field(None, max_length=500)
    llm_api_key: str | None = Field(None, max_length=2000)  # "" = no key; never sent back
    llm_reset: bool = False  # back to the default address, no key


class NeededRequest(BaseModel):
    preset: str | None = None
    overrides: dict[str, Any] = {}


CLEAR_PHRASE = "DELETE ALL NOTES"


class ClearRequest(BaseModel):
    confirm: str = ""


class ClearSiteRequest(BaseModel):
    site: str
    confirm: str = ""


def site_phrase(site: str) -> str:
    return f"DELETE NOTES FOR {site}"


def check_model_names(fields: dict[str, Any]) -> None:
    """Preset fields that name models must name ones the backend has (the Preset model takes any string there)."""
    for slot, known in (("detector", DETECTORS), ("ocr_a", OCR_READERS), ("ocr_b", OCR_READERS), ("ocr_c", OCR_READERS)):
        value = fields.get(slot)
        if value is not None and value not in known:
            raise ValueError(f"unknown {slot} {value!r}; known: {', '.join(known)}")


def short_errors(e: ValidationError) -> str:
    """A preset's validation errors, one line each: "temperature: Input should be a valid number"."""
    return "; ".join(f"{'.'.join(str(p) for p in err['loc']) or 'preset'}: {err['msg']}" for err in e.errors())


def load_token(path: Path) -> str:
    """The shared secret, generated on first start."""
    if path.exists():
        return path.read_text(encoding="utf-8").strip()
    path.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    path.write_text(token + "\n", encoding="utf-8")
    return token


def _gpu_info(models) -> dict[str, Any] | None:
    if models is None or not models.device_known() or models.device not in ("cuda", "mps"):
        return None
    import torch

    if models.device == "mps":  # Apple silicon: the GPU shares the Mac's memory
        mps = torch.mps
        used = mps.driver_allocated_memory() if hasattr(mps, "driver_allocated_memory") else 0
        total = mps.recommended_max_memory() if hasattr(mps, "recommended_max_memory") else 0
        return {"name": "Apple silicon GPU (Metal)", "vram_used_mb": round(used / 2**20), "vram_total_mb": round(total / 2**20)}

    free, total = torch.cuda.mem_get_info()
    return {
        "name": torch.cuda.get_device_name(0),
        "vram_used_mb": round((total - free) / 2**20),
        "vram_total_mb": round(total / 2**20),
    }


def create_app(config: Config | None = None, pipeline=None, downloader=None) -> FastAPI:
    """The backend app. A pipeline can be passed in (tests use a fake one); by default the real one is built.
    downloader(name, models_dir, on_progress) fetches a model for the Download button (tests pass a fake)."""
    config = config or load_config()
    downloader = downloader or download_model_files
    models = None
    if pipeline is None:
        from .llm import LLMClient
        from .models import ModelManager
        from .pipeline import Pipeline

        models = ModelManager(config)
        llm = LLMClient(DEFAULT_LLM_BASE_URL, "", config.llm.timeout_s)  # the settings page's server: below
        pipeline = Pipeline(config, models, llm)
    llm = getattr(pipeline, "llm", None)

    db = Database(config.data_dir / "manga_notes.db")
    token = load_token(config.data_dir / "token.txt")
    events = EventHub()
    queue = JobQueue(db, pipeline, events)
    # Built-in presets are read-only; the user's own are stored in the database as the fields they changed over a
    # built-in base. One dict holds both: jobs look presets up here.
    builtins = builtin_presets()
    presets: dict[str, Preset] = dict(builtins)
    user_records: dict[str, dict[str, Any]] = {}

    def build_user_preset(record: dict[str, Any]) -> Preset:
        if record.get("base") not in builtins:
            raise ValueError(f"unknown base preset {record.get('base')!r}")
        fields = dict(record.get("fields") or {})
        fields.pop("name", None)
        for key in LANGUAGE_FIELDS:  # languages are picked per job; older saved presets may still name them
            fields.pop(key, None)
        check_model_names(fields)
        return Preset.model_validate({**builtins[record["base"]].model_dump(), **fields, "name": record["name"]})

    for key, record in db.user_presets().items():
        try:
            presets[key] = build_user_preset(record)
            user_records[key] = record
        except (ValueError, ValidationError) as e:
            print(f"Preset {key!r} from the database is ignored: {e}")
    # Changed from the settings page; stored in the database's settings table (settings.py has the defaults).
    backend_settings = settings.stored(db)

    def apply_settings() -> None:
        if models is not None:
            models.auto_download = backend_settings["auto_download"]
            models.offline = backend_settings["offline"]
        if hasattr(pipeline, "unload_before_translate"):
            pipeline.unload_before_translate = backend_settings["unload_before_translate"]

    apply_settings()

    # The LLM server: the settings page's address and key. Local by default; a server elsewhere is the user's own
    # choice and is labelled as sending page text off this machine.
    def apply_llm_endpoint() -> None:
        if llm is not None and hasattr(llm, "set_endpoint"):
            llm.set_endpoint(*settings.llm_endpoint(db))

    apply_llm_endpoint()

    def settings_reply() -> dict[str, Any]:
        url, key = settings.llm_endpoint(db)
        return {
            **backend_settings,
            "llm": {
                "base_url": url,
                "default_base_url": DEFAULT_LLM_BASE_URL,
                "from_settings": db.get_setting("llm_base_url") is not None or db.get_setting("llm_api_key") is not None,
                "api_key_set": bool(key),  # the key itself is never sent back
                "remote": urlparse(url).hostname not in LOCAL_HOSTS,
            },
        }

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        interrupted = db.interrupt_unfinished_jobs()
        if interrupted:
            print(f"{interrupted} unfinished job(s) from the previous run marked interrupted")
        queue.start()
        yield
        queue.stop()
        db.checkpoint()

    # no /docs, /redoc or /openapi.json: they'd be the only pages open without the token (and /docs loads scripts from
    # a CDN when opened); the API is described in the code
    app = FastAPI(title="Manga Notes backend", version=VERSION, lifespan=lifespan, docs_url=None, redoc_url=None,
                  openapi_url=None)
    app.add_middleware(UploadLimit)
    app.state.db, app.state.queue, app.state.token, app.state.events = db, queue, token, events
    origins = [f"{scheme}://{ext}" for ext in config.server.extension_ids for scheme in ("moz-extension", "chrome-extension")]
    app.add_middleware(
        CORSMiddleware, allow_origins=origins, allow_methods=["*"], allow_headers=["Authorization", "Content-Type"]
    )

    def check_token(request: Request) -> None:
        if not secrets.compare_digest(request.headers.get("authorization", ""), f"Bearer {token}"):
            raise HTTPException(401, "missing or wrong token (see data/token.txt)")

    api = APIRouter(dependencies=[Depends(check_token)])

    def result_or_404(image_id: int) -> dict[str, Any]:
        result = db.latest_result(image_id)
        if result is None:
            raise HTTPException(404, f"no result for image {image_id}")
        return result

    # ------------------------------------------------------------ status

    @api.get("/status")
    def status() -> dict[str, Any]:
        url = settings.llm_endpoint(db)[0]
        llm_info: dict[str, Any] = {"base_url": url, "remote": urlparse(url).hostname not in LOCAL_HOSTS}
        if llm is not None:
            try:
                llm_info.update(reachable=True, models=llm.list_models())
                if hasattr(llm, "observed_thinking"):
                    llm_info["thinking"] = llm.observed_thinking()
            except LLMError as e:
                llm_info.update(reachable=False, error=str(e))
        known = models is not None and models.device_known()  # right after start, the GPU check may still run
        return {
            "version": VERSION,
            "device": models.device if known else None,
            "device_checking": models is not None and not known,
            "cpu_reason": models.cpu_reason if known else None,  # why models run on the CPU, when they do
            # models the GPU safety net moved to the CPU this run: name -> why
            "cpu_fallbacks": {model_title(n): why for n, why in models.cpu_fallbacks.items()} if models else {},
            "gpu": _gpu_info(models),
            "models_loaded": models.loaded() if models else [],
            "llm": llm_info,
            "queue": {"queued": len(queue), "running": queue.running.id if queue.running else None, "paused": queue.paused},
        }

    # ------------------------------------------------------------ jobs

    @api.post("/jobs")
    async def submit_job(image: UploadFile = File(...), meta: str = Form("{}")) -> dict[str, Any]:
        try:
            m = JobMeta.model_validate_json(meta)
        except ValidationError as e:
            raise HTTPException(422, f"invalid meta: {e}")
        if m.kind == "snip":
            c = m.crop
            if c is None or not (0 <= c[0] < c[2] <= 1 and 0 <= c[1] < c[3] <= 1):
                raise HTTPException(422, "a snip needs crop [x1, y1, x2, y2] as fractions of the image, x1 < x2, y1 < y2")
        data = await image.read()
        if not data:
            raise HTTPException(422, "empty image")
        sha256 = hashlib.sha256(data).hexdigest()
        if not m.force and m.kind == "page":  # a snip always reads its region again
            image_id = (m.image_url and db.image_for_url(m.image_url)) or db.image_for_sha(sha256)
            if image_id and db.has_result(image_id):
                if m.image_url:
                    db.add_url(m.image_url, image_id, m.page_url)
                return {"cached": True, "result": db.latest_result(image_id)}
        if m.preset not in presets:
            raise HTTPException(422, f"unknown preset {m.preset!r}; known: {', '.join(presets)}")
        try:
            check_model_names(m.overrides)
        except ValueError as e:
            raise HTTPException(422, str(e))
        try:
            preset = Preset.model_validate({**presets[m.preset].model_dump(), **m.overrides}).with_languages(m.languages)
        except ValidationError as e:
            raise HTTPException(422, f"invalid overrides: {e}")
        if not backend_settings["auto_download"] and not backend_settings["offline"] and (
            missing := missing_for(needed_models(preset), config.models_dir)
        ):
            # nothing downloads without the user's go-ahead: say what's needed, the extension offers the download
            needed = ModelsNeeded(missing, missing_sizes(missing, config.models_dir))
            raise HTTPException(409, {"code": "models_needed", "message": str(needed), "models": missing})
        job = queue.submit(
            kind=m.kind, data=data, sha256=sha256, preset=preset,
            image_url=m.image_url, page_url=m.page_url, page_title=m.page_title,
            crop=m.crop if m.kind == "snip" else None, anchor=m.anchor if m.kind == "snip_screen" else None,
        )
        if m.priority:
            queue.prioritize(job.id)
        return {"cached": False, "job": job.public()}

    @api.get("/jobs")
    def list_jobs(since: float | None = None) -> dict[str, Any]:
        return queue.snapshot(since)

    @api.get("/jobs/{job_id}")
    def get_job(job_id: str) -> dict[str, Any]:
        job = queue.get(job_id)
        if job is not None:
            body = job.public()
            if job.state == "done" and job.image_id is not None:
                body["result"] = db.latest_result(job.image_id)
            return body
        row = db.job(job_id)  # older than the in-memory history, or from a previous run
        if row is None:
            raise HTTPException(404, f"no job {job_id}")
        return {k: row[k] for k in ("id", "kind", "state", "stage", "error", "image_id", "image_url", "page_url")}

    @api.post("/jobs/{job_id}/cancel")
    def cancel_job(job_id: str) -> dict[str, Any]:
        if not queue.cancel(job_id):
            raise HTTPException(409, f"job {job_id} is not queued or running")
        return {"ok": True}

    @api.post("/jobs/{job_id}/prioritize")
    def prioritize_job(job_id: str) -> dict[str, Any]:
        if not queue.prioritize(job_id):
            raise HTTPException(409, f"job {job_id} is not queued")
        return {"ok": True}

    @api.post("/queue/pause")
    def pause() -> dict[str, Any]:
        queue.pause()
        return {"paused": True}

    @api.post("/queue/resume")
    def resume() -> dict[str, Any]:
        queue.resume()
        return {"paused": False}

    # ------------------------------------------------------------ results

    @api.post("/lookup")
    def lookup(req: LookupRequest) -> dict[str, Any]:
        """Saved results for image URLs (auto-show on page load); null where none is known."""
        results: dict[str, Any] = {}
        for url in req.urls:
            image_id = db.image_for_url(url)
            results[url] = db.latest_result(image_id) if image_id else None
        return {"results": results}

    @api.post("/lookup/canvas")
    def lookup_canvas(req: CanvasLookupRequest) -> dict[str, Any]:
        """Saved results for canvas pages (auto-show, page flips): the exact id, else the same site's closest saved
        page (close fingerprint, same shape); null where none is known, and always for a blank canvas (a flat
        fingerprint: one plain colour is no page, even if one was saved by mistake)."""
        saved = db.canvas_images(req.site) if req.items else []
        results: dict[str, Any] = {}
        for item in req.items:
            parsed = canvas.parse_canvas_id(item.id)
            if parsed is not None and canvas.is_flat(parsed[1]):
                results[item.id] = None
                continue
            image_id = db.image_for_url(item.id) or canvas.nearest(item.id, item.width, item.height, saved, item.ignore)
            results[item.id] = db.latest_result(image_id) if image_id else None
        return {"results": results}

    @api.get("/results/{image_id}")
    def get_result(image_id: int) -> dict[str, Any]:
        return result_or_404(image_id)

    @api.delete("/results/{image_id}")
    def forget(image_id: int) -> dict[str, Any]:
        if not db.forget_image(image_id):
            raise HTTPException(404, f"no image {image_id}")
        return {"ok": True}

    # ------------------------------------------------------------ one note: Edit, Delete, Save & retranslate

    def block_or_404(block_id: int) -> dict[str, Any]:
        block = db.block(block_id)
        if block is None:
            raise HTTPException(404, f"no note {block_id}")
        return block

    @api.patch("/blocks/{block_id}")
    def edit_block(block_id: int, req: BlockEdit) -> dict[str, Any]:
        """source: the user's correction of the original text ("" or null: back to the model's reading);
        deleted: Delete (true) or Undo (false). Returns the image's result as it is now."""
        block = block_or_404(block_id)
        if "source" in req.model_fields_set:
            text = (req.source or "").strip()
            db.edit_block(block_id, source=text or None, clear_source=not text)
        if req.deleted is not None:
            db.edit_block(block_id, deleted=req.deleted)
        return result_or_404(block["image_id"])

    def note_languages(block: dict[str, Any], requested: Languages | None) -> Languages | None:
        """A note is translated again into its own result's language, so one image's notes stay in one language.
        The requested notes apply only when the request is for that same language. Older results recorded none:
        the request's languages are used."""
        target = block.get("target_language")
        if not target:
            return requested
        notes = requested.language_notes if requested and requested.target_language == target else None
        return Languages(source_language=block.get("source_language") or None, target_language=target,
                         language_notes=notes)

    @api.post("/blocks/{block_id}/retranslate")
    def retranslate_block(block_id: int, req: RetranslateRequest) -> dict[str, Any]:
        """Queue one note's translation again (LLM only), with the page's other notes as context."""
        block = block_or_404(block_id)
        preset = resolve_preset(req.preset, req.overrides).with_languages(note_languages(block, req.languages))
        job = queue.submit_retranslate(block_id=block_id, image_id=block["image_id"], preset=preset, page_title=req.page_title)
        return {"job": job.public()}

    @api.post("/results/{image_id}/restore")
    def restore_notes(image_id: int) -> dict[str, Any]:
        """Restore deleted notes (the right-click menu): all of the image's hidden notes come back."""
        restored = db.restore_notes(image_id)
        return {"restored": restored, "result": result_or_404(image_id)}

    # ------------------------------------------------------------ choices for the popup

    def preset_entry(key: str) -> dict[str, Any]:
        p = presets[key]
        record = user_records.get(key)
        slots = ("name", "llm_model", "detector", "ocr_a", "ocr_b", "ocr_c", "ocr_c_mode")
        return {
            "key": key, **{f: getattr(p, f) for f in slots},
            "builtin": key in builtins, "base": record["base"] if record else None,
            "fields": record.get("fields", {}) if record else {}, "values": p.model_dump(exclude=set(LANGUAGE_FIELDS)),
        }

    @api.get("/presets")
    def list_presets() -> dict[str, Any]:
        """Built-in and the user's presets (each with its full values, and for the user's, the fields changed over
        its base), the models usable in each slot, the LLM profiles (llm_profiles.toml), and the prompt add-ons
        and prompt versions found in prompts/."""
        try:
            profiles = list(load_profiles())
        except OSError:
            profiles = []
        return {
            "presets": [preset_entry(k) for k in presets],
            "models": {"detectors": DETECTORS, "ocr": OCR_READERS},
            "profiles": profiles,
            "addons": list_addons(),
            "prompt_versions": list_prompt_versions(),
            # what jobs use when the extension sends no languages
            "languages": default_languages(),
        }

    def save_preset(key: str, record: dict[str, Any]) -> dict[str, Any]:
        try:
            preset = build_user_preset(record)
        except ValueError as e:
            raise HTTPException(422, str(e))
        except ValidationError as e:
            raise HTTPException(422, short_errors(e))
        db.save_user_preset(key, record)
        presets[key] = preset
        user_records[key] = record
        return preset_entry(key)

    @api.post("/presets")
    def create_preset(req: PresetCreate) -> dict[str, Any]:
        """Duplicate: a new preset from a built-in one, or from one of the user's (its changes are kept)."""
        if req.base in builtins:
            base, fields = req.base, dict(req.fields)
        elif req.base in user_records:
            base, fields = user_records[req.base]["base"], {**user_records[req.base].get("fields", {}), **req.fields}
        else:
            raise HTTPException(422, f"unknown base preset {req.base!r}")
        slug = re.sub(r"[^a-z0-9]+", "-", req.name.lower()).strip("-") or "preset"
        key, n = slug, 2
        while key in presets:
            key, n = f"{slug}-{n}", n + 1
        return save_preset(key, {"name": req.name.strip(), "base": base, "fields": fields})

    @api.put("/presets/{key}")
    def update_preset(key: str, req: PresetUpdate) -> dict[str, Any]:
        """Rename, and/or replace the fields changed over the base (a field left out goes back to the base's)."""
        if key in builtins:
            raise HTTPException(403, "built-in presets are read-only: duplicate one to change it")
        if key not in user_records:
            raise HTTPException(404, f"no preset {key!r}")
        record = dict(user_records[key])
        if req.name is not None:
            record["name"] = req.name.strip()
        if req.fields is not None:
            record["fields"] = req.fields
        return save_preset(key, record)

    @api.delete("/presets/{key}")
    def delete_preset(key: str) -> dict[str, Any]:
        if key in builtins:
            raise HTTPException(403, "built-in presets can't be deleted")
        if not db.delete_user_preset(key):
            raise HTTPException(404, f"no preset {key!r}")
        presets.pop(key, None)
        user_records.pop(key, None)
        return {"ok": True}

    @api.get("/models/llm")
    def llm_models() -> dict[str, Any]:
        """The LLM server's model list. Some servers list every downloaded model, not only loaded ones."""
        if llm is None:
            return {"models": [], "error": "no LLM client"}
        try:
            return {"models": llm.list_models(), "error": None}
        except LLMError as e:
            return {"models": [], "error": str(e)}

    # ------------------------------------------------------------ models (options page → Models)
    # Only detectors and OCR models are ever downloaded; the LLM is the user's own.

    downloads: dict[str, dict[str, Any]] = {}  # name -> {fraction, error, done}: Download buttons, this run only
    downloads_lock = threading.Lock()

    def model_entry(name: str) -> dict[str, Any]:
        # the download's state first, as it is now, then the files: a download reported done has its files counted
        download = dict(state) if (state := downloads.get(name)) else None
        info = model_status(name, config.models_dir)
        info["title"] = model_title(name)
        info["description"] = DESCRIPTIONS.get(name, "")
        info["role"] = "detector" if name in DETECTORS else "ocr" if name in OCR_READERS else "support"
        info["required_by"] = [n for n in load_manifest() if n != name and name in requirements(n)]
        info["used_by"] = [k for k, p in presets.items() if any(name in requirements(n) for n in needed_models(p))]
        info["download"] = download
        return info

    def resolve_preset(key: str | None, overrides: dict[str, Any]) -> Preset:
        if (key or "quality") not in presets:
            raise HTTPException(422, f"unknown preset {key!r}")
        try:
            return Preset.model_validate({**presets[key or "quality"].model_dump(), **overrides})
        except ValidationError as e:
            raise HTTPException(422, f"invalid overrides: {e}")

    @api.get("/settings")
    def get_backend_settings() -> dict[str, Any]:
        return settings_reply()

    @api.put("/settings")
    def put_backend_settings(req: BackendSettings) -> dict[str, Any]:
        for key in settings.DEFAULTS:
            if (value := getattr(req, key)) is not None:
                db.set_setting(key, value)
                backend_settings[key] = value
        apply_settings()
        if req.llm_base_url is not None:
            url = req.llm_base_url.strip().rstrip("/")
            parts = urlparse(url)
            if parts.scheme not in ("http", "https") or not parts.hostname:
                raise HTTPException(422, "The LLM server address must start with http:// or https://, e.g. http://127.0.0.1:1234/v1")
        if req.llm_reset:
            db.set_setting("llm_base_url", None)
            db.set_setting("llm_api_key", None)
        if req.llm_base_url is not None:
            db.set_setting("llm_base_url", url)
        if req.llm_api_key is not None:
            db.set_setting("llm_api_key", req.llm_api_key.strip())
        if req.llm_reset or req.llm_base_url is not None or req.llm_api_key is not None:
            apply_llm_endpoint()
        return settings_reply()

    @api.get("/models")
    def list_models() -> dict[str, Any]:
        return {"models": [model_entry(n) for n in load_manifest()], "offline": backend_settings["offline"],
                "auto_download": backend_settings["auto_download"]}

    @api.post("/models/needed")
    def models_needed(req: NeededRequest) -> dict[str, Any]:
        """The models jobs with these choices would use, and which of them aren't downloaded yet."""
        preset = resolve_preset(req.preset, req.overrides)
        names = list(dict.fromkeys(n for m in needed_models(preset) for n in requirements(m)))
        entries = [model_entry(n) for n in names]
        return {"needed": names, "missing": [e for e in entries if e["status"] != "downloaded"],
                "offline": backend_settings["offline"], "auto_download": backend_settings["auto_download"]}

    @api.post("/models/{name}/download")
    def download_model(name: str) -> dict[str, Any]:
        if name not in load_manifest():
            raise HTTPException(404, f"unknown model {name!r}")
        if backend_settings["offline"]:
            raise HTTPException(409, "offline mode is on (settings → Models): downloads are turned off")
        with downloads_lock:
            if (current := downloads.get(name)) and not current["done"]:
                return {"ok": True, "download": current}
            state = downloads[name] = {"fraction": 0.0, "error": None, "done": False}

        def run() -> None:
            try:
                downloader(name, config.models_dir, lambda _n, f: state.update(fraction=f))
                state.update(fraction=1.0, done=True)
            except Exception as e:
                state.update(error=explain_download_error(name, e), done=True)

        threading.Thread(target=run, name=f"download-{name}", daemon=True).start()
        return {"ok": True, "download": state}

    # ------------------------------------------------------------ storage (options page → Advanced)

    @api.get("/storage")
    def storage() -> dict[str, Any]:
        return db.storage()

    @api.post("/storage/clear")
    def clear_notes(req: ClearRequest) -> dict[str, Any]:
        """Clear all notes. Rows in the database only; nothing here removes a file."""
        if req.confirm != CLEAR_PHRASE:
            raise HTTPException(422, f'to clear all notes, send {{"confirm": "{CLEAR_PHRASE}"}}')
        deleted = queue.clear_notes()
        if deleted is None:
            raise HTTPException(409, "jobs are queued or running; wait for them or cancel them first")
        return {"ok": True, "deleted": deleted}

    @api.get("/storage/sites")
    def storage_sites() -> dict[str, Any]:
        return {"sites": db.sites()}

    @api.post("/storage/clear-site")
    def clear_site(req: ClearSiteRequest) -> dict[str, Any]:
        """Clear notes for one site. Rows in the database only; nothing here removes a file."""
        site = req.site.strip().lower()
        if not site:
            raise HTTPException(422, "name the site to clear")
        if req.confirm != site_phrase(site):
            raise HTTPException(422, f'to clear this site\'s notes, send {{"site": "{site}", "confirm": "{site_phrase(site)}"}}')
        deleted = queue.clear_site(site)
        if deleted is None:
            raise HTTPException(409, "jobs are queued or running; wait for them or cancel them first")
        return {"ok": True, "deleted": deleted}

    app.include_router(api)

    # ------------------------------------------------------------ live events

    @app.websocket("/events")
    async def events_ws(ws: WebSocket) -> None:
        if not secrets.compare_digest(ws.query_params.get("token", ""), token):
            await ws.close(code=4401)
            return
        await ws.accept()
        sub = events.subscribe()
        try:
            await ws.send_json({"type": "hello", "version": VERSION, "paused": queue.paused})
            while True:
                try:
                    event = await asyncio.wait_for(sub[1].get(), timeout=HEARTBEAT_S)
                except asyncio.TimeoutError:
                    event = {"type": "heartbeat"}
                await ws.send_json(event)
        except WebSocketDisconnect:
            pass
        finally:
            events.unsubscribe(sub)

    return app
