// The presets editor's fields, grouped. The backend validates every save with the same Preset
// model jobs use, so this list only decides what's shown and how; a field left at "Default" follows the base preset.
// Model display names come in through the Context; labels, hints and group titles are text keys (src/i18n/ui).
import { t, type SettingsKey } from "../i18n/index.ts";
import "../i18n/settings.ts"; // the settings page's texts (these labels are among them)
import type { ModelChoices } from "../shared/api";

export type FieldKind = "select" | "bool" | "number" | "text" | "textarea" | "json" | "list";

export interface Context {
  slots: ModelChoices;
  models: string[]; // the LLM server's
  profiles: string[];
  addons: string[]; // prompt add-ons on this machine (prompts\local and prompts\addons)
  promptVersions: string[]; // prompt versions on this machine (prompts\local and prompts)
  label: (model: string) => string; // shared/labels.ts modelLabel
  cModes: Record<string, string>; // shared/labels.ts C_MODES
}

export interface FieldDef {
  key: string;
  label: SettingsKey;
  kind: FieldKind;
  hint?: SettingsKey;
  step?: number;
  /**
   * select and list (both shown as a dropdown): [value, label]. NULL stands for null (e.g. "no second reader"),
   * NONE for an empty list. A list picks one entry; a saved list of several shows as its own entry.
   */
  options?: (c: Context) => [string, string][];
}

export const NULL = "\u0000null"; // a select option meaning the field is set to null
export const NONE = "\u0000none"; // a list's option meaning the field is set to an empty list

const ocr = (c: Context): [string, string][] => c.slots.ocr.map((n) => [n, c.label(n)]);

export const GROUPS: { title: SettingsKey; fields: FieldDef[] }[] = [
  {
    title: "pf.groupDetector",
    fields: [
      { key: "detector", label: "pf.detector", kind: "select", options: (c) => c.slots.detectors.map((n) => [n, c.label(n)]) },
      { key: "reading_order", label: "pf.readingOrder", kind: "select", options: () => [["rows", t("pf.orderRows")], ["magi", t("pf.orderMagi")]] },
      { key: "ocr_a", label: "pf.ocrA", kind: "select", options: ocr },
      { key: "ocr_b", label: "pf.ocrB", kind: "select", options: (c) => [[NULL, t("choice.none")], ...ocr(c)] },
      { key: "ocr_c", label: "pf.ocrC", kind: "select", options: (c) => [[NULL, t("choice.none")], ...ocr(c)] },
      { key: "ocr_c_mode", label: "pf.cReads", kind: "select", options: (c) => [...Object.entries(c.cModes), ["off", t("pf.never")]] },
      { key: "crop_padding", label: "pf.cropPadding", kind: "number", step: 1 },
      { key: "snip_merge_split_lines", label: "pf.snipMerge", kind: "bool" },
      { key: "ctbd_confidence", label: "pf.ctbdConfidence", kind: "number", step: 0.05, hint: "pf.ctbdConfidenceHint" },
      { key: "ctd_detect_size", label: "pf.ctdSize", kind: "number", step: 64 },
      { key: "hayai_max_num_patches", label: "pf.hayaiPatches", kind: "select", options: () => [["256", "256"], ["384", "384"], ["512", "512"]] },
      { key: "magi_speakers", label: "pf.magiSpeakers", kind: "bool" },
    ],
  },
  {
    title: "pf.groupTranslation",
    fields: [
      {
        key: "addons", label: "pf.addons", kind: "list",
        hint: "pf.addonsHint",
        options: (c) => [[NONE, t("choice.none")], ...c.addons.map((a) => [a, a] as [string, string])],
      },
      { key: "llm_model", label: "pf.llmModel", kind: "select", options: (c) => [[NULL, t("pf.firstListed")], ...c.models.map((m) => [m, m] as [string, string])] },
      { key: "llm_profile", label: "pf.llmProfile", kind: "select", options: (c) => c.profiles.map((p) => [p, p]) },
      { key: "llm_profile_auto", label: "pf.profileAuto", kind: "bool" },
      {
        key: "thinking", label: "pf.thinking", kind: "select",
        hint: "pf.thinkingHint",
        options: () => [["engine", t("pf.thinkingEngine")], ["off", t("common.Off")], ["on", t("common.On")]],
      },
      { key: "temperature", label: "pf.temperature", kind: "number", step: 0.05, hint: "pf.profileValue" },
      { key: "top_p", label: "pf.topP", kind: "number", step: 0.05, hint: "pf.profileValue" },
      { key: "max_tokens", label: "pf.maxTokens", kind: "number", step: 500 },
      { key: "structured_output", label: "pf.structured", kind: "bool" },
      { key: "retry_missing", label: "pf.retryMissing", kind: "bool" },
      {
        key: "prompt_version", label: "pf.promptVersion", kind: "select",
        hint: "pf.promptVersionHint",
        options: (c) => c.promptVersions.map((v) => [v, v]),
      },
    ],
  },
  {
    title: "pf.groupImage",
    fields: [
      { key: "send_image", label: "pf.sendImage", kind: "bool", hint: "pf.sendImageHint" },
      { key: "image_max_side", label: "pf.imageSide", kind: "number", step: 100 },
      { key: "send_image_format", label: "pf.format", kind: "select", options: () => [["jpeg", "JPEG"], ["png", "PNG"]] },
    ],
  },
  {
    title: "pf.groupAdvanced",
    fields: [
      { key: "extra_request_fields", label: "pf.extraFields", kind: "json", hint: "pf.extraFieldsHint" },
    ],
  },
];

/** How a value reads as "Default (…)". */
export function show(value: unknown): string {
  if (value === null || value === undefined) return t("choice.noneValue");
  if (typeof value === "boolean") return t(value ? "common.on" : "common.off");
  if (Array.isArray(value)) return value.length ? value.join(", ") : t("choice.noneValue");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** A control's text → the field's value; undefined: left at default; throws on bad input (shown to the user). */
export function parseField(def: FieldDef, raw: string): unknown {
  if (raw === "") return undefined;
  switch (def.kind) {
    case "bool":
      return raw === "on";
    case "number": {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error(t("pf.notNumber", { label: t(def.label) }));
      return n;
    }
    case "json":
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error(t("pf.notJson", { label: t(def.label) }));
      }
    case "list":
      if (raw === NONE) return [];
      return raw.split(",").map((s) => s.trim()).filter(Boolean);
    case "select":
      if (raw === NULL) return null;
      return def.key === "hayai_max_num_patches" ? Number(raw) : raw;
    default:
      return raw;
  }
}

/** A field's value → the control's text ("" = default). */
export function formatField(def: FieldDef, value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return def.kind === "select" ? NULL : "";
  if (def.kind === "bool") return value ? "on" : "off";
  if (def.kind === "json") return JSON.stringify(value, null, 2);
  if (def.kind === "list") return (value as string[]).length ? (value as string[]).join(", ") : NONE;
  return String(value);
}
