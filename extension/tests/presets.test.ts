// Unit tests for the presets editor's field conversion (control text ↔ preset value). Run: test.bat
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatField, GROUPS, NONE, NULL, parseField, type Context, type FieldDef } from "../src/options/preset-fields.ts";

const def = (key: string): FieldDef => GROUPS.flatMap((g) => g.fields).find((f) => f.key === key)!;

test("an empty control means 'follow the base preset'", () => {
  for (const key of ["detector", "temperature", "send_image", "addons", "extra_request_fields"]) {
    assert.equal(parseField(def(key), ""), undefined);
    assert.equal(formatField(def(key), undefined), "");
  }
});

test("values round-trip through the controls", () => {
  const cases: [string, unknown][] = [
    ["detector", "ctd"], ["ocr_b", null], ["temperature", 0.4], ["send_image", true], ["send_image", false],
    ["hayai_max_num_patches", 384], ["extra_request_fields", { top_k: 20 }], ["llm_model", null], ["prompt_version", "v4"],
    ["thinking", "off"], ["addons", ["style", "my-notes"]],
  ];
  for (const [key, value] of cases) assert.deepEqual(parseField(def(key), formatField(def(key), value)), value, key);
  assert.equal(formatField(def("ocr_b"), null), NULL);
});

test("add-ons: a dropdown of the add-on files, with None and Default", () => {
  const options = def("addons").options!({ addons: ["mature", "style"] } as Context);
  assert.deepEqual(options, [[NONE, "None"], ["mature", "mature"], ["style", "style"]]);
  assert.deepEqual(parseField(def("addons"), "mature"), ["mature"]);
  assert.deepEqual(parseField(def("addons"), NONE), []);
  assert.equal(formatField(def("addons"), []), NONE);
  assert.equal(parseField(def("addons"), ""), undefined); // Default: follows the base preset
});

test("presets have no language fields (languages are picked per job)", () => {
  const keys = GROUPS.flatMap((g) => g.fields).map((f) => f.key);
  for (const key of ["source_language", "target_language", "language_notes"]) assert.ok(!keys.includes(key), key);
});

test("prompt version: a dropdown of the versions found", () => {
  assert.deepEqual(def("prompt_version").options!({ promptVersions: ["v3", "v9"] } as Context), [["v3", "v3"], ["v9", "v9"]]);
  assert.equal(parseField(def("prompt_version"), "v9"), "v9");
});

test("bad input is refused with the field's name", () => {
  assert.throws(() => parseField(def("temperature"), "warm"), /Temperature: not a number/);
  assert.throws(() => parseField(def("extra_request_fields"), "{top_k: 20"), /not valid JSON/);
});
