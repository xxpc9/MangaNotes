"""Backend settings changed on the extension's settings page, stored in the database's settings table, with their
built-in defaults. config.toml (optional, advanced) holds none of them."""

from __future__ import annotations

from .config import DEFAULT_LLM_BASE_URL
from .db import Database

# settings → Models
DEFAULTS: dict[str, bool] = {
    # false: a job that needs a model that isn't downloaded is refused, and the user confirms the download in the
    # extension (popup or settings → Models). true: jobs download missing models themselves (first use).
    "auto_download": False,
    "offline": False,  # never download; a missing model fails the job
    "unload_before_translate": False,  # free GPU memory before each LLM call (for small GPUs shared with the LLM)
}


def stored(db: Database) -> dict[str, bool]:
    return {key: bool(db.get_setting(key, default)) for key, default in DEFAULTS.items()}


def llm_endpoint(db: Database) -> tuple[str, str]:
    """The LLM server's address and key: the settings page's (settings → LLM server), else the local default."""
    return db.get_setting("llm_base_url") or DEFAULT_LLM_BASE_URL, db.get_setting("llm_api_key") or ""
