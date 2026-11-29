"""One image through the pipeline.

decode -> detect -> reading order -> crop -> OCR A and B -> compare -> OCR C (always / on disagreement) -> translate

Hard rule: image bytes and pixels live only in RAM. Nothing here writes an image to disk.
"""

from __future__ import annotations

import re
import time
import unicodedata
import warnings
from collections.abc import Callable
from dataclasses import dataclass, field
from io import BytesIO

import numpy as np
from PIL import Image, ImageOps

from .config import Config, Preset
from .llm import BlockInput, LLMClient, LLMError
from .models import NO_DETECTOR, ModelManager
from .models import title as model_title

DEFAULT_MAX_PIXELS = 100_000_000


# ---------------------------------------------------------------- images


class ImageDecodeError(ValueError):
    pass


class JobCancelled(Exception):
    """Raised between stages when the job queue asks a running job to stop."""


def decode_image(data: bytes, max_pixels: int = DEFAULT_MAX_PIXELS) -> np.ndarray:
    """Image bytes -> RGB uint8 array (H, W, 3), with EXIF rotation and transparency flattened onto white."""
    try:
        img = Image.open(BytesIO(data))
        w, h = img.size
        if w * h > max_pixels:
            raise ImageDecodeError(f"image is {w} x {h}, over the {max_pixels / 1e6:.0f} MP limit")
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", Image.DecompressionBombWarning)
            img = ImageOps.exif_transpose(img)
            img.load()
    except ImageDecodeError:
        raise
    except (OSError, ValueError, Image.DecompressionBombError) as e:
        raise ImageDecodeError(f"could not decode image: {e}") from e

    if img.mode in ("RGBA", "LA", "PA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        flat = Image.new("RGB", rgba.size, (255, 255, 255))
        flat.paste(rgba, mask=rgba.getchannel("A"))
        img = flat
    elif img.mode != "RGB":
        img = img.convert("RGB")
    return np.asarray(img)


def encode_for_llm(rgb: np.ndarray, max_side: int, fmt: str = "jpeg") -> tuple[bytes, str]:
    """The optional page copy for the LLM: longest side capped, encoded in memory (JPEG q90 or PNG)."""
    img = Image.fromarray(rgb)
    scale = max_side / max(img.size)
    if scale < 1:
        img = img.resize((round(img.width * scale), round(img.height * scale)), Image.Resampling.LANCZOS)
    buf = BytesIO()
    if fmt == "png":
        img.save(buf, format="PNG")
        return buf.getvalue(), "image/png"
    img.save(buf, format="JPEG", quality=90)
    return buf.getvalue(), "image/jpeg"


# ---------------------------------------------------------------- boxes, order, crops


@dataclass
class Box:
    """A detected text block in pixels of the decoded image."""

    x1: float
    y1: float
    x2: float
    y2: float
    vertical: bool = True
    label: str | None = None  # detector-specific: "text_bubble" / "text_free" (ctbd), "essential" (Magi)
    score: float | None = None
    speaker: int | None = None  # anonymous per-page speaker (Magi)

    @property
    def cx(self) -> float:
        return (self.x1 + self.x2) / 2

    @property
    def cy(self) -> float:
        return (self.y1 + self.y2) / 2


def sort_rows(boxes: list[Box], right_to_left: bool | None = None) -> list[int]:
    """Reading order by rows: top to bottom, and right to left within a row for vertical (manga) text.

    Same algorithm as BallonsTranslator's sort_regions (ballontranslator/utils/textblock.py, GPL-3.0), which
    credits manga-image-translator. A block joins a row when its vertical centre falls inside a block already
    placed there. Direction defaults to right-to-left when any block is vertical. Returns indices into `boxes`.
    """
    if right_to_left is None:
        right_to_left = any(b.vertical for b in boxes)
    ordered: list[int] = []
    for i in sorted(range(len(boxes)), key=lambda i: boxes[i].cy):
        box = boxes[i]
        for pos, j in enumerate(ordered):
            placed = boxes[j]
            if box.cy > placed.y2:
                continue
            if box.cy < placed.y1:
                ordered.insert(pos + 1, i)
                break
            if (right_to_left and box.cx > placed.cx) or (not right_to_left and box.cx < placed.cx):
                ordered.insert(pos, i)
                break
        else:
            ordered.append(i)
    return ordered


# Of the WIDER box's width (vertical text) or height (horizontal): pieces of one column or line have nearly the same
# width. Measured against the narrower box, a narrow bubble partly overlapping a wide neighbour would pass.
SAME_LINE_OVERLAP = 0.8


def _should_merge(a: Box, b: Box) -> bool:
    """Pieces of one column (line): same direction, nearly the same span across, touching or overlapping along it.
    A box inside a bigger one isn't enough: on title pages those are separate lines of different sizes."""
    if a.vertical != b.vertical:
        return False
    ox = min(a.x2, b.x2) - max(a.x1, b.x1)  # negative: the gap between them
    oy = min(a.y2, b.y2) - max(a.y1, b.y1)
    if a.vertical:
        return ox >= SAME_LINE_OVERLAP * max(a.x2 - a.x1, b.x2 - b.x1) and oy >= 0
    return oy >= SAME_LINE_OVERLAP * max(a.y2 - a.y1, b.y2 - b.y1) and ox >= 0


def merge_split_lines(boxes: list[Box]) -> list[Box]:
    """Snips only: joins one column (line) the detector split into touching or overlapping pieces. Columns side by
    side, neighbouring bubbles and separate lines of different sizes stay apart."""
    boxes = list(boxes)
    merged = True
    while merged:
        merged = False
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                a, b = boxes[i], boxes[j]
                if not _should_merge(a, b):
                    continue
                big = a if (a.x2 - a.x1) * (a.y2 - a.y1) >= (b.x2 - b.x1) * (b.y2 - b.y1) else b
                boxes[i] = Box(
                    min(a.x1, b.x1), min(a.y1, b.y1), max(a.x2, b.x2), max(a.y2, b.y2),
                    vertical=big.vertical, label=big.label,
                    score=max((s for s in (a.score, b.score) if s is not None), default=None), speaker=big.speaker,
                )
                del boxes[j]
                merged = True
                break
            if merged:
                break
    return boxes


def whole_image(image: np.ndarray) -> list[Box]:
    """Detector "none": the whole image (or snip) as one block. Read as horizontal text: no box shape says
    otherwise, and vertical manga columns are better served by a detector."""
    h, w = image.shape[:2]
    return [Box(0.0, 0.0, float(w), float(h), vertical=False, label="whole")]


def order_boxes(models: ModelManager, image: np.ndarray, boxes: list[Box], preset: Preset) -> list[Box]:
    """Boxes in reading order. Magi as detector already returns its own order and speakers; reading_order "magi"
    orders another detector's boxes by Magi's panels; otherwise the row sort."""
    if preset.detector in ("magi", NO_DETECTOR) or not boxes:
        return boxes
    if preset.reading_order == "magi":
        order, speakers = models.get("magi").order(image, boxes)
        for box, speaker in zip(boxes, speakers):
            box.speaker = speaker
    else:
        order = sort_rows(boxes)
    return [boxes[i] for i in order]


def crop(image: np.ndarray, box: Box, padding: int) -> np.ndarray:
    """The box plus padding, clamped to the image: a slice of the decoded array, never resampled."""
    h, w = image.shape[:2]
    x1 = max(0, int(np.floor(box.x1)) - padding)
    y1 = max(0, int(np.floor(box.y1)) - padding)
    x2 = min(w, max(int(np.ceil(box.x2)) + padding, x1 + 1))
    y2 = min(h, max(int(np.ceil(box.y2)) + padding, y1 + 1))
    return image[y1:y2, x1:x2]


# ---------------------------------------------------------------- readings

_WHITESPACE = re.compile(r"\s+")


def normalize(text: str) -> str:
    """NFKC with all whitespace removed, so full-width and half-width forms compare equal."""
    return _WHITESPACE.sub("", unicodedata.normalize("NFKC", text))


def _is_kana(ch: str) -> bool:
    return "ぁ" <= ch <= "ヿ"


def content(text: str) -> str:
    """normalize() without punctuation and symbols (Unicode P* and S*): the words only. Readers differ freely in
    dots, dashes and ellipses ("..." vs "……", "―" vs none) without differing in what is said. Letters and digits
    are kept, and so is the long-vowel mark ー after kana (えー, カイショー); elsewhere (after kanji, at the start)
    it is a dash that a reader picked instead of ― or ─, and is dropped like one."""
    out: list[str] = []
    for ch in normalize(text):
        if ch == "ー":
            if out and _is_kana(out[-1]):
                out.append(ch)
        elif unicodedata.category(ch)[0] not in "PS":
            out.append(ch)
    return "".join(out)


def readings_agree(a: str, b: str | None) -> bool:
    """True when both readings say the same words; punctuation and symbol differences don't count."""
    return b is None or content(a) == content(b)


# ---------------------------------------------------------------- run


@dataclass
class BlockResult:
    idx: int  # reading order, from 1
    box: tuple[float, float, float, float]  # fractions of the image's natural size
    vertical: bool
    label: str | None
    ocr_a: str
    ocr_b: str | None
    agree: bool
    at_limit: bool  # OCR A reading hit its length limit, probably cut short
    speaker: int | None = None  # anonymous per-page speaker from Magi
    ocr_c: str | None = None  # third reading, when OCR C ran on this block
    source: str | None = None
    translation: str | None = None
    failed: bool = False  # the LLM reply left this block out


@dataclass
class PageResult:
    width: int
    height: int
    blocks: list[BlockResult] = field(default_factory=list)
    timings: dict[str, float] = field(default_factory=dict)  # seconds per step
    llm_model: str | None = None
    llm_stats: dict = field(default_factory=dict)  # tokens, seconds, reasoning form (llm.TranslationResult.stats)
    llm_reply: str = ""  # the raw reply content, for debugging
    llm_reasoning: str | None = None  # the reasoning text, when returned in its own field
    error: str | None = None


MIN_REGION_PX = 16


def region_of(width: int, height: int, crop: tuple[float, float, float, float] | None) -> tuple[int, int, int, int]:
    """A snip's crop (fractions of the image) as pixels (x0, y0, x1, y1), clamped to the image; the whole image
    without one."""
    if crop is None:
        return 0, 0, width, height
    x0, y0 = max(0, int(crop[0] * width)), max(0, int(crop[1] * height))
    x1, y1 = min(width, round(crop[2] * width)), min(height, round(crop[3] * height))
    if x1 - x0 < MIN_REGION_PX or y1 - y0 < MIN_REGION_PX:
        raise ImageDecodeError(f"the snipped region is too small ({x1 - x0} x {y1 - y0} px)")
    return x0, y0, x1, y1


def to_image_fractions(
    box: tuple[float, float, float, float], region: tuple[int, int, int, int], width: int, height: int,
) -> tuple[float, float, float, float]:
    """A box in region pixels → fractions of the whole image, so a snip's notes land where they are on the page."""
    x0, y0 = region[0], region[1]
    return ((x0 + box[0]) / width, (y0 + box[1]) / height, (x0 + box[2]) / width, (y0 + box[3]) / height)


def llm_inputs(result: PageResult) -> list[BlockInput]:
    """The blocks as the LLM receives them: readings plus the block centre as fractions of the page."""
    return [
        BlockInput(
            id=r.idx,
            x_frac=(r.box[0] + r.box[2]) / 2,
            y_frac=(r.box[1] + r.box[3]) / 2,
            ocr_a=r.ocr_a,
            ocr_b=r.ocr_b,
            ocr_c=r.ocr_c,
            speaker=r.speaker,
        )
        for r in result.blocks
    ]


class RetranslateError(RuntimeError):
    """The LLM step of a single-note retranslate failed; nothing is changed."""


class Pipeline:
    def __init__(self, config: Config, models: ModelManager, llm: LLMClient | None = None):
        self.config = config
        self.models = models
        self.llm = llm
        self.unload_before_translate = False  # settings → Models (settings.py); the server sets it

    def retranslate(self, preset: Preset, blocks: list[dict], block_id: int) -> str:
        """
        One note again after the user corrected its original text (steps 2 to 5 are skipped; the
        corrected text goes in as both readings). The page's other notes go along as context, each as its settled
        text, so the LLM sees the conversation as before; only the edited note's translation is returned.
        blocks: the result's rows (db), deleted ones included (they're left out here).
        """
        if self.llm is None:
            raise RetranslateError("no LLM client")
        inputs = []
        target = None
        for b in blocks:
            if b["deleted_at"] is not None and b["id"] != block_id:
                continue
            text = b["edited_source"] or b["source_text"] or b["ocr_a_text"] or ""
            mine = b["id"] == block_id
            inputs.append(BlockInput(
                id=b["idx"], x_frac=(b["x1"] + b["x2"]) / 2, y_frac=(b["y1"] + b["y2"]) / 2,
                ocr_a=text, ocr_b=text if mine else None, speaker=b["speaker"],
            ))
            if mine:
                target = b["idx"]
        if target is None:
            raise RetranslateError(f"note {block_id} isn't in this result")
        try:
            reply = self.llm.translate(preset, inputs)
        except LLMError as e:
            raise RetranslateError(f"translation failed: {e}") from e
        if target not in reply.blocks:
            raise RetranslateError("the LLM's reply left this note out; try again")
        return reply.blocks[target][1]

    def run(
        self,
        data: bytes,
        preset: Preset,
        translate: bool = True,
        on_stage: Callable[..., None] | None = None,  # (stage, detail=None); detail: "Hayai · 45%" while downloading
        cancelled: Callable[[], bool] | None = None,
        snip_crop: tuple[float, float, float, float] | None = None,
        snip: bool = False,
    ) -> PageResult:
        """on_stage(name) is called as each stage starts (detecting, ocr, translating); cancelled() is checked
        between stages and raises JobCancelled when true. Both are for the job queue. With snip_crop (an image snip,
        fractions of the image), only that region is read; boxes still come back as fractions of the whole image.
        snip (image or screenshot snips): split pieces of one column or line are joined (snip_merge_split_lines)."""
        timings: dict[str, float] = {}
        clock = time.perf_counter()

        def lap(step: str) -> None:
            nonlocal clock
            now = time.perf_counter()
            timings[step] = now - clock
            clock = now

        current = ["decoding"]

        def stage(name: str) -> None:
            if cancelled is not None and cancelled():
                raise JobCancelled
            current[0] = name
            if on_stage is not None:
                on_stage(name)

        def downloading(model: str, fraction: float) -> None:
            """A model this job needs is downloading (first use): that's the stage until it's done."""
            if on_stage is None:
                return
            if fraction >= 1:
                on_stage(current[0])
            else:
                on_stage("downloading", f"{model_title(model)} · {round(fraction * 100)}%")

        # one job at a time: the progress of any download it triggers belongs to it (reset by the next job)
        if hasattr(self.models, "on_download"):
            self.models.on_download = downloading

        full = decode_image(data)
        height, width = full.shape[:2]
        region = region_of(width, height, snip_crop)
        # a snip reads only its region (a copy in RAM, contiguous for the models)
        image = np.ascontiguousarray(full[region[1] : region[3], region[0] : region[2]]) if snip_crop is not None else full
        lap("decode")
        stage("detecting")

        if preset.detector == NO_DETECTOR:
            boxes = whole_image(image)
        else:
            boxes = self.models.get(preset.detector).detect(image, preset)
            if snip and preset.snip_merge_split_lines and preset.detector != "magi":  # Magi's boxes carry its order
                boxes = merge_split_lines(boxes)
        lap("detect")

        boxes = order_boxes(self.models, image, boxes, preset)
        speakers = [b.speaker if preset.magi_speakers else None for b in boxes]
        lap("order")

        crops = [crop(image, b, preset.crop_padding) for b in boxes]
        vertical = [b.vertical for b in boxes]
        lap("crop")
        stage("ocr")

        ocr_a = self.models.get(preset.ocr_a)
        readings_a = ocr_a.read(crops, vertical, preset) if crops else []
        lap("ocr_a")
        readings_b: list[str | None] = [None] * len(crops)
        if preset.ocr_b and crops:
            readings_b = list(self.models.get(preset.ocr_b).read(crops, vertical, preset))
            lap("ocr_b")
        readings_c: list[str | None] = [None] * len(crops)
        if preset.ocr_c and preset.ocr_c_mode != "off":
            if preset.ocr_c_mode == "always":
                which = list(range(len(crops)))
            else:
                which = [i for i in range(len(crops)) if not readings_agree(readings_a[i], readings_b[i])]
            if which:
                read_c = self.models.get(preset.ocr_c).read([crops[i] for i in which], [vertical[i] for i in which], preset)
                for i, text in zip(which, read_c):
                    readings_c[i] = text
                lap("ocr_c")

        result = PageResult(width=width, height=height, timings=timings)
        limit = getattr(ocr_a, "max_chars", None)
        for i, (b, a, rb) in enumerate(zip(boxes, readings_a, readings_b)):
            result.blocks.append(
                BlockResult(
                    idx=i + 1,
                    box=to_image_fractions((b.x1, b.y1, b.x2, b.y2), region, width, height),
                    vertical=b.vertical,
                    label=b.label,
                    ocr_a=a,
                    ocr_b=rb,
                    agree=readings_agree(a, rb),
                    at_limit=limit is not None and len(normalize(a)) >= limit,
                    speaker=speakers[i],
                    ocr_c=readings_c[i],
                )
            )

        if translate and self.llm and result.blocks:
            stage("translating")
            if self.unload_before_translate:
                self.models.unload_all()
            inputs = llm_inputs(result)
            page_image = encode_for_llm(image, preset.image_max_side, preset.send_image_format) if preset.send_image else None
            try:
                reply = self.llm.translate(preset, inputs, image=page_image)
                result.llm_model = reply.model
                result.llm_stats = reply.stats
                result.llm_reply = reply.raw
                result.llm_reasoning = reply.reasoning
                translated = dict(reply.blocks)
                if reply.missing and preset.retry_missing:
                    missing = [b for b in inputs if b.id in reply.missing]
                    try:
                        retry = self.llm.translate(preset, missing, image=page_image)
                        translated.update(retry.blocks)
                        result.llm_stats["retry"] = {
                            "blocks": len(missing),
                            "recovered": len(retry.blocks),
                            "seconds": retry.stats.get("seconds"),
                        }
                    except LLMError as e:  # keep the first reply's blocks
                        result.llm_stats["retry"] = {"blocks": len(missing), "recovered": 0, "error": str(e)}
                for r in result.blocks:
                    if r.idx in translated:
                        r.source, r.translation = translated[r.idx]
                    else:
                        r.failed = True
            except LLMError as e:
                result.error = str(e)
            lap("translate")
        return result
