// Where a snip was taken, kept as something the page can find again after it re-lays itself out (zoom, window
// resize, text re-wrapping, an inner panel scrolling). In memory only, with the snip's card; it only places the
// card's outline and a pinned card. Image snips anchor to their image (imageAnchor); screenshot snips:
//   text:    the stretch of page text between the selection's corners (a DOM Range; the browser reports where that
//            text is now)
//   element: not over text (canvas, video, background image): the selection as fractions of the element under it
//   page:    neither: the selection's page position (follows scrolling only)
import type { Rect } from "./mapping";
import { coverage, fromFractions, toFractions } from "./snipmath";

export type SnipAnchor =
  | { kind: "text"; range: Range; fallback: Rect }
  | { kind: "element"; el: Element; frac: [number, number, number, number]; fallback: Rect }
  | { kind: "page"; rect: Rect }; // page coordinates

const INSET = 3; // px inside the selection's corners, so the corner points land on what was selected
const TEXT_COVER = 0.25; // the text found must cover this much of the selection to count as what was snipped
const ELEMENT_COVER = 0.9; // the element must contain this much of the selection

function toRect(r: DOMRect): Rect {
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

/** The text position under a point in the page's own content (never our layer), or null. */
function caretAt(x: number, y: number, layerHost: Element): { node: Node; offset: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  let hit: { node: Node; offset: number } | null = null;
  if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    if (p) hit = { node: p.offsetNode, offset: p.offset };
  } else if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y);
    if (r) hit = { node: r.startContainer, offset: r.startOffset };
  }
  if (!hit || hit.node.nodeType !== Node.TEXT_NODE || hit.node.getRootNode() !== document || layerHost.contains(hit.node)) return null;
  return hit;
}

function textAnchor(s: Rect, layerHost: Element): SnipAnchor | null {
  const a = caretAt(s.x + INSET, s.y + INSET, layerHost);
  const b = caretAt(s.x + s.w - INSET, s.y + s.h - INSET, layerHost);
  if (!a || !b) return null;
  const range = document.createRange();
  try {
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    if (range.collapsed) {
      range.setStart(b.node, b.offset); // b came first in the page's order
      range.setEnd(a.node, a.offset);
    }
  } catch {
    return null;
  }
  if (range.collapsed || !range.toString().trim()) return null;
  const found = toRect(range.getBoundingClientRect());
  return coverage(s, found) >= TEXT_COVER ? { kind: "text", range, fallback: pageRect(s) } : null;
}

function elementAnchor(s: Rect, layerHost: Element): SnipAnchor | null {
  for (let el = document.elementFromPoint(s.x + s.w / 2, s.y + s.h / 2); el; el = el.parentElement) {
    if (el === document.body || el === document.documentElement || el === layerHost) return null;
    const box = toRect(el.getBoundingClientRect());
    if (box.w && box.h && coverage(s, box) >= ELEMENT_COVER) return { kind: "element", el, frac: toFractions(s, box), fallback: pageRect(s) };
  }
  return null;
}

function pageRect(s: Rect): Rect {
  return { x: s.x + scrollX, y: s.y + scrollY, w: s.w, h: s.h };
}

/** The best anchor for a selection (viewport pixels), taken right after it was made. */
export function anchorFor(s: Rect, layerHost: Element): SnipAnchor {
  return textAnchor(s, layerHost) ?? elementAnchor(s, layerHost) ?? pageAnchor(s);
}

/** An image snip: the snipped area as a share of the image's box, so it follows the image through zoom and resizing. */
export function imageAnchor(img: HTMLImageElement, s: Rect): SnipAnchor {
  const box = toRect(img.getBoundingClientRect());
  return box.w && box.h ? { kind: "element", el: img, frac: toFractions(s, box), fallback: pageRect(s) } : pageAnchor(s);
}

/** A selection kept by page position only (the last resort for screenshot snips). */
export function pageAnchor(s: Rect): SnipAnchor {
  return { kind: "page", rect: pageRect(s) };
}

/** Where the anchored region is now, in viewport pixels. */
export function anchorRect(a: SnipAnchor): Rect {
  const fromPage = (r: Rect): Rect => ({ x: r.x - scrollX, y: r.y - scrollY, w: r.w, h: r.h });
  switch (a.kind) {
    case "text": {
      const r = a.range.getBoundingClientRect();
      // the text was removed or hidden: where it was
      return r.width || r.height ? toRect(r) : fromPage(a.fallback);
    }
    case "element": {
      // removed from the page or hidden (no size): where it was
      const box = a.el.isConnected ? toRect(a.el.getBoundingClientRect()) : null;
      return box && box.w && box.h ? fromFractions(a.frac, box) : fromPage(a.fallback);
    }
    case "page":
      return fromPage(a.rect);
  }
}
