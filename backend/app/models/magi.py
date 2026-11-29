"""magiv2 (ragavsachdeva/magiv2): text detection, panel-aware reading order and speakers.

One pass gives panels, text boxes, characters and text-to-character links. As a detector it returns its own text
boxes in reading order with anonymous speakers; as an orderer it orders another detector's boxes by Magi's panels.

The model loads with trust_remote_code from models/magi/ (pinned and reviewed). Two config values are changed in
memory before loading (the downloaded files stay as pinned), so loading never reaches the network:
- disable_ocr: Magi's own OCR is TrOCR for printed English, and building it fetches microsoft/trocr-base-printed.
  We don't use it; its weights in the checkpoint are skipped.
- use_pretrained_backbone: timm would download ImageNet ResNet-50 weights, only for the checkpoint to replace them.
"""

from __future__ import annotations

import importlib
from pathlib import Path

import numpy as np

from ..config import Preset
from ..pipeline import Box


def _iou(a: list[float], b: list[float]) -> float:
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


class Magi:
    def __init__(self) -> None:
        self.device = "cpu"
        self.model = None
        self.utils = None  # the model repo's utils.py (sort_panels, sort_text_boxes_in_reading_order)

    def load(self, device: str, model_dir: Path) -> None:
        from transformers import AutoConfig, AutoModel

        config = AutoConfig.from_pretrained(model_dir, trust_remote_code=True, local_files_only=True)
        config.disable_ocr = True
        detection = config.detection_model_config
        if isinstance(detection, dict):
            detection["use_pretrained_backbone"] = False
        else:
            detection.use_pretrained_backbone = False

        model = AutoModel.from_pretrained(model_dir, config=config, trust_remote_code=True, local_files_only=True)
        self.model = model.to(device).eval()
        self.utils = importlib.import_module(type(model).__module__.rsplit(".", 1)[0] + ".utils")
        self.device = device

    def _predict(self, image: np.ndarray) -> dict:
        import torch
        from PIL import Image

        page = np.array(Image.fromarray(image).convert("L").convert("RGB"))  # as on the model card
        with torch.inference_mode():
            return self.model.predict_detections_and_associations([page])[0]


    @staticmethod
    def _text_speakers(result: dict) -> list[int | None]:
        """Cluster label of the character each Magi text is linked to (None when unlinked)."""
        labels = result["character_cluster_labels"]
        speakers: list[int | None] = [None] * len(result["texts"])
        for t, c in result["text_character_associations"]:
            if t < len(speakers) and speakers[t] is None and c < len(labels):
                speakers[t] = int(labels[c])
        return speakers

    @staticmethod
    def _renumber(speakers: list[int | None]) -> list[int | None]:
        """Speaker 1, 2, 3... in order of first appearance in reading order."""
        mapping: dict[int, int] = {}
        return [None if s is None else mapping.setdefault(s, len(mapping) + 1) for s in speakers]

    def detect(self, image: np.ndarray, preset: Preset) -> list[Box]:
        """Magi's text boxes, which it already returns in reading order (panels sorted, then texts per panel)."""
        result = self._predict(image)
        h, w = image.shape[:2]
        speakers = self._text_speakers(result)
        essential = result["is_essential_text"]
        keep = [
            i for i, (x1, y1, x2, y2) in enumerate(result["texts"]) if min(x2, w) > max(x1, 0) and min(y2, h) > max(y1, 0)
        ]
        names = self._renumber([speakers[i] for i in keep])

        boxes = []
        for i, speaker in zip(keep, names):
            x1, y1, x2, y2 = (float(v) for v in result["texts"][i])
            x1, y1, x2, y2 = max(0.0, x1), max(0.0, y1), min(float(w), x2), min(float(h), y2)
            label = "essential" if i < len(essential) and essential[i] else "non-essential"
            boxes.append(Box(x1, y1, x2, y2, vertical=(y2 - y1) > (x2 - x1), label=label, speaker=speaker))
        return boxes

    def order(self, image: np.ndarray, boxes: list[Box]) -> tuple[list[int], list[int | None]]:
        """Reading order for another detector's boxes, plus the speaker of the best-overlapping Magi text."""
        result = self._predict(image)
        rects = [[b.x1, b.y1, b.x2, b.y2] for b in boxes]
        order = self.utils.sort_text_boxes_in_reading_order(rects, result["panels"])  # panels come back sorted

        magi_speakers = self._text_speakers(result)
        speakers: list[int | None] = []
        for r in rects:
            best, best_iou = None, 0.3
            for t, rect in enumerate(result["texts"]):
                iou = _iou(r, rect)
                if iou > best_iou:
                    best, best_iou = t, iou
            speakers.append(None if best is None else magi_speakers[best])
        renumbered = self._renumber([speakers[i] for i in order])
        for i, s in zip(order, renumbered):
            speakers[i] = s
        return order, speakers

    def unload(self) -> None:
        self.model = None
