"""Pinned, verified model downloads.

Files come from the repo at the commit pinned in manifest.toml and land in backend/models/<name>/.
Nothing here deletes files: a file that fails its checksum is renamed to <file>.rejected-<time> and the load stops.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
import tomllib
from collections.abc import Callable
from pathlib import Path

MANIFEST_PATH = Path(__file__).with_name("manifest.toml")
LOCK_PATH = Path(__file__).with_name("manifest.lock.json")
VERIFIED_NAME = ".verified.json"  # per-model cache: path -> [size, mtime_ns, sha256]
PROGRESS_EVERY_S = 0.5

Progress = Callable[[str, float], None]  # (model name, fraction done 0..1)

# One download at a time: a job and the options page's Download button may ask for the same files.
_download_lock = threading.Lock()


class ModelNotDownloaded(RuntimeError):
    pass


class ChecksumMismatch(RuntimeError):
    pass


class DownloadFailed(RuntimeError):
    """The download itself failed (no connection, Hugging Face unreachable, a refused file)."""


_manifest: tuple[int, dict] | None = None  # (the file's mtime_ns, its contents)
_manifest_lock = threading.Lock()


def load_manifest() -> dict:
    """manifest.toml, read once and again only when the file changes (the model list asked for it hundreds of times
    per request). Read-only: callers must not change what it returns."""
    global _manifest
    mtime = MANIFEST_PATH.stat().st_mtime_ns
    with _manifest_lock:
        if _manifest is None or _manifest[0] != mtime:
            with open(MANIFEST_PATH, "rb") as f:
                _manifest = (mtime, tomllib.load(f))
        return _manifest[1]


def file_url(repo: str, revision: str, path: str) -> str:
    return f"https://huggingface.co/{repo}/resolve/{revision}/{path}"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(8 * 1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def _read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def _write_json(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def _entry(name: str) -> dict:
    manifest = load_manifest()
    if name not in manifest:
        raise KeyError(f"model {name!r} is not in {MANIFEST_PATH.name}")
    return manifest[name]


def missing_files(name: str, models_dir: Path) -> list[str]:
    root = models_dir / name
    return [f["path"] for f in _entry(name)["files"] if not (root / f["path"]).is_file()]


_UNITS = {"B": 1, "KB": 1e3, "MB": 1e6, "GB": 1e9}


def parse_size(text: str | None) -> int | None:
    """The manifest's sizes ("172 MB", "1.9 GB") as bytes; None for files listed without one."""
    m = re.fullmatch(r"\s*([\d.]+)\s*([KMG]?B)\s*", text or "", re.IGNORECASE)
    return round(float(m.group(1)) * _UNITS[m.group(2).upper()]) if m else None


def requirements(name: str) -> list[str]:
    """The model and every model it requires, dependencies first."""
    out: list[str] = []
    for dep in _entry(name).get("requires", []):
        for n in requirements(dep):
            if n not in out:
                out.append(n)
    out.append(name)
    return out


def model_status(name: str, models_dir: Path) -> dict:
    """What the options page shows: size and whether its files are here (presence only; checksums are checked when
    the model loads). partial: some files, or an interrupted download, are already here."""
    entry = _entry(name)
    root = models_dir / name
    missing = missing_files(name, models_dir)
    sizes = [parse_size(f.get("size")) for f in entry["files"]]
    leftovers = root.is_dir() and any(root.rglob("*.incomplete"))
    status = "downloaded" if not missing else ("partial" if len(missing) < len(entry["files"]) or leftovers else "missing")
    return {
        "name": name,
        "status": status,
        "size_bytes": sum(s for s in sizes if s),
        "missing_bytes": sum(s or 0 for f, s in zip(entry["files"], sizes) if f["path"] in missing),
        "requires": list(entry.get("requires", [])),  # a copy: the manifest is shared
        "license": entry.get("license"),
        "source": f"huggingface.co/{entry['repo']}",
        "revision": entry["revision"],
    }


def _folder_bytes(root: Path) -> int:
    return sum(p.stat().st_size for p in root.rglob("*") if p.is_file()) if root.is_dir() else 0


def _watch(name: str, root: Path, expected: int, on_progress: Progress) -> Callable[[], None]:
    """Reports how much of the expected bytes have landed in the model's folder (huggingface_hub writes partial
    files there too), until the returned stop function is called."""
    start = _folder_bytes(root)
    stop = threading.Event()

    def run() -> None:
        while not stop.wait(PROGRESS_EVERY_S):
            done = _folder_bytes(root) - start
            on_progress(name, min(0.99, done / expected) if expected else 0.0)

    threading.Thread(target=run, name=f"progress-{name}", daemon=True).start()
    return stop.set


def describe_downloads(name: str, models_dir: Path) -> str:
    """Human-readable list of URLs and save paths, for offline mode or manual downloading."""
    entry = _entry(name)
    lines = [f"{name}: {entry['repo']} at {entry['revision']}"]
    for f in entry["files"]:
        lines.append(f"  {file_url(entry['repo'], entry['revision'], f['path'])}")
        lines.append(f"    -> {models_dir / name / f['path']}")
    return "\n".join(lines)


def verify(name: str, models_dir: Path) -> None:
    """Checks every file of a model against its pinned or recorded SHA-256."""
    entry = _entry(name)
    root = models_dir / name
    lock = _read_json(LOCK_PATH)
    verified_path = root / VERIFIED_NAME
    verified = _read_json(verified_path)
    lock_changed = verified_changed = False

    for f in entry["files"]:
        rel = f["path"]
        path = root / rel
        if not path.is_file():
            raise ModelNotDownloaded(f"{name}: missing {rel}")
        stat = path.stat()
        cached = verified.get(rel)
        if cached and cached[0] == stat.st_size and cached[1] == stat.st_mtime_ns:
            digest = cached[2]
        else:
            digest = sha256_file(path)
            verified[rel] = [stat.st_size, stat.st_mtime_ns, digest]
            verified_changed = True

        expected = f.get("sha256") or lock.get(name, {}).get(rel)
        if expected is None:
            lock.setdefault(name, {})[rel] = digest  # first download of a file with no published hash
            lock_changed = True
        elif digest != expected:
            rejected = path.with_name(f"{path.name}.rejected-{time.strftime('%Y%m%d-%H%M%S')}")
            path.rename(rejected)
            verified.pop(rel, None)
            _write_json(verified_path, verified)
            raise ChecksumMismatch(f"{name}: {rel} has SHA-256 {digest}, expected {expected}; moved to {rejected.name}")

    if lock_changed:
        _write_json(LOCK_PATH, lock)
    if verified_changed:
        _write_json(verified_path, verified)


def download(name: str, models_dir: Path, on_progress: Progress | None = None) -> Path:
    """Downloads the model's missing files (and the models it requires), then verifies them. on_progress gets the
    fraction done every half second while files arrive, and 1.0 at the end."""
    from huggingface_hub import hf_hub_download

    entry = _entry(name)
    for dep in entry.get("requires", []):
        download(dep, models_dir, on_progress)
    root = models_dir / name
    with _download_lock:
        missing = missing_files(name, models_dir)
        if missing:
            root.mkdir(parents=True, exist_ok=True)
            sizes = {f["path"]: parse_size(f.get("size")) or 0 for f in entry["files"]}
            stop = _watch(name, root, sum(sizes[rel] for rel in missing), on_progress) if on_progress else None
            try:
                for rel in missing:
                    print(f"Downloading {name}: {rel}")
                    hf_hub_download(repo_id=entry["repo"], filename=rel, revision=entry["revision"], local_dir=root)
            except Exception as e:
                raise DownloadFailed(f"{type(e).__name__}: {e}") from e
            finally:
                if stop:
                    stop()
        verify(name, models_dir)
    if on_progress:
        on_progress(name, 1.0)
    return root


def ensure_model(name: str, models_dir: Path, offline: bool = False, on_progress: Progress | None = None) -> Path:
    """The model's folder, downloading missing files first unless offline. Models it requires come first."""
    for dep in _entry(name).get("requires", []):
        ensure_model(dep, models_dir, offline, on_progress)
    if missing_files(name, models_dir):
        if offline:
            raise ModelNotDownloaded(
                f"model {name!r} not downloaded and offline = true. Files needed:\n{describe_downloads(name, models_dir)}"
            )
        return download(name, models_dir, on_progress)
    verify(name, models_dir)
    return models_dir / name
