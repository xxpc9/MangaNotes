// Canvas pages: finding the page inside a canvas, fingerprints, ids, and the right-click menu's canvas twins.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bitCount, canvasId, dhash256, FULL_BOX, grayGrid, hashDistance, isCanvasId, isFlat, maskedBits, pageBox, parseCanvasId,
  samePage, sameShape, type Box,
} from "../src/shared/canvas-math.ts";
import { canvasTwins, IMAGE_ONLY, menuItems } from "../src/shared/menu-items.ts";

/** A w × h RGBA picture: `paint` gives each pixel's colour, or null for the background colour. */
function picture(w: number, h: number, bg: [number, number, number, number], paint: (x: number, y: number) => [number, number, number] | null): Uint8ClampedArray {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const c = paint(x, y);
      if (c) px.set([...c, 255], i);
      else px.set(bg, i);
    }
  }
  return px;
}

/** A manga-like page drawn into [px1, px2) × [py1, py2): a smooth pattern of light and dark areas. */
function page(px1: number, py1: number, px2: number, py2: number, seed = 1) {
  return (x: number, y: number): [number, number, number] | null => {
    if (x < px1 || x >= px2 || y < py1 || y >= py2) return null;
    const u = (x - px1) / (px2 - px1), v = (y - py1) / (py2 - py1);
    const g = Math.round(128 + 100 * Math.sin(u * 7 * seed + v * 3) * Math.cos(v * 5 + seed));
    return [g, g, g];
  };
}

const near = (a: Box, b: Box, tol = 0.03) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

test("the page inside a canvas: transparent margins, plain margins, or no margins", () => {
  const w = 200, h = 100;
  const transparent = picture(w, h, [0, 0, 0, 0], page(60, 10, 140, 90));
  assert.ok(near(pageBox(transparent, w, h), [0.3, 0.1, 0.7, 0.9]), "transparent margins");
  const plain = picture(w, h, [40, 40, 40, 255], page(60, 10, 140, 90));
  assert.ok(near(pageBox(plain, w, h), [0.3, 0.1, 0.7, 0.9]), "a solid colour around the page");
  const full = picture(w, h, [0, 0, 0, 0], page(0, 0, w, h));
  assert.deepEqual(pageBox(full, w, h), FULL_BOX, "a page that fills the canvas");
});

test("one odd corner (a logo, a page number) doesn't hide the margins; noise in them doesn't count", () => {
  const w = 200, h = 100;
  const px = picture(w, h, [0, 0, 0, 0], (x, y) => (x < 6 && y < 6 ? [255, 0, 0] : page(60, 10, 140, 90)(x, y)));
  px.set([200, 200, 200, 255], (50 * w + 20) * 4); // a stray pixel in the margin
  const box = pageBox(px, w, h);
  assert.ok(box[0] <= 0.03 && box[1] <= 0.03, "the logo is part of the picture");
  assert.ok(near([box[2], box[3]], [0.7, 0.9]));
  const clean = picture(w, h, [0, 0, 0, 0], page(60, 10, 140, 90));
  clean.set([200, 200, 200, 255], (50 * w + 20) * 4);
  assert.ok(near(pageBox(clean, w, h), [0.3, 0.1, 0.7, 0.9]), "a single stray pixel is ignored");
});

test("an all-background canvas or a tiny mark counts as the whole canvas", () => {
  const w = 100, h = 100;
  assert.deepEqual(pageBox(picture(w, h, [0, 0, 0, 0], () => null), w, h), FULL_BOX);
  assert.deepEqual(pageBox(picture(w, h, [0, 0, 0, 0], page(50, 50, 53, 53)), w, h), FULL_BOX);
});

test("fingerprints: the same page at another size or position matches; another page doesn't", () => {
  const hashOf = (w: number, h: number, px: Uint8ClampedArray) => dhash256(grayGrid(px, w, h, pageBox(px, w, h)));
  // a window-sized reader canvas: the same page re-centred after a resize, drawn at another resolution
  const a = hashOf(400, 200, picture(400, 200, [0, 0, 0, 0], page(120, 20, 280, 180)));
  const b = hashOf(300, 250, picture(300, 250, [0, 0, 0, 0], page(90, 45, 210, 165)));
  const other = hashOf(400, 200, picture(400, 200, [0, 0, 0, 0], page(120, 20, 280, 180, 3)));
  assert.equal(a.length, 64);
  assert.ok(hashDistance(a, b) <= 20, `same page: ${hashDistance(a, b)} bits apart`);
  assert.ok(hashDistance(a, other) > 40, `other page: ${hashDistance(a, other)} bits apart`);
});

test("a flat canvas (one plain colour) is no page; a drawn page is never flat", () => {
  const hashOf = (w: number, h: number, px: Uint8ClampedArray) => dhash256(grayGrid(px, w, h, pageBox(px, w, h)));
  assert.ok(isFlat(hashOf(200, 100, picture(200, 100, [255, 255, 255, 255], () => null))), "all white");
  assert.ok(isFlat(hashOf(200, 100, picture(200, 100, [20, 20, 20, 255], () => null))), "all dark");
  assert.ok(!isFlat(hashOf(400, 200, picture(400, 200, [0, 0, 0, 0], page(120, 20, 280, 180)))), "a page");
  assert.ok(isFlat("0".repeat(62) + "ff"), "8 bits: still flat");
  assert.ok(!isFlat("0".repeat(61) + "1ff"), "9 bits: not");
});

test("our own chip and notes in a screen capture: masked, they don't move the box or change the page", () => {
  const w = 400, h = 200;
  const pageArea = page(120, 20, 280, 180);
  const clean = picture(w, h, [0, 0, 0, 0], pageArea);
  // the hover chip at the canvas's top-right corner, and a note box over the page, as a capture would show them
  const ours = (x: number, y: number): [number, number, number] | null =>
    (x >= 360 && y < 20) || (x >= 150 && x < 190 && y >= 40 && y < 80) ? [40, 90, 200] : pageArea(x, y);
  const captured = picture(w, h, [0, 0, 0, 0], ours);
  const masks: Box[] = [[0.9, 0, 1, 0.1], [150 / w, 0.2, 190 / w, 0.4]];

  const box = pageBox(clean, w, h);
  assert.ok(!near(pageBox(captured, w, h), box), "unmasked, the chip widens the box");
  assert.ok(near(pageBox(captured, w, h, masks), box), "masked, the box is the page's");

  const fp = (px: Uint8ClampedArray, m: Box[] = []) => {
    const b = pageBox(px, w, h, m);
    return { hash: dhash256(grayGrid(px, w, h, b)), w: 160, h: 160, ignore: maskedBits(b, m) };
  };
  const a = fp(clean), b = fp(captured, masks);
  assert.ok(b.ignore && bitCount(b.ignore) > 0 && bitCount(b.ignore) < 128, "some bits left out, not most");
  assert.ok(samePage(a, b), "the same page, with our notes on it");
  assert.ok(!samePage(fp(picture(w, h, [0, 0, 0, 0], page(120, 20, 280, 180, 3))), b), "another page still differs");
  assert.equal(maskedBits(box, []), "", "no masks: nothing left out");
  assert.equal(hashDistance("ff", "00", "f0"), 4, "ignored bits aren't counted");
});

test("a reader's toolbar over a captured canvas: inside the page's known box it's still the same page", () => {
  const w = 400, h = 200;
  const pageArea = page(120, 20, 280, 180);
  const clean = picture(w, h, [30, 30, 30, 255], pageArea);
  // the reader's own toolbar across the top of the screen, on top of the canvas in a screen capture
  const withToolbar = picture(w, h, [30, 30, 30, 255], (x, y) => (y < 12 ? [235, 235, 240] : pageArea(x, y)));
  const known = pageBox(clean, w, h);
  const knownPage = { hash: dhash256(grayGrid(clean, w, h, known)), w: 160, h: 160 };

  const fresh = pageBox(withToolbar, w, h);
  assert.ok(!near(fresh, known), "found afresh, the toolbar moves the page's box");
  const inside = { hash: dhash256(grayGrid(withToolbar, w, h, known)), w: 160, h: 160 };
  assert.ok(samePage(inside, knownPage), "inside the known box, the same page");
  const other = picture(w, h, [30, 30, 30, 255], (x, y) => (y < 12 ? [235, 235, 240] : page(120, 20, 280, 180, 3)(x, y)));
  assert.ok(!samePage({ hash: dhash256(grayGrid(other, w, h, known)), w: 160, h: 160 }, knownPage), "another page still differs");
});

test("same page needs close fingerprints and the same shape", () => {
  const h = "0".repeat(64);
  const close = "0".repeat(60) + "ffff"; // 16 bits apart
  const far = "0".repeat(58) + "ffffff"; // 24 bits apart
  assert.ok(samePage({ hash: h, w: 800, h: 1200 }, { hash: close, w: 400, h: 600 }));
  assert.ok(!samePage({ hash: h, w: 800, h: 1200 }, { hash: far, w: 800, h: 1200 }));
  assert.ok(!samePage({ hash: h, w: 800, h: 1200 }, { hash: h, w: 1200, h: 800 }), "another shape");
  assert.ok(sameShape(1000, 1500, 1010, 1500));
  assert.ok(!sameShape(1000, 1500, 1050, 1500));
  assert.equal(hashDistance("ab", "abc"), Number.POSITIVE_INFINITY);
});

test("canvas ids: site and fingerprint, and nothing else passes for one", () => {
  const hash = "0123456789abcdef".repeat(4);
  const id = canvasId("reader.example.com", hash);
  assert.equal(id, `canvas:reader.example.com/${hash}`);
  assert.deepEqual(parseCanvasId(id), { host: "reader.example.com", hash });
  assert.ok(isCanvasId(id));
  assert.equal(canvasId("", hash), `canvas:local/${hash}`);
  assert.equal(parseCanvasId("canvas:site/123"), null);
  assert.equal(parseCanvasId("https://example.com/a.jpg"), null);
  assert.ok(!isCanvasId("https://example.com/a.jpg"));
});

test("right-click menu: canvas twins replace the image items on a canvas, and nothing changes elsewhere", () => {
  const items = menuItems({ kind: "notes", hidden: false, deleted: 2 }, true, false, 3);
  const off = canvasTwins(items, false);
  assert.equal(off.image, items, "not on a canvas: the image items exactly as menuItems() gives them");
  for (const id of IMAGE_ONLY) assert.equal(off.twins[id].visible, false);
  const on = canvasTwins(items, true);
  for (const id of IMAGE_ONLY) {
    assert.deepEqual(on.twins[id], items[id], `${id}: the twin shows as the image item would`);
    assert.equal(on.image[id].visible, false);
  }
  assert.deepEqual(on.image["translate-all"], items["translate-all"], "page-wide items stay");
  assert.deepEqual(on.image.snip, items.snip);
});
