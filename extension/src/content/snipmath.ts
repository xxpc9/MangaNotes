// Snipping tool decisions. Pure and without runtime imports,
// so the tests run it directly.
import type { Rect } from "./mapping";

export const IMAGE_COVERAGE = 0.9; // an image must cover this much of the selection for an image snip

function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : { x: 0, y: 0, w: 0, h: 0 };
}

function area(r: Rect): number {
  return r.w * r.h;
}

/** The image (by index) whose visible picture covers most of the selection, if it covers at least 90%; else -1. */
export function pickImage(selection: Rect, candidates: { visible: Rect }[]): number {
  let best = -1;
  let bestCover = 0;
  candidates.forEach((c, i) => {
    const cover = area(selection) ? area(intersect(selection, c.visible)) / area(selection) : 0;
    if (cover > bestCover) {
      best = i;
      bestCover = cover;
    }
  });
  return bestCover >= IMAGE_COVERAGE ? best : -1;
}

/** The selection, clamped to the visible picture, as fractions of the whole picture (x1, y1, x2, y2). */
export function cropOf(selection: Rect, drawn: Rect, visible: Rect): [number, number, number, number] {
  const s = intersect(selection, visible);
  const f = (v: number) => Math.min(1, Math.max(0, v));
  return [f((s.x - drawn.x) / drawn.w), f((s.y - drawn.y) / drawn.h), f((s.x + s.w - drawn.x) / drawn.w), f((s.y + s.h - drawn.y) / drawn.h)];
}

/**
 * Where a dragged card may go: its header stays inside the viewport, so it can always be dragged back or closed.
 * x, y: the card's top-left corner, viewport pixels.
 */
export function keepHeaderOnScreen(
  x: number, y: number, card: { w: number; header: number }, viewport: { w: number; h: number }, margin = 4,
): { x: number; y: number } {
  return {
    x: Math.max(margin, Math.min(x, viewport.w - card.w - margin)),
    y: Math.max(margin, Math.min(y, viewport.h - card.header - margin)),
  };
}

/**
 * A card's place in viewport pixels. A pinned card is stored as an offset from where its snip's anchor is now
 * (`origin`, viewport pixels), so it follows the snipped text or region; a normal one is stored in viewport
 * coordinates and stays put on screen.
 */
export function cardOnScreen(at: { x: number; y: number }, pinned: boolean, origin: { x: number; y: number }): { x: number; y: number } {
  return pinned ? { x: origin.x + at.x, y: origin.y + at.y } : { x: at.x, y: at.y };
}

/** A rectangle as fractions of a box (x1, y1, x2, y2), so it can be found again after the box moves or resizes. */
export function toFractions(r: Rect, box: Rect): [number, number, number, number] {
  return [(r.x - box.x) / box.w, (r.y - box.y) / box.h, (r.x + r.w - box.x) / box.w, (r.y + r.h - box.y) / box.h];
}

/** The rectangle those fractions describe in the box as it is now. */
export function fromFractions(f: [number, number, number, number], box: Rect): Rect {
  return { x: box.x + f[0] * box.w, y: box.y + f[1] * box.h, w: (f[2] - f[0]) * box.w, h: (f[3] - f[1]) * box.h };
}

/** How much of `r` lies inside `other` (0 to 1). */
export function coverage(r: Rect, other: Rect): number {
  return area(r) ? area(intersect(r, other)) / area(r) : 0;
}

/** The selection clamped to the visible picture, in viewport pixels (where the result card goes). */
export function clampedSelection(selection: Rect, visible: Rect): Rect {
  return intersect(selection, visible);
}
