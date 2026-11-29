// Options → Presets: built-in presets are shown read-only with Duplicate; the user's own can be edited, renamed and
// deleted. A field left at "Default" follows the built-in preset it's based on; the backend validates every save.
import type { PresetInfo } from "../shared/api";
import { C_MODES, modelLabel } from "../shared/labels";
import { send } from "../shared/messages";
import { getSettings, saveSettings } from "../shared/settings";
import { formatField, GROUPS, NONE, NULL, parseField, show, type Context, type FieldDef } from "./preset-fields";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

let presets: PresetInfo[] = [];
let context: Context = {
  slots: { detectors: [], ocr: [] }, models: [], profiles: [], addons: [], promptVersions: [], label: modelLabel, cModes: C_MODES,
};
let editing: string | null = null;

async function load(): Promise<void> {
  const reply = await send("choices/get", {});
  presets = reply.presets;
  const { slots, models, profiles, addons, promptVersions } = reply;
  context = { slots, models, profiles, addons, promptVersions, label: modelLabel, cModes: C_MODES };
  const list = $("presets-list");
  if (reply.error && !presets.length) {
    list.replaceChildren(el("p", "bad", reply.error));
    return;
  }
  renderList();
}

function summary(p: PresetInfo): string {
  return [p.detector, [p.ocr_a, p.ocr_b].filter(Boolean).join(" + "), p.ocr_c && p.ocr_c_mode !== "off" ? `C ${p.ocr_c}` : "", p.llm_model ?? ""]
    .filter(Boolean).join(" · ");
}

function renderList(): void {
  const table = el("table", "models");
  for (const p of presets) {
    const row = table.insertRow();
    const name = row.insertCell();
    name.append(p.name, el("small", undefined, p.builtin ? "Built-in (read-only)" : `Yours, based on ${presets.find((b) => b.key === p.base)?.name ?? p.base}`));
    row.insertCell().append(el("small", undefined, summary(p)));
    const actions = row.insertCell();
    actions.style.whiteSpace = "nowrap";
    const dup = el("button", undefined, "Duplicate");
    dup.addEventListener("click", async () => {
      dup.disabled = true;
      const reply = await send("presets/save", { base: p.key, name: `${p.name} copy` });
      if (!reply.ok) return showError(reply.message);
      await load();
      openEditor(reply.preset.key);
    });
    actions.append(dup);
    if (!p.builtin) {
      const edit = el("button", undefined, "Edit");
      edit.addEventListener("click", () => openEditor(p.key));
      const del = el("button", undefined, "Delete");
      del.addEventListener("click", async () => {
        if (del.dataset.confirm !== "1") {
          del.dataset.confirm = "1";
          del.textContent = "Confirm delete";
          del.classList.add("danger");
          return;
        }
        const reply = await send("presets/delete", { key: p.key });
        if (!reply.ok) return showError(reply.message);
        await forgetPresetInSettings(p.key);
        if (editing === p.key) closeEditor();
        await load();
      });
      actions.append(" ", edit, " ", del);
    }
  }
  $("presets-list").replaceChildren(table);
}

/** Choices that named a deleted preset go back to the default preset. */
async function forgetPresetInSettings(key: string): Promise<void> {
  const s = await getSettings();
  const sites = Object.fromEntries(Object.entries(s.siteChoices).map(([host, c]) => [host, c.nextPreset === key ? { ...c, nextPreset: "" } : c]));
  await saveSettings({ siteChoices: sites, ...(s.nextPreset === key ? { nextPreset: "" } : {}) });
}

function showError(message: string): void {
  const box = $("preset-error");
  box.textContent = message;
  box.hidden = false;
}

function control(def: FieldDef, baseValue: unknown, value: unknown): HTMLElement {
  const current = formatField(def, value);
  const defaultLabel = `Default (${show(baseValue)})`;
  let input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  if (def.kind === "select" || def.kind === "bool" || def.kind === "list") {
    const options: [string, string][] = def.kind === "bool" ? [["on", "On"], ["off", "Off"]] : def.options!(context);
    if (current && current !== NULL && current !== NONE && !options.some(([v]) => v === current)) {
      options.push([current, `${current} (not listed now)`]);
    }
    input = el("select");
    input.append(new Option(defaultLabel, ""), ...options.map(([v, label]) => new Option(label, v)));
  } else if (def.kind === "textarea" || def.kind === "json") {
    input = el("textarea");
    input.rows = def.kind === "json" ? 4 : 2;
    input.placeholder = `${defaultLabel}${def.kind === "json" ? ", e.g. {}" : ""}`;
  } else {
    input = el("input");
    input.type = def.kind === "number" ? "number" : "text";
    if (def.step) input.step = String(def.step);
    input.placeholder = defaultLabel;
  }
  input.value = current;
  input.dataset.field = def.key;
  return input;
}

function openEditor(key: string): void {
  const p = presets.find((x) => x.key === key);
  if (!p || p.builtin) return;
  editing = key;
  const base = presets.find((x) => x.key === p.base);
  const form = $("preset-editor");
  form.hidden = false;
  $("preset-error").hidden = true;
  $("preset-editor-title").textContent = `Edit "${p.name}"`;
  $<HTMLInputElement>("preset-name").value = p.name;
  $("preset-base").textContent = `Based on ${base?.name ?? p.base}. Fields left at Default follow it.`;
  const groups = $("preset-groups");
  groups.replaceChildren();
  for (const group of GROUPS) {
    const fieldset = el("fieldset");
    fieldset.append(el("legend", undefined, group.title));
    const grid = el("div", "field");
    for (const def of group.fields) {
      const label = el("label", undefined, def.label);
      if (def.hint) label.append(el("small", "hint", def.hint));
      grid.append(label, control(def, base?.values[def.key], p.fields[def.key]));
    }
    fieldset.append(grid);
    groups.append(fieldset);
  }
  form.scrollIntoView({ block: "start" });
}

function closeEditor(): void {
  editing = null;
  $("preset-editor").hidden = true;
}

async function saveEditor(): Promise<void> {
  if (!editing) return;
  const fields: Record<string, unknown> = {};
  try {
    for (const group of GROUPS) {
      for (const def of group.fields) {
        const input = document.querySelector<HTMLInputElement>(`[data-field="${def.key}"]`);
        const value = parseField(def, input?.value.trim() ?? "");
        if (value !== undefined) fields[def.key] = value;
      }
    }
  } catch (e) {
    return showError((e as Error).message);
  }
  const save = $<HTMLButtonElement>("preset-save");
  save.disabled = true;
  const reply = await send("presets/save", { key: editing, name: $<HTMLInputElement>("preset-name").value.trim(), fields });
  save.disabled = false;
  if (!reply.ok) return showError(reply.message);
  $("preset-error").hidden = true;
  await load();
  openEditor(reply.preset.key);
  $("preset-saved").textContent = "Saved";
  window.setTimeout(() => ($("preset-saved").textContent = ""), 2000);
}

/** Load the list again (the backend's address or token changed). */
export function reloadPresets(): Promise<void> {
  return load();
}

export function initPresets(): void {
  $("preset-save").addEventListener("click", () => saveEditor());
  $("preset-close").addEventListener("click", () => closeEditor());
  load();
}
