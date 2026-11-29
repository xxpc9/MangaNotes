"""Prompt rendering: versions, language notes and add-ons (prompts/local/ wins over prompts/addons/).

Each test builds its own prompts folder under .scratch/tests/. Run from backend/: .venv\\Scripts\\python.exe -m pytest tests -q
"""

from __future__ import annotations

import re
import time
import uuid
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.config import Preset
from app.llm import PROMPTS_DIR, LLMError, list_addons, list_prompt_versions, render_system_prompt

SCRATCH = Path(__file__).resolve().parents[2] / ".scratch" / "tests"
TEMPLATE = "Translate {source_language} into {target_language}.\n{image_section}\nRules.\n{language_notes}\n{addons}\nOutput.\n"


def preset(**fields) -> Preset:
    return Preset(**{"name": "t", "source_language": "Japanese", "target_language": "English", "prompt_version": "vt", **fields})


@pytest.fixture
def prompts() -> Path:
    path = SCRATCH / f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}" / "prompts"
    (path / "addons").mkdir(parents=True)
    (path / "local").mkdir()
    (path / "translate_system_vt.txt").write_text(TEMPLATE, encoding="utf-8")
    (path / "translate_system_vold.txt").write_text("Old {target_language}.\n{language_notes}\nOutput.\n", encoding="utf-8")
    (path / "addons" / "style.txt").write_text("Style for {target_language}.\n", encoding="utf-8")
    (path / "addons" / "shared.txt").write_text("Published version.\n", encoding="utf-8")
    (path / "local" / "shared.txt").write_text("My own version.\n", encoding="utf-8")
    return path


def test_addons_are_inserted_in_order_and_local_wins(prompts):
    text = render_system_prompt(preset(addons=["shared", "style"], language_notes="Use casual speech."), prompts)
    assert text == ("Translate Japanese into English.\n\nRules.\nUse casual speech.\n\n"
                    "My own version.\n\nStyle for English.\n\nOutput.\n")
    assert list_addons(prompts) == ["shared", "style"]


def test_the_lists_keep_versions_and_addons_apart(prompts):
    (prompts / "local" / "translate_system_vmine.txt").write_text(TEMPLATE, encoding="utf-8")
    (prompts / "local" / "image_section_vmine.txt").write_text("Image.\n", encoding="utf-8")
    assert list_addons(prompts) == ["shared", "style"]
    assert list_prompt_versions(prompts) == ["vmine", "vold", "vt"]


def test_no_addons_leaves_no_placeholders(prompts):
    assert render_system_prompt(preset(), prompts) == "Translate Japanese into English.\n\nRules.\n\n\nOutput.\n"


def test_a_missing_addon_or_version_is_a_clear_error(prompts):
    with pytest.raises(LLMError, match="add-on 'nope' not found"):
        render_system_prompt(preset(addons=["nope"]), prompts)
    with pytest.raises(LLMError, match="prompt version 'v9' not found"):
        render_system_prompt(preset(prompt_version="v9"), prompts)
    with pytest.raises(LLMError, match="no place for add-ons"):
        render_system_prompt(preset(prompt_version="vold", addons=["style"]), prompts)


def test_a_version_in_local_wins(prompts):
    (prompts / "local" / "translate_system_vt.txt").write_text("Mine: {target_language}.\n", encoding="utf-8")
    assert render_system_prompt(preset(), prompts) == "Mine: English.\n"


def test_names_cannot_leave_the_prompts_folder():
    for bad in ("../secret", "a/b", "", "x.txt"):
        with pytest.raises(ValidationError):
            preset(addons=[bad])
        with pytest.raises(ValidationError):
            preset(prompt_version=bad)


@pytest.fixture
def published() -> Path:
    """The published prompt files only: a copy without prompts/local/, which would win over them on this machine."""
    path = SCRATCH / f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}" / "prompts"
    path.mkdir(parents=True)
    for f in PROMPTS_DIR.glob("*.txt"):
        (path / f.name).write_bytes(f.read_bytes())
    return path


def test_the_published_prompt_renders_fully(published):
    text = render_system_prompt(preset(prompt_version="v4", send_image=True, language_notes="Notes."), published)
    assert not re.search(r"\{(source_language|target_language|image_section|language_notes|addons)\}", text)
    assert "Japanese into English" in text and "Notes." in text and "full page" in text
    # neutral wording: it translates faithfully without naming kinds of content
    assert "whatever its content" in text and not re.search(r"(?i)sexual|violent|mature|refuse", text)


def test_auto_source_asks_the_llm_to_tell_the_language(prompts):
    text = render_system_prompt(preset(source_language="auto"), prompts)
    assert text.startswith("Translate the original text (identify its language yourself) into English.")
