// Unit tests for where a note opens beside its text box. Run: test.bat
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rect } from "../src/content/mapping.ts";
import { placeNote, sideOrder } from "../src/content/placement.ts";

const GAP = 8;

/** The placement before the Note position setting existed, copied as it was: "Right" must match it exactly. */
function before(box: Rect, w: number, h: number, vw: number, vh: number): { x: number; y: number } {
  let x: number;
  let y: number;
  if (box.x + box.w + GAP + w <= vw) {
    x = box.x + box.w + GAP;
    y = box.y;
  } else if (box.x - GAP - w >= 0) {
    x = box.x - GAP - w;
    y = box.y;
  } else {
    x = box.x;
    y = box.y + box.h + GAP + h <= vh ? box.y + box.h + GAP : box.y - GAP - h;
  }
  x = Math.max(4, Math.min(x, vw - w - 4));
  y = Math.max(4, Math.min(y, vh - h - 4));
  return { x, y };
}

test("Right places every note exactly where it was placed before", () => {
  let seed = 7;
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * n;
  const image: Rect = { x: 0, y: 0, w: 1, h: 1 }; // not used by fixed choices
  for (let i = 0; i < 20000; i++) {
    const vw = 300 + rand(1700);
    const vh = 300 + rand(1000);
    const box: Rect = { x: rand(vw) - 50, y: rand(vh) - 50, w: 5 + rand(400), h: 5 + rand(400) };
    const w = 120 + rand(600);
    const h = 60 + rand(500);
    const got = placeNote(box, { w, h }, { w: vw, h: vh }, sideOrder("right", box, image), GAP);
    assert.deepEqual(got, before(box, w, h, vw, vh), JSON.stringify({ box, w, h, vw, vh }));
  }
});

const view = { w: 1600, h: 900 };
const note = { w: 300, h: 150 };
const image: Rect = { x: 500, y: 0, w: 600, h: 900 }; // a page in the middle of a wide window

test("Auto opens toward the nearer edge of the image", () => {
  const leftHalf: Rect = { x: 560, y: 300, w: 80, h: 120 };
  const rightHalf: Rect = { x: 950, y: 300, w: 80, h: 120 };
  assert.deepEqual(sideOrder("auto", leftHalf, image), ["left", "right", "below", "above"]);
  assert.deepEqual(sideOrder("auto", rightHalf, image), ["right", "left", "below", "above"]);
  assert.deepEqual(placeNote(leftHalf, note, view, sideOrder("auto", leftHalf, image)), { x: 560 - 8 - 300, y: 300 });
  assert.deepEqual(placeNote(rightHalf, note, view, sideOrder("auto", rightHalf, image)), { x: 950 + 80 + 8, y: 300 });
});

test("Auto on a two-page spread: each page on its own, so text near the spine opens toward the spine", () => {
  const spread: Rect = { x: 0, y: 0, w: 1600, h: 900 }; // two pages filling the window, spine at x = 800
  const leftOuter: Rect = { x: 100, y: 300, w: 80, h: 120 }; // left page, near its outer edge
  const leftSpine: Rect = { x: 650, y: 300, w: 80, h: 120 }; // left page, near the spine
  const rightSpine: Rect = { x: 850, y: 300, w: 80, h: 120 }; // right page, near the spine
  const rightOuter: Rect = { x: 1400, y: 300, w: 80, h: 120 }; // right page, near its outer edge
  assert.deepEqual(sideOrder("auto", leftOuter, spread)[0], "left");
  assert.deepEqual(sideOrder("auto", leftSpine, spread)[0], "right"); // the whole picture's rule would say left
  assert.deepEqual(sideOrder("auto", rightSpine, spread)[0], "left");
  assert.deepEqual(sideOrder("auto", rightOuter, spread)[0], "right");
  // a single page, even a wide window around it, is one page as before
  assert.deepEqual(sideOrder("auto", leftSpine, { x: 400, y: 0, w: 800, h: 900 })[0], "left");
});

test("a side without room falls through, and the note stays inside the window", () => {
  const nearLeftEdge: Rect = { x: 20, y: 300, w: 80, h: 120 };
  // Left preferred, but no room: it opens on the right instead
  assert.deepEqual(placeNote(nearLeftEdge, note, view, sideOrder("left", nearLeftEdge, image)), { x: 108, y: 300 });
  // Above preferred near the top: below instead
  const nearTop: Rect = { x: 700, y: 40, w: 80, h: 120 };
  assert.deepEqual(placeNote(nearTop, note, view, sideOrder("above", nearTop, image)), { x: 700, y: 168 });
  // Below where it fits
  assert.deepEqual(placeNote(nearTop, note, view, sideOrder("below", nearTop, image)), { x: 700, y: 168 });
  // Above where it fits
  const low: Rect = { x: 700, y: 600, w: 80, h: 120 };
  assert.deepEqual(placeNote(low, note, view, sideOrder("above", low, image)), { x: 700, y: 442 });
  // Below near the window's right edge: moved left so all of it shows
  const nearRight: Rect = { x: 1500, y: 100, w: 80, h: 120 };
  assert.deepEqual(placeNote(nearRight, note, view, sideOrder("below", nearRight, image)), { x: 1600 - 300 - 4, y: 228 });
});

test("an unknown stored choice behaves like Right", () => {
  const box: Rect = { x: 700, y: 300, w: 80, h: 120 };
  assert.deepEqual(sideOrder("sideways" as never, box, image), sideOrder("right", box, image));
});
