import browser from "webextension-polyfill";
import { browserLanguage, LOCALES, localeFor, t, tp, type UiLanguage } from "../i18n/index.ts";
import { bootTexts, LOCALE_NAMES, syncTexts, textKeys } from "../i18n/settings.ts";
import type { BackendModelSettings, ModelInfo, SiteStorage, StorageInfo } from "../shared/api";
import { send } from "../shared/messages";
import { applyPageTheme, getSettings, getSettingsWith, noteOpacity, normalizeUrl, saveSettings, type NotePosition, type NoteSize, type NotesMode, type PopupWidth, type Theme } from "../shared/settings";
import { renderStatus } from "../ui/status-view";
import { initLanguages, reloadLanguages } from "./languages";
import { initPresets, reloadPresets } from "./presets";

const ORIGINS = ["<all_urls>", "http://127.0.0.1/*"];

bootTexts("settings"); // the page's texts in the extension's language, before it's first drawn

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const url = $<HTMLInputElement>("url");
const token = $<HTMLInputElement>("token");
const show = $<HTMLButtonElement>("show");
const save = $<HTMLButtonElement>("save");
const saved = $<HTMLSpanElement>("saved");
const result = $<HTMLDivElement>("result");
const permissions = $<HTMLElement>("permissions");

// Firefox lets users withhold host permissions, so check and offer to grant them.
async function checkPermissions(): Promise<void> {
  permissions.hidden = await browser.permissions.contains({ origins: ORIGINS });
}

$<HTMLButtonElement>("grant").addEventListener("click", async () => {
  await browser.permissions.request({ origins: ORIGINS });
  await checkPermissions();
});

show.addEventListener("click", () => {
  const hidden = token.type === "password";
  token.type = hidden ? "text" : "password";
  show.textContent = t(hidden ? "opt.hide" : "opt.show");
});

/** Tests the address and token in the form; true when the backend answered. */
async function test(): Promise<boolean> {
  result.replaceChildren(Object.assign(document.createElement("p"), { className: "muted", textContent: t("common.testing") }));
  const reply = await send("backend/test", { url: normalizeUrl(url.value), token: token.value.trim() });
  renderStatus(result, reply);
  return reply.ok;
}

save.addEventListener("click", async () => {
  save.disabled = true;
  try {
    url.value = normalizeUrl(url.value);
    token.value = token.value.trim();
    await saveSettings({ backendUrl: url.value, token: token.value });
    saved.textContent = t("common.saved");
    // the sections below read from the backend too: load them again with the new address and token
    if (await test()) refreshBackendSections();
  } finally {
    save.disabled = false;
  }
});

// ------------------------------------------------------------ LLM server
// Stored by the backend (it talks to the LLM), else its local default. The key is write-only: the backend only
// says whether one is set. Local by default; any other address shows a warning, and the toolbar status says so too.

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const llmUrl = $<HTMLInputElement>("llm-url");
const llmKey = $<HTMLInputElement>("llm-key");
const llmKeyHint = $<HTMLParagraphElement>("llm-key-hint");
const llmRemote = $<HTMLParagraphElement>("llm-remote");
const llmSave = $<HTMLButtonElement>("llm-save");
const llmReset = $<HTMLButtonElement>("llm-reset");
const llmSaved = $<HTMLSpanElement>("llm-saved");
const llmResult = $<HTMLDivElement>("llm-result");

function isRemote(address: string): boolean {
  try {
    return !LOCAL_HOSTS.has(new URL(address).hostname);
  } catch {
    return false; // not an address yet
  }
}

function llmMessage(text: string, bad = false): void {
  llmResult.replaceChildren(Object.assign(document.createElement("p"), { className: bad ? "bad" : "muted", textContent: text }));
}

llmUrl.addEventListener("input", () => (llmRemote.hidden = !isRemote(llmUrl.value.trim())));
for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>(".llm-shortcuts button"))) {
  b.addEventListener("click", () => {
    llmUrl.value = b.dataset.url ?? "";
    llmUrl.dispatchEvent(new Event("input"));
  });
}

async function showLlm(): Promise<void> {
  const reply = await send("backend/settings", {});
  const ready = reply.ok && !!reply.llm;
  for (const el of [llmSave, llmReset, $<HTMLButtonElement>("llm-key-remove")]) el.disabled = !ready;
  if (!reply.ok || !reply.llm) {
    llmMessage(reply.ok ? t("opt.llmTooOld") : t("opt.notReachable", { error: reply.message }), true);
    return;
  }
  const s = reply.llm;
  llmUrl.value = s.base_url;
  llmRemote.hidden = !s.remote;
  // elsewhere and plain http: what's sent (and the API key) isn't encrypted on the way
  $("llm-plain").hidden = !s.remote || !/^http:/i.test(s.base_url);
  llmKey.value = "";
  llmKey.placeholder = t(s.api_key_set ? "opt.keySet" : "opt.noKey");
  $<HTMLButtonElement>("llm-key-remove").disabled = !s.api_key_set;
  llmReset.disabled = !s.from_settings;
  llmKeyHint.textContent = t("opt.keyHint", { url: s.default_base_url });
}

async function testLlm(): Promise<void> {
  llmMessage(t("common.testing"));
  const reply = await send("llm/models", {});
  if (!reply.ok) return llmMessage(t("opt.notReachable", { error: reply.message }), true);
  if (reply.error) return llmMessage(t("opt.notConnected", { error: reply.error }), true);
  const n = reply.models.length;
  llmMessage(tp("opt.connected", n, { list: n ? `: ${reply.models.slice(0, 5).join(", ")}${n > 5 ? ", …" : ""}` : "" }));
}

async function changeLlm(changes: { llm_base_url?: string; llm_api_key?: string; llm_reset?: boolean }): Promise<void> {
  llmSave.disabled = true;
  try {
    const reply = await send("backend/settings", changes);
    if (!reply.ok) return llmMessage(reply.message, true);
    llmSaved.textContent = t("common.saved");
    window.setTimeout(() => (llmSaved.textContent = ""), 2000);
    await showLlm();
    await testLlm();
  } finally {
    llmSave.disabled = false;
  }
}

llmSave.addEventListener("click", () => {
  const changes: { llm_base_url: string; llm_api_key?: string } = { llm_base_url: llmUrl.value.trim() };
  if (llmKey.value.trim()) changes.llm_api_key = llmKey.value.trim();
  changeLlm(changes);
});
$<HTMLButtonElement>("llm-key-remove").addEventListener("click", () => changeLlm({ llm_api_key: "" }));
llmReset.addEventListener("click", () => changeLlm({ llm_reset: true }));

// ------------------------------------------------------------ Display

const notesMode = $<HTMLSelectElement>("notes-mode");
const noteSize = $<HTMLSelectElement>("note-size");
const autoShow = $<HTMLSelectElement>("auto-show");
const theme = $<HTMLSelectElement>("theme");
const hoverButton = $<HTMLSelectElement>("hover-button");
hoverButton.addEventListener("change", () => saveSettings({ hoverButton: hoverButton.value === "on" }));
const minAll = $<HTMLSelectElement>("min-all");
minAll.addEventListener("change", () => saveSettings({ minTranslateAll: Number(minAll.value) }));
theme.addEventListener("change", () => saveSettings({ theme: theme.value as Theme }));
notesMode.addEventListener("change", () => saveSettings({ notesMode: notesMode.value as NotesMode }));
noteSize.addEventListener("change", () => saveSettings({ noteSize: noteSize.value as NoteSize }));
const popupWidth = $<HTMLSelectElement>("popup-width");
popupWidth.addEventListener("change", () => saveSettings({ popupWidth: popupWidth.value as PopupWidth }));
const notePosition = $<HTMLSelectElement>("note-position");
notePosition.addEventListener("change", () => saveSettings({ notePosition: notePosition.value as NotePosition }));
const opacity = $<HTMLInputElement>("note-opacity");
const opacityValue = $("note-opacity-value");
opacity.addEventListener("input", () => {
  const value = noteOpacity(opacity.value);
  opacityValue.textContent = `${value}%`;
  saveSettings({ noteOpacity: value });
});
autoShow.addEventListener("change", () => saveSettings({ autoShow: autoShow.value === "on" }));
const canvasPages = $<HTMLSelectElement>("canvas-pages");
canvasPages.addEventListener("change", () => saveSettings({ canvasPages: canvasPages.value === "on" }));
const diagnostics = $<HTMLInputElement>("diagnostics");
diagnostics.addEventListener("change", () => saveSettings({ diagnostics: diagnostics.checked }));
// the extension's own language: "auto" (the browser's, named) or one of the languages, each by its own name
const uiLanguage = $<HTMLSelectElement>("ui-language");
function fillUiLanguage(): void {
  const value = uiLanguage.value;
  uiLanguage.replaceChildren(
    new Option(t("opt.uiLanguageAuto", { name: LOCALE_NAMES[localeFor(browserLanguage())] }), "auto"),
    ...LOCALES.map((l) => new Option(LOCALE_NAMES[l], l)),
  );
  if (value) uiLanguage.value = value;
}
fillUiLanguage();
uiLanguage.addEventListener("change", () => saveSettings({ uiLanguage: uiLanguage.value as UiLanguage }));

async function showDisplay(): Promise<void> {
  const s = await getSettings();
  notesMode.value = s.notesMode;
  noteSize.value = s.noteSize;
  notePosition.value = s.notePosition;
  popupWidth.value = s.popupWidth;
  opacity.value = String(noteOpacity(s.noteOpacity));
  opacityValue.textContent = `${opacity.value}%`;
  autoShow.value = s.autoShow ? "on" : "off";
  theme.value = s.theme;
  minAll.value = String(s.minTranslateAll);
  hoverButton.value = s.hoverButton ? "on" : "off";
  canvasPages.value = s.canvasPages ? "on" : "off";
  diagnostics.checked = s.diagnostics;
  uiLanguage.value = s.uiLanguage;
  applyPageTheme(s.theme);
}
browser.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  // another language's texts (the background stores them when the setting changes): the whole page again, as its
  // sections were drawn in the old one
  if (textKeys("settings").some((k) => k in changes) && syncTexts("settings", await browser.storage.local.get(textKeys("settings")))) {
    return location.reload();
  }
  showDisplay();
});

// ------------------------------------------------------------ Models (detectors and OCR; never the LLM)

const modelsList = $<HTMLDivElement>("models-list");
const modelsNote = $<HTMLSpanElement>("models-note");
const autoDownload = $<HTMLInputElement>("auto-download");
const offline = $<HTMLInputElement>("offline");
const unloadBeforeTranslate = $<HTMLInputElement>("unload-before-translate");
// Each switch is one of the backend's settings (its database), saved as soon as it changes.
const SWITCHES: [HTMLInputElement, keyof BackendModelSettings][] = [
  [autoDownload, "auto_download"], [offline, "offline"], [unloadBeforeTranslate, "unload_before_translate"],
];
for (const [box, key] of SWITCHES) {
  box.addEventListener("change", async () => {
    box.disabled = true;
    const reply = await send("backend/settings", { [key]: box.checked });
    box.disabled = false;
    if (!reply.ok) {
      modelsNote.textContent = reply.message;
      box.checked = !box.checked;
    } else if (key === "offline") {
      showModels(); // the Download buttons come and go with it
    }
  });
}

async function showModelSettings(): Promise<void> {
  const reply = await send("backend/settings", {});
  if (!reply.ok) return;
  unloadBeforeTranslate.checked = reply.unload_before_translate;
  unloadBeforeTranslate.disabled = false;
}
// the Models list's groups, in this order
const ROLES = {
  detector: "opt.roleDetector", ocr: "opt.roleOcr", support: "opt.roleSupport",
} as const;
let modelsTimer: number | undefined;

function mb(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;
}

function cell(text: string, small?: string): HTMLTableCellElement {
  const td = document.createElement("td");
  td.textContent = text;
  if (small) td.append(Object.assign(document.createElement("small"), { textContent: small }));
  return td;
}

async function showModels(): Promise<void> {
  window.clearTimeout(modelsTimer);
  const reply = await send("models/get", {});
  if (!reply.ok) {
    modelsList.replaceChildren(Object.assign(document.createElement("p"), { className: "bad", textContent: reply.message }));
    return;
  }
  let busy = false;
  const titles = Object.fromEntries(reply.models.map((m) => [m.name, m.title]));
  // one table per kind: detectors, OCR readers, then the files other models need
  const sections: HTMLElement[] = [];
  const tables: Record<string, HTMLTableElement> = {};
  for (const role of Object.keys(ROLES)) {
    if (!reply.models.some((m) => m.role === role)) continue;
    const table = document.createElement("table");
    table.className = "models";
    const head = table.createTHead().insertRow();
    for (const h of [t("opt.colModel"), t("opt.colWhat"), t("opt.colSize"), t("opt.colStatus"), ""]) head.append(Object.assign(document.createElement("th"), { textContent: h }));
    tables[role] = table;
    sections.push(Object.assign(document.createElement("h3"), { textContent: t(ROLES[role as keyof typeof ROLES]) }), table);
  }
  for (const m of reply.models) {
    const row = (tables[m.role] ?? tables.support).insertRow();
    // support files say which model needs them ("Needed by Hayai"); the others, which presets use them
    const usedBy = m.required_by.length
      ? t("opt.neededBy", { names: m.required_by.map((n) => titles[n] ?? n).join(", ") })
      : m.used_by.length ? t("opt.usedBy", { names: m.used_by.join(", ") }) : "";
    row.append(cell(m.title, m.source), cell(m.description, usedBy), cell(m.size_bytes ? mb(m.size_bytes) : t("common.lessThanMB")));
    const status = document.createElement("td");
    const action = document.createElement("td");
    const d = m.download;
    if (d && !d.done) {
      busy = true;
      status.textContent = t("common.downloading", { percent: Math.round(d.fraction * 100) });
    } else if (d?.error) {
      status.append(Object.assign(document.createElement("span"), { className: "bad", textContent: d.error }));
    } else {
      status.textContent = m.status === "downloaded" ? t("opt.downloaded") : m.status === "partial" ? t("opt.partly", { size: mb(m.missing_bytes) }) : t("opt.notDownloaded");
      status.className = m.status === "downloaded" ? "ok" : "";
    }
    if (m.status !== "downloaded" && !(d && !d.done) && !reply.offline) {
      const button = document.createElement("button");
      // pressing it is the confirmation: it names the size; the source is in the Model column
      button.textContent = t(d?.error ? "common.tryAgain" : "common.download", { size: m.missing_bytes ? mb(m.missing_bytes) : t("common.lessThanMB") });
      button.addEventListener("click", async () => {
        button.disabled = true;
        await send("models/download", { name: m.name });
        showModels();
      });
      action.append(button);
    }
    row.append(status, action);
  }
  modelsList.replaceChildren(...sections);
  autoDownload.checked = reply.auto_download;
  autoDownload.disabled = reply.offline;
  offline.checked = reply.offline;
  offline.disabled = false;
  const OFFLINE_NOTE = t("opt.offlineNote");
  if (reply.offline) modelsNote.textContent = OFFLINE_NOTE;
  else if (modelsNote.textContent === OFFLINE_NOTE) modelsNote.textContent = ""; // other notes (downloads) stay
  $<HTMLButtonElement>("models-needed").disabled = reply.offline;
  if (busy) modelsTimer = window.setTimeout(showModels, 1000);
}

// First press: say what would download and how big; second press (now "Confirm download (…)") downloads it.
const neededButton = $<HTMLButtonElement>("models-needed");
let pendingNeeded: ModelInfo[] | null = null;
neededButton.addEventListener("click", async () => {
  if (pendingNeeded) {
    const names = pendingNeeded;
    pendingNeeded = null;
    neededButton.textContent = t("opt.downloadNeeded");
    modelsNote.textContent = t("opt.downloadingNames", { names: names.map((m) => m.title).join(", ") });
    for (const m of names) await send("models/download", { name: m.name });
    showModels();
    return;
  }
  const { missing } = await send("models/needed", {});
  if (!missing.length) {
    modelsNote.textContent = t("opt.allDownloaded");
    return;
  }
  pendingNeeded = missing;
  const total = missing.reduce((sum, m) => sum + m.missing_bytes, 0);
  modelsNote.textContent = t("opt.needsFrom", { names: missing.map((m) => m.title).join(", ") });
  neededButton.textContent = t("opt.confirmDownload", { size: mb(total) });
});

// ------------------------------------------------------------ Keyboard shortcuts
// The browser's own extension shortcuts (manifest "commands"), none with a key by default. Firefox lets the extension
// set them here; Chrome only in its own page, chrome://extensions/shortcuts.

const SHORTCUT_TITLES = {
  "translate-here": "sc.translateHere",
  "translate-canvases": "sc.translateCanvases",
  "toggle-notes": "sc.toggleNotes",
  snip: "menu.snip",
} as const;

/** A pressed key combination in the browser's format ("Alt+Shift+T"), or null while only modifiers are held. */
function comboOf(ev: KeyboardEvent): string | null {
  const named: Record<string, string> = {
    ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", " ": "Space", ",": "Comma", ".": "Period",
    Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown", Insert: "Insert", Delete: "Delete",
  };
  let key = named[ev.key] ?? "";
  if (!key && /^F([1-9]|1[0-2])$/.test(ev.key)) key = ev.key;
  if (!key && /^Key[A-Z]$/.test(ev.code)) key = ev.code.slice(3);
  if (!key && /^Digit[0-9]$/.test(ev.code)) key = ev.code.slice(5);
  if (!key) return null;
  const mods = [ev.ctrlKey && "Ctrl", ev.altKey && "Alt", ev.metaKey && "Command", ev.shiftKey && "Shift"].filter(Boolean);
  return [...mods, key].join("+");
}

async function showShortcuts(): Promise<void> {
  const list = $<HTMLDivElement>("shortcut-list");
  const commands = await browser.commands.getAll();
  const editable = __BROWSER__ === "firefox";
  $("shortcut-note").textContent = t(editable ? "opt.shortcutsFirefox" : "opt.shortcutsChrome");
  list.replaceChildren();
  const box = document.createElement("div");
  box.className = "field";
  for (const c of commands) {
    if (!c.name || !(c.name in SHORTCUT_TITLES)) continue;
    const title = t(SHORTCUT_TITLES[c.name as keyof typeof SHORTCUT_TITLES]);
    const label = Object.assign(document.createElement("label"), { textContent: title });
    const row = document.createElement("div");
    row.className = "row";
    const input = Object.assign(document.createElement("input"), { type: "text", value: c.shortcut || "", placeholder: t("opt.shortcutOff"), readOnly: true });
    input.setAttribute("aria-label", t("opt.shortcutKey", { name: title }));
    row.append(input);
    if (editable) {
      const error = Object.assign(document.createElement("small"), { className: "bad" });
      input.addEventListener("keydown", async (ev) => {
        if (ev.key === "Tab" || ev.key === "Escape") return;
        ev.preventDefault();
        const combo = comboOf(ev);
        if (!combo) return;
        try {
          await browser.commands.update({ name: c.name!, shortcut: combo });
          error.textContent = "";
          input.value = combo;
        } catch (e) {
          error.textContent = t("opt.notPossible", { error: (e as Error).message });
        }
      });
      const clear = Object.assign(document.createElement("button"), { textContent: t("common.clear") });
      clear.addEventListener("click", async () => {
        await browser.commands.update({ name: c.name!, shortcut: "" }).catch(() => browser.commands.reset(c.name!));
        error.textContent = "";
        showShortcuts();
      });
      row.append(clear, error);
    }
    box.append(label, row);
  }
  if (!editable) {
    const open = Object.assign(document.createElement("button"), { textContent: t("opt.openChromeShortcuts") });
    open.addEventListener("click", () => browser.tabs.create({ url: "chrome://extensions/shortcuts" }));
    box.append(document.createElement("span"), open);
  }
  list.append(box);
}

// ------------------------------------------------------------ Advanced → Storage and Clear all

const storageBox = $<HTMLDivElement>("storage");
const clear = $<HTMLButtonElement>("clear");
const dialog = $<HTMLDialogElement>("clear-dialog");
const confirmInput = $<HTMLInputElement>("clear-confirm");
const go = $<HTMLButtonElement>("clear-go");
const clearError = $<HTMLParagraphElement>("clear-error");
const sitesBox = $<HTMLDivElement>("sites");
const CONFIRM_WORD = "CLEAR";
const CONFIRM_PHRASE = "DELETE ALL NOTES"; // what the backend requires
const sitePhrase = (site: string) => `DELETE NOTES FOR ${site}`;
let counts: StorageInfo | null = null;
let busy = false;
let target: SiteStorage | null = null; // the dialog clears this one site, or everything when null
let sites: SiteStorage[] = [];

function size(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function showStorage(): Promise<void> {
  const [reply, status] = await Promise.all([send("storage/get", {}), send("backend/status", { fresh: true })]);
  storageBox.replaceChildren();
  if (!reply.ok) {
    storageBox.append(Object.assign(document.createElement("p"), { className: "bad", textContent: reply.message }));
    clear.disabled = true;
    return;
  }
  counts = reply.storage;
  busy = status.ok && (status.status.queue.queued > 0 || !!status.status.queue.running);
  const list = document.createElement("dl");
  const rows: [string, string][] = [
    [t("opt.database"), size(counts.db_bytes)],
    [t("opt.imagesWithNotes"), String(counts.images)],
    [t("opt.notes"), String(counts.notes)],
    [t("opt.jobHistory"), String(counts.jobs)],
    [t("opt.snips"), String(counts.snips)],
  ];
  for (const [k, v] of rows) list.append(Object.assign(document.createElement("dt"), { textContent: k }), Object.assign(document.createElement("dd"), { textContent: v }));
  storageBox.append(list);
  clear.disabled = false;
  await showSites();
}

async function showSites(): Promise<void> {
  const reply = await send("storage/sites", {});
  if (!reply.ok) {
    sitesBox.replaceChildren(Object.assign(document.createElement("p"), { className: "bad", textContent: reply.message }));
    return;
  }
  sites = reply.sites;
  if (!reply.sites.length) {
    sitesBox.replaceChildren(Object.assign(document.createElement("p"), { className: "muted", textContent: t("opt.noSaved") }));
    return;
  }
  const table = document.createElement("table");
  table.className = "models";
  const head = table.createTHead().insertRow();
  for (const h of [t("opt.colSite"), t("opt.colSaved"), t("opt.colHistory"), ""]) head.append(Object.assign(document.createElement("th"), { textContent: h }));
  for (const s of reply.sites) {
    const row = table.insertRow();
    const site = cell(s.site);
    site.className = "site";
    row.append(
      site,
      cell(`${tp("count.images", s.images)} · ${tp("count.notes", s.notes)}`, s.shared ? t("opt.alsoElsewhere", { images: tp("count.images", s.shared) }) : undefined),
      cell(`${tp("count.jobs", s.jobs)} · ${tp("count.snips", s.snips)}`),
    );
    const action = document.createElement("td");
    const button = Object.assign(document.createElement("button"), { textContent: t("opt.clearSite") });
    button.addEventListener("click", () => openClear(s));
    action.append(button);
    row.append(action);
  }
  sitesBox.replaceChildren(table);
}

$<HTMLDetailsElement>("advanced").addEventListener("toggle", (ev) => {
  if ((ev.target as HTMLDetailsElement).open) showStorage();
});

clear.addEventListener("click", () => openClear(null));

// One dialog for both: Clear all (site null) and Clear notes for one site.
async function openClear(site: SiteStorage | null): Promise<void> {
  await showStorage();
  if (!counts) return;
  if (site) site = sites.find((s) => s.site === site!.site) ?? site; // the counts as of now
  target = site;
  const c = site ?? counts;
  $("clear-title").textContent = site ? t("opt.clearSiteTitle", { site: site.site }) : t("opt.clearTitle");
  go.textContent = t(site ? "opt.deleteSite" : "opt.deleteAll");
  $("clear-summary").textContent = busy
    ? t("opt.busy")
    : t("opt.clearSummary", {
      images: tp("count.images", c.images), notes: tp("count.notes", c.notes), entries: tp("count.entries", c.jobs), snips: tp("count.snips", c.snips),
    }) + (site?.shared ? t("opt.clearShared", { images: tp("count.images", site.shared), site: site.site }) : "");
  confirmInput.value = "";
  confirmInput.disabled = busy;
  go.disabled = true;
  clearError.hidden = true;
  dialog.showModal();
}

confirmInput.addEventListener("input", () => {
  go.disabled = busy || confirmInput.value.trim() !== CONFIRM_WORD;
});
$("clear-cancel").addEventListener("click", () => dialog.close());

go.addEventListener("click", async () => {
  if (confirmInput.value.trim() !== CONFIRM_WORD) return;
  go.disabled = true;
  const reply = target
    ? await send("storage/clear-site", { site: target.site, confirm: sitePhrase(target.site) })
    : await send("storage/clear", { confirm: CONFIRM_PHRASE });
  if (!reply.ok) {
    clearError.textContent = reply.message;
    clearError.hidden = false;
    return;
  }
  dialog.close();
  await showStorage();
});

/** Everything on this page that comes from the backend (after the address or token changes). */
function refreshBackendSections(): void {
  showLlm();
  reloadLanguages();
  reloadPresets();
  showModelSettings();
  showModels();
  if ($<HTMLDetailsElement>("advanced").open) showStorage();
}

// Refresh (top corner): e.g. after starting the backend with this page open. Uses the saved address and token.
const refresh = $<HTMLButtonElement>("refresh");
refresh.addEventListener("click", async () => {
  refresh.disabled = true;
  refresh.textContent = t("opt.refreshing");
  try {
    const settings = await getSettings();
    url.value = settings.backendUrl;
    token.value = settings.token;
    await test();
    refreshBackendSections();
  } finally {
    refresh.disabled = false;
    refresh.textContent = t("opt.refresh");
  }
});

(async () => {
  const [settings, texts] = await getSettingsWith(textKeys("settings"));
  if (syncTexts("settings", texts)) fillUiLanguage(); // the kept copy was stale: the page's texts again, in it
  url.value = settings.backendUrl;
  token.value = settings.token;
  await showDisplay();
  showShortcuts().catch((e) => console.warn("Manga Notes: shortcuts unavailable", e));
  await checkPermissions();
  if (settings.token) await test();
  showLlm();
  initLanguages();
  initPresets();
  showModelSettings();
  await showModels();
  if (location.hash === "#models") $("models").scrollIntoView();
})();
