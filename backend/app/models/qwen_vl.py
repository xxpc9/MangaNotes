"""Qwen-family vision-language OCR: two checkpoints with transformers' own classes, one adapter.

- qwen3_vl_2b: Qwen/Qwen3-VL-2B-Instruct, a general vision-language model (its card: OCR in 32 languages). It is
  asked to copy the text exactly, in its own language; vertical crops say so in the request.
- mineru_pro: opendatalab/MinerU2.5-Pro-2605-1.2B, a document OCR model (Qwen2-VL architecture). It reads one cropped
  region with its own "Text Recognition:" prompt, as its paper describes (arXiv 2604.04771).

Both load from models/<name>/ with the classes built into transformers 4.57 (no trust_remote_code: the repos hold no
code) through the repo's own processor and chat template. One crop per call, greedy decoding, so the same crop
always reads the same. Number format from the hardware (precision.compute_dtype): bf16, fp16 on older GPUs, fp32 on CPU.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from ..config import Preset
from . import NO_DETECTOR, precision

MAX_NEW_TOKENS = 256
WHOLE_REGION_TOKENS = 1024  # detector "none": the whole snip is one block, often several paragraphs

QWEN3_PROMPT = (
    "Transcribe all text in this image exactly as written, in its original language. "
    "Output only the text: no translation, explanation or formatting."
)
QWEN3_VERTICAL = " The text is written vertically: read each column top to bottom, columns right to left."
MINERU_PROMPT = "\nText Recognition:"


def prompt_for(name: str, vertical: bool) -> str:
    """The request for one crop: MinerU's fixed task prompt, or the copy-exactly instruction for Qwen3-VL."""
    if name == "mineru_pro":
        return MINERU_PROMPT
    return QWEN3_PROMPT + (QWEN3_VERTICAL if vertical else "")


class QwenVL:
    def __init__(self) -> None:
        self.name = ""
        self.device = "cpu"
        self.dtype = None
        self.model = None
        self.processor = None

    def load(self, device: str, model_dir: Path) -> None:
        from transformers import AutoModelForImageTextToText, AutoProcessor

        self.dtype = precision.compute_dtype(device)
        model = AutoModelForImageTextToText.from_pretrained(model_dir, dtype=self.dtype, local_files_only=True)
        self.model = model.to(device).eval()
        self.processor = AutoProcessor.from_pretrained(model_dir, local_files_only=True)
        self.name = Path(model_dir).name
        self.device = device

    def read(self, crops: list[np.ndarray], vertical: list[bool], preset: Preset) -> list[str]:
        import torch
        from PIL import Image

        max_new = WHOLE_REGION_TOKENS if preset.detector == NO_DETECTOR else MAX_NEW_TOKENS
        texts: list[str] = []
        for crop, is_vertical in zip(crops, vertical):
            image = Image.fromarray(crop).convert("RGB")
            messages = [{"role": "user", "content": [
                {"type": "image"}, {"type": "text", "text": prompt_for(self.name, is_vertical)},
            ]}]
            prompt = self.processor.apply_chat_template(messages, add_generation_prompt=True, tokenize=False)
            inputs = self.processor(text=[prompt], images=[image], return_tensors="pt").to(self.device)
            inputs["pixel_values"] = inputs["pixel_values"].to(self.dtype)
            with torch.inference_mode():
                out = self.model.generate(
                    **inputs, max_new_tokens=max_new, do_sample=False, temperature=None, top_p=None, top_k=None,
                )
            new_tokens = out[:, inputs["input_ids"].shape[1]:]
            texts.append(self.processor.batch_decode(new_tokens, skip_special_tokens=True)[0].strip())
        return texts

    def unload(self) -> None:
        self.model = None
        self.processor = None
