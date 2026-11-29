"""Hayai OCR v2.5 Nova (JustANormalTinkerer/hayai-ocr-v2.5-nova): OCR B.

A SigLIP2 NaFlex vision encoder with a small causal decoder, greedy decoding (fp16 + CUDA graphs on GPU, fp32 or
bf16 on CPU, chosen by its own code). Loads with trust_remote_code from models/hayai/ (pinned and reviewed), in
fp16 on GPU: its code makes fp16 working copies on first use, so an fp32 load would keep both.
Two things are supplied locally so loading never reaches the network:
- vision_config: its config.json has none, so its code would fetch google/siglip2-base-patch16-naflex's config from
  the Hub on every load. It is read from models/siglip2/ (pinned) and set in memory.
- the tokenizer: tokenizer_config.json names a transformers 5 class, so it is built straight from tokenizer.json.
Images are preprocessed with SigLIP2's processor (models/siglip2/preprocessor_config.json), as on the model card.
"""

from __future__ import annotations

import logging
import warnings
from pathlib import Path

import numpy as np

from ..config import Preset
from . import precision

BATCH = 32
MAX_NEW_TOKENS = 128
UNUSED = ("decoder.ids_head.", "decoder.ids_norm.")  # training-only parts of the checkpoint


class _DropUnusedWeightsWarning(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        return "were not used when initializing" not in record.getMessage()


class Hayai:
    def __init__(self) -> None:
        self.device = "cpu"
        self.model = None
        self.tokenizer = None
        self.processor = None

    def load(self, device: str, model_dir: Path) -> None:
        from transformers import (
            AutoConfig,
            AutoImageProcessor,
            AutoModel,
            PreTrainedTokenizerFast,
            Siglip2VisionConfig,
        )

        siglip_dir = model_dir.parent / "siglip2"
        config = AutoConfig.from_pretrained(model_dir, trust_remote_code=True, local_files_only=True)
        config.vision_config = Siglip2VisionConfig.from_pretrained(siglip_dir, local_files_only=True).to_dict()
        # The checkpoint carries two training-only parts that reading never uses (UNUSED); transformers warns about them
        # on every load. Only that one message is held back, and only while this model loads. If anything else turns
        # out unused it is warned about below; missing or mismatched weights still warn as usual.
        log = logging.getLogger("transformers.modeling_utils")
        unused_filter = _DropUnusedWeightsWarning()
        log.addFilter(unused_filter)
        try:
            model, info = AutoModel.from_pretrained(
                model_dir, config=config, trust_remote_code=True, local_files_only=True, output_loading_info=True,
                dtype=precision.fp16_on_gpu(device),  # its GPU format, so no fp32 copy stays loaded beside it
            )
        finally:
            log.removeFilter(unused_filter)
        unexpected = [k for k in info.get("unexpected_keys", []) if not k.startswith(UNUSED)]
        if unexpected:
            warnings.warn(f"Hayai: weights in the checkpoint that the model doesn't use: {unexpected}")
        self.model = model.to(device).eval()
        self.tokenizer = PreTrainedTokenizerFast(
            tokenizer_file=str(model_dir / "tokenizer.json"),
            bos_token="<bos>",
            eos_token="<eos>",
            pad_token="<pad>",
            unk_token="<unk>",
        )
        self.processor = AutoImageProcessor.from_pretrained(siglip_dir, local_files_only=True)
        self.device = device

    def read(self, crops: list[np.ndarray], vertical: list[bool], preset: Preset) -> list[str]:
        import torch
        from PIL import Image

        texts: list[str] = []
        for i in range(0, len(crops), BATCH):
            images = [Image.fromarray(c).convert("RGB") for c in crops[i : i + BATCH]]
            inputs = self.processor(
                images=images, max_num_patches=preset.hayai_max_num_patches, return_tensors="pt"
            ).to(self.device)
            with torch.no_grad():
                texts += self.model.generate(
                    pixel_values=inputs["pixel_values"],
                    pixel_attention_mask=inputs["pixel_attention_mask"],
                    spatial_shapes=inputs["spatial_shapes"],
                    tokenizer=self.tokenizer,
                    max_new_tokens=MAX_NEW_TOKENS,
                )
        return texts

    def unload(self) -> None:
        self.model = None
        self.tokenizer = None
        self.processor = None
