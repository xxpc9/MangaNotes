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
 * Areas of a picture to leave out, as boxes in fractions of it: in a screen capture, where Manga Notes' own notes,
 * badges and hover chip are on top of the page. Their pixels aren't the reader's.
 */
export type Masks = Box[];

/** Per pixel of a w × h picture: 1 where a mask covers it. */
function maskGrid(w: number, h: number, masks: Masks): Uint8Array | null {
  if (!masks.length) return null;
  const grid = new Uint8Array(w * h);
  for (const [x1, y1, x2, y2] of masks) {
    const px1 = Math.max(0, Math.floor(x1 * w)), px2 = Math.min(w, Math.ceil(x2 * w));
    const py1 = Math.max(0, Math.floor(y1 * h)), py2 = Math.min(h, Math.ceil(y2 * h));
    for (let y = py1; y < py2; y++) grid.fill(1, y * w + px1, y * w + Math.max(px1, px2));
  }
  return grid;
}

/**
 * Where the page is inside the canvas: readers often draw it centred on a transparent or plain background. The
 * background is what at least three corners agree on; the box is the area that differs from it. No background, or
 * a box too small to be a page: the whole canvas. Masked pixels (masks) count for nothing either way.
 */
export function pageBox(rgba: ArrayLike<number>, w: number, h: number, masks: Masks = []): Box {
  if (w < 4 || h < 4) return FULL_BOX;
  const at = (x: number, y: number) => (y * w + x) * 4;
  const masked = maskGrid(w, h, masks);
  const corners = [at(0, 0), at(w - 1, 0), at(0, h - 1), at(w - 1, h - 1)].filter((i) => !masked?.[i / 4]);
  if (corners.length < 3) return FULL_BOX;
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
      if (!masked?.[y * w + x] && !isBackground(at(x, y))) {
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

/**
 * The fingerprint bits masks touch (dhash256's order, as 64 hex digits; "" when none): a bit compares two neighbouring
 * cells of the grid over the box, and is left out of comparisons when either cell overlaps a mask.
 */
export function maskedBits(box: Box, masks: Masks, cols = 17, rows = 16): string {
  if (!masks.length) return "";
  const [bx1, by1, bx2, by2] = box;
  const covered = (c: number, r: number) => {
    const x1 = bx1 + ((bx2 - bx1) * c) / cols, x2 = bx1 + ((bx2 - bx1) * (c + 1)) / cols;
    const y1 = by1 + ((by2 - by1) * r) / rows, y2 = by1 + ((by2 - by1) * (r + 1)) / rows;
    return masks.some(([mx1, my1, mx2, my2]) => mx1 < x2 && mx2 > x1 && my1 < y2 && my2 > y1);
  };
  let hex = "";
  let nibble = 0;
  let bits = 0;
  let any = false;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const bit = covered(c, r) || covered(c + 1, r) ? 1 : 0;
      any ||= bit === 1;
      nibble = (nibble << 1) | bit;
      if (++bits === 4) {
        hex += nibble.toString(16);
        nibble = 0;
        bits = 0;
      }
    }
  }
  return any ? hex : "";
}

/** How many bits are set in a hex string. */
export function bitCount(hex: string): number {
  return hashDistance(hex, "0".repeat(hex.length));
}

/** Either set of left-out bits ("" for none). */
function orBits(a?: string, b?: string): string {
  if (!a) return b ?? "";
  if (!b) return a;
  let out = "";
  for (let i = 0; i < a.length; i++) out += (parseInt(a[i], 16) | parseInt(b[i], 16)).toString(16);
  return out;
}

/**
 * A fingerprint this close to all zeros is a flat picture: one plain colour, or nearly (a blank canvas a reader keeps
 * for later, a loading screen). No page: it isn't translated, looked up or matched. A real page has far more
 * light-to-dark steps than this.
 */
export const FLAT_BITS = 8; // of 256

export function isFlat(hash: string): boolean {
  return hashDistance(hash, "0".repeat(hash.length)) <= FLAT_BITS;
}

/** How many bits two fingerprints of the same length differ in; ignore: bits left out (masked, as maskedBits). */
export function hashDistance(a: string, b: string, ignore = ""): number {
  if (a.length !== b.length) return Number.POSITIVE_INFINITY;
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    let x = (parseInt(a[i], 16) ^ parseInt(b[i], 16)) & ~(ignore ? parseInt(ignore[i], 16) : 0) & 15;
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

/** Fewer bits than this left to compare (most of the page masked): the fingerprints can't tell, the shape decides. */
const MIN_COMPARED_BITS = 64;

/**
 * Same page: fingerprints close enough and the same shape. Bits either one left out (ignore: masked, our own notes or
 * chip in a capture) aren't compared; the allowance shrinks with them (SAME_PAGE_BITS of 256).
 */
export function samePage(
  a: { hash: string; w: number; h: number; ignore?: string }, b: { hash: string; w: number; h: number; ignore?: string },
): boolean {
  if (!sameShape(a.w, a.h, b.w, b.h)) return false;
  const ignore = orBits(a.ignore, b.ignore);
  const compared = 256 - (ignore ? bitCount(ignore) : 0);
  if (compared < MIN_COMPARED_BITS) return true;
  return hashDistance(a.hash, b.hash, ignore) <= Math.round((SAME_PAGE_BITS * compared) / 256);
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
