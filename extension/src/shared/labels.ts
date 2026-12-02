// Names people see for the backend's models and choices (popup's Next jobs, the job panel). A model the backend
// lists that isn't here shows as its own name.
import { t, type PageKey } from "../i18n/index.ts";

const MODEL_LABELS: Record<string, PageKey | string> = {
  ctbd: "model.ctbd",
  ctd: "model.ctd",
  magi: "model.magi",
  none: "model.none",
  nar_small: "model.nar_small",
  hayai: "Hayai",
  paddleocr_vl_manga: "model.paddleocr_vl_manga",
  paddleocr_vl: "PaddleOCR-VL 1.6",
  ppocr: "model.ppocr",
  qwen3_vl_2b: "model.qwen3_vl_2b",
  mineru_pro: "model.mineru_pro",
};

/** What OCR C reads, by its value: [value, label] in the current language. */
export function cModes(): Record<string, string> {
  return { on_disagreement: t("cmode.on_disagreement"), always: t("cmode.always") };
}

export function modelLabel(name: string): string {
  const label = MODEL_LABELS[name];
  if (!label) return name;
  return label.startsWith("model.") ? t(label as PageKey) : label;
}
