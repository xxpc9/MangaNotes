"""Job queue: held in RAM only, one GPU worker thread, first come first served.

Image bytes live only in the queued job and are dropped when it finishes; the database keeps the job's history
without them. "Run next" (prioritize) is the one way to jump the queue. If the backend stops, unfinished jobs are
lost; at the next start the database marks them interrupted and the extension resubmits from their URLs.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
import traceback
import uuid
from dataclasses import dataclass, field
from typing import Any

from .config import Preset
from .db import Database, now, site_of
from .models import ModelUnavailable
from .pipeline import ImageDecodeError, JobCancelled, RetranslateError

KEEP_RECENT = 50  # finished jobs kept in memory for GET /jobs
FINISHED = {"done", "failed", "cancelled"}


class EventHub:
    """Fans job events out to WebSocket listeners; publish() is safe to call from any thread."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subs: set[tuple[asyncio.AbstractEventLoop, asyncio.Queue]] = set()

    def subscribe(self) -> tuple[asyncio.AbstractEventLoop, asyncio.Queue]:
        sub = (asyncio.get_running_loop(), asyncio.Queue(maxsize=1000))
        with self._lock:
            self._subs.add(sub)
        return sub

    def unsubscribe(self, sub) -> None:
        with self._lock:
            self._subs.discard(sub)

    def publish(self, event: dict[str, Any]) -> None:
        with self._lock:
            subs = list(self._subs)
        for loop, q in subs:
            loop.call_soon_threadsafe(self._put, q, event)

    @staticmethod
    def _put(q: asyncio.Queue, event: dict[str, Any]) -> None:
        try:
            q.put_nowait(event)
        except asyncio.QueueFull:  # a listener that stopped reading loses events, not the backend
            pass


@dataclass
class Job:
    id: str
    kind: str
    preset: Preset
    data: bytes | None  # the image, dropped when the job finishes
    sha256: str
    image_url: str | None = None
    page_url: str | None = None
    page_title: str | None = None
    crop: tuple[float, float, float, float] | None = None  # kind "snip": the region, fractions of the image
    anchor: dict[str, Any] | None = None  # kind "snip_screen": where on the page it was taken
    snip: dict[str, Any] | None = None  # kind "snip_screen", once done: its notes (text only, in memory only)
    block_id: int | None = None  # kind "retranslate": the note to translate again
    state: str = "queued"  # queued, running, done, failed, cancelled
    stage: str = "queued"  # queued, decoding, downloading, detecting, ocr, translating, then the final state
    detail: str | None = None  # with stage "downloading": "Hayai · 45%"
    error: str | None = None
    image_id: int | None = None
    timings: dict[str, float] = field(default_factory=dict)
    created: float = field(default_factory=time.time)
    updated: float = field(default_factory=time.time)
    started: float | None = None  # when the worker took it (the popup shows elapsed time)
    finished: float | None = None
    notes: int | None = None  # blocks in the stored result, once done
    cancel_requested: bool = False

    def public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "state": self.state,
            "stage": self.stage,
            "detail": self.detail,
            "error": self.error,
            "image_id": self.image_id,
            "image_url": self.image_url,
            "page_url": self.page_url,
            "page_title": self.page_title,
            "preset": self.preset.name,
            "timings": self.timings,
            "created": self.created,
            "updated": self.updated,
            "started": self.started,
            "finished": self.finished,
            "notes": self.notes,
            "crop": list(self.crop) if self.crop else None,
            "snip": self.snip,
            "block_id": self.block_id,
        }


def screen_snip_notes(page) -> dict[str, Any]:
    """A screenshot snip's result as the extension's snip card shows it: text only, boxes as fractions of the
    snipped region. Screenshot snips are temporary: this lives with the job (in memory) and is never saved."""
    return {"blocks": [
        {"idx": b.idx, "box": list(b.box), "vertical": b.vertical, "source": b.source, "translation": b.translation,
         "ocr_a": b.ocr_a, "ocr_b": b.ocr_b, "ocr_c": b.ocr_c, "failed": b.failed}
        for b in page.blocks
    ]}


class JobQueue:
    def __init__(self, db: Database, pipeline, events: EventHub | None = None):
        self.db = db
        self.pipeline = pipeline
        self.events = events or EventHub()
        self._cond = threading.Condition()
        self._waiting: list[Job] = []  # in run order
        self._jobs: dict[str, Job] = {}  # waiting, running and the most recent finished ones
        self._finished: list[str] = []
        self.running: Job | None = None
        self.paused = False
        self._stop = False
        self._thread: threading.Thread | None = None

    # ------------------------------------------------------------ lifecycle

    def start(self) -> None:
        self._thread = threading.Thread(target=self._work, name="gpu-worker", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        with self._cond:
            self._stop = True
            self._cond.notify_all()
        if self._thread:
            self._thread.join(timeout)

    # ------------------------------------------------------------ requests from the API

    def submit(
        self, *, kind: str, data: bytes, sha256: str, preset: Preset,
        image_url: str | None, page_url: str | None, page_title: str | None,
        crop: tuple[float, float, float, float] | None = None, anchor: dict[str, Any] | None = None,
    ) -> Job:
        job = Job(
            id=uuid.uuid4().hex[:12], kind=kind, preset=preset, data=data, sha256=sha256,
            image_url=image_url, page_url=page_url, page_title=page_title, crop=crop, anchor=anchor,
        )
        self.db.insert_job({
            "id": job.id, "kind": kind, "image_url": image_url, "page_url": page_url, "page_title": page_title,
            "state": "queued", "stage": "queued", "settings_json": preset.model_dump_json(), "created": now(),
        })
        with self._cond:
            self._waiting.append(job)
            self._jobs[job.id] = job
            self._cond.notify_all()
        self._publish(job)
        self._publish_order()
        return job

    def submit_retranslate(self, *, block_id: int, image_id: int, preset: Preset, page_title: str | None = None) -> Job:
        """One note again (the popup's Save & retranslate): no image, only the LLM step, so it's quick."""
        job = Job(
            id=uuid.uuid4().hex[:12], kind="retranslate", preset=preset, data=None, sha256="",
            page_title=page_title, block_id=block_id, image_id=image_id,
        )
        self.db.insert_job({
            "id": job.id, "kind": job.kind, "image_url": None, "page_url": None, "page_title": page_title,
            "state": "queued", "stage": "queued", "settings_json": preset.model_dump_json(), "created": now(),
        })
        with self._cond:
            self._waiting.append(job)
            self._jobs[job.id] = job
            self._cond.notify_all()
        self._publish(job)
        self._publish_order()
        return job

    def get(self, job_id: str) -> Job | None:
        return self._jobs.get(job_id)

    def snapshot(self, since: float | None = None) -> dict[str, Any]:
        """Running, queued (in run order) and recently finished jobs; with since, only jobs changed after it."""
        def keep(job: Job) -> bool:
            return since is None or job.updated > since

        with self._cond:
            running = self.running
            waiting = list(self._waiting)
            finished = [self._jobs[i] for i in reversed(self._finished) if i in self._jobs]
        return {
            "now": time.time(),
            "paused": self.paused,
            "running": running.public() if running and keep(running) else None,
            "queued": [j.public() for j in waiting if keep(j)],
            "recent": [j.public() for j in finished if keep(j)],
        }

    def cancel(self, job_id: str) -> bool:
        """A queued job is dropped at once; a running one stops at its next stage boundary."""
        with self._cond:
            job = self._jobs.get(job_id)
            if job is None or job.state in FINISHED:
                return False
            if job in self._waiting:
                self._waiting.remove(job)
                waiting = True
            else:
                job.cancel_requested = True
                waiting = False
        if waiting:
            self._finish(job, "cancelled")
            self._publish_order()
        return True

    def prioritize(self, job_id: str) -> bool:
        """Run next: moves a queued job to the front."""
        with self._cond:
            job = self._jobs.get(job_id)
            if job is None or job not in self._waiting:
                return False
            self._waiting.remove(job)
            self._waiting.insert(0, job)
        self._set(job)
        self._publish_order()
        return True

    def pause(self) -> None:
        """Finishes the running job and holds the rest."""
        with self._cond:
            self.paused = True
        self.events.publish({"type": "queue", "paused": True})

    def resume(self) -> None:
        with self._cond:
            self.paused = False
            self._cond.notify_all()
        self.events.publish({"type": "queue", "paused": False})

    def __len__(self) -> int:
        return len(self._waiting)

    def clear_notes(self) -> dict[str, int] | None:
        """Clear all notes, unless a job is queued or running (None). Holding the queue lock keeps the worker from
        starting a job meanwhile; the finished-job list goes too, as it points at the deleted images."""
        with self._cond:
            if self.running or self._waiting:
                return None
            deleted = self.db.clear_notes()
            for job_id in self._finished:
                self._jobs.pop(job_id, None)
            self._finished.clear()
        return deleted

    def clear_site(self, site: str) -> dict[str, int] | None:
        """Clear notes for one site, under the same rule as clear_notes; finished jobs from that site are dropped
        from the in-memory list too."""
        with self._cond:
            if self.running or self._waiting:
                return None
            site = site.strip().lower()
            gone = self.db.images_only_on(site)
            deleted = self.db.clear_site(site)
            for job_id in list(self._finished):
                job = self._jobs.get(job_id)
                if job and (site_of(job.page_url) == site or (not job.page_url and job.image_id in gone)):
                    self._jobs.pop(job_id, None)
                    self._finished.remove(job_id)
        return deleted

    # ------------------------------------------------------------ worker

    def _work(self) -> None:
        while True:
            with self._cond:
                while not self._stop and (self.paused or not self._waiting):
                    self._cond.wait()
                if self._stop:
                    return
                job = self._waiting.pop(0)
                self.running = job
            self._publish_order()
            try:
                self._run(job)
            finally:
                with self._cond:
                    self.running = None

    def _run_retranslate(self, job: Job) -> None:
        self._set(job, state="running", stage="translating")
        try:
            block = self.db.block(job.block_id)
            if block is None:
                self._finish(job, "failed", "the note no longer exists")
                return
            translation = self.pipeline.retranslate(job.preset, self.db.result_blocks(block["result_id"]), job.block_id)
            self.db.set_block_translation(job.block_id, translation)
            job.notes = 1
            self._finish(job, "done")
        except RetranslateError as e:  # the old translation stays
            self._finish(job, "failed", str(e))
        except Exception as e:
            traceback.print_exc()
            self._finish(job, "failed", f"{type(e).__name__}: {e}")

    def _run(self, job: Job) -> None:
        job.started = time.time()
        if job.kind == "retranslate":
            return self._run_retranslate(job)
        self._set(job, state="running", stage="decoding")
        try:
            page = self.pipeline.run(
                job.data, job.preset, translate=True,
                on_stage=lambda stage, detail=None: self._set(job, stage=stage, detail=detail),
                cancelled=lambda: job.cancel_requested,
                **({"snip_crop": job.crop} if job.crop else {}),
                **({"snip": True} if job.kind != "page" else {}),
            )
            job.timings = page.timings
            if page.error:
                # The LLM step failed. Nothing is stored: a cached result without translations would be returned
                # for this URL from then on. Retrying runs the whole page again.
                self._finish(job, "failed", f"translation failed: {page.error}")
                return
            stored = dict(sha256=job.sha256, width=page.width, height=page.height, image_url=job.image_url,
                          page_url=job.page_url, page=page, settings=job.preset.model_dump())
            if job.kind == "snip":
                job.image_id, _ = self.db.store_snip(**stored, crop=job.crop)
            elif job.kind == "snip_screen":
                job.snip = screen_snip_notes(page)  # temporary: kept with the job only, never saved
            else:
                job.image_id, _ = self.db.store_result(**stored)
            job.notes = len(page.blocks)
            self._finish(job, "done")
        except JobCancelled:
            self._finish(job, "cancelled")
        except (ImageDecodeError, ModelUnavailable) as e:  # messages meant for the user as they are
            self._finish(job, "failed", str(e))
        except Exception as e:  # any model or pipeline error fails this job, never the worker
            traceback.print_exc()
            self._finish(job, "failed", f"{type(e).__name__}: {e}")

    # ------------------------------------------------------------ state changes

    def _set(self, job: Job, **changes: Any) -> None:
        for key, value in changes.items():
            setattr(job, key, value)
        job.updated = time.time()
        db_fields = {k: v for k, v in changes.items() if k in ("state", "stage", "error")}
        if db_fields:
            self.db.update_job(job.id, **db_fields)
        self._publish(job)

    def _finish(self, job: Job, state: str, error: str | None = None) -> None:
        job.data = None
        job.state, job.stage, job.error, job.updated = state, state, error, time.time()
        job.detail = None
        job.finished = job.updated
        self.db.update_job(
            job.id, state=state, stage=state, error=error, image_id=job.image_id,
            timings_json=json.dumps(job.timings), finished=now(),
        )
        with self._cond:
            self._finished.append(job.id)
            while len(self._finished) > KEEP_RECENT:
                self._jobs.pop(self._finished.pop(0), None)
        self._publish(job)

    def _publish(self, job: Job) -> None:
        self.events.publish({"type": "job", "job": job.public()})

    def _publish_order(self) -> None:
        """Queue positions for the per-image badges (#1 runs next)."""
        with self._cond:
            queued = [j.id for j in self._waiting]
            running = self.running.id if self.running else None
        self.events.publish({"type": "order", "running": running, "queued": queued})
