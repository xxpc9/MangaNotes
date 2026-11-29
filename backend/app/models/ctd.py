"""comic-text-detector (ctd): whole text blocks with orientation.

The model code is vendored in app/vendor/ctd (GPL-3.0); weights are comictextdetector.pt in models/ctd/.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

from ..config import Preset
from ..pipeline import Box

WEIGHTS_FILE = "comictextdetector.pt"


class CTD:
    def __init__(self) -> None:
        self.device = "cpu"
        self.weights: Path | None = None
        self._detector = None
        self._size: int | None = None

    def load(self, device: str, model_dir: Path) -> None:
        self.device = device
        self.weights = model_dir / WEIGHTS_FILE

    def _get(self, size: int):
        if self._detector is None or self._size != size:
            from ..vendor.ctd.inference import TextDetector

            self._detector = TextDetector(str(self.weights), input_size=size, device=self.device)
            self._size = size
        return self._detector

    def detect(self, image: np.ndarray, preset: Preset) -> list[Box]:
        blocks, _mask = self._get(preset.ctd_detect_size)(image)
        return [Box(*(float(v) for v in b.xyxy), vertical=bool(b.vertical)) for b in blocks]

    def unload(self) -> None:
        self._detector = None
        self._size = None
