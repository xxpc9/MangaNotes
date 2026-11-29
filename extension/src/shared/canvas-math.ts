// Canvas pages: the page inside a canvas, its fingerprint and its id. Pure functions (no DOM), so they can be tested
// without a browser. They work on a small RGBA copy of the canvas (at most ~512 px), made in memory and dropped.

/** A box as fractions of the picture: x1 < x2, y1 < y2, all 0–1. */
export type Box = [number, number, number, number];

export const FULL_BOX: Box = [0, 0, 1, 1];

/** Two canvas fingerprints show the same page when at most this many of their 256 bits differ. */
export const SAME_PAGE_BITS = 20;
/** …and when their page boxes have the same shape, within this fraction. */
export const SHAPE_TOLERANCE = 0.02;

const CLEAR = 16; // alpha below this counts as transparent
const SAME_COLOUR = 40; // summed RGB difference within which two pixels count as the same colour

/**
 * Where the page is inside the canvas: readers often draw it centred on a transparent or plain background. The
 * background is what at least three corners agree on; the box is the area that differs from it. No background, or
 * a box too small to be a page: the whole canvas.
 */
export function pageBox(rgba: ArrayLike<number>, w: number, h: number): Box {
  if (w < 4 || h < 4) return FULL_BOX;
  const at = (x: number, y: number) => (y * w + x) * 4;
  const corners = [at(0, 0), at(w - 1, 0), at(0, h - 1), at(w - 1, h - 1)];
  const clear = (i: number) => rgba[i + 3] < CLEAR;
  const close = (i: number, j: number) =>
    !clear(i) && !clear(j) && Math.abs(rgba[i] - rgba[j]) + Math.abs(rgba[i + 1] - rgba[j + 1]) + Math.abs(rgba[i + 2] - rgba[j + 2]) <= SAME_COLOUR;

  let isBackground: ((i: number) => boolean) | null = null;
  if (corners.filter(clear).length >= 3) {
    isBackground = clear;
  } else {
    const ref = corners.find((c) => corners.filter((d) => close(c, d)).length >= 3);
    if (ref !== undefined) isBackground = (i) => close(i, ref);
  }
  if (!isBackground) return FULL_BOX;

  // a row or column is part of the page when enough of its pixels differ from the background (noise doesn't count)
  const rowNeed = Math.max(2, Math.round(w * 0.004));
  const colNeed = Math.max(2, Math.round(h * 0.004));
  const rows = new Array<number>(h).fill(0);
  const cols = new Array<number>(w).fill(0);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!isBackground(at(x, y))) {
        rows[y]++;
        cols[x]++;
      }
    }
  }
  const top = rows.findIndex((n) => n >= rowNeed);
  const left = cols.findIndex((n) => n >= colNeed);
  if (top < 0 || left < 0) return FULL_BOX; // all background
  let bottom = h - 1;
  while (rows[bottom] < rowNeed) bottom--;
  let right = w - 1;
  while (cols[right] < colNeed) right--;
  // one pixel of room, since the small copy blurs the edges
  const x1 = Math.max(0, left - 1), y1 = Math.max(0, top - 1);
  const x2 = Math.min(w, right + 2), y2 = Math.min(h, bottom + 2);
  if (x2 - x1 < w * 0.08 || y2 - y1 < h * 0.08) return FULL_BOX; // too small to be a page
  return [x1 / w, y1 / h, x2 / w, y2 / h];
}

/** Brightness of the box's area, averaged into a cols × rows grid (row by row). */
export function grayGrid(rgba: ArrayLike<number>, w: number, h: number, box: Box, cols = 17, rows = 16): number[] {
  const [bx1, by1, bx2, by2] = box;
  const out: number[] = [];
  for (let r = 0; r < rows; r++) {
    const y1 = Math.floor(h * (by1 + ((by2 - by1) * r) / rows));
    const y2 = Math.max(y1 + 1, Math.floor(h * (by1 + ((by2 - by1) * (r + 1)) / rows)));
    for (let c = 0; c < cols; c++) {
      const x1 = Math.floor(w * (bx1 + ((bx2 - bx1) * c) / cols));
      const x2 = Math.max(x1 + 1, Math.floor(w * (bx1 + ((bx2 - bx1) * (c + 1)) / cols)));
      let sum = 0;
      let n = 0;
      for (let y = y1; y < Math.min(h, y2); y++) {
        for (let x = x1; x < Math.min(w, x2); x++) {
          const i = (y * w + x) * 4;
          // transparent pixels count as white, like the paper they stand for
          const a = rgba[i + 3] / 255;
          sum += (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) * a + 255 * (1 - a);
          n++;
        }
      }
      out.push(n ? sum / n : 255);
    }
  }
  return out;
}

/** 256-bit difference hash of a 17 × 16 grid: is each cell brighter than its right-hand neighbour? 64 hex digits. */
export function dhash256(grid: ArrayLike<number>): string {
  let hex = "";
  let nibble = 0;
  let bits = 0;
  for (let r = 0; r < 16; r++) {
    for (let c = 0; c < 16; c++) {
      nibble = (nibble << 1) | (grid[r * 17 + c] > grid[r * 17 + c + 1] ? 1 : 0);
      if (++bits === 4) {
        hex += nibble.toString(16);
        nibble = 0;
        bits = 0;
      }
    }
  }
  return hex;
}

/** How many bits two fingerprints of the same length differ in. */
export function hashDistance(a: string, b: string): number {
  if (a.length !== b.length) return Number.POSITIVE_INFINITY;
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) {
      n += x & 1;
      x >>= 1;
    }
  }
  return n;
}

/** Same width-to-height ratio, within the tolerance. */
export function sameShape(w1: number, h1: number, w2: number, h2: number, tolerance = SHAPE_TOLERANCE): boolean {
  if (!(w1 > 0 && h1 > 0 && w2 > 0 && h2 > 0)) return false;
  const a = w1 / h1;
  const b = w2 / h2;
  return Math.abs(a - b) / b <= tolerance;
}

/** Same page: fingerprints close enough and the same shape. */
export function samePage(a: { hash: string; w: number; h: number }, b: { hash: string; w: number; h: number }): boolean {
  return hashDistance(a.hash, b.hash) <= SAME_PAGE_BITS && sameShape(a.w, a.h, b.w, b.h);
}

const ID = /^canvas:([^/\s]+)\/([0-9a-f]{64})$/;

/** A canvas page's address: its site and fingerprint (canvases have no address of their own). */
export function canvasId(host: string, hash: string): string {
  return `canvas:${host || "local"}/${hash}`;
}

export function parseCanvasId(id: string): { host: string; hash: string } | null {
  const m = ID.exec(id);
  return m ? { host: m[1], hash: m[2] } : null;
}

export function isCanvasId(id: string): boolean {
  return id.startsWith("canvas:");
}
