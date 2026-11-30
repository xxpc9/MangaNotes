// Caps on what the extension keeps for a long-running browser: per-job thumbnails and locations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { capJobEntries, MAX_JOB_ENTRIES } from "../src/shared/caps.ts";

test("per-job entries keep only the newest, in the order they were added", () => {
  const map: Record<string, number> = {};
  for (let i = 0; i < 10; i++) map[`job${i}`] = i;
  capJobEntries(map, 4);
  assert.deepEqual(Object.keys(map), ["job6", "job7", "job8", "job9"]);
  capJobEntries(map, 4); // already within the cap: unchanged
  assert.equal(Object.keys(map).length, 4);
});

test("the default cap covers everything the popup and the backend's job list can show", () => {
  assert.ok(MAX_JOB_ENTRIES >= 60, "50 recent finished jobs, plus queued ones");
  const map: Record<string, string> = {};
  for (let i = 0; i < MAX_JOB_ENTRIES + 25; i++) map[`a${i.toString(16)}`] = "thumb";
  capJobEntries(map);
  assert.equal(Object.keys(map).length, MAX_JOB_ENTRIES);
  assert.ok(!("a0" in map) && `a${(MAX_JOB_ENTRIES + 24).toString(16)}` in map, "the oldest went, the newest stayed");
});
