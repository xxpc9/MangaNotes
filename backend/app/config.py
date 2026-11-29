"""Backend configuration (an optional config.toml, validated at startup) and the pipeline presets.

config.toml is for advanced setups only and doesn't exist unless the user writes one: it holds what must be known
before the backend starts (address, folders, device) and the LLM timeout. Everything else is set in the extension and
stored in the database (settings.py, the user's presets).

Presets bundle everything that affects the pipeline. Four are built in (Quality, Balanced, Light, Text); the user's own presets are
stored in the database.
"""

from __future__ import annotations

import tomllib
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

BACKEND_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = BACKEND_DIR / "config.toml"  # optional, written by the user; git-ignored
AUTO = "auto"  # source language: the LLM tells it from the text
# Jobs' languages when the extension sends none (and the command line's): the extension picks them per job.
DEFAULT_SOURCE_LANGUAGE = AUTO
DEFAULT_TARGET_LANGUAGE = "English"
# The LLM server until one is set on the settings page. 127.0.0.1 rather than "localhost": on Windows, localhost is
# tried as IPv6 first, which adds ~2 s per connection to servers that listen on IPv4 only.
DEFAULT_LLM_BASE_URL = "http://127.0.0.1:1234/v1"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ---------------------------------------------------------------- config.toml


class ServerConfig(_Strict):
    host: str = "127.0.0.1"
    port: int = Field(47800, ge=1, le=65535)
    # The browser extension's ids; CORS allows only moz-extension:// and chrome-extension:// origins with these ids.
    extension_ids: list[str] = []


class PathsConfig(_Strict):
    models_dir: Path = Path("models")
    data_dir: Path = Path("data")


class ModelManagerConfig(_Strict):
    device: Literal["auto", "cuda", "mps", "cpu"] = "auto"  # auto: NVIDIA/AMD (cuda), else Apple silicon (mps), else CPU


class LLMConfig(_Strict):
    timeout_s: float = Field(900, gt=0)  # the address and key are set on the settings page (settings.py)


class Config(_Strict):
    server: ServerConfig = ServerConfig()
    paths: PathsConfig = PathsConfig()
    model_manager: ModelManagerConfig = ModelManagerConfig()
    llm: LLMConfig = LLMConfig()

    def resolve(self, path: Path) -> Path:
        """Relative paths in the config are relative to the backend folder."""
        return path if path.is_absolute() else BACKEND_DIR / path

    @property
    def models_dir(self) -> Path:
        return self.resolve(self.paths.models_dir)

    @property
    def data_dir(self) -> Path:
        return self.resolve(self.paths.data_dir)


# Settings config.toml used to hold, and where they are now: named in the error instead of "extra inputs".
MOVED = {
    "translation": "languages are picked in the extension (toolbar popup → Next jobs, or settings → Languages)",
    "presets": "make your own preset in the extension (settings → Presets → Duplicate) and change it there",
    "llm.base_url": "the LLM server is set in the extension (settings → LLM server)",
    "llm.api_key": "the LLM server is set in the extension (settings → LLM server)",
    "model_manager.offline": "it's set in the extension (settings → Models)",
    "model_manager.auto_download": "it's set in the extension (settings → Models)",
    "model_manager.unload_before_translate": "it's set in the extension (settings → Models)",
    "model_manager.keep_loaded": "it was never used: remove it",
    "model_manager.unload_after_idle_s": "it was never used: remove it",
}


def load_config(path: Path | None = None) -> Config:
    """config.toml if the user wrote one, else the defaults."""
    path = path or DEFAULT_CONFIG_PATH
    if not path.exists():
        return Config()
    with open(path, "rb") as f:
        data = tomllib.load(f)
    for section, values in data.items():
        keys = [section] + [f"{section}.{k}" for k in values] if isinstance(values, dict) else [section]
        for key in keys:
            if key in MOVED:
                raise ValueError(f"{path}: {key} is no longer read from config.toml: {MOVED[key]}")
    return Config.model_validate(data)


# ---------------------------------------------------------------- presets


# A prompt file's name part (prompt versions, add-ons): letters, digits, - and _ only, so it can't leave prompts/.
PromptName = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,64}$")]


class Languages(_Strict):
    """A job's languages, chosen per job in the extension (not part of a preset). None = the default."""

    source_language: str | None = Field(None, min_length=1, max_length=100)  # "auto": the LLM tells it from the text
    target_language: str | None = Field(None, min_length=1, max_length=100)
    language_notes: str | None = Field(None, max_length=4000)  # extra instructions about the target language


LANGUAGE_FIELDS = ("source_language", "target_language", "language_notes")


class Preset(_Strict):
    name: str
    # A job's languages: carried here once the job's preset is resolved, but never stored with a preset (the
    # extension picks them per job; built-in presets start from the defaults).
    source_language: str = DEFAULT_SOURCE_LANGUAGE
    target_language: str = DEFAULT_TARGET_LANGUAGE
    language_notes: str = ""  # extra instructions about the target language, inserted into the prompt as written
    # Prompt add-ons: extra instruction files, each prompts/local/<name>.txt or else prompts/addons/<name>.txt, inserted
    # in this order. prompts/local/ is git-ignored, for the user's own add-ons.
    addons: list[PromptName] = Field(default_factory=list)

    detector: Literal["ctd", "ctbd", "magi", "none"] = "ctbd"  # 2026-10-28 samples: ctbd found more real text and far
    # fewer false blocks than ctd, but can merge a small aside into its neighbouring bubble. "none": no detection,
    # the whole image or snip is one block, read as horizontal text (for snips of ordinary text).
    ctd_detect_size: int = 1280
    ctbd_confidence: float = Field(0.3, ge=0, le=1)
    reading_order: Literal["rows", "magi"] = "rows"
    magi_speakers: bool = False  # with Magi (as detector or orderer): pass anonymous speaker hints to the LLM.
    # Off by default: Magi guesses speakers from layout alone and is often wrong.

    # Defaults read Japanese, Korean and Chinese (the source language can be Auto). nar_small, the fast Japanese-only
    # reader, stays a choice.
    ocr_a: str = "hayai"
    ocr_b: str | None = "qwen3_vl_2b"
    ocr_c: str | None = "paddleocr_vl_manga"  # third reader, a tie-breaker for the LLM
    ocr_c_mode: Literal["always", "on_disagreement", "off"] = "on_disagreement"  # on_disagreement: only blocks
    # where OCR A and B read different words (needs OCR B)
    hayai_max_num_patches: Literal[256, 384, 512] = 512
    crop_padding: int = Field(4, ge=0)
    # Snips only: on a small region the detector can split one column (or line) into overlapping pieces, cutting a
    # sentence in two; joined, the OCR reads it whole (pipeline.merge_split_lines). Whole pages keep the
    # detector's boxes: there, boxes inside others are often separate lines that read better apart.
    snip_merge_split_lines: bool = True

    llm_model: str | None = None  # None = first model the endpoint lists
    send_image: bool = False
    image_max_side: int = Field(1600, ge=256)
    send_image_format: Literal["jpeg", "png"] = "jpeg"
    llm_profile: str = "generic"  # sampling values per model family, from llm_profiles.toml
    llm_profile_auto: bool = False  # true: pick the profile whose patterns match the model id (else llm_profile)
    # engine: the LLM server decides; the profile's thinking values start once a reply contains reasoning.
    # off / on: the profile's no-thinking / thinking values from the first request, including whatever request
    # fields the profile has for asking the engine (data in llm_profiles.toml; engines that only take it in their
    # own settings ignore them, and the popup says so when replies still contain reasoning).
    thinking: Literal["engine", "off", "on"] = "engine"
    temperature: float | None = None  # None = the profile's value
    top_p: float | None = None  # None = the profile's value
    max_tokens: int = 8000
    structured_output: bool = True
    retry_missing: bool = True  # blocks the reply left out are sent again, alone, in one follow-up request
    extra_request_fields: dict[str, Any] = Field(default_factory=dict)  # merged over the profile's fields
    prompt_version: PromptName = "v4"

    def with_languages(self, languages: Languages | None) -> Preset:
        """This preset with a job's languages. A new target without notes gets none (notes belong to a language)."""
        if languages is None:
            return self
        update = {k: v for k, v in languages.model_dump().items() if v is not None}
        if "target_language" in update and "language_notes" not in update:
            update["language_notes"] = ""
        return self.model_copy(update=update)


def default_languages() -> dict[str, str]:
    return {"source_language": DEFAULT_SOURCE_LANGUAGE, "target_language": DEFAULT_TARGET_LANGUAGE, "language_notes": ""}


def builtin_presets() -> dict[str, Preset]:
    """The built-in presets, read-only. The user changes one by duplicating it (their presets, in the database)."""
    builtin = {
        "quality": dict(name="Quality"),  # ~6.7 GB of GPU memory for the OCR models (measured 2026-11-21)
        # Balanced: about half of Quality's GPU memory (~3 GB) and faster: drops Qwen3-VL, the largest and slowest
        # reader; PaddleOCR-VL for manga becomes the second reader and there is no third.
        "balanced": dict(name="Balanced", ocr_b="paddleocr_vl_manga", ocr_c_mode="off"),
        # Light: for low-VRAM machines and CPU (~1.2 GB). Hayai alone (~0.4 GB; reads Japanese, Korean and Chinese);
        # no second reading for the LLM to cross-check, no vision-language models.
        "light": dict(name="Light", ocr_b=None, ocr_c_mode="off", image_max_side=1200),
        # Text: for snips of ordinary text (web pages, documents). No detection: the snip is one block. PP-OCRv6
        # reads it line by line; Qwen3-VL reads it whole (no Korean in PP-OCRv6, Qwen covers it).
        "text": dict(name="Text", detector="none", ocr_a="ppocr", ocr_b="qwen3_vl_2b", ocr_c_mode="off"),
    }
    return {key: Preset(**values) for key, values in builtin.items()}
