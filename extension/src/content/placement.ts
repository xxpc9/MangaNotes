// Where a note opens beside its text box (pure, so it can be tested without a browser). The preferred side comes
// from the Note position setting; a side without room falls through to the next, and the note always stays inside
// the window. The layer calls this again whenever the page scrolls or moves.
import type { NotePosition } from "../shared/settings";
import type { Rect } from "./mapping";

export type Side = Exclude<NotePosition, "auto">;

/** Each preferred side, then where to try next. */
const ORDER: Record<Side, Side[]> = {
  right: ["right", "left", "below", "above"],
  left: ["left", "right", "below", "above"],
  below: ["below", "above", "right", "left"],
  above: ["above", "below", "right", "left"],
};

/** A picture wider than this (width over height) is taken for a two-page spread; manga pages are taller than wide. */
export const SPREAD_RATIO = 1.15;

/**
 * The sides to try, in order. Auto: toward the nearer edge of the page as shown (a text box in the page's left half
 * opens its note on the left, in the right half on the right), so the note covers the page's edge or what's beside
 * it rather than its middle. A two-page spread (readers often show two pages side by side) is two pages: each half
 * on its own, so a text box near the spine opens toward the spine instead of across its own page.
 */
export function sideOrder(position: NotePosition, box: Rect, image: Rect): Side[] {
  if (position !== "auto") return ORDER[position] ?? ORDER.right;
  let page = image;
  if (image.w > image.h * SPREAD_RATIO) {
    const half = image.w / 2;
    page = { x: box.x + box.w / 2 < image.x + half ? image.x : image.x + half, y: image.y, w: half, h: image.h };
  }
  return ORDER[box.x + box.w / 2 < page.x + page.w / 2 ? "left" : "right"];
}

/**
 * The note's top-left corner: the first side in `order` where the note fits inside the viewport (if none does, the
 * last), then moved inside the viewport with `margin` to spare.
 */
export function placeNote(
  box: Rect, note: { w: number; h: number }, viewport: { w: number; h: number }, order: Side[], gap = 8, margin = 4,
): { x: number; y: number } {
  const spot = (side: Side) => {
    switch (side) {
      case "right": return { x: box.x + box.w + gap, y: box.y, fits: box.x + box.w + gap + note.w <= viewport.w };
      case "left": return { x: box.x - gap - note.w, y: box.y, fits: box.x - gap - note.w >= 0 };
      case "below": return { x: box.x, y: box.y + box.h + gap, fits: box.y + box.h + gap + note.h <= viewport.h };
      case "above": return { x: box.x, y: box.y - gap - note.h, fits: box.y - gap - note.h >= 0 };
    }
  };
  const chosen = order.map(spot).find((s) => s.fits) ?? spot(order[order.length - 1]);
  return {
    x: Math.max(margin, Math.min(chosen.x, viewport.w - note.w - margin)),
    y: Math.max(margin, Math.min(chosen.y, viewport.h - note.h - margin)),
  };
}
