// Unit tests for the overlay mapping math. Run: test.bat
import assert from "node:assert/strict";
import { test } from "node:test";
import { boxToScreen, contentBox, drawnRect, intersect, parseObjectPosition, type Rect } from "../src/content/mapping.ts";

const near = (a: Rect, b: Rect) => {
  for (const k of ["x", "y", "w", "h"] as const) assert.ok(Math.abs(a[k] - b[k]) < 1e-6, `${k}: ${a[k]} != ${b[k]} (${JSON.stringify(a)})`);
};

// A 400 x 200 content box at (10, 20); the picture is 1000 x 1000 (square).
const box: Rect = { x: 10, y: 20, w: 400, h: 200 };

test("fill stretches to the content box", () => {
  near(drawnRect(box, 1000, 1000, "fill", "50% 50%"), box);
});

test("contain fits inside and centers", () => {
  near(drawnRect(box, 1000, 1000, "contain", "50% 50%"), { x: 110, y: 20, w: 200, h: 200 });
});

test("contain with object-position left top / 100% 100%", () => {
  near(drawnRect(box, 1000, 1000, "contain", "0% 0%"), { x: 10, y: 20, w: 200, h: 200 });
  near(drawnRect(box, 1000, 1000, "contain", "100% 100%"), { x: 210, y: 20, w: 200, h: 200 });
});

test("cover fills and overflows, centered", () => {
  near(drawnRect(box, 1000, 1000, "cover", "50% 50%"), { x: 10, y: -80, w: 400, h: 400 });
});

test("none keeps the natural size; px positions", () => {
  near(drawnRect(box, 100, 50, "none", "50% 50%"), { x: 160, y: 95, w: 100, h: 50 });
  near(drawnRect(box, 100, 50, "none", "10px 5px"), { x: 20, y: 25, w: 100, h: 50 });
});

test("scale-down is none when the picture is small, contain when large", () => {
  near(drawnRect(box, 100, 50, "scale-down", "50% 50%"), { x: 160, y: 95, w: 100, h: 50 });
  near(drawnRect(box, 1000, 1000, "scale-down", "50% 50%"), { x: 110, y: 20, w: 200, h: 200 });
});

test("object-position keywords", () => {
  assert.deepEqual(parseObjectPosition("left top"), [{ pct: 0 }, { pct: 0 }]);
  assert.deepEqual(parseObjectPosition("top left"), [{ pct: 0 }, { pct: 0 }]);
  assert.deepEqual(parseObjectPosition("right"), [{ pct: 1 }, { pct: 0.5 }]);
  assert.deepEqual(parseObjectPosition("bottom"), [{ pct: 0.5 }, { pct: 1 }]);
});

test("border and padding are removed, scaled by a CSS transform", () => {
  const border: Rect = { x: 0, y: 0, w: 120, h: 80 };
  near(contentBox(border, [1, 2, 3, 4], [5, 6, 7, 8]), { x: 12, y: 6, w: 100, h: 64 });
  // the same element drawn at 2x: bounding box 240 x 160, edges doubled
  near(contentBox({ x: 0, y: 0, w: 240, h: 160 }, [1, 2, 3, 4], [5, 6, 7, 8], 2, 2), { x: 24, y: 12, w: 200, h: 128 });
});

test("srcset: a different-resolution file keeps the same fractions", () => {
  // fractions don't depend on the natural size, only on where the picture is drawn
  const drawnSmall = drawnRect(box, 500, 500, "contain", "50% 50%");
  const drawnLarge = drawnRect(box, 2000, 2000, "contain", "50% 50%");
  near(boxToScreen(drawnSmall, [0.25, 0.5, 0.75, 1]), boxToScreen(drawnLarge, [0.25, 0.5, 0.75, 1]));
});

test("box fractions map onto the drawn picture", () => {
  near(boxToScreen({ x: 100, y: 50, w: 200, h: 400 }, [0.1, 0.25, 0.6, 0.5]), { x: 120, y: 150, w: 100, h: 100 });
});

test("clipping by an overflow ancestor", () => {
  near(intersect({ x: 0, y: 0, w: 100, h: 100 }, { x: 50, y: -20, w: 100, h: 60 }), { x: 50, y: 0, w: 50, h: 40 });
  near(intersect({ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 20, w: 5, h: 5 }), { x: 0, y: 0, w: 0, h: 0 });
});
