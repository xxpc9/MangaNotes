// Unit tests for the snipping tool's decisions: image snip or screenshot, and the crop. Run: test.bat
import assert from "node:assert/strict";
import { test } from "node:test";
import { cardOnScreen, coverage, cropOf, fromFractions, keepHeaderOnScreen, pickImage, toFractions } from "../src/content/snipmath.ts";

test("an image covering 90% of the selection makes an image snip", () => {
  const sel = { x: 100, y: 100, w: 200, h: 100 };
  const page = { visible: { x: 0, y: 0, w: 800, h: 1200 } }; // covers it all
  const icon = { visible: { x: 90, y: 90, w: 40, h: 40 } };
  assert.equal(pickImage(sel, [icon, page]), 1);
  const half = { visible: { x: 0, y: 0, w: 200, h: 1200 } }; // only the left half of the selection
  assert.equal(pickImage(sel, [half]), -1); // → screenshot snip
  assert.equal(pickImage(sel, []), -1);
  const almost = { visible: { x: 0, y: 0, w: 285, h: 1200 } }; // 92.5%
  assert.equal(pickImage(sel, [almost]), 0);
});

test("the crop is the selection inside the picture, as fractions of the whole picture", () => {
  // picture drawn at (50, 0), 400 x 800; its top 600 px visible
  const drawn = { x: 50, y: 0, w: 400, h: 800 };
  const visible = { x: 50, y: 0, w: 400, h: 600 };
  assert.deepEqual(cropOf({ x: 150, y: 200, w: 200, h: 200 }, drawn, visible), [0.25, 0.25, 0.75, 0.5]);
  // a selection hanging over the edges is clamped to what's visible
  assert.deepEqual(cropOf({ x: 0, y: 500, w: 300, h: 300 }, drawn, visible), [0, 0.625, 0.625, 0.75]);
});

test("a dragged card keeps its header on screen", () => {
  const card = { w: 340, header: 30 };
  const view = { w: 1600, h: 900 };
  assert.deepEqual(keepHeaderOnScreen(500, 300, card, view), { x: 500, y: 300 }); // free to go anywhere inside
  assert.deepEqual(keepHeaderOnScreen(-200, -50, card, view), { x: 4, y: 4 });
  assert.deepEqual(keepHeaderOnScreen(1500, 2000, card, view), { x: 1600 - 340 - 4, y: 900 - 30 - 4 }); // body may hang below
});

test("a pinned card follows its snip; a normal one stays put on screen", () => {
  const offset = { x: 320, y: -10 }; // pinned: 320 px right of the snipped text's top-left
  assert.deepEqual(cardOnScreen(offset, true, { x: 100, y: 400 }), { x: 420, y: 390 });
  assert.deepEqual(cardOnScreen(offset, true, { x: 60, y: -200 }), { x: 380, y: -210 }); // the text moved (scroll, zoom)
  assert.deepEqual(cardOnScreen({ x: 700, y: 300 }, false, { x: 60, y: -200 }), { x: 700, y: 300 });
});

test("a region kept as fractions of its element is found again after the element resizes", () => {
  const box = { x: 100, y: 50, w: 400, h: 200 };
  const region = { x: 200, y: 100, w: 100, h: 50 };
  const f = toFractions(region, box);
  assert.deepEqual(fromFractions(f, box), region);
  // zoomed to 150%: the element is bigger and elsewhere; the region scales with it
  assert.deepEqual(fromFractions(f, { x: 150, y: 75, w: 600, h: 300 }), { x: 300, y: 150, w: 150, h: 75 });
  assert.equal(coverage(region, box), 1);
  assert.equal(coverage(region, { x: 250, y: 0, w: 1000, h: 1000 }), 0.5);
});
