// Unit tests for job languages: what a job is sent with, the dropdowns' entries, the list's cleanup. Run: test.bat
import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTO, cleanLanguages, jobLanguages, languageOptions, languagesLabel } from "../src/shared/languages.ts";

const list = [{ name: "English", notes: "" }, { name: "Traditional Chinese (繁體中文)", notes: " Use Taiwan wording. " }];

test("a job carries its target's notes; no target leaves the backend's default", () => {
  assert.deepEqual(jobLanguages({ source: AUTO, target: "Traditional Chinese (繁體中文)" }, list), {
    source_language: AUTO, target_language: "Traditional Chinese (繁體中文)", language_notes: "Use Taiwan wording.",
  });
  assert.deepEqual(jobLanguages({ source: "Korean", target: "" }, list), { source_language: "Korean" });
  assert.deepEqual(jobLanguages({ source: "", target: "Klingon" }, list), {
    source_language: AUTO, target_language: "Klingon", language_notes: "",
  });
});

test("dropdowns list the languages, plus a chosen one that's no longer listed", () => {
  assert.deepEqual(languageOptions(list, "English").map(([v]) => v), ["English", "Traditional Chinese (繁體中文)"]);
  assert.deepEqual(languageOptions(list, "Thai").at(-1), ["Thai", "Thai (not listed now)"]);
  assert.equal(languageOptions(list, AUTO).length, 2);
});

test("the list is cleaned on save: blanks, duplicates and 'auto' dropped", () => {
  const cleaned = cleanLanguages([
    { name: " English ", notes: " x " }, { name: "", notes: "lost" }, { name: "english", notes: "" }, { name: "Auto", notes: "" },
    { name: "Korean (한국어)", notes: "" },
  ]);
  assert.deepEqual(cleaned, [{ name: "English", notes: "x" }, { name: "Korean (한국어)", notes: "" }]);
});

test("a result's languages read short; older results without them show nothing", () => {
  assert.equal(languagesLabel(AUTO, "Traditional Chinese (繁體中文)"), "Auto → Traditional Chinese");
  assert.equal(languagesLabel("Korean (한국어)", "English"), "Korean → English");
  assert.equal(languagesLabel(null, null), "");
});
