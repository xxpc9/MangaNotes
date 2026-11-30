"""Model registry and loader.

Each model lives in its own adapter module and is loaded on first use. Adapters follow one of three shapes:

    detector: detect(image, preset) -> list[Box]
    ocr:      read(crops, vertical, preset) -> list[str]      (optional attribute max_chars)
    orderer:  order(image, boxes) -> (indices, speakers)

and all of them have load(device, model_dir) and unload(). Swapping a model is a preset change, not a code change.
"""

from __future__ import annotations

import importlib
import threading
from collections.abc import Callable
from typing import Any

from ..config import Config

# name -> (module in app.models, class name)
REGISTRY: dict[str, tuple[str, str]] = {
    "ctd": ("ctd", "CTD"),
    "ctbd": ("ctbd", "CTBD"),
    "nar_small": ("nar_small", "NarSmall"),
    "hayai": ("hayai", "Hayai"),
    "paddleocr_vl_manga": ("paddleocr_vl", "PaddleOCRVL"),
    "paddleocr_vl": ("paddleocr_vl", "PaddleOCRVL"),
    "ppocr": ("ppocr", "PPOCR"),
    "qwen3_vl_2b": ("qwen_vl", "QwenVL"),
    "mineru_pro": ("qwen_vl", "QwenVL"),
    "magi": ("magi", "Magi"),
}


# What each model can be used as (the popup's choices; presets may name any of these in these slots).
# NO_DETECTOR: no model; the whole image or snip is one block (for snips of ordinary text).
NO_DETECTOR = "none"
DETECTORS = ["ctbd", "ctd", "magi", NO_DETECTOR]
OCR_READERS = ["nar_small", "hayai", "paddleocr_vl_manga", "paddleocr_vl", "ppocr", "qwen3_vl_2b", "mineru_pro"]

# Names people see (badges, the options page's Models list, error messages); support models included.
TITLES = {
    "ctbd": "ctbd detector", "ctd": "comic-text-detector", "magi": "Magi", NO_DETECTOR: "No detector",
    "nar_small": "manga-ocr nar-small", "hayai": "Hayai", "paddleocr_vl_manga": "PaddleOCR-VL for manga",
    "paddleocr_vl": "PaddleOCR-VL 1.6", "ppocr": "PP-OCRv6 medium", "ppocr_det": "PP-OCRv6 medium line detector",
    "siglip2": "SigLIP2 image processor", "qwen3_vl_2b": "Qwen3-VL 2B", "mineru_pro": "MinerU2.5-Pro (2605)",
}


# One line each for the options page's Models list. The languages each reader can write come from its own character
# list or tokenizer (checked 2026-11-18), or its model card where noted.
DESCRIPTIONS = {
    "ctbd": "Finds text and speech bubbles; found the most text in tests.",
    "ctd": "Finds text blocks (comic-text-detector).",
    "magi": "Finds text and works out the reading order across panels; large and slower.",
    NO_DETECTOR: "No detection: the whole image or snip is read as one block (for snips of ordinary text).",
    "nar_small": "Fast manga OCR for Japanese only (no Korean); recommended for Japanese. Up to 65 characters per note.",
    "hayai": "Manga OCR: Japanese, Korean and Chinese.",
    "paddleocr_vl_manga": "Vision-language OCR fine-tuned on Japanese manga; usually the tie-breaker (OCR C).",
    "paddleocr_vl": "General vision-language OCR, many languages (Japanese, Korean, Chinese and more).",
    "ppocr": "Small line reader, also runs on CPU: Chinese, Japanese and Latin-script languages; no Korean.",
    "qwen3_vl_2b": "General vision-language model; its card claims OCR in 32 languages. Larger and slower.",
    "mineru_pro": "Document OCR: strong in Chinese and English, weaker in Japanese and Korean.",
    "ppocr_det": "Finds the text lines inside a note for PP-OCRv6 to read.",
    "siglip2": "The image settings Hayai reads its crops with (small config files).",
}


def title(name: str) -> str:
    return TITLES.get(name, name)


def needed_models(preset) -> list[str]:
    """The models a preset uses (before their own requirements): detector, readers, and Magi for reading order."""
    names = ([] if preset.detector == NO_DETECTOR else [preset.detector]) + [preset.ocr_a]
    if preset.ocr_b:
        names.append(preset.ocr_b)
    if preset.ocr_c and preset.ocr_c_mode != "off":
        names.append(preset.ocr_c)
    if preset.reading_order == "magi":
        names.append("magi")
    return list(dict.fromkeys(names))


class UnknownModel(KeyError):
    pass


class ModelUnavailable(RuntimeError):
    """A model the job needs can't be loaded: not downloaded (offline), the download failed, or a file was bad.
    The message is meant for the user as it is."""


class ModelsNeeded(ModelUnavailable):
    """Models the job needs aren't downloaded, and downloads wait for the user's confirmation (auto_download off)."""

    def __init__(self, names: list[str], sizes: dict[str, int]):
        self.names = names
        total = sum(sizes.get(n, 0) for n in names)
        what = ", ".join(title(n) for n in names)
        super().__init__(
            f"Needs {what} ({total / 1e6:.0f} MB), not downloaded yet. Download it from the toolbar popup "
            f"(or Manga Notes settings → Models), then Retry."
        )


def missing_for(names: list[str], models_dir) -> list[str]:
    """Of these models and everything they require, the ones whose files aren't all here."""
    from .download import missing_files, requirements

    out: list[str] = []
    for name in names:
        for n in requirements(name):
            if n not in out and missing_files(n, models_dir):
                out.append(n)
    return out


def missing_sizes(names: list[str], models_dir) -> dict[str, int]:
    from .download import model_status

    return {n: model_status(n, models_dir)["missing_bytes"] for n in names}


def explain_download_error(name: str, e: Exception) -> str:
    """A download problem in words for the user (badge, popup, options page)."""
    from .download import ChecksumMismatch, DownloadFailed, ModelNotDownloaded

    if isinstance(e, ModelNotDownloaded):
        return (f"{title(name)} isn't downloaded and offline mode is on (settings → Models). Turn it off, or run "
                f"mn download {name} (mn.bat, or mn.sh on Linux) on a connected computer.")
    if isinstance(e, DownloadFailed):
        return f"Couldn't download {title(name)} from Hugging Face ({e}). Check your connection, then try again."
    if isinstance(e, ChecksumMismatch):
        print(e)
        return f"A downloaded file of {title(name)} didn't match its pinned checksum and was set aside. Try again to download it anew."
    return f"{title(name)}: {type(e).__name__}: {e}"


def gpu_supported(capability: tuple[int, int], arch_list: list[str]) -> bool:
    """Can this PyTorch build run on a GPU of this generation (compute capability)? Code built for sm_XY runs on
    devices of the same major version with minor >= Y; a compute_XY entry (PTX) is compiled on the fly for newer
    ones. The CUDA 13 builds start at sm_75 (Turing: RTX 20, GTX 16): older GPUs run on the CPU instead."""
    major, minor = capability
    for arch in arch_list:
        kind, _, number = arch.partition("_")
        if len(number) < 2 or not number.isdigit():
            continue
        built = (int(number[:-1]), int(number[-1]))
        if kind == "sm" and built[0] == major and built[1] <= minor:
            return True
        if kind == "compute" and built <= (major, minor):
            return True
    return False


def choose_device(setting: str) -> tuple[str, str | None]:
    """The device models run on, and why it's the CPU when it is (shown in the toolbar status). A GPU this PyTorch
    build can't run on would fail on the first model, so it's never chosen, not even when config.toml says cuda."""
    if setting == "cpu":
        return "cpu", "device = \"cpu\" in backend/config.toml"
    import torch

    if not torch.cuda.is_available():
        mps = getattr(torch.backends, "mps", None)
        if setting in ("auto", "mps") and mps is not None and mps.is_available():
            return "mps", None  # Apple silicon's GPU (Metal)
        return "cpu", "no supported GPU found (NVIDIA with CUDA, AMD with ROCm on Linux, or Apple silicon)"
    if getattr(torch.version, "hip", None):
        # AMD (ROCm) builds run through the same torch.cuda calls, but list AMD's own architectures (gfx1100, ...),
        # not NVIDIA's sm_ numbers: the check below doesn't apply. ROCm reports a GPU only when it can run on it.
        return "cuda", None
    capability = torch.cuda.get_device_capability(0)
    if not gpu_supported(capability, torch.cuda.get_arch_list()):
        name = torch.cuda.get_device_name(0)
        return "cpu", (f"{name} (compute capability {capability[0]}.{capability[1]}) is older than this PyTorch "
                       f"supports: GPUs from the RTX 20 and GTX 16 series on")
    return "cuda", None


def resolve_device(setting: str) -> str:
    return choose_device(setting)[0]


def is_out_of_memory(e: BaseException) -> bool:
    return type(e).__name__ == "OutOfMemoryError" or "out of memory" in str(e).lower()


class _Guarded:
    """A loaded model as jobs see it: every attribute is the adapter's, and its work methods carry the GPU safety
    net. When one fails on the GPU (anything but running out of memory), the manager reloads that model on the CPU
    and the same call is tried once more there. Every model gets this by being loaded through the manager: adapters
    need no fallback code of their own."""

    WORK = ("detect", "read", "order")

    def __init__(self, manager: ModelManager, name: str):
        self._manager = manager
        self._name = name

    def __getattr__(self, attr: str) -> Any:
        value = getattr(self._manager._adapter(self._name), attr)
        if attr in self.WORK and callable(value):
            return lambda *args, **kwargs: self._manager._work(self._name, attr, args, kwargs)
        return value


class ModelManager:
    """Loads models on first use and keeps them warm, or unloads on request. The GPU safety net:
    a model whose GPU code fails (at load or while working; never for out of memory, which stays a real error) runs
    on the CPU instead, for the rest of this run, and /status says which and why."""

    def __init__(self, config: Config):
        self.config = config
        # Choosing the device loads PyTorch, which takes seconds (about 18 s on a cold start). That happens in the
        # background, so the server answers at once (saved notes, settings); whatever needs the device (a model
        # loading, the status) waits for it.
        self._device: tuple[str, str | None] = ("cpu", None)
        self._device_ready = threading.Event()
        threading.Thread(target=self._choose_device, name="device-check", daemon=True).start()
        self._loaded: dict[str, Any] = {}
        self._model_dirs: dict[str, Any] = {}
        self.cpu_fallbacks: dict[str, str] = {}  # model -> why its GPU code failed (it runs on the CPU)
        # Set by the pipeline while a job runs: download progress becomes the job's stage.
        self.on_download: Callable[[str, float], None] | None = None
        # settings → Models (settings.py): the server sets them from the database, and again when they change
        self.auto_download = False
        self.offline = False

    def _choose_device(self) -> None:
        try:
            self._device = choose_device(self.config.model_manager.device)
        except Exception as e:  # PyTorch itself failed to load: the CPU path then fails with the real error
            self._device = ("cpu", f"the GPU check failed ({type(e).__name__}: {e})")
        finally:
            self._device_ready.set()
        if self._device[1]:
            print(f"Models run on the CPU: {self._device[1]}. The Light preset is recommended.")

    def device_known(self) -> bool:
        """Has the GPU check finished? (Right after start it may still be loading PyTorch.)"""
        return self._device_ready.is_set()

    @property
    def device(self) -> str:
        """cuda, mps or cpu; waits for the GPU check if it hasn't finished yet."""
        self._device_ready.wait()
        return self._device[0]

    @device.setter
    def device(self, value: str) -> None:  # tests: as on a machine with this device
        self._device_ready.wait()
        self._device = (value, self._device[1])

    @property
    def cpu_reason(self) -> str | None:
        """Why models run on the CPU, when they do (shown in the toolbar status)."""
        self._device_ready.wait()
        return self._device[1]

    def device_for(self, name: str) -> str:
        return "cpu" if name in self.cpu_fallbacks else self.device

    def get(self, name: str) -> Any:
        """The model, loaded on first use, behind the GPU safety net (_Guarded)."""
        self._adapter(name)
        return _Guarded(self, name)

    def _adapter(self, name: str) -> Any:
        if name in self._loaded:
            return self._loaded[name]
        if name not in REGISTRY:
            raise UnknownModel(f"unknown model {name!r}; known: {', '.join(REGISTRY)}")
        from .download import ChecksumMismatch, DownloadFailed, ModelNotDownloaded, describe_downloads, ensure_model

        models_dir = self.config.models_dir
        if not self.auto_download and not self.offline and (missing := missing_for([name], models_dir)):
            raise ModelsNeeded(missing, missing_sizes(missing, models_dir))  # downloads wait for the user's go-ahead
        try:
            model_dir = ensure_model(name, models_dir, offline=self.offline, on_progress=self.on_download)
        except (ModelNotDownloaded, DownloadFailed, ChecksumMismatch) as e:
            if isinstance(e, ModelNotDownloaded):
                print(describe_downloads(name, models_dir))  # the full list of files, for the console and the log
            raise ModelUnavailable(explain_download_error(name, e)) from e
        self._model_dirs[name] = model_dir
        device = self.device_for(name)
        try:
            adapter = self._new_adapter(name)
            adapter.load(device, model_dir)
        except Exception as e:
            if device == "cpu" or is_out_of_memory(e):
                raise
            self._free_gpu_memory()
            adapter = self._on_cpu(name, e)
        self._loaded[name] = adapter
        return adapter

    def _new_adapter(self, name: str) -> Any:
        module_name, class_name = REGISTRY[name]
        return getattr(importlib.import_module(f"{__name__}.{module_name}"), class_name)()

    def _on_cpu(self, name: str, error: BaseException) -> Any:
        """The safety net: this model, loaded anew on the CPU, because its GPU code failed with `error`."""
        reason = f"its GPU code failed ({type(error).__name__}: {str(error)[:200]})"
        print(f"{title(name)} runs on the CPU: {reason}")
        adapter = self._new_adapter(name)
        adapter.load("cpu", self._model_dirs[name])  # a CPU failure too is a real error: it propagates
        self.cpu_fallbacks[name] = reason
        return adapter

    def _work(self, name: str, method: str, args: tuple, kwargs: dict) -> Any:
        adapter = self._adapter(name)
        try:
            return getattr(adapter, method)(*args, **kwargs)
        except Exception as e:
            if self.device_for(name) == "cpu" or is_out_of_memory(e):
                raise
            first = e
        # Failed on the GPU: try the same call once on the CPU. If it fails there too, the problem isn't the GPU:
        # the model goes back to the GPU for later jobs, and this call fails with the CPU's error.
        self.unload(name)
        self._loaded[name] = adapter = self._on_cpu(name, first)
        try:
            return getattr(adapter, method)(*args, **kwargs)
        except Exception:
            self.unload(name)
            self.cpu_fallbacks.pop(name, None)
            raise

    def loaded(self) -> list[str]:
        return list(self._loaded)

    def unload(self, name: str) -> None:
        adapter = self._loaded.pop(name, None)
        if adapter is not None:
            adapter.unload()
            self._free_gpu_memory()

    def unload_all(self) -> None:
        for name in list(self._loaded):
            self._loaded.pop(name).unload()
        self._free_gpu_memory()

    def _free_gpu_memory(self) -> None:
        """Hands cached GPU memory back (best effort: a GPU in a bad state must not stop the CPU fallback)."""
        if self.device not in ("cuda", "mps"):
            return
        import torch

        try:
            (torch.cuda if self.device == "cuda" else torch.mps).empty_cache()
        except Exception:
            pass
