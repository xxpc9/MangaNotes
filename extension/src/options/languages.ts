// Options → Languages: From / Into for new jobs (the same settings as the popup's), and the list the dropdowns show,
// each language with its own notes. Edits save when a field loses focus.
import browser from "webextension-polyfill";
import { t } from "../i18n/index.ts";
import { send } from "../shared/messages";
import { AUTO, cleanLanguages, languageOptions, type Language } from "../shared/languages";
import { getSettings, saveSettings, type Settings } from "../shared/settings";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let defaultTarget = "";

function fill(select: HTMLSelectElement, first: [string, string], options: [string, string][], value: string): void {
  select.replaceChildren(new Option(first[1], first[0]), ...options.map(([v, label]) => new Option(label, v)));
  select.value = value;
}

function renderPicks(s: Settings): void {
  fill($("lang-source"), [AUTO, t("opt.autoLong")], languageOptions(s.languages, s.nextSource), s.nextSource || AUTO);
  fill($("lang-target"), ["", t("lang.backendDefault", { language: defaultTarget || "English" })], languageOptions(s.languages, s.nextTarget), s.nextTarget);
}

function flash(text: string): void {
  const saved = $("lang-saved");
  saved.textContent = text;
  window.setTimeout(() => (saved.textContent = ""), 2000);
}

/** The list as it stands in the form. */
function readList(): Language[] {
  return Array.from($("lang-list").querySelectorAll<HTMLElement>(".lang-row")).map((row) => ({
    name: row.querySelector<HTMLInputElement>("input")!.value,
    notes: row.querySelector<HTMLTextAreaElement>("textarea")!.value,
  }));
}

async function saveList(list: Language[]): Promise<void> {
  await saveSettings({ languages: cleanLanguages(list) });
  flash(t("common.saved"));
}

function renderList(list: Language[]): void {
  const box = $("lang-list");
  const rows = list.map((l, i) => {
    const row = document.createElement("div");
    row.className = "field lang-row";
    const name = document.createElement("input");
    name.type = "text";
    name.value = l.name;
    name.maxLength = 100;
    name.placeholder = t("opt.langName");
    name.setAttribute("aria-label", t("opt.langName"));
    const right = document.createElement("div");
    right.className = "row";
    const notes = document.createElement("textarea");
    notes.rows = 1;
    notes.value = l.notes;
    notes.maxLength = 4000;
    notes.placeholder = t("opt.langNotes");
    notes.setAttribute("aria-label", t("opt.langNotesFor", { name: l.name || t("opt.thisLanguage") }));
    notes.style.flex = "1";
    const remove = document.createElement("button");
    remove.textContent = t("common.remove");
    remove.addEventListener("click", () => saveList(readList().filter((_, j) => j !== i)));
    right.append(notes, remove);
    for (const field of [name, notes]) field.addEventListener("change", () => saveList(readList()));
    row.append(name, right);
    return row;
  });
  box.replaceChildren(...rows);
}

export async function initLanguages(): Promise<void> {
  const s = await getSettings();
  renderPicks(s);
  renderList(s.languages);
  $<HTMLSelectElement>("lang-source").addEventListener("change", (ev) => saveSettings({ nextSource: (ev.target as HTMLSelectElement).value }));
  $<HTMLSelectElement>("lang-target").addEventListener("change", (ev) => saveSettings({ nextTarget: (ev.target as HTMLSelectElement).value }));
  $("lang-add").addEventListener("click", () => {
    renderList([...readList(), { name: "", notes: "" }]);
    $("lang-list").querySelector<HTMLInputElement>(".lang-row:last-child input")?.focus();
  });
  browser.storage.onChanged.addListener(async (changes, area) => {
    if (area !== "local" || !["nextSource", "nextTarget", "languages"].some((k) => k in changes)) return;
    const now = await getSettings();
    renderPicks(now);
    // keep what's being typed: the list redraws only when no field in it has focus
    if (!$("lang-list").contains(document.activeElement)) renderList(now.languages);
  });
  await reloadLanguages();
}

/** Ask the backend for its default target language again (its address or token changed). */
export async function reloadLanguages(): Promise<void> {
  const choices = await send("choices/get", {});
  defaultTarget = choices.defaultTarget;
  renderPicks(await getSettings());
}
