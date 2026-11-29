// Names people see for the backend's models and choices (popup's Next jobs, the job panel). A model the backend
// lists that isn't here shows as its own name.
export const MODEL_LABELS: Record<string, string> = {
  ctbd: "ctbd: text and bubbles (finds the most)",
  ctd: "ctd: comic-text-detector",
  magi: "magi: slower; orders panels itself",
  none: "None: the whole snip is one block (for ordinary text)",
  nar_small: "nar-small: fast manga OCR",
  hayai: "Hayai",
  paddleocr_vl_manga: "PaddleOCR-VL for manga",
  paddleocr_vl: "PaddleOCR-VL 1.6",
  ppocr: "PP-OCRv6 medium: small, also on CPU",
  qwen3_vl_2b: "Qwen3-VL 2B: many languages, larger",
  mineru_pro: "MinerU2.5-Pro: document OCR",
};

export const C_MODES: Record<string, string> = { on_disagreement: "Where A and B disagree", always: "Every note" };

export function modelLabel(name: string): string {
  return MODEL_LABELS[name] ?? name;
}
