"""PaddleOCR-VL OCR: two checkpoints of the same 0.9B architecture, one adapter.

- paddleocr_vl_manga: jzhang533/PaddleOCR-VL-For-Manga, fine-tuned on Manga109-s text crops.
- paddleocr_vl: PaddlePaddle/PaddleOCR-VL-1.6, the newer general document model (not manga-tuned).

Both load with trust_remote_code from models/<name>/ (pinned and reviewed) and read one crop per call with the
"OCR:" prompt through the repo's own chat template and image processor. Number format from the hardware
(precision.compute_dtype): bf16, fp16 on older GPUs, fp32 on CPU.
Their generation_config sets use_cache false; their code uses the current cache classes, so generation runs with
the cache on (much faster) and falls back to no cache once if that fails.

The processor is assembled here rather than by AutoProcessor: tokenizer_config.json sets add_prefix_space, which
makes transformers' Llama tokenizer rebuild itself from tokenizer.model (needs sentencepiece and protobuf, and can
differ from the shipped tokenizer). Clearing it loads tokenizer.json exactly as published.

PaddleOCR-VL-1.6's code targets transformers 5, which renamed create_causal_mask's input_embeds argument to
inputs_embeds. _patch_mask_helper wraps that one function inside the loaded model's module, in memory only (the
downloaded files stay as pinned, transformers itself is untouched); For-Manga does not need it.
"""

from __future__ import annotations

import warnings
from pathlib import Path

import numpy as np

from ..config import Preset
from . import NO_DETECTOR, precision

PROMPT = "OCR:"
MAX_NEW_TOKENS = 256
WHOLE_REGION_TOKENS = 1024  # detector "none": the whole snip is one block, often several paragraphs


def _patch_mask_helper(model) -> None:
    """Lets transformers-5 code call create_causal_mask(inputs_embeds=...) on transformers 4.x (see module docstring)."""
    import inspect
    import sys

    module = sys.modules[type(model).__module__]
    original = getattr(module, "create_causal_mask", None)
    if original is None or "inputs_embeds" in inspect.signature(original).parameters:
        return

    def create_causal_mask(*args, inputs_embeds=None, **kwargs):
        if inputs_embeds is not None:
            kwargs["input_embeds"] = inputs_embeds
        return original(*args, **kwargs)

    module.create_causal_mask = create_causal_mask


class PaddleOCRVL:
    def __init__(self) -> None:
        self.device = "cpu"
        self.dtype = None
        self.model = None
        self.processor = None
        self.prompt = ""
        self.use_cache = True

    def load(self, device: str, model_dir: Path) -> None:
        from transformers import AutoImageProcessor, AutoModelForCausalLM, AutoTokenizer
        from transformers.dynamic_module_utils import get_class_from_dynamic_module

        self.dtype = precision.compute_dtype(device)
        model = AutoModelForCausalLM.from_pretrained(
            model_dir, dtype=self.dtype, trust_remote_code=True, local_files_only=True
        )
        self.model = model.to(device).eval()
        _patch_mask_helper(model)

        tokenizer =AutoTokenizer.from_pretrained(model_dir, add_prefix_space=None, local_files_only=True)
        image_processor = AutoImageProcessor.from_pretrained(
            model_dir, trust_remote_code=True, local_files_only=True, use_fast=False
        )
        processor_cls = get_class_from_dynamic_module(
            "processing_paddleocr_vl.PaddleOCRVLProcessor", str(model_dir), local_files_only=True
        )
        chat_template = (model_dir / "chat_template.jinja").read_text(encoding="utf-8")
        self.processor = processor_cls(image_processor=image_processor, tokenizer=tokenizer, chat_template=chat_template)
        messages = [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": PROMPT}]}]
        self.prompt = self.processor.apply_chat_template(messages, add_generation_prompt=True, tokenize=False)
        self.device = device

    def _generate(self, inputs, max_new: int):
        try:
            return self.model.generate(
                **inputs, max_new_tokens=max_new, do_sample=False, use_cache=self.use_cache
            )
        except Exception as e:
            if not self.use_cache:
                raise
            warnings.warn(f"PaddleOCR-VL generation with cache failed ({type(e).__name__}: {e}); retrying without")
            self.use_cache = False
            return self._generate(inputs, max_new)

    def read(self, crops: list[np.ndarray], vertical: list[bool], preset: Preset) -> list[str]:
        import torch
        from PIL import Image

        max_new = WHOLE_REGION_TOKENS if preset.detector == NO_DETECTOR else MAX_NEW_TOKENS
        texts: list[str] = []
        for c in crops:
            image = Image.fromarray(c).convert("RGB")
            inputs = self.processor(images=[image], text=[self.prompt], return_tensors="pt").to(self.device)
            inputs["pixel_values"] = inputs["pixel_values"].to(self.dtype)
            with torch.inference_mode():
                out = self._generate(inputs, max_new)
            new_tokens = out[:, inputs["input_ids"].shape[1] :]
            texts.append(self.processor.batch_decode(new_tokens, skip_special_tokens=True)[0].strip())
        return texts

    def unload(self) -> None:
        self.model = None
        self.processor = None
