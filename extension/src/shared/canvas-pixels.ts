// Canvas pages: pixel work shared by the content script (reading a canvas) and the background (screen captures).
// Everything happens on OffscreenCanvas copies in memory, which are dropped right after; nothing is written anywhere.
import { dhash256, grayGrid, maskedBits, pageBox, type Box, type Masks } from "./canvas-math";

/** The small copy pages are found and fingerprinted on (longest side, pixels). */
const SMALL = 512;
/** Pages are uploaded at most this big (longest side, pixels); the backend scales down further anyway. */
const UPLOAD_MAX = 4096;

export interface PageInfo {
  box: Box; // where the page is inside the source area, as fractions
  hash: string; // its 256-bit fingerprint (64 hex digits)
  blank: boolean; // nothing readable: fully transparent (e.g. a WebGL canvas read back empty)
  ignore?: string; // fingerprint bits under masks (our own notes or chip in a capture), left out of comparisons
}

/**
 * A small RGBA copy of an area of a picture, halving step by step so a big canvas doesn't alias. Throws a
 * SecurityError when the source is a canvas the page doesn't let us read (a "tainted" canvas).
 */
export function smallCopy(source: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, max = SMALL): { data: Uint8ClampedArray; w: number; h: number } {
  let cur: CanvasImageSource = source;
  let cx = sx, cy = sy, cw = sw, ch = sh;
  while (Math.max(cw, ch) > max * 2) {
    const nw = Math.max(1, Math.round(cw / 2)), nh = Math.max(1, Math.round(ch / 2));
    const step = new OffscreenCanvas(nw, nh);
    const g = step.getContext("2d")!;
    g.imageSmoothingQuality = "high";
    g.drawImage(cur, cx, cy, cw, ch, 0, 0, nw, nh);
    cur = step;
    cx = 0;
    cy = 0;
    cw = nw;
    ch = nh;
  }
  const scale = Math.min(1, max / Math.max(cw, ch));
  const w = Math.max(1, Math.round(cw * scale)), h = Math.max(1, Math.round(ch * scale));
  const out = new OffscreenCanvas(w, h);
  const g = out.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(cur, cx, cy, cw, ch, 0, 0, w, h);
  return { data: g.getImageData(0, 0, w, h).data, w, h };
}

/**
 * Where the page is in an area, and its fingerprint. Throws like smallCopy on a canvas we may not read. masks: parts
 * of the area that aren't the page's (our own notes and chip in a screen capture, as fractions of the area): they
 * don't move the box, and the fingerprint bits they touch are marked to leave out.
 */
export function analyzePage(source: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, masks: Masks = []): PageInfo {
  return analyzeSmall(smallCopy(source, sx, sy, sw, sh), masks);
}

/** analyzePage on a small copy already made (one copy can serve it and fingerprintIn: see fingerprintSmall). */
export function analyzeSmall({ data, w, h }: { data: Uint8ClampedArray; w: number; h: number }, masks: Masks = []): PageInfo {
  let opaque = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 0) {
      opaque = true;
      break;
    }
  }
  const box = pageBox(data, w, h, masks);
  const ignore = maskedBits(box, masks);
  return { box, hash: dhash256(grayGrid(data, w, h, box)), blank: !opaque, ...(ignore ? { ignore } : {}) };
}

/**
 * The fingerprint of an area within a box already known (the page a canvas showed at its last look), instead of
 * finding the page's box afresh: in a screen capture, the reader's own toolbar or menu over the canvas's edges would
 * otherwise move the box and change the whole fingerprint. masks as in analyzePage.
 */
export function fingerprintIn(
  source: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, box: Box, masks: Masks = [],
): { hash: string; ignore?: string } {
  return fingerprintSmall(smallCopy(source, sx, sy, sw, sh), box, masks);
}

/** fingerprintIn on a small copy already made. */
export function fingerprintSmall(
  { data, w, h }: { data: Uint8ClampedArray; w: number; h: number }, box: Box, masks: Masks = [],
): { hash: string; ignore?: string } {
  const ignore = maskedBits(box, masks);
  return { hash: dhash256(grayGrid(data, w, h, box)), ...(ignore ? { ignore } : {}) };
}

/**
 * The page's part of an area, as a PNG in memory, at the canvas's own proportions (natural: its drawing size, so a
 * screen capture of a stretched canvas comes out like a read one), at most UPLOAD_MAX on its longest side.
 */
export async function pagePng(
  source: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, box: Box, natural: { w: number; h: number },
): Promise<{ blob: Blob; w: number; h: number }> {
  const { out, w, h } = drawPage(source, sx, sy, sw, sh, box, natural);
  return { blob: await out.convertToBlob({ type: "image/png" }), w, h };
}

/**
 * The same PNG as base64, for the content script. On some pages Firefox won't let a content script wait on
 * convertToBlob's promise ("Permission denied to access property "constructor""); then a canvas element's
 * toDataURL makes the PNG instead, which needs no promise. The element is never added to the page.
 */
export async function pageBase64(
  source: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, box: Box, natural: { w: number; h: number },
): Promise<string> {
  const { out, w, h } = drawPage(source, sx, sy, sw, sh, box, natural);
  try {
    return await toBase64(await out.convertToBlob({ type: "image/png" }));
  } catch (e) {
    if (typeof document === "undefined") throw e;
    const el = document.createElement("canvas");
    el.width = w;
    el.height = h;
    el.getContext("2d")!.drawImage(out, 0, 0);
    return el.toDataURL("image/png").split(",", 2)[1];
  }
}

function drawPage(
  source: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, box: Box, natural: { w: number; h: number },
): { out: OffscreenCanvas; w: number; h: number } {
  const [x1, y1, x2, y2] = box;
  const px = sx + sw * x1, py = sy + sh * y1, pw = sw * (x2 - x1), ph = sh * (y2 - y1);
  const nw = natural.w * (x2 - x1), nh = natural.h * (y2 - y1);
  // no more detail than the source has (a capture can hold fewer pixels than the canvas), in the canvas's proportions
  const base = Math.min(pw, nw);
  const scale = Math.min(1, UPLOAD_MAX / Math.max(base, (base * nh) / nw));
  const w = Math.max(1, Math.round(base * scale)), h = Math.max(1, Math.round(((base * nh) / nw) * scale));
  const out = new OffscreenCanvas(w, h);
  const g = out.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(source, px, py, pw, ph, 0, 0, w, h);
  return { out, w, h };
}

export async function toBase64(blob: Blob): Promise<string> {
  const data = new Uint8Array(await blob.arrayBuffer());
  let raw = "";
  for (let i = 0; i < data.length; i += 0x8000) raw += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(raw);
}
