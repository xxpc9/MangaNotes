"""manga-ocr-nar-small (muscgab/manga-ocr-nar-small): OCR A.

Non-autoregressive Japanese manga OCR: one forward pass per batch of crops, at most 65 characters per crop.
Its own package (manga_ocr_nar_small/, pinned and reviewed) is imported from models/nar_small/; no transformers.
- GPU: the package's CUDA backend (CUDA graphs captured at load, fp16). It would set torch to 1 CPU thread for the
  whole process; we pass the current thread count instead.
- CPU: the same network in fp32, fed by the package's numpy preprocessing (its ONNX backend would need onnxruntime
  and a second 213 MB copy of the weights).
"""

from __future__ import annotations

import importlib
import importlib.util
import sys
from pathlib import Path

import numpy as np

from ..config import Preset

PACKAGE = "manga_ocr_nar_small"


def _import_package(model_dir: Path):
    """The downloaded package, imported from its folder without adding models/ to sys.path."""
    if PACKAGE not in sys.modules:
        init = model_dir / PACKAGE / "__init__.py"
        spec = importlib.util.spec_from_file_location(PACKAGE, init, submodule_search_locations=[str(init.parent)])
        module = importlib.util.module_from_spec(spec)
        sys.modules[PACKAGE] = module
        spec.loader.exec_module(module)
    return sys.modules[PACKAGE]


class _CpuBackend:
    """Same interface as the package's backends: ids(list of uint8 HWC RGB arrays) -> [n, 65] ids."""

    def __init__(self, model_dir: Path):
        import torch

        self.net = importlib.import_module(f"{PACKAGE}.model").MangaOcrNarSmallNet.load(model_dir, "cpu", torch.float32)
        self.pre = importlib.import_module(f"{PACKAGE}.preprocess")

    def ids(self, arrs: list[np.ndarray]) -> np.ndarray:
        import torch
        from PIL import Image

        if not arrs:
            return np.zeros((0, 65), np.int64)
        bufs = []
        for a in arrs:
            buf = self.pre.empty_inputs()
            self.pre.preprocess(Image.fromarray(a), buf)
            bufs.append(buf)
        P = torch.from_numpy(np.stack([b["P"] for b in bufs]))
        V = torch.from_numpy(np.stack([b["V"] for b in bufs])) > 0
        R = torch.from_numpy(np.stack([b["R"] for b in bufs])).long()
        C = torch.from_numpy(np.stack([b["C"] for b in bufs])).long()
        H = torch.from_numpy(np.concatenate([b["H"] for b in bufs])).long()
        W = torch.from_numpy(np.concatenate([b["W"] for b in bufs])).long()
        with torch.inference_mode():
            return self.net(P, V, R, C, H, W).numpy()


class NarSmall:
    max_chars = 65

    def __init__(self) -> None:
        self.backend = None
        self.vocab = None

    def load(self, device: str, model_dir: Path) -> None:
        import torch

        package = _import_package(model_dir)
        self.vocab = package.Vocab(model_dir / "nar_vocabulary_6817.json")
        if device == "cuda":
            # captures CUDA graphs at load; if a GPU or driver can't, the model manager's safety net loads it on the
            # CPU instead (~0.1 s per note there)
            cuda = importlib.import_module(f"{PACKAGE}.backends.cuda")
            self.backend = cuda.CudaBackend(model_dir, device="cuda", threads=torch.get_num_threads())
        else:
            self.backend = _CpuBackend(model_dir)

    def read(self, crops: list[np.ndarray], vertical: list[bool], preset: Preset) -> list[str]:
        arrs = [np.ascontiguousarray(c, dtype=np.uint8) for c in crops]
        return self.vocab.decode(self.backend.ids(arrs).tolist())

    def unload(self) -> None:
        self.backend = None
