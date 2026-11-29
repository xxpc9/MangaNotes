// Unit tests for the right-click menu states, the toolbar icon badge and the popup's status line. Run: test.bat
import assert from "node:assert/strict";
import { test } from "node:test";
import { iconBadge, menuItems, type ItemId } from "../src/shared/menu-items.ts";
import { choicesFor, eligibleForAll, jobOverrides } from "../src/shared/overrides.ts";
import { describeStatus } from "../src/popup/status-line.ts";
import type { StatusReply } from "../src/shared/messages.ts";

const visible = (items: ReturnType<typeof menuItems>) => (Object.keys(items) as ItemId[]).filter((k) => items[k].visible).sort();

test("menu items follow the image's state", () => {
  assert.deepEqual(visible(menuItems({ kind: "new" }, true, false)), ["options", "snip", "translate"]);
  assert.deepEqual(visible(menuItems(null, true, false)), ["snip", "translate"]); // a page the extension can't enter
  assert.deepEqual(visible(menuItems({ kind: "notes", hidden: false, deleted: 0 }, true, false)), ["forget", "options", "rerun", "snip", "toggle"]);
  const withDeleted = menuItems({ kind: "notes", hidden: false, deleted: 2 }, true, false);
  assert.deepEqual(visible(withDeleted), ["forget", "options", "rerun", "restore", "snip", "toggle"]);
  assert.equal(withDeleted.options.title, "Re-run with options…");
  const all = menuItems({ kind: "new" }, true, false, 12);
  assert.ok(all["translate-all"].visible);
  assert.equal(all["translate-all"].title, "Translate all images on this page (12)");
  assert.equal(withDeleted.restore.title, "Restore deleted notes (2)");
  assert.deepEqual(visible(menuItems({ kind: "queued" }, true, false)), ["cancel", "prioritize", "snip"]);
  assert.deepEqual(visible(menuItems({ kind: "running" }, true, false)), ["cancel", "snip"]);
  assert.deepEqual(visible(menuItems({ kind: "pending" }, true, false)), ["snip"]);
});

test("menu titles, offline and off", () => {
  assert.equal(menuItems({ kind: "notes", hidden: true, deleted: 0 }, true, false).toggle.title, "Show notes");
  assert.equal(menuItems({ kind: "notes", hidden: false, deleted: 0 }, true, false).toggle.title, "Hide notes");
  assert.equal(menuItems({ kind: "running" }, true, false).cancel.title, "Cancel");
  assert.equal(menuItems({ kind: "queued" }, true, false).cancel.title, "Remove from queue");
  assert.deepEqual(visible(menuItems({ kind: "new" }, true, true)), ["offline", "options", "snip", "translate"]); // right-clicks are held
  assert.deepEqual(visible(menuItems({ kind: "notes", hidden: false, deleted: 1 }, false, true)), ["turn-on"]);
});

test("icon badge: off, unreachable, failed, count", () => {
  assert.equal(iconBadge(false, true, true, 3).text, "OFF");
  assert.deepEqual(iconBadge(true, false, true, 3), { text: "!", color: "#8a8a90" });
  assert.deepEqual(iconBadge(true, true, true, 3), { text: "!", color: "#c0392b" });
  assert.equal(iconBadge(true, true, false, 3).text, "3");
  assert.equal(iconBadge(true, true, false, 0).text, "");
});

test("Next jobs choices become preset overrides", () => {
  const none = { nextModel: "", nextDetector: "", nextOcrA: "", nextOcrB: "", nextOcrC: "", nextOcrCMode: "" as const };
  assert.deepEqual(jobOverrides(none), {}); // all preset defaults
  assert.deepEqual(jobOverrides({ ...none, nextModel: "m", nextDetector: "ctd", nextOcrA: "ppocr" }), { llm_model: "m", detector: "ctd", ocr_a: "ppocr" });
  assert.deepEqual(jobOverrides({ ...none, nextOcrB: "none" }), { ocr_b: null }); // no second reader
  assert.deepEqual(jobOverrides({ ...none, nextOcrC: "none", nextOcrCMode: "always" }), { ocr_c_mode: "off" }); // C off wins
  assert.deepEqual(jobOverrides({ ...none, nextOcrC: "hayai", nextOcrCMode: "always" }), { ocr_c: "hayai", ocr_c_mode: "always" });
});

test("a site's remembered choices replace the popup's there, and only there", () => {
  const popup = { nextPreset: "", nextModel: "m1", nextDetector: "", nextOcrA: "", nextOcrB: "", nextOcrC: "", nextOcrCMode: "" as const };
  const site = { ...popup, nextModel: "m2", nextDetector: "ctd" };
  const s = { ...popup, siteChoices: { "example.com": site } };
  assert.deepEqual(choicesFor(s, "example.com"), site);
  assert.deepEqual(choicesFor(s, "other.com"), popup);
});

test("which images Translate all picks", () => {
  const img = { naturalWidth: 800, naturalHeight: 1200, rendered: true, hasNotes: false, busy: false };
  assert.ok(eligibleForAll(img, 300));
  assert.ok(!eligibleForAll({ ...img, naturalWidth: 299 }, 300)); // an icon or a thin banner
  assert.ok(!eligibleForAll({ ...img, rendered: false }, 300)); // hidden, or a lazy image not loaded yet
  assert.ok(!eligibleForAll({ ...img, hasNotes: true }, 300));
  assert.ok(!eligibleForAll({ ...img, busy: true }, 300)); // already queued or running
});

function ok(models: string[], extra: { reachable?: boolean; paused?: boolean } = {}): StatusReply {
  return {
    ok: true,
    status: {
      version: "0.2.0", device: "cuda", gpu: null, models_loaded: [],
      llm: { base_url: "http://localhost:1234/v1", reachable: extra.reachable ?? true, models },
      queue: { queued: 0, running: null, paused: extra.paused ?? false },
    },
  };
}

test("status line: ready, or the problem with its steps", () => {
  assert.equal(describeStatus(ok(["m1"]), "", null).title, "Ready · m1 · localhost:1234");
  assert.equal(describeStatus(ok(["m1", "m2"]), "m2", null).title, "Ready · m2 · localhost:1234");
  assert.equal(describeStatus(ok(["m1", "m2"]), "", "from-preset").title, "Ready · from-preset · localhost:1234");
  const pick = describeStatus(ok(["m1", "m2"]), "", null); // works, with a hint to pick the loaded model
  assert.equal(pick.ok, true);
  assert.equal(pick.title, "Ready · m1 (first listed) · localhost:1234");
  assert.match(pick.hint ?? "", /lists 2 models/);
  assert.equal(describeStatus(ok(["m1", "m2"]), "m2", null).hint, undefined);
  assert.match(describeStatus(ok([], { reachable: false }), "", null).title, /LLM server not reachable at localhost:1234/);
  assert.equal(describeStatus(ok(["m1"], { paused: true }), "", null).title, "Paused");
  const offline = describeStatus({ ok: false, problem: "offline", message: "x" }, "", null);
  assert.equal(offline.title, "Backend offline");
  assert.equal(offline.keepNextJobs, false);
  assert.match(offline.steps[0], /start_backend\.bat/);
  assert.equal(describeStatus(null, "", null).title, "Checking the backend…");
});

test("status line: a server that isn't on this computer is always pointed out", () => {
  const remote = (models: string[]) => {
    const reply = ok(models);
    if (reply.ok) Object.assign(reply.status.llm, { base_url: "https://cloud.example/api/v1", remote: true });
    return reply;
  };
  const one = describeStatus(remote(["m1"]), "", null);
  assert.equal(one.title, "Ready · m1 · cloud.example/api");
  assert.match(one.hint ?? "", /isn't on this computer \(cloud\.example\/api\): page text is sent there/);
  assert.match(describeStatus(remote(["m1", "m2"]), "", null).hint ?? "", /isn't on this computer.*lists 2 models/); // both notes
  assert.equal(describeStatus(ok(["m1"]), "", null).hint, undefined); // local: no note
  assert.match(describeStatus(ok([], { reachable: false }), "", null).steps[1], /All settings → LLM server/);
});

test("status line: on the CPU it says why and recommends Light, unless Light is chosen", () => {
  const cpu = (reason: string | null) => {
    const reply = ok(["m1"]);
    if (reply.ok) Object.assign(reply.status, { device: "cpu", cpu_reason: reason });
    return reply;
  };
  const view = describeStatus(cpu("NVIDIA GeForce GTX 1080 (compute capability 6.1) is older than this PyTorch supports"), "", null, "engine", "quality");
  assert.equal(view.ok, true); // works, just slowly
  assert.match(view.hint ?? "", /OCR runs on the CPU \(NVIDIA GeForce GTX 1080 .*\)\. The Light preset is recommended/);
  assert.equal(describeStatus(cpu("no NVIDIA GPU found"), "", null, "engine", "light").hint, undefined);
  assert.equal(describeStatus(ok(["m1"]), "", null, "engine", "quality").hint, undefined); // on the GPU: no note
});

test("status line: names any model the safety net moved to the CPU", () => {
  const reply = ok(["m1"]);
  if (reply.ok) reply.status.cpu_fallbacks = { "manga-ocr nar-small": "its GPU code failed (RuntimeError: HIP graph capture is not supported)" };
  assert.match(describeStatus(reply, "", null).hint ?? "", /Running on the CPU after their GPU code failed: manga-ocr nar-small \(its GPU code failed \(RuntimeError: HIP graph/);
});

test("status line: thinking on/off once known, and a hint when the engine ignores Off", () => {
  const thinking = (seen: boolean): StatusReply => {
    const reply = ok(["m1"]);
    if (reply.ok) reply.status.llm.thinking = { m1: seen };
    return reply;
  };
  assert.equal(describeStatus(thinking(false), "", null).title, "Ready · m1 · thinking off · localhost:1234");
  assert.equal(describeStatus(thinking(true), "", null, "engine").hint, undefined);
  assert.match(describeStatus(thinking(true), "", null, "off").hint ?? "", /still thinks/);
  assert.equal(describeStatus(ok(["m1"]), "", null, "off").hint, undefined); // not known yet
});
