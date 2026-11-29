"""The model list stays consistent: every reader and detector is registered, named, described and pinned.

No weights are loaded. Run from backend/: .venv\\Scripts\\python.exe -m pytest tests -q
"""

from __future__ import annotations

from app.models import DESCRIPTIONS, DETECTORS, NO_DETECTOR, OCR_READERS, REGISTRY, TITLES, needed_models
from app.models.download import load_manifest
from app.models.qwen_vl import MINERU_PROMPT, prompt_for


def test_every_choice_is_registered_named_described_and_pinned():
    manifest = load_manifest()
    assert NO_DETECTOR in DETECTORS and NO_DETECTOR in TITLES and NO_DETECTOR in DESCRIPTIONS  # a choice, not a model
    assert NO_DETECTOR not in REGISTRY and NO_DETECTOR not in manifest
    for name in [d for d in DETECTORS if d != NO_DETECTOR] + OCR_READERS:
        assert name in REGISTRY and name in TITLES and name in DESCRIPTIONS, name
        entry = manifest[name]
        assert len(entry["revision"]) == 40, name  # a full commit id, never a branch
        weights = [f for f in entry["files"] if f["path"].endswith((".safetensors", ".onnx", ".pt", ".bin"))]
        assert weights and all(len(f.get("sha256", "")) == 64 for f in weights), name  # big files: published hashes


def test_the_new_readers_need_no_downloaded_code():
    """Qwen3-VL and MinerU load with transformers' own classes: their entries pin no .py files, and this
    transformers maps both architectures to a built-in image-text-to-text class."""
    from transformers.models.auto.modeling_auto import MODEL_FOR_IMAGE_TEXT_TO_TEXT_MAPPING_NAMES as mapping

    manifest = load_manifest()
    for name in ("qwen3_vl_2b", "mineru_pro"):
        assert not [f for f in manifest[name]["files"] if f["path"].endswith(".py")], name
    assert mapping["qwen3_vl"] == "Qwen3VLForConditionalGeneration"
    assert mapping["qwen2_vl"] == "Qwen2VLForConditionalGeneration"


def test_the_number_format_follows_the_hardware(monkeypatch):
    import torch

    from app.models import precision

    assert precision.compute_dtype("cpu") == torch.float32
    assert precision.fp16_on_gpu("cpu") is None
    assert precision.fp16_on_gpu("cuda") == torch.float16
    asked = {}

    def native_only(including_emulation=True):
        asked["emulation"] = including_emulation
        return False

    monkeypatch.setattr(torch.cuda, "is_bf16_supported", native_only)
    assert precision.compute_dtype("cuda") == torch.float16  # an older GPU: fp16, not emulated bf16
    assert asked["emulation"] is False
    monkeypatch.setattr(torch.cuda, "is_bf16_supported", lambda including_emulation=True: True)
    assert precision.compute_dtype("cuda") == torch.bfloat16


def test_gpus_older_than_this_pytorch_supports_run_on_the_cpu(monkeypatch):
    import torch

    from app.models import choose_device, gpu_supported

    built = ["sm_75", "sm_80", "sm_86", "sm_90", "sm_100", "sm_120"]  # the CUDA 13 build's list
    assert gpu_supported((7, 5), built)  # RTX 20 / GTX 16 (Turing)
    assert gpu_supported((8, 9), built)  # RTX 40 runs the sm_86 code
    assert gpu_supported((12, 0), built)
    assert not gpu_supported((6, 1), built)  # GTX 10 (Pascal)
    assert not gpu_supported((5, 2), built)  # GTX 900 (Maxwell)
    assert not gpu_supported((7, 0), built)  # Volta
    assert gpu_supported((13, 0), built + ["compute_120"])  # newer than any sm_: the PTX entry is compiled for it

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    device, reason = choose_device("auto")
    assert device == "cpu" and "no supported GPU" in reason
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "get_arch_list", lambda: built)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda i=0: "NVIDIA GeForce GTX 1080")
    monkeypatch.setattr(torch.cuda, "get_device_capability", lambda i=0: (6, 1))
    for setting in ("auto", "cuda"):  # never a GPU that would fail on the first model
        device, reason = choose_device(setting)
        assert device == "cpu" and "GTX 1080 (compute capability 6.1) is older" in reason
    monkeypatch.setattr(torch.cuda, "get_device_capability", lambda i=0: (7, 5))
    assert choose_device("auto") == ("cuda", None)
    assert choose_device("cpu")[0] == "cpu"

    # AMD (ROCm) builds list gfx architectures, never sm_: the NVIDIA check must not send them to the CPU
    monkeypatch.setattr(torch.version, "hip", "6.4.0", raising=False)
    monkeypatch.setattr(torch.cuda, "get_arch_list", lambda: ["gfx1100", "gfx90a"])
    monkeypatch.setattr(torch.cuda, "get_device_capability", lambda i=0: (11, 0))
    assert choose_device("auto") == ("cuda", None)

    # Apple silicon: no CUDA, but MPS
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    monkeypatch.setattr(torch.backends.mps, "is_available", lambda: True)
    assert choose_device("auto") == ("mps", None) and choose_device("mps") == ("mps", None)
    assert choose_device("cpu")[0] == "cpu"
    monkeypatch.setattr(torch.backends.mps, "is_available", lambda: False)  # an Intel Mac, or MPS unavailable
    device, reason = choose_device("auto")
    assert device == "cpu" and "Apple silicon" in reason


def test_the_number_format_on_apple_silicon(monkeypatch):
    import torch

    from app.models import precision

    precision.mps_bf16.cache_clear()
    monkeypatch.setattr(precision, "mps_bf16", lambda: True)  # newer macOS: Metal takes bf16
    assert precision.compute_dtype("mps") == torch.bfloat16
    monkeypatch.setattr(precision, "mps_bf16", lambda: False)  # older macOS
    assert precision.compute_dtype("mps") == torch.float16
    assert precision.fp16_on_gpu("mps") == torch.float16  # Hayai: its GPU format on any GPU


class FakeReader:
    """A model for the safety-net tests: fails on the GPU in the ways the class flags say."""

    max_chars = 7
    fail_load_on_gpu = fail_read_on_gpu = fail_read_everywhere = oom_on_gpu = False
    loads: list[str] = []

    def load(self, device, model_dir):
        FakeReader.loads.append(device)
        if device != "cpu" and FakeReader.fail_load_on_gpu:
            raise RuntimeError("HIP graph capture is not supported")
        self.device = device

    def read(self, crops, vertical, preset):
        if FakeReader.fail_read_everywhere:
            raise ValueError("a crop this model can't read")
        if self.device != "cpu" and FakeReader.oom_on_gpu:
            raise RuntimeError("CUDA out of memory. Tried to allocate 2.00 GiB")
        if self.device != "cpu" and FakeReader.fail_read_on_gpu:
            raise RuntimeError("CUDA error: no kernel image is available for execution on the device")
        return [self.device]

    def unload(self):
        pass


def _manager(monkeypatch, tmp_path, **flags):
    import app.models as models
    from app.config import Config

    for flag in ("fail_load_on_gpu", "fail_read_on_gpu", "fail_read_everywhere", "oom_on_gpu"):
        monkeypatch.setattr(FakeReader, flag, flags.get(flag, False))
    monkeypatch.setattr(FakeReader, "loads", [])
    monkeypatch.setitem(models.REGISTRY, "fake", ("unused", "FakeReader"))
    monkeypatch.setattr(models, "missing_for", lambda names, d: [])
    monkeypatch.setattr("app.models.download.ensure_model", lambda name, d, **kw: tmp_path)
    monkeypatch.setattr(models.ModelManager, "_new_adapter", lambda self, name: FakeReader())
    manager = models.ModelManager(Config())
    manager.device = "cuda"  # as on a machine with a GPU, whatever this one has
    return manager


def test_any_model_whose_gpu_code_fails_runs_on_the_cpu(monkeypatch, tmp_path):
    """The model manager's safety net: no adapter needs fallback code of its own."""
    import pytest

    m = _manager(monkeypatch, tmp_path)
    reader = m.get("fake")
    assert reader.read([], [], None) == ["cuda"] and reader.max_chars == 7 and m.cpu_fallbacks == {}

    m = _manager(monkeypatch, tmp_path, fail_load_on_gpu=True)  # fails to load on the GPU
    assert m.get("fake").read([], [], None) == ["cpu"] and FakeReader.loads == ["cuda", "cpu"]
    assert "HIP graph capture" in m.cpu_fallbacks["fake"]

    m = _manager(monkeypatch, tmp_path, fail_read_on_gpu=True)  # loads, but its work fails on the GPU
    reader = m.get("fake")
    assert reader.read([], [], None) == ["cpu"]  # the same call, retried once on the CPU
    assert reader.read([], [], None) == ["cpu"] and FakeReader.loads == ["cuda", "cpu"]  # and it stays there
    assert "no kernel image" in m.cpu_fallbacks["fake"]

    m = _manager(monkeypatch, tmp_path, oom_on_gpu=True)  # out of memory is a real error, never hidden
    with pytest.raises(RuntimeError, match="out of memory"):
        m.get("fake").read([], [], None)
    assert m.cpu_fallbacks == {} and FakeReader.loads == ["cuda"]

    m = _manager(monkeypatch, tmp_path, fail_load_on_gpu=True)
    m.device = "mps"  # any GPU, Apple's included: an operation Metal can't run sends that model to the CPU
    assert m.get("fake").read([], [], None) == ["cpu"] and "fake" in m.cpu_fallbacks

    m = _manager(monkeypatch, tmp_path, fail_read_everywhere=True)  # not the GPU's fault: fails on the CPU too
    with pytest.raises(ValueError):
        m.get("fake").read([], [], None)
    assert m.cpu_fallbacks == {} and m.loaded() == []  # back to the GPU for the next job
    FakeReader.fail_read_everywhere = False
    assert m.get("fake").read([], [], None) == ["cuda"]


def test_onnxruntime_falls_back_to_the_cpu(monkeypatch, tmp_path):
    """onnxruntime picks its own provider inside one adapter (PP-OCRv6): its CUDA side may fail to start, and it
    isn't used at all on an AMD (ROCm) PyTorch."""
    import sys
    import types
    import warnings

    import torch

    from app.models import ppocr

    asked = []
    def session(path, providers):
        asked.append(providers)
        if "CUDAExecutionProvider" in providers:
            raise RuntimeError("libcudnn not found")
        return types.SimpleNamespace(get_providers=lambda: providers)
    monkeypatch.setitem(sys.modules, "onnxruntime", types.SimpleNamespace(InferenceSession=session, preload_dlls=lambda: None))
    with warnings.catch_warnings(record=True):
        warnings.simplefilter("always")
        assert ppocr._session(tmp_path / "m.onnx", "cuda").get_providers() == ["CPUExecutionProvider"]
    assert asked == [["CUDAExecutionProvider", "CPUExecutionProvider"], ["CPUExecutionProvider"]]
    monkeypatch.setattr(torch.version, "hip", "6.4.0", raising=False)  # ROCm: straight to the CPU, no CUDA attempt
    asked.clear()
    ppocr._session(tmp_path / "m.onnx", "cuda")
    assert asked == [["CPUExecutionProvider"]]


def test_no_detector_reads_the_whole_image_as_one_block():
    import numpy as np

    from app.config import builtin_presets
    from app.pipeline import order_boxes, whole_image

    text = builtin_presets()["text"]
    assert text.detector == NO_DETECTOR
    assert needed_models(text) == ["ppocr", "qwen3_vl_2b"]  # nothing to download for "none"
    boxes = whole_image(np.zeros((300, 120, 3), np.uint8))  # taller than wide: still read as horizontal text
    assert [(b.x1, b.y1, b.x2, b.y2, b.vertical) for b in boxes] == [(0, 0, 120, 300, False)]
    assert order_boxes(None, None, boxes, text) == boxes  # nothing to order, no model asked for


def test_prompts():
    assert prompt_for("mineru_pro", vertical=True) == MINERU_PROMPT  # its own fixed task prompt
    assert "vertically" in prompt_for("qwen3_vl_2b", vertical=True)
    assert "vertically" not in prompt_for("qwen3_vl_2b", vertical=False)
    assert "no translation" in prompt_for("qwen3_vl_2b", vertical=False)
