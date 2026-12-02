// Toolbar popup (mockup: docs/mockups/ui-mockups-proposed.html §3). Header with the
// On/Off switch and Pause; status line (or the problem and its fix); one Activity list; Display (applies now);
// Next jobs (From, Into, Preset, Model). Live: the background pushes state over a port while the popup is open.
import browser from "webextension-polyfill";
import { stageName, t, tp } from "../i18n/index.ts";
import { bootTexts, syncTexts, textKeys } from "../i18n/ui.ts";
import type { Job, ModelChoices, ModelInfo, PresetInfo } from "../shared/api";
import { cModes, modelLabel } from "../shared/labels";
import { AUTO, languageOptions } from "../shared/languages";
import { send, type PopupState } from "../shared/messages";
import { applyPageTheme, applyPopupWidth, getSettings, getSettingsWith, noteOpacity, saveSettings, type Settings } from "../shared/settings";
import { describeStatus, type Step } from "./status-line";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

bootTexts("popup"); // the page's texts in the extension's language, before the popup is first drawn
const RECENT = 10;

let settings: Settings;
let state: PopupState | null = null;
let presets: PresetInfo[] = [];
let slots: ModelChoices = { detectors: [], ocr: [] };
let missingModels: ModelInfo[] = []; // what the Next jobs choices need that isn't downloaded
let offlineModels = false;
let autoDownload = false;

async function checkModels(): Promise<void> {
  const needed = await send("models/needed", { host: tab?.host ?? undefined });
  missingModels = needed.missing;
  offlineModels = needed.offline;
  autoDownload = needed.auto_download;
  render();
  if (missingModels.some((m) => m.download && !m.download.done)) watchDownloads(); // started earlier, still running
}
let models: string[] = [];
let defaultTarget = ""; // the backend's target language when none is picked
let tab:{ id: number; host: string | null } | null = null;
let restrictedTab = false;
let canvasPages = 0; // the active tab's canvas pages (▣ Canvas shows when there are some)
let showCollapsed = false;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function bytes(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;
}

function minutes(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function jobName(job: Job): string {
  if (job.kind === "snip_screen") return `${t("popup.screenSnip")}${job.page_title ? ` · ${job.page_title}` : ""}`;
  if (job.kind === "retranslate") return `${t("popup.retranslate")}${job.page_title ? ` · ${job.page_title}` : ""}`;
  let name = job.page_title || t("panel.image");
  if (job.image_url) {
    try {
      name = decodeURIComponent(new URL(job.image_url).pathname.split("/").pop() || "") || job.image_url;
    } catch {
      name = job.image_url;
    }
  }
  return job.kind === "snip" ? t("popup.snipOf", { name }) : name;
}

function site(job: Job): string {
  try {
    return new URL(job.page_url || job.image_url || "").hostname;
  } catch {
    return "";
  }
}

// ------------------------------------------------------------ rendering

function presetModel(): string | null {
  const key = settings.nextPreset || presets[0]?.key;
  return presets.find((p) => p.key === key)?.llm_model ?? null;
}

/**
 * Models the Next jobs choices need that aren't downloaded. Without automatic downloads, jobs are refused until the
 * user presses Download here (or in settings → Models); the button names the size and the source.
 */
function modelsNotice(): HTMLElement {
  const box = el("div", "models-needed");
  const total = missingModels.reduce((sum, m) => sum + m.missing_bytes, 0);
  const names = missingModels.map((m) => m.title).join(", ");
  const settingsLink = (label: string) => {
    const link = el("a", undefined, label);
    link.href = "#";
    link.addEventListener("click", (ev) => {
      ev.preventDefault();
      browser.tabs.create({ url: `${browser.runtime.getURL("options.html")}#models` });
      window.close();
    });
    return link;
  };
  if (offlineModels) {
    box.append(el("p", "hint-line", `${t("popup.offlineModels", { names })} `), settingsLink(t("popup.modelsLink")));
    return box;
  }
  if (autoDownload) {
    const p = el("p", "hint-line", `${tp("popup.autoDownload", missingModels.length, { names, size: bytes(total) })} `);
    p.append(settingsLink(t("popup.modelsLink")));
    box.append(p);
    return box;
  }
  const downloading = Object.values(modelDownloads);
  box.append(el("p", "title", t("popup.needsDownload", { names })));
  box.append(el("p", "hint-line", t("popup.downloadFrom", { sources: missingModels.map((m) => m.source).join(", ") })));
  if (downloading.length) {
    const failed = downloading.find((d) => d.error);
    box.append(el("p", failed ? "error" : "hint-line", failed?.error ?? t("common.downloading", { percent: Math.round((downloading.reduce((s, d) => s + d.fraction, 0) / downloading.length) * 100) })));
  } else {
    const button = el("button", "primary", t("common.download", { size: bytes(total) }));
    button.addEventListener("click", async () => {
      button.disabled = true;
      for (const m of missingModels) await send("models/download", { name: m.name });
      watchDownloads();
    });
    box.append(button);
  }
  return box;
}

let modelDownloads: Record<string, { fraction: number; error: string | null }> = {};

/** While downloads started here run, follow them; when they're done, check what's still missing. */
async function watchDownloads(): Promise<void> {
  const reply = await send("models/get", {});
  if (!reply.ok) return;
  const wanted = new Set(missingModels.map((m) => m.name));
  modelDownloads = {};
  let running = false;
  for (const m of reply.models) {
    if (!wanted.has(m.name) || !m.download) continue;
    modelDownloads[m.name] = m.download;
    if (!m.download.done) running = true;
  }
  render();
  if (running) window.setTimeout(watchDownloads, 1000);
  else if (!Object.values(modelDownloads).some((d) => d.error)) {
    modelDownloads = {};
    await checkModels();
  }
}

/** One step of a problem's fix; a step with a link opens it in a new tab (the popup closes). */
function stepItem(step: Step): HTMLLIElement {
  if (typeof step === "string") return el("li", undefined, step);
  const li = el("li", undefined, `${step.text} `);
  const link = el("a", undefined, step.link);
  link.href = step.url;
  link.addEventListener("click", (ev) => {
    ev.preventDefault();
    browser.tabs.create({ url: step.url });
    window.close();
  });
  li.append(link);
  return li;
}

function renderStatus(): boolean {
  const preset = presets.find((p) => p.key === (settings.nextPreset || presets[0]?.key));
  const view = describeStatus(state?.status ?? null, settings.nextModel, presetModel(), String(preset?.values.thinking ?? "engine"), preset?.key ?? "");
  const box = $("status");
  box.replaceChildren();
  box.classList.toggle("problem", !view.ok);
  const color = !state?.status ? "var(--muted)" : view.ok ? "var(--ok)" : "var(--bad)";
  const line = el("div", view.ok ? "status-line" : "title");
  const dot = el("i", "dot");
  dot.style.background = color;
  line.append(dot, view.title);
  box.append(line);
  if (view.hint) {
    dot.style.background = "var(--warn)";
    const hint = el("p", "hint-line", view.hint);
    const pick = el("a", undefined, ` ${t("popup.choose")}`);
    pick.href = "#";
    pick.addEventListener("click", (ev) => {
      ev.preventDefault();
      const model = $<HTMLSelectElement>("model");
      model.scrollIntoView({ block: "nearest" });
      model.focus();
    });
    hint.append(pick);
    box.append(hint);
  }
  if (view.ok && missingModels.length && state?.status?.ok) box.append(modelsNotice());
  if (!view.ok) {
    const steps = el("ol");
    for (const step of view.steps) steps.append(stepItem(step));
    const check = el("button", "primary", t("popup.checkAgain"));
    check.addEventListener("click", async () => {
      check.disabled = true;
      await send("backend/status", { fresh: true });
      check.disabled = false;
    });
    box.append(steps, check);
  }
  const paused = state?.status?.ok ? state.status.status.queue.paused : state?.snapshot?.paused;
  const pause = $<HTMLButtonElement>("pause");
  pause.hidden = !state?.status?.ok;
  pause.textContent = paused ? "▶" : "❚❚";
  pause.title = t(paused ? "popup.resume" : "popup.pause");
  pause.dataset.paused = paused ? "1" : "";
  // a problem collapses the less urgent sections, except where its fix is
  const collapse = !view.ok && !showCollapsed;
  $("display").hidden = collapse;
  $("next").hidden = collapse && !view.keepNextJobs;
  $("collapsed").hidden = !collapse;
  return view.ok;
}

function jobRow(job: Job, kind: "running" | "queued" | "recent", index: number): HTMLElement {
  const mine = state!.mine[job.id];
  const row = el("div", mine ? "job mine" : "job");
  const thumbUrl = state!.thumbs[job.id];
  if (thumbUrl) {
    const img = el("img", "thumb");
    img.src = thumbUrl;
    img.alt = "";
    row.append(img);
  } else {
    row.append(el("div", "thumb"));
  }
  const meta = el("div", "meta");
  meta.append(el("div", "name", jobName(job)));
  const now = state!.snapshot!.now;
  let sub: HTMLElement;
  if (kind === "running") {
    const stage = job.stage === "downloading" && job.detail ? t("badge.downloading", { detail: job.detail }) : stageName(job.stage);
    sub = el("div", "sub", `${stage} · ${minutes(now - (job.started ?? job.created ?? now))}`);
    meta.append(sub, Object.assign(el("div", "bar"), { innerHTML: "<span></span>" }));
  } else if (kind === "queued") {
    sub = el("div", "sub", [`#${index + 1}`, site(job)].filter(Boolean).join(" · "));
    meta.append(sub);
  } else {
    const took = job.finished && job.started ? ` · ${minutes(job.finished - job.started)}` : "";
    if (job.state === "done") sub = el("div", "sub ok", `${tp("badge.notes", job.notes ?? 0)}${took}`);
    else if (job.state === "failed") sub = el("div", "sub bad", `✕ ${job.error ?? t("popup.failed")}`);
    else sub = el("div", "sub", job.state === "cancelled" ? t("popup.removed") : job.state);
    sub.title = sub.textContent ?? "";
    meta.append(sub);
  }
  row.append(meta);

  const button = (label: string, title: string, action: "prioritize" | "cancel") => {
    const b = el("button", "icon-btn", label);
    b.title = title;
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      b.disabled = true;
      send("popup/job", { jobId: job.id, action });
    });
    row.append(b);
  };
  if (kind === "running") button("✕", t("menu.cancel"), "cancel");
  if (kind === "queued") {
    if (index > 0) button("⤒", t("menu.prioritize"), "prioritize");
    button("✕", t("menu.remove"), "cancel");
  }
  if (mine) {
    row.title = t("popup.goToImage");
    row.addEventListener("click", async () => {
      const reply = await send("popup/job", { jobId: job.id, action: "reveal" });
      if (reply.ok) window.close();
      else sub.textContent = reply.message;
    });
  }
  return row;
}

function renderJobs(): void {
  const list = $("jobs");
  list.replaceChildren();
  const s = state?.snapshot;
  if (!s) {
    $("activity-count").textContent = "";
    $("no-jobs").hidden = !!state?.status && !state.status.ok;
    return;
  }
  if (s.running) list.append(jobRow(s.running, "running", 0));
  s.queued.forEach((job, i) => list.append(jobRow(job, "queued", i)));
  s.recent.slice(0, RECENT).forEach((job, i) => list.append(jobRow(job, "recent", i)));
  const parts = [s.running ? t("popup.running") : "", s.queued.length ? t("popup.queued", { n: s.queued.length }) : ""].filter(Boolean);
  $("activity-count").textContent = parts.join(" · ");
  $("no-jobs").hidden = list.childElementCount > 0;
}

function renderRestricted(): void {
  const box = $("restricted");
  box.hidden = !restrictedTab;
  if (!restrictedTab) return;
  const saved = tab && state?.restricted[tab.id];
  box.querySelector("p")!.textContent = t(saved ? "popup.restrictedSaved" : "popup.restricted");
}

function renderDisplay(): void {
  const segs: [string, string][] = [
    ["notes-mode", settings.notesMode], ["note-size", settings.noteSize], ["note-position", settings.notePosition],
    ["theme", settings.theme],
  ];
  for (const [id, value] of segs) {
    for (const b of Array.from($(id).querySelectorAll<HTMLButtonElement>("button"))) b.classList.toggle("on", b.dataset.v === value);
  }
  $<HTMLInputElement>("show-original").checked = settings.showOriginal;
  const opacity = noteOpacity(settings.noteOpacity);
  $<HTMLInputElement>("note-opacity").value = String(opacity);
  $("note-opacity-value").textContent = `${opacity}%`;
  const siteAuto = $<HTMLSelectElement>("site-auto");
  siteAuto.disabled = !tab?.host;
  siteAuto.value = (tab?.host && settings.autoShowSites[tab.host]) || "follow";
  siteAuto.options[0].textContent = t("popup.followState", { state: t(settings.autoShow ? "common.on" : "common.off") });
  const siteHover = $<HTMLSelectElement>("site-hover");
  siteHover.disabled = !tab?.host;
  siteHover.value = (tab?.host && settings.hoverButtonSites[tab.host]) || "follow";
  siteHover.options[0].textContent = t("popup.followState", { state: t(settings.hoverButton ? "common.on" : "common.off") });
  $("site-hint").textContent = tab?.host ?? t("popup.notWebPage");
}

/** From / Into: per job (new jobs use them; the job panel can pick others for one image). */
function renderLanguages(): void {
  const source = $<HTMLSelectElement>("source");
  source.replaceChildren(
    new Option(t("lang.autoTells"), AUTO),
    ...languageOptions(settings.languages, settings.nextSource).map(([v, label]) => new Option(label, v)),
  );
  source.value = settings.nextSource || AUTO;
  const target = $<HTMLSelectElement>("target");
  target.replaceChildren(
    new Option(t("lang.backendDefault", { language: defaultTarget || "English" }), ""),
    ...languageOptions(settings.languages, settings.nextTarget).map(([v, label]) => new Option(label, v)),
  );
  target.value = settings.nextTarget;
}

function renderChoices(error: string | null): void {
  renderLanguages();
  const preset = $<HTMLSelectElement>("preset");
  preset.replaceChildren(...presets.map((p) => new Option(p.name, p.key)));
  preset.value = settings.nextPreset || presets[0]?.key || "";
  preset.disabled = !presets.length;
  const model = $<HTMLSelectElement>("model");
  const fallback = presetModel() ?? (models[0] ? t("popup.firstListed", { model: models[0] }) : t("popup.serverDefault"));
  model.replaceChildren(new Option(t("choice.presetDefault", { value: fallback }), ""), ...models.map((m) => new Option(m, m)));
  if (settings.nextModel && !models.includes(settings.nextModel)) model.append(new Option(t("choice.notListed", { value: settings.nextModel }), settings.nextModel));
  model.value = settings.nextModel;
  model.disabled = !models.length && !settings.nextModel;
  renderReaders();
  renderSiteChoices();
  const err = $("choices-error");
  err.hidden = !error;
  err.textContent = error ? t("popup.listError", { error }) : "";
}

/** A select of "Preset default (…)" plus choices; extra options (like "None") go after the default. */
function fillSelect(id: string, presetValue: string, options: [string, string][], value: string): void {
  const select = $<HTMLSelectElement>(id);
  select.replaceChildren(new Option(t("choice.presetDefault", { value: presetValue === "none" ? t("choice.noneValue") : presetValue }), ""), ...options.map(([v, label]) => new Option(label, v)));
  select.value = options.some(([v]) => v === value) ? value : "";
  select.disabled = !options.length;
}

/** The job panel's "Remember for this site": those choices replace Next jobs on this site, until forgotten. */
function renderSiteChoices(): void {
  const line = $("site-choices");
  const own = tab?.host ? settings.siteChoices[tab.host] : undefined;
  line.hidden = !own;
  if (!own || !tab?.host) return;
  const host = tab.host;
  const name = presets.find((p) => p.key === (own.nextPreset || presets[0]?.key))?.name ?? t("popup.defaultPreset");
  const parts = [name, own.nextModel, own.nextDetector, own.nextOcrA, own.nextOcrB].filter(Boolean);
  line.replaceChildren(`${t("popup.siteChoices", { host, choices: parts.join(" · ") })} `);
  const forget = el("a", undefined, t("popup.forget"));
  forget.href = "#";
  forget.addEventListener("click", (ev) => {
    ev.preventDefault();
    const sites = { ...settings.siteChoices };
    delete sites[host];
    saveSettings({ siteChoices: sites });
  });
  line.append(forget);
}

/** Detector & OCR: each slot's choices, and a one-line summary of what new jobs will use. */
function renderReaders(): void {
  const preset = presets.find((p) => p.key === (settings.nextPreset || presets[0]?.key));
  const ocr = slots.ocr.map((name) => [name, modelLabel(name)] as [string, string]);
  const presetC = preset && preset.ocr_c && preset.ocr_c_mode !== "off" ? preset.ocr_c : "none";
  const C_MODES = cModes();
  fillSelect("detector", preset?.detector ?? "?", slots.detectors.map((n) => [n, modelLabel(n)]), settings.nextDetector);
  fillSelect("ocr-a", preset?.ocr_a ?? "?", ocr, settings.nextOcrA);
  fillSelect("ocr-b", preset?.ocr_b ?? "none", [["none", t("choice.none")], ...ocr], settings.nextOcrB);
  fillSelect("ocr-c", presetC, [["none", t("choice.none")], ...ocr], settings.nextOcrC);
  fillSelect("ocr-c-mode", C_MODES[preset?.ocr_c_mode ?? ""] ?? t("cmode.off"), Object.entries(C_MODES), settings.nextOcrCMode);
  $<HTMLSelectElement>("ocr-c-mode").disabled = settings.nextOcrC === "none" || (!settings.nextOcrC && presetC === "none");

  // what new jobs will actually use
  const det = settings.nextDetector || preset?.detector;
  const a = settings.nextOcrA || preset?.ocr_a;
  const b = settings.nextOcrB === "none" ? null : settings.nextOcrB || preset?.ocr_b;
  const c = settings.nextOcrC === "none" ? null : settings.nextOcrC || (presetC === "none" ? null : presetC);
  const changed = settings.nextDetector || settings.nextOcrA || settings.nextOcrB || settings.nextOcrC || settings.nextOcrCMode;
  $("readers-summary").textContent = preset
    ? `${det} · ${[a, b].filter(Boolean).join(" + ")}${c ? ` · C ${c}` : ""}${changed ? t("popup.changed") : ""}`
    : "";
}

function render(): void {
  applyPageTheme(settings.theme);
  applyPopupWidth(settings.popupWidth);
  document.body.classList.toggle("is-off", !settings.enabled);
  $<HTMLInputElement>("enabled").checked = settings.enabled;
  $("off").hidden = settings.enabled;
  $("on").hidden = !settings.enabled;
  $("pause").hidden = !settings.enabled;
  $("snip").hidden = !settings.enabled || restrictedTab;
  $("canvas").hidden = !settings.enabled || restrictedTab || !settings.canvasPages || !canvasPages;
  $("canvas-test").hidden = !settings.enabled || !settings.diagnostics; // settings → Advanced → diagnostics
  if (!settings.enabled) return;
  renderStatus();
  renderRestricted();
  renderJobs();
  renderDisplay();
}

// ------------------------------------------------------------ controls

$<HTMLInputElement>("enabled").addEventListener("change", (ev) => {
  saveSettings({ enabled: (ev.target as HTMLInputElement).checked });
});
$("snip").addEventListener("click", async () => {
  // the popup closes first, so the selection (and any screenshot) is of the page alone
  const reply = send("snip/start", {});
  window.close();
  await reply;
});
// ▣ Canvas: the popup closes, the canvas pages get their badges and notes on the page
$("canvas").addEventListener("click", async () => {
  const button = $<HTMLButtonElement>("canvas");
  button.disabled = true;
  const reply = await send("canvas/translate", {});
  if (reply.ok) {
    window.close();
    return;
  }
  button.disabled = false;
  button.title = reply.message;
});
// diagnostics: the popup stays open only to show a problem; the report appears on the page
$("canvas-test").addEventListener("click", async () => {
  const button = $<HTMLButtonElement>("canvas-test");
  button.disabled = true;
  const reply = await send("canvas/probe-page", {});
  if (reply.ok) {
    window.close();
    return;
  }
  button.disabled = false;
  button.textContent = t("popup.cantRunHere");
  button.title = reply.message;
});
$("pause").addEventListener("click", () => {
  send("queue/pause", { paused: !$("pause").dataset.paused });
});
for (const [id, key] of [
  ["notes-mode", "notesMode"], ["note-size", "noteSize"], ["note-position", "notePosition"], ["theme", "theme"],
] as const) {
  $(id).addEventListener("click", (ev) => {
    const v = (ev.target as HTMLElement).dataset.v;
    if (!v) return;
    saveSettings({ [key]: v } as Partial<Settings>); // v is one of the buttons' data-v values: a valid choice
  });
}
for (const [id, key] of [
  ["detector", "nextDetector"], ["ocr-a", "nextOcrA"], ["ocr-b", "nextOcrB"], ["ocr-c", "nextOcrC"], ["ocr-c-mode", "nextOcrCMode"],
] as const) {
  $<HTMLSelectElement>(id).addEventListener("change", (ev) => {
    saveSettings({ [key]: (ev.target as HTMLSelectElement).value } as Partial<Settings>);
  });
}
$<HTMLInputElement>("show-original").addEventListener("change", (ev) => {
  saveSettings({ showOriginal: (ev.target as HTMLInputElement).checked });
});
// while dragging: open pages follow the slider
$<HTMLInputElement>("note-opacity").addEventListener("input", (ev) => {
  const value = noteOpacity((ev.target as HTMLInputElement).value);
  $("note-opacity-value").textContent = `${value}%`;
  saveSettings({ noteOpacity: value });
});
$<HTMLSelectElement>("site-auto").addEventListener("change", (ev) => {
  if (!tab?.host) return;
  const value = (ev.target as HTMLSelectElement).value;
  const sites = { ...settings.autoShowSites };
  if (value === "follow") delete sites[tab.host];
  else sites[tab.host] = value as "on" | "off";
  saveSettings({ autoShowSites: sites });
});
$<HTMLSelectElement>("site-hover").addEventListener("change", (ev) => {
  if (!tab?.host) return;
  const value = (ev.target as HTMLSelectElement).value;
  const sites = { ...settings.hoverButtonSites };
  if (value === "follow") delete sites[tab.host];
  else sites[tab.host] = value as "on" | "off";
  saveSettings({ hoverButtonSites: sites });
});
$<HTMLSelectElement>("source").addEventListener("change", (ev) => {
  saveSettings({ nextSource: (ev.target as HTMLSelectElement).value });
});
$<HTMLSelectElement>("target").addEventListener("change", (ev) => {
  saveSettings({ nextTarget: (ev.target as HTMLSelectElement).value });
});
$<HTMLSelectElement>("preset").addEventListener("change", (ev) => {
  const value = (ev.target as HTMLSelectElement).value;
  saveSettings({ nextPreset: value === presets[0]?.key ? "" : value });
});
$<HTMLSelectElement>("model").addEventListener("change", (ev) => {
  saveSettings({ nextModel: (ev.target as HTMLSelectElement).value });
});
$("collapsed").addEventListener("click", () => {
  showCollapsed = true;
  render();
});
$("settings").addEventListener("click", (e) => {
  e.preventDefault();
  browser.runtime.openOptionsPage();
  window.close();
});

browser.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  // another language's texts (the background stores them when the setting changes)
  if (textKeys("popup").some((k) => k in changes)) syncTexts("popup", await browser.storage.local.get(textKeys("popup")));
  settings = await getSettings();
  render();
  renderChoices($("choices-error").hidden ? null : $("choices-error").textContent);
  if (Object.keys(changes).some((k) => k.startsWith("next") || k === "siteChoices")) checkModels();
});

// ------------------------------------------------------------ start

// Everything that waits on the backend or the page starts at once and fills in as it arrives: the live view (status
// and jobs), the Next jobs choices and the canvas count no longer wait for each other.
(async () => {
  let ready = false; // settings are loaded: render() can run
  const port = browser.runtime.connect({ name: "popup" });
  port.onMessage.addListener((message) => {
    state = message as PopupState;
    if (ready) render();
  });
  const choicesReply = send("choices/get", {});
  const [loaded, texts] = await getSettingsWith(textKeys("popup"));
  settings = loaded;
  syncTexts("popup", texts); // the kept copy was stale (or missing): the page's texts again
  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  if (active?.id != null) {
    let host: string | null = null;
    try {
      const url = new URL(active.url ?? "");
      if (/^https?:$/.test(url.protocol)) host = url.hostname;
    } catch {
      // no address (a browser page)
    }
    tab = { id: active.id, host };
    restrictedTab = !(await browser.tabs.sendMessage(active.id, { type: "ping", payload: {} }).catch(() => false));
  }
  ready = true;
  render();
  if (!restrictedTab && settings.enabled && settings.canvasPages) {
    send("canvas/find", {}).then(({ count }) => {
      canvasPages = count;
      if (canvasPages) render();
    }).catch(() => undefined);
  }
  const modelsChecked = checkModels(); // needs the tab's site (its own choices), known from here
  const choices = await choicesReply;
  presets = choices.presets;
  slots = choices.slots;
  models = choices.models;
  defaultTarget = choices.defaultTarget;
  renderChoices(choices.error);
  render();
  await modelsChecked;
})();
