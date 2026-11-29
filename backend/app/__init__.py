"""Manga Notes backend.

Workspace rule: nothing is written outside the project folder. env.bat (env.sh on Linux) sets these locations for
scripts; this sets them again for the running process, so library caches and temp files stay inside the project even
without them.
"""

import os
import tempfile
from pathlib import Path

_BACKEND = Path(__file__).resolve().parent.parent
_TEMP = _BACKEND.parent / ".scratch" / "tmp"

for _key, _sub in {
    "HF_HOME": ".cache/hf",
    "TORCH_HOME": ".cache/torch",
    "XDG_CACHE_HOME": ".cache/xdg",
    "CUDA_CACHE_PATH": ".cache/cuda",
    "MPLCONFIGDIR": ".cache/matplotlib",
}.items():
    os.environ.setdefault(_key, str(_BACKEND / _sub))
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("MPLBACKEND", "Agg")
# Apple silicon (MPS): an operation the Metal backend lacks runs on the CPU instead of failing. Read when torch
# starts, so it's set here, before anything imports torch. No effect on other machines.
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

_TEMP.mkdir(parents=True, exist_ok=True)
os.environ["TEMP"] = os.environ["TMP"] = str(_TEMP)
tempfile.tempdir = str(_TEMP)
