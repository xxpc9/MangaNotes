// Mapping stored boxes to the screen. Pure functions with no imports, so the
// unit tests run them directly under Node.

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Border and padding widths in CSS px: [top, right, bottom, left]. */
export type Edges = [number, number, number, number];

export const EMPTY: Rect = { x: 0, y: 0, w: 0, h: 0 };

/**
 * The content box on screen: the element's border box minus border and padding. sx/sy are the element's on-screen
 * scale (bounding width / layout width), so CSS transforms that scale the image scale its edges too.
 */
export function contentBox(border: Rect, borders: Edges, padding: Edges, sx = 1, sy = 1): Rect {
  const top = (borders[0] + padding[0]) * sy;
  const right = (borders[1] + padding[1]) * sx;
  const bottom = (borders[2] + padding[2]) * sy;
  const left = (borders[3] + padding[3]) * sx;
  return { x: border.x + left, y: border.y + top, w: Math.max(0, border.w - left - right), h: Math.max(0, border.h - top - bottom) };
}

type Offset = { pct: number } | { px: number };

const KEYWORDS: Record<string, number> = { left: 0, top: 0, center: 0.5, right: 1, bottom: 1 };

function parseOffset(token: string | undefined): Offset {
  if (!token) return { pct: 0.5 };
  if (token in KEYWORDS) return { pct: KEYWORDS[token] };
  const n = parseFloat(token);
  if (Number.isNaN(n)) return { pct: 0.5 };
  return token.endsWith("%") ? { pct: n / 100 } : { px: n };
}

/** object-position as computed ("50% 50%", "10px 0px", "left top"), into horizontal and vertical offsets. */
export function parseObjectPosition(value: string): [Offset, Offset] {
  const tokens = value.trim().split(/\s+/).filter(Boolean);
  // A single vertical keyword ("top") means "center top".
  if (tokens.length === 1 && (tokens[0] === "top" || tokens[0] === "bottom")) return [{ pct: 0.5 }, parseOffset(tokens[0])];
  if (tokens.length === 2 && (tokens[0] === "top" || tokens[0] === "bottom")) tokens.reverse(); // "top left"
  return [parseOffset(tokens[0]), parseOffset(tokens[1] ?? "center")];
}

/**
 * Where the picture is actually drawn inside the content box, after object-fit and object-position.
 * naturalW/H are the image's intrinsic size; sx/sy scale px offsets like the content box.
 */
export function drawnRect(content: Rect, naturalW: number, naturalH: number, fit: string, position: string, sx = 1, sy = 1): Rect {
  if (!naturalW || !naturalH || !content.w || !content.h) return content;
  let w: number;
  let h: number;
  const contain = Math.min(content.w / naturalW, content.h / naturalH);
  switch (fit) {
    case "contain":
      w = naturalW * contain;
      h = naturalH * contain;
      break;
    case "cover": {
      const s = Math.max(content.w / naturalW, content.h / naturalH);
      w = naturalW * s;
      h = naturalH * s;
      break;
    }
    case "none":
      w = naturalW * sx;
      h = naturalH * sy;
      break;
    case "scale-down": // "none" or "contain", whichever is smaller
      if (naturalW * sx <= naturalW * contain) {
        w = naturalW * sx;
        h = naturalH * sy;
      } else {
        w = naturalW * contain;
        h = naturalH * contain;
      }
      break;
    default: // fill
      return content;
  }
  const [ox, oy] = parseObjectPosition(position);
  const x = content.x + ("pct" in ox ? (content.w - w) * ox.pct : ox.px * sx);
  const y = content.y + ("pct" in oy ? (content.h - h) * oy.pct : oy.px * sy);
  return { x, y, w, h };
}

export function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : EMPTY;
}

/** A stored box (fractions of the natural image: x1, y1, x2, y2) on screen. */
export function boxToScreen(drawn: Rect, box: [number, number, number, number]): Rect {
  return {
    x: drawn.x + box[0] * drawn.w,
    y: drawn.y + box[1] * drawn.h,
    w: (box[2] - box[0]) * drawn.w,
    h: (box[3] - box[1]) * drawn.h,
  };
}

export function contains(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}
