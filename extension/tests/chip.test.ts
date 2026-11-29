// Unit tests for the hover button's chip states (mockup ui-mockups-proposed.html §1). Run: test.bat
import assert from "node:assert/strict";
import { test } from "node:test";
import { chipView } from "../src/shared/chip.ts";

test("a new image: Translate, only while the pointer is on it", () => {
  const v = chipView(null, null, false, false);
  assert.deepEqual([v.text, v.hoverOnly, v.action, v.menu], ["文A Translate", true, "translate", true]);
});

test("a job's states stay visible", () => {
  assert.equal(chipView({ kind: "queued", position: 3 }, null, false, false).text, "#3 in queue");
  assert.equal(chipView({ kind: "running", stage: "ocr" }, null, false, false).text, "OCR…");
  assert.equal(chipView({ kind: "running", stage: "downloading", detail: "Hayai · 45%" }, null, false, false).text, "Downloading Hayai · 45%");
  const failed = chipView({ kind: "failed", message: "LLM server not reachable" }, null, false, false);
  assert.deepEqual([failed.text, failed.hoverOnly, failed.action], ["! Failed · Retry", false, "retry"]);
  assert.ok(!chipView({ kind: "queued", position: 1 }, null, false, false).hoverOnly);
});

test("notes: fully visible right after the job, then on hover; a click shows or hides them", () => {
  const fresh = chipView(null, 3, false, true);
  assert.deepEqual([fresh.text, fresh.hoverOnly, fresh.action], ["✓ 3 notes", false, "toggle"]);
  assert.ok(chipView(null, 3, false, false).hoverOnly);
  assert.equal(chipView(null, 1, false, false).text, "✓ 1 note");
  const hidden = chipView(null, 3, true, false);
  assert.deepEqual([hidden.text, hidden.hoverOnly, hidden.action], ["3 notes hidden", true, "toggle"]);
});
