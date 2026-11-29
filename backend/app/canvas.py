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


def nearest(item_id: str, width: int, height: int, saved: Iterable[dict[str, Any]]) -> int | None:
    """The saved canvas page closest to this one: close fingerprint and same shape; its image id, or None."""
    parsed = parse_canvas_id(item_id)
    if parsed is None:
        return None
    _, wanted = parsed
    best: tuple[int, int] | None = None
    for row in saved:
        other = parse_canvas_id(row["url"])
        if other is None or not same_shape(width, height, row["width"], row["height"]):
            continue
        bits = (wanted ^ other[1]).bit_count()
        if bits <= SAME_PAGE_BITS and (best is None or bits < best[0]):
            best = (bits, row["image_id"])
    return best[1] if best else None
