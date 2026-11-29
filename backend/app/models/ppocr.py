"""PP-OCRv6 medium through onnxruntime: OCR option `ppocr`.

Two ONNX graphs (pinned, no code runs on load): the DB text-line detector (models/ppocr_det/) and the CTC text-line
recognizer (models/ppocr/). For each block crop: find its text lines, straighten and read each line, then join
them in reading order (right to left for vertical blocks, top to bottom otherwise). A crop with no detected line is
read whole.

Pre- and post-processing follow PaddleOCR's reference code (github.com/PaddlePaddle/PaddleOCR, Apache-2.0):
DetResizeForTest, NormalizeImage and DBPostProcess (detection), get_rotate_crop_image (line crops; lines at least
1.5x taller than wide are turned 90 degrees, as PaddleOCR does for vertical text), TextRecognizer.resize_norm_img
and CTCLabelDecode (recognition). Paddle models expect BGR input. Detection thresholds and the character list come
from each model's inference.yml.

onnxruntime-gpu runs on CUDA when available, using the CUDA/cuDNN libraries torch ships (same CUDA major), else on
CPU with a warning.
"""

from __future__ import annotations

import math
import warnings
from pathlib import Path

import numpy as np

from ..config import Preset

DET_MIN_SIDE = 64  # crops whose short side is smaller are enlarged (PaddleX default for PP-OCRv5/v6)
DET_MAX_SIDE = 4000
DET_MEAN = np.array([0.485, 0.456, 0.406], np.float32)
DET_STD = np.array([0.229, 0.224, 0.225], np.float32)
DET_MIN_SIZE = 3
REC_HEIGHT = 48
REC_MIN_RATIO = 320 / 48
REC_BATCH = 8
VERTICAL_RATIO = 1.5


def _session(path: Path, device: str):
    import onnxruntime as ort

    import torch

    providers = ["CPUExecutionProvider"]
    # onnxruntime-gpu is the NVIDIA build: on an AMD (ROCm) PyTorch it stays on the CPU, where PP-OCRv6 is fast anyway
    if device == "cuda" and not getattr(torch.version, "hip", None):
        try:
            ort.preload_dlls()  # CUDA/cuDNN DLLs from torch's lib folder first
        except Exception:
            pass
        providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
    try:
        session = ort.InferenceSession(str(path), providers=providers)
    except Exception as e:  # the CUDA provider failed to start (missing or mismatched CUDA libraries)
        if providers == ["CPUExecutionProvider"]:
            raise
        warnings.warn(f"PP-OCR: onnxruntime could not start CUDA ({type(e).__name__}: {e}); {path.parent.name} runs on CPU")
        return ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    if "CUDAExecutionProvider" in providers and "CUDAExecutionProvider" not in session.get_providers():
        warnings.warn(f"PP-OCR: onnxruntime could not use CUDA; {path.parent.name} runs on CPU")
    return session


def _yml(path: Path) -> dict:
    import yaml

    return yaml.safe_load(path.read_text(encoding="utf-8"))


# ---------------------------------------------------------------- detection (DB)


def _mini_box(contour) -> tuple[np.ndarray, float]:
    """Min-area rectangle as 4 points ordered top-left, top-right, bottom-right, bottom-left; and its short side."""
    import cv2

    rect = cv2.minAreaRect(contour)
    pts = sorted(cv2.boxPoints(rect).tolist(), key=lambda p: p[0])
    left = sorted(pts[:2], key=lambda p: p[1])
    right = sorted(pts[2:], key=lambda p: p[1])
    return np.array([left[0], right[0], right[1], left[1]], np.float32), min(rect[1])


def _box_score(pred: np.ndarray, box: np.ndarray) -> float:
    """Mean probability inside the box (DBPostProcess score_mode "fast")."""
    import cv2

    h, w = pred.shape
    xmin = int(np.clip(np.floor(box[:, 0].min()), 0, w - 1))
    xmax = int(np.clip(np.ceil(box[:, 0].max()), 0, w - 1))
    ymin = int(np.clip(np.floor(box[:, 1].min()), 0, h - 1))
    ymax = int(np.clip(np.ceil(box[:, 1].max()), 0, h - 1))
    mask = np.zeros((ymax - ymin + 1, xmax - xmin + 1), np.uint8)
    cv2.fillPoly(mask, [(box - [xmin, ymin]).astype(np.int32)], 1)
    return cv2.mean(pred[ymin : ymax + 1, xmin : xmax + 1], mask)[0]


def _unclip(box: np.ndarray, ratio: float) -> list:
    import pyclipper
    from shapely.geometry import Polygon

    poly = Polygon(box)
    distance = poly.area * ratio / poly.length
    offset = pyclipper.PyclipperOffset()
    offset.AddPath(box.tolist(), pyclipper.JT_ROUND, pyclipper.ET_CLOSEDPOLYGON)
    return offset.Execute(distance)


class _Detector:
    def __init__(self, model_dir: Path, device: str):
        post = _yml(model_dir / "inference.yml").get("PostProcess", {})
        self.thresh = float(post.get("thresh", 0.3))
        self.box_thresh = float(post.get("box_thresh", 0.6))
        self.unclip_ratio = float(post.get("unclip_ratio", 1.5))
        self.max_candidates = int(post.get("max_candidates", 1000))
        self.session = _session(model_dir / "inference.onnx", device)
        self.input = self.session.get_inputs()[0].name

    def lines(self, bgr: np.ndarray) -> list[np.ndarray]:
        """Text-line quads (4 x 2 float32, crop pixels) found in a BGR crop."""
        import cv2

        h, w = bgr.shape[:2]
        ratio = DET_MIN_SIDE / min(h, w) if min(h, w) < DET_MIN_SIDE else 1.0
        if max(h, w) * ratio > DET_MAX_SIDE:
            ratio = DET_MAX_SIDE / max(h, w)
        rh = max(int(round(h * ratio / 32) * 32), 32)
        rw = max(int(round(w * ratio / 32) * 32), 32)
        x = cv2.resize(bgr, (rw, rh)).astype(np.float32) / 255.0
        x = ((x - DET_MEAN) / DET_STD).transpose(2, 0, 1)[None]
        pred = self.session.run(None, {self.input: x})[0][0, 0]

        bitmap = (pred > self.thresh).astype(np.uint8) * 255
        contours = cv2.findContours(bitmap, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)[-2]
        ph, pw = pred.shape
        quads = []
        for contour in contours[: self.max_candidates]:
            box, side = _mini_box(contour)
            if side < DET_MIN_SIZE or _box_score(pred, box) < self.box_thresh:
                continue
            expanded = _unclip(box, self.unclip_ratio)
            if len(expanded) != 1:
                continue
            box, side = _mini_box(np.array(expanded[0], np.float32).reshape(-1, 1, 2))
            if side < DET_MIN_SIZE + 2:
                continue
            box[:, 0] = np.clip(np.round(box[:, 0] / pw * w), 0, w)
            box[:, 1] = np.clip(np.round(box[:, 1] / ph * h), 0, h)
            quads.append(box)
        return quads


def _line_crop(bgr: np.ndarray, quad: np.ndarray) -> np.ndarray:
    """The line straightened by a perspective warp; tall lines (vertical text) turned 90 degrees."""
    import cv2

    width = int(max(np.linalg.norm(quad[0] - quad[1]), np.linalg.norm(quad[2] - quad[3])))
    height = int(max(np.linalg.norm(quad[0] - quad[3]), np.linalg.norm(quad[1] - quad[2])))
    width, height = max(width, 1), max(height, 1)
    target = np.float32([[0, 0], [width, 0], [width, height], [0, height]])
    m = cv2.getPerspectiveTransform(quad.astype(np.float32), target)
    line = cv2.warpPerspective(bgr, m, (width, height), borderMode=cv2.BORDER_REPLICATE, flags=cv2.INTER_CUBIC)
    return _upright(line)


def _upright(line: np.ndarray) -> np.ndarray:
    h, w = line.shape[:2]
    return np.rot90(line) if h / max(w, 1) >= VERTICAL_RATIO else line


# ---------------------------------------------------------------- recognition (CTC)


class _Recognizer:
    def __init__(self, model_dir: Path, device: str):
        post = _yml(model_dir / "inference.yml")["PostProcess"]
        self.chars = ["blank"] + [str(c) for c in post["character_dict"]]
        self.session = _session(model_dir / "inference.onnx", device)
        inp = self.session.get_inputs()[0]
        self.input = inp.name
        width = inp.shape[3] if len(inp.shape) == 4 else None
        self.fixed_width = width if isinstance(width, int) and width > 0 else None
        classes = self.session.get_outputs()[0].shape[-1]
        if isinstance(classes, int):
            self._fit_classes(classes)

    def _fit_classes(self, classes: int) -> None:
        """PaddleOCR appends a space character when use_space_char is on; the output size tells whether it is."""
        if classes == len(self.chars) + 1:
            self.chars.append(" ")
        elif classes != len(self.chars):
            raise ValueError(f"PP-OCR recognizer outputs {classes} classes for a {len(self.chars)}-entry dictionary")

    def read(self, lines: list[np.ndarray]) -> list[str]:
        import cv2

        texts = [""] * len(lines)
        order = np.argsort([l.shape[1] / l.shape[0] for l in lines])
        for start in range(0, len(lines), REC_BATCH):
            idx = order[start : start + REC_BATCH]
            max_ratio = max([REC_MIN_RATIO] + [lines[i].shape[1] / lines[i].shape[0] for i in idx])
            width = self.fixed_width or int(REC_HEIGHT * max_ratio)
            batch = np.zeros((len(idx), 3, REC_HEIGHT, width), np.float32)
            for row, i in enumerate(idx):
                h, w = lines[i].shape[:2]
                rw = min(width, int(math.ceil(REC_HEIGHT * w / h)))
                img = cv2.resize(lines[i], (rw, REC_HEIGHT)).astype(np.float32).transpose(2, 0, 1)
                batch[row, :, :, :rw] = (img / 255.0 - 0.5) / 0.5
            out = self.session.run(None, {self.input: batch})[0]
            if len(self.chars) != out.shape[-1]:
                self._fit_classes(out.shape[-1])
            for row, i in enumerate(idx):
                texts[i] = self._decode(out[row].argmax(-1))
        return texts

    def _decode(self, ids: np.ndarray) -> str:
        keep = np.ones(len(ids), bool)
        keep[1:] = ids[1:] != ids[:-1]
        keep &= ids != 0
        return "".join(self.chars[i] for i in ids[keep])


# ---------------------------------------------------------------- adapter


class PPOCR:
    def __init__(self) -> None:
        self.detector = None
        self.recognizer = None

    def load(self, device: str, model_dir: Path) -> None:
        self.detector = _Detector(model_dir.parent / "ppocr_det", device)
        self.recognizer = _Recognizer(model_dir, device)

    def read(self, crops: list[np.ndarray], vertical: list[bool], preset: Preset) -> list[str]:
        """All lines of all crops are recognised together, then joined back per crop in reading order."""
        lines: list[np.ndarray] = []
        owners: list[tuple[int, float]] = []  # (crop index, sort key)
        for n, (crop, is_vertical) in enumerate(zip(crops, vertical)):
            bgr = np.ascontiguousarray(crop[:, :, ::-1])
            quads = self.detector.lines(bgr)
            if not quads:
                lines.append(_upright(bgr))
                owners.append((n, 0.0))
                continue
            for q in quads:
                cx, cy = q[:, 0].mean(), q[:, 1].mean()
                lines.append(_line_crop(bgr, q))
                owners.append((n, -cx if is_vertical else cy * 10000 + cx))
        texts = self.recognizer.read(lines) if lines else []

        per_crop: list[list[tuple[float, str]]] = [[] for _ in crops]
        for (n, key), text in zip(owners, texts):
            per_crop[n].append((key, text))
        return ["\n".join(t for _, t in sorted(items, key=lambda kt: kt[0]) if t) for items in per_crop]

    def unload(self) -> None:
        self.detector = None
        self.recognizer = None
