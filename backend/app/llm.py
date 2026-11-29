"""Translation through any OpenAI-compatible server.

The backend never branches on the engine: it speaks /v1/models and /v1/chat/completions only.
Sampling values come from an LLM profile (llm_profiles.toml, data per model family) and the preset's own fields;
engine-specific options are extra request fields, merged into the request unchanged.
"""

from __future__ import annotations

import base64
import json
import re
import time
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import requests
from pydantic import BaseModel, ConfigDict

from .config import AUTO, BACKEND_DIR, Preset

PROMPTS_DIR = BACKEND_DIR / "prompts"
PROFILES_PATH = BACKEND_DIR / "llm_profiles.toml"
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}

RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "blocks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "integer"},
                    "source": {"type": "string"},
                    "translation": {"type": "string"},
                },
                "required": ["id", "source", "translation"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["blocks"],
    "additionalProperties": False,
}


class LLMError(RuntimeError):
    pass


class LLMUnavailable(LLMError):
    """The endpoint could not be reached (server stopped, wrong address)."""


class LLMParseError(LLMError):
    """The reply held no usable JSON."""


# ---------------------------------------------------------------- profiles


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Sampling(_Strict):
    temperature: float
    top_p: float = 1.0
    extra_request_fields: dict[str, Any] = {}


class Profile(_Strict):
    name: str
    notes: str = ""
    match: list[str] = []  # regular expressions searched in the model id, case-insensitive (auto-detection only)
    nothink: Sampling
    think: Sampling


def load_profiles(path: Path = PROFILES_PATH) -> dict[str, Profile]:
    with open(path, "rb") as f:
        return {key: Profile.model_validate(value) for key, value in tomllib.load(f).items()}


def pick_profile(preset: Preset, model: str, profiles: dict[str, Profile]) -> tuple[str, str]:
    """(profile key, why it was chosen). Auto-detection only reads the profiles' own patterns: no model in code."""
    if preset.llm_profile_auto:
        for key, profile in profiles.items():
            for pattern in profile.match:
                if re.search(pattern, model, re.IGNORECASE):
                    return key, f"auto-detected: the model id matches {pattern!r}"
        reason = "auto-detection found no match; the preset's choice"
    else:
        reason = "chosen in the preset"
    if preset.llm_profile not in profiles:
        raise LLMError(f"unknown LLM profile {preset.llm_profile!r}; known: {', '.join(profiles)}")
    return preset.llm_profile, reason


# ---------------------------------------------------------------- prompt


@dataclass
class BlockInput:
    id: int
    x_frac: float  # block centre, fraction across the page
    y_frac: float  # block centre, fraction down the page
    ocr_a: str
    ocr_b: str | None = None
    speaker: int | None = None  # anonymous per-page speaker guess (Magi)
    ocr_c: str | None = None  # third reading, present when OCR C ran on this block


# prompts/local/ holds the user's own prompt files and is git-ignored; a file there wins over a published one.
LOCAL = "local"
ADDONS = "addons"
# Versioned prompt files are <kind>_<version>.txt; in prompts/local/ they sit beside the add-ons, which they aren't.
VERSIONED = ("translate_system_", "image_section_")


def _prompt_file(*candidates: Path) -> Path | None:
    return next((p for p in candidates if p.is_file()), None)


def list_addons(prompts_dir: Path = PROMPTS_DIR) -> list[str]:
    """Add-on names available to presets (the presets editor lists them)."""
    return sorted({
        p.stem
        for d in (prompts_dir / LOCAL, prompts_dir / ADDONS) if d.is_dir()
        for p in d.glob("*.txt") if not p.stem.startswith(VERSIONED)
    })


def list_prompt_versions(prompts_dir: Path = PROMPTS_DIR) -> list[str]:
    """Prompt versions available to presets: each translate_system_<version>.txt in prompts/local/ or prompts/."""
    prefix = VERSIONED[0]
    return sorted({
        p.stem.removeprefix(prefix)
        for d in (prompts_dir / LOCAL, prompts_dir) if d.is_dir()
        for p in d.glob(f"{prefix}*.txt")
    })


def source_phrase(source_language: str) -> str:
    """{source_language} in a prompt: the language's name, or with Auto a phrase that asks the LLM to tell it."""
    if source_language.strip().lower() == AUTO:
        return "the original text (identify its language yourself)"
    return source_language


def render_system_prompt(preset: Preset, prompts_dir: Path = PROMPTS_DIR) -> str:
    def versioned(kind: str) -> str:
        name = f"{kind}_{preset.prompt_version}.txt"
        path = _prompt_file(prompts_dir / LOCAL / name, prompts_dir / name)
        if path is None:
            raise LLMError(f"prompt version {preset.prompt_version!r} not found: no {name} in prompts\\{LOCAL} or prompts")
        return path.read_text(encoding="utf-8")

    template = versioned("translate_system")
    image_section = "\n"
    if preset.send_image:
        image_section = f"\n{versioned('image_section').strip()}\n\n"
    notes = f"{preset.language_notes.strip()}\n\n" if preset.language_notes.strip() else "\n"
    addons = []
    for name in preset.addons:
        path = _prompt_file(prompts_dir / LOCAL / f"{name}.txt", prompts_dir / ADDONS / f"{name}.txt")
        if path is None:
            raise LLMError(f"prompt add-on {name!r} not found: no {name}.txt in prompts\\{LOCAL} or prompts\\{ADDONS}")
        addons.append(path.read_text(encoding="utf-8").strip() + "\n\n")
    if addons and "{addons}" not in template:
        raise LLMError(f"prompt version {preset.prompt_version!r} has no place for add-ons; use v3 or later")
    return (
        template.replace("{image_section}\n", image_section)
        .replace("{language_notes}\n", notes)
        .replace("{addons}\n", "".join(addons) or "\n")
        .replace("{source_language}", source_phrase(preset.source_language))
        .replace("{target_language}", preset.target_language)
    )


def _one_line(text: str) -> str:
    """A reading on one line: some readers keep the crop's line breaks, which would break the message layout."""
    return " ".join(part.strip() for part in text.splitlines() if part.strip())


def render_user_message(blocks: list[BlockInput]) -> str:
    lines = []
    if any(b.speaker is not None for b in blocks):
        lines += [
            "Speaker numbers are guesses from a page-layout model: the same number means the same character on this page.",
            "",
        ]
    lines.append("Text blocks in reading order:")
    for b in blocks:
        where = f"at {round(b.x_frac * 100)}% across, {round(b.y_frac * 100)}% down"
        if b.speaker is not None:
            where += f", speaker {b.speaker}"
        lines.append(f"[{b.id}] {where}")
        lines.append(f"    OCR A: {_one_line(b.ocr_a)}")
        if b.ocr_b is not None:
            lines.append(f"    OCR B: {_one_line(b.ocr_b)}")
        if b.ocr_c is not None:
            lines.append(f"    OCR C: {_one_line(b.ocr_c)}")
    return "\n".join(lines)


# ---------------------------------------------------------------- reply


@dataclass
class TranslationResult:
    blocks: dict[int, tuple[str, str]] = field(default_factory=dict)  # id -> (source, translation)
    missing: list[int] = field(default_factory=list)  # ids the reply left out: failed individually
    model: str | None = None
    raw: str = ""
    reasoning: str | None = None  # the reasoning text, when the server returns it in its own field
    # model, seconds, prompt/completion/reasoning tokens, finish_reason, structured (response_format sent),
    # reasoning: "separate" (own field), "inline" (thought block in the content), "none"
    stats: dict[str, Any] = field(default_factory=dict)


# Reasoning blocks some models leave in the content: <think>...</think>, and Gemma 4's <|channel>thought...<channel|>.
_REASONING = [
    (re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE), "</think>"),
    (re.compile(r"<\|channel>.*?<channel\|>", re.DOTALL), "<channel|>"),
]
_FENCE = re.compile(r"```[a-zA-Z]*")


def has_inline_reasoning(content: str) -> bool:
    return any(pattern.search(content) or close in content for pattern, close in _REASONING)


def _snippet(text: str) -> str:
    text = text.strip()
    return repr(text if len(text) <= 300 else text[:150] + " … " + text[-150:])


def parse_reply(content: str, expected_ids: list[int]) -> TranslationResult:
    text = content
    for pattern, close in _REASONING:
        text = pattern.sub("", text)
        if close in text:  # opening tag swallowed by the engine: keep what follows the last close
            text = text.rsplit(close, 1)[1]
    text = _FENCE.sub("", text)
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end <= start:
        raise LLMParseError(f"no JSON object in the reply: {_snippet(content)}")
    try:
        data = json.loads(text[start : end + 1])
    except json.JSONDecodeError as e:
        raise LLMParseError(f"invalid JSON in the reply ({e}): {_snippet(text[start : end + 1])}") from e
    items = data.get("blocks") if isinstance(data, dict) else None
    if not isinstance(items, list):
        raise LLMParseError(f'reply JSON has no "blocks" list: {_snippet(text[start : end + 1])}')

    result = TranslationResult(raw=content)
    expected = set(expected_ids)
    for item in items:
        if not isinstance(item, dict):
            continue
        try:
            block_id = int(item.get("id"))
        except (TypeError, ValueError):
            continue
        translation = item.get("translation")
        if block_id in expected and isinstance(translation, str) and translation.strip():
            result.blocks[block_id] = (str(item.get("source") or ""), translation)
    result.missing = [i for i in expected_ids if i not in result.blocks]
    return result


# ---------------------------------------------------------------- client


class LLMClient:
    # Endpoints that rejected response_format; remembered for the life of the process.
    _no_structured: set[str] = set()
    # (endpoint, model) pairs whose replies contained reasoning: they get the profile's thinking values.
    _thinking: set[tuple[str, str]] = set()
    # (endpoint, model) -> whether its latest reply contained reasoning (the popup's "thinking on/off")
    _observed: dict[tuple[str, str], bool] = {}

    def __init__(self, base_url: str, api_key: str = "", timeout_s: float = 900, profiles: dict | None = None):
        self.timeout_s = timeout_s
        self.profiles = profiles if profiles is not None else load_profiles()
        self.set_endpoint(base_url, api_key)

    def set_endpoint(self, base_url: str, api_key: str = "") -> None:
        """The server to talk to (the settings page can change it while the backend runs; jobs already sending keep
        their connection). `display_url` is the address as the user wrote it; `base_url` is the one connected to."""
        self.display_url = base_url.rstrip("/")
        parts = urlparse(self.display_url)
        self.remote = parts.hostname not in LOCAL_HOSTS  # page text leaves this machine
        self.base_url = self.display_url
        self._fallback_url: str | None = None
        if parts.hostname == "localhost":
            # Windows tries "localhost" as IPv6 (::1) first; a server listening only on IPv4, as local LLM servers
            # usually do, then costs every new connection ~2 s (measured: 2,077 ms vs 21 ms). Connect to 127.0.0.1
            # directly; if nothing answers there, fall back to the address as written (an IPv6-only server).
            self.base_url = parts._replace(netloc=parts.netloc.replace("localhost", "127.0.0.1", 1)).geturl()
            self._fallback_url = self.display_url
        session = requests.Session()
        if not self.remote:
            session.trust_env = False  # a system proxy makes localhost calls hang
        if api_key:
            session.headers["Authorization"] = f"Bearer {api_key}"
        self.session = session

    def _request(self, method: str, path: str, **kwargs) -> requests.Response:
        timeout = kwargs.pop("timeout", self.timeout_s)
        try:
            return self.session.request(method, f"{self.base_url}{path}", timeout=timeout, **kwargs)
        except requests.ConnectionError as e:
            if self._fallback_url:  # 127.0.0.1 didn't answer: the server may listen on IPv6 only
                self.base_url, self._fallback_url = self._fallback_url, None
                return self._request(method, path, timeout=timeout, **kwargs)
            raise LLMUnavailable(f"LLM server not reachable at {self.display_url}") from e
        except requests.Timeout as e:
            raise LLMError(f"LLM server at {self.display_url} timed out") from e

    def list_models(self) -> list[str]:
        r = self._request("GET", "/models", timeout=10)
        if r.status_code != 200:
            raise LLMError(f"/models returned HTTP {r.status_code}")
        return [m["id"] for m in r.json().get("data", []) if isinstance(m, dict) and "id" in m]

    def resolve_model(self, preset: Preset) -> str:
        if preset.llm_model:
            return preset.llm_model
        models = self.list_models()
        if not models:
            raise LLMError("the LLM server lists no models; load one or set the model in the preset")
        return models[0]

    def observed_thinking(self) -> dict[str, bool]:
        """Per model on this server: did its latest reply contain reasoning?"""
        return {model: seen for (url, model), seen in self._observed.items() if url == self.display_url}

    def sampling(self, preset: Preset, model: str) -> dict[str, Any]:
        """The values a request to this model uses: the profile's (thinking or not), then the preset's own."""
        key, reason = pick_profile(preset, model, self.profiles)
        if preset.thinking == "engine":
            mode = "think" if (self.display_url, model) in self._thinking else "nothink"
        else:
            mode = "think" if preset.thinking == "on" else "nothink"
        values = getattr(self.profiles[key], mode)
        return {
            "profile": key,
            "profile_name": self.profiles[key].name,
            "profile_reason": reason,
            "mode": mode,
            "temperature": values.temperature if preset.temperature is None else preset.temperature,
            "top_p": values.top_p if preset.top_p is None else preset.top_p,
            "extra": {**values.extra_request_fields, **preset.extra_request_fields},
        }

    def translate(
        self, preset: Preset, blocks: list[BlockInput], image: tuple[bytes, str] | None = None
    ) -> TranslationResult:
        text = render_user_message(blocks)
        user_content: str | list = text
        if preset.send_image and image is not None:
            data, mime = image
            url = f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"
            user_content = [{"type": "text", "text": text}, {"type": "image_url", "image_url": {"url": url}}]

        model = self.resolve_model(preset)
        sampling = self.sampling(preset, model)
        body = {
            "model": model,
            "messages": [
                {"role": "system", "content": render_system_prompt(preset)},
                {"role": "user", "content": user_content},
            ],
            "temperature": sampling["temperature"],
            "top_p": sampling["top_p"],
            "max_tokens": preset.max_tokens,
            "stream": False,
        }
        structured = preset.structured_output and self.display_url not in self._no_structured
        if structured:
            body["response_format"] = {
                "type": "json_schema",
                "json_schema": {"name": "translation", "strict": True, "schema": RESPONSE_SCHEMA},
            }
        body.update(sampling["extra"])

        started = time.perf_counter()
        r = self._request("POST", "/chat/completions", json=body)
        if structured and r.status_code in (400, 422) and "response_format" in body:
            self._no_structured.add(self.display_url)
            del body["response_format"]
            r = self._request("POST", "/chat/completions", json=body)
        seconds = time.perf_counter() - started
        if r.status_code != 200:
            raise LLMError(f"LLM server returned HTTP {r.status_code}: {r.text[:300]}")
        try:
            reply = r.json()
            choice = reply["choices"][0]
            message = choice["message"]
            content = message.get("content") or ""
        except (ValueError, KeyError, IndexError, TypeError) as e:
            raise LLMParseError("reply is not an OpenAI-style chat completion") from e

        usage = reply.get("usage") or {}
        details = usage.get("completion_tokens_details") or {}
        separate = message.get("reasoning_content") or message.get("reasoning")
        stats = {
            "model": reply.get("model") or model,
            "seconds": seconds,
            "prompt_tokens": usage.get("prompt_tokens"),
            "completion_tokens": usage.get("completion_tokens"),
            "reasoning_tokens": details.get("reasoning_tokens"),
            "finish_reason": choice.get("finish_reason"),
            "structured": "response_format" in body,
            "reasoning": "separate" if separate else "inline" if has_inline_reasoning(content) else "none",
            "profile": sampling["profile"],
            "profile_name": sampling["profile_name"],
            "profile_reason": sampling["profile_reason"],
            "mode": sampling["mode"],
            "temperature": sampling["temperature"],
        }
        thought = stats["reasoning"] != "none"
        self._observed[(self.display_url, model)] = thought
        if thought and sampling["mode"] == "nothink":
            if preset.thinking == "engine":
                self._thinking.add((self.display_url, model))  # the engine thinks: later requests use the think values
                stats["switched_to_think"] = True
            else:
                stats["thinking_despite_off"] = True  # the engine ignored the request; only its own setting can
        try:
            result = parse_reply(content, [b.id for b in blocks])
        except LLMParseError as e:
            if stats["finish_reason"] == "length":
                raise LLMParseError(f"{e} (the reply hit max_tokens = {preset.max_tokens} and was cut off)") from e
            raise
        result.model = model
        result.stats = stats
        result.reasoning = separate or None
        return result
