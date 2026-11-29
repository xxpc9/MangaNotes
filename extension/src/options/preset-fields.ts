// The presets editor's fields, grouped. The backend validates every save with the same Preset
// model jobs use, so this list only decides what's shown and how; a field left at "Default" follows the base preset.
// No runtime imports (the tests run it directly): display names come in through the Context.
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
  label: string;
  kind: FieldKind;
  hint?: string;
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

export const GROUPS: { title: string; fields: FieldDef[] }[] = [
  {
    title: "Detector and OCR",
    fields: [
      { key: "detector", label: "Detector", kind: "select", options: (c) => c.slots.detectors.map((n) => [n, c.label(n)]) },
      { key: "reading_order", label: "Reading order", kind: "select", options: () => [["rows", "Rows (right to left for vertical text)"], ["magi", "Magi's panel order"]] },
      { key: "ocr_a", label: "OCR A", kind: "select", options: ocr },
      { key: "ocr_b", label: "OCR B", kind: "select", options: (c) => [[NULL, "None"], ...ocr(c)] },
      { key: "ocr_c", label: "OCR C", kind: "select", options: (c) => [[NULL, "None"], ...ocr(c)] },
      { key: "ocr_c_mode", label: "C reads", kind: "select", options: (c) => [...Object.entries(c.cModes), ["off", "Never"]] },
      { key: "crop_padding", label: "Crop padding (px)", kind: "number", step: 1 },
      { key: "snip_merge_split_lines", label: "Join split lines in snips", kind: "bool" },
      { key: "ctbd_confidence", label: "ctbd confidence", kind: "number", step: 0.05, hint: "0 to 1; lower finds more, including false text" },
      { key: "ctd_detect_size", label: "ctd detect size (px)", kind: "number", step: 64 },
      { key: "hayai_max_num_patches", label: "Hayai patches", kind: "select", options: () => [["256", "256"], ["384", "384"], ["512", "512"]] },
      { key: "magi_speakers", label: "Magi speaker hints", kind: "bool" },
    ],
  },
  {
    title: "Translation",
    fields: [
      {
        key: "addons", label: "Add-ons", kind: "list",
        hint: "Prompt files (.txt) in backend/prompts/local and backend/prompts/addons",
        options: (c) => [[NONE, "None"], ...c.addons.map((a) => [a, a] as [string, string])],
      },
      { key: "llm_model", label: "LLM model", kind: "select", options: (c) => [[NULL, "First the server lists"], ...c.models.map((m) => [m, m] as [string, string])] },
      { key: "llm_profile", label: "LLM profile", kind: "select", options: (c) => c.profiles.map((p) => [p, p]) },
      { key: "llm_profile_auto", label: "Pick the profile from the model id", kind: "bool" },
      {
        key: "thinking", label: "Thinking", kind: "select",
        hint: "Off / On use the profile's values and ask the engine; some engines only take it in their own settings",
        options: () => [["engine", "The LLM server decides (detected)"], ["off", "Off"], ["on", "On"]],
      },
      { key: "temperature", label: "Temperature", kind: "number", step: 0.05, hint: "Blank: the profile's" },
      { key: "top_p", label: "Top-p", kind: "number", step: 0.05, hint: "Blank: the profile's" },
      { key: "max_tokens", label: "Max tokens", kind: "number", step: 500 },
      { key: "structured_output", label: "Ask for structured JSON", kind: "bool" },
      { key: "retry_missing", label: "Retry notes the reply left out", kind: "bool" },
      {
        key: "prompt_version", label: "Prompt version", kind: "select",
        hint: "translate_system_<version>.txt in backend/prompts/local and backend/prompts",
        options: (c) => c.promptVersions.map((v) => [v, v]),
      },
    ],
  },
  {
    title: "Image input",
    fields: [
      { key: "send_image", label: "Send the page image to the LLM", kind: "bool", hint: "Needs a model with vision" },
      { key: "image_max_side", label: "Longest side (px)", kind: "number", step: 100 },
      { key: "send_image_format", label: "Format", kind: "select", options: () => [["jpeg", "JPEG"], ["png", "PNG"]] },
    ],
  },
  {
    title: "Advanced",
    fields: [
      { key: "extra_request_fields", label: "Extra request fields (JSON)", kind: "json", hint: "Merged into each LLM request, e.g. engine-specific options" },
    ],
  },
];

/** How a value reads as "Default (…)". */
export function show(value: unknown): string {
  if (value === null || value === undefined) return "none";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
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
      if (!Number.isFinite(n)) throw new Error(`${def.label}: not a number`);
      return n;
    }
    case "json":
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error(`${def.label}: not valid JSON`);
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
