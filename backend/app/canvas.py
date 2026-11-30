"""Canvas pages: readers that draw manga pages on a <canvas> instead of an <img>.

A canvas has no address, so the extension gives each page one: canvas:<site>/<fingerprint>, where the fingerprint
is a 256-bit difference hash (64 hex digits) of the page inside the canvas. It is stored like any image address
(image_urls), so per-site storage, Forget and Clear notes work unchanged. Lookups also accept a close fingerprint:
the same page redrawn at another size or captured from the screen differs in a few bits. The thresholds match the
extension's (src/shared/canvas-math.ts).
"""

from __future__ import annotations

import re
from typing import Any, Iterable

SAME_PAGE_BITS = 20  # of 256
SHAPE_TOLERANCE = 0.02  # width-to-height ratio
FLAT_BITS = 8  # a fingerprint this close to all zeros is a flat picture (one plain colour): no page, never matched
MIN_COMPARED_BITS = 64  # fewer bits left to compare (most masked): no close match (the extension's samePage likewise)

_ID = re.compile(r"^canvas:([^/\s]+)/([0-9a-f]{64})$")


def parse_canvas_id(value: str) -> tuple[str, int] | None:
    """(site, fingerprint as a number), or None if it isn't a canvas page id."""
    m = _ID.match(value)
    return (m.group(1), int(m.group(2), 16)) if m else None


def same_shape(w1: int, h1: int, w2: int, h2: int, tolerance: float = SHAPE_TOLERANCE) -> bool:
    if min(w1, h1, w2, h2) <= 0:
        return False
    a, b = w1 / h1, w2 / h2
    return abs(a - b) / b <= tolerance


def is_flat(fingerprint: int) -> bool:
    return fingerprint.bit_count() <= FLAT_BITS


def nearest(item_id: str, width: int, height: int, saved: Iterable[dict[str, Any]], ignore: str | None = None) -> int | None:
    """The saved canvas page closest to this one: close fingerprint and same shape; its image id, or None. A flat
    picture (a blank canvas) matches nothing, and a blank page saved earlier is never offered. ignore (64 hex digits):
    bits a screen capture had under the extension's own notes or chip, left out; the allowance shrinks with them."""
    parsed = parse_canvas_id(item_id)
    if parsed is None or is_flat(parsed[1]):
        return None
    _, wanted = parsed
    keep = ~int(ignore, 16) & ((1 << 256) - 1) if ignore else (1 << 256) - 1
    compared = keep.bit_count()
    if compared < MIN_COMPARED_BITS:
        return None  # most of the page was covered: too little left to tell pages apart
    allowed = round(SAME_PAGE_BITS * compared / 256)
    best: tuple[int, int] | None = None
    for row in saved:
        other = parse_canvas_id(row["url"])
        if other is None or is_flat(other[1]) or not same_shape(width, height, row["width"], row["height"]):
            continue
        bits = ((wanted ^ other[1]) & keep).bit_count()
        if bits <= allowed and (best is None or bits < best[0]):
            best = (bits, row["image_id"])
    return best[1] if best else None
