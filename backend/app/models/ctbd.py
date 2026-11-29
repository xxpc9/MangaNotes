"""ctbd: ogkalu/comic-text-and-bubble-detector, RT-DETR-v2 (challenger detector).

Runs the FP32 transformers weights with the model's own RTDetrImageProcessor (RGB, resized to 640 x 640).
Labels: 0 bubble (unused for now), 1 text inside a bubble, 2 text outside bubbles. ctbd reports no text direction,
so a box taller than it is wide counts as vertical. Very tall pages are cut into overlapping slices, as the model
was trained on split webtoons.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from ..config import Preset
from ..pipeline import Box

TEXT_LABELS = {1: "text_bubble", 2: "text_free"}
SLICE_RATIO = 3.5  # slice pages taller than this many widths
SLICE_HEIGHT = 3.0  # slice height, in widths
SLICE_OVERLAP = 0.2
DUPLICATE_IOU = 0.5


class CTBD:
    def __init__(self) -> None:
        self.device = "cpu"
        self.model = None
        self.processor = None

    def load(self, device: str, model_dir: Path) -> None:
        from transformers import RTDetrImageProcessor, RTDetrV2ForObjectDetection

        self.device = device
        self.processor = RTDetrImageProcessor.from_pretrained(model_dir, local_files_only=True)
        self.model = RTDetrV2ForObjectDetection.from_pretrained(model_dir, local_files_only=True).to(device).eval()

    def _detect_slice(self, image: np.ndarray, threshold: float) -> tuple[list[list[float]], list[float], list[int]]:
        import torch
        from PIL import Image

        h, w = image.shape[:2]
        inputs = self.processor(images=[Image.fromarray(image)], return_tensors="pt").to(self.device)
        with torch.inference_mode():
            outputs = self.model(**inputs)
        result = self.processor.post_process_object_detection(outputs, target_sizes=[(h, w)], threshold=threshold)[0]
        return result["boxes"].tolist(), result["scores"].tolist(), result["labels"].tolist()

    def detect(self, image: np.ndarray, preset: Preset) -> list[Box]:
        import torch
        from torchvision.ops import nms

        h, w = image.shape[:2]
        if h / w > SLICE_RATIO:
            slice_h = int(w * SLICE_HEIGHT)
            step = int(slice_h * (1 - SLICE_OVERLAP))
            starts = list(range(0, max(h - slice_h, 0) + 1, step))
            if starts[-1] + slice_h < h:
                starts.append(h - slice_h)
        else:
            slice_h, starts = h, [0]

        boxes: list[list[float]] = []
        scores: list[float] = []
        labels: list[int] = []
        for top in starts:
            b, s, l = self._detect_slice(image[top : top + slice_h], preset.ctbd_confidence)
            for (x1, y1, x2, y2), score, label in zip(b, s, l):
                if label in TEXT_LABELS:
                    boxes.append([x1, y1 + top, x2, y2 + top])
                    scores.append(score)
                    labels.append(label)
        if not boxes:
            return []

        keep = nms(torch.tensor(boxes), torch.tensor(scores), DUPLICATE_IOU).tolist()
        out = []
        for i in keep:
            x1, y1, x2, y2 = (max(0.0, v) for v in boxes[i])
            x2, y2 = min(x2, float(w)), min(y2, float(h))
            out.append(Box(x1, y1, x2, y2, vertical=(y2 - y1) > (x2 - x1), label=TEXT_LABELS[labels[i]], score=scores[i]))
        return out

    def unload(self) -> None:
        self.model = None
        self.processor = None
