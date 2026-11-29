// The preset fields new jobs override, from the popup's Next jobs choices or a site's remembered ones (the job
// panel's "Remember for this site"), sent as POST /jobs meta.preset + meta.overrides. Pure, so it can be tested.
import type { Settings } from "./settings";

export type Choices = Pick<Settings, "nextPreset" | "nextModel" | "nextDetector" | "nextOcrA" | "nextOcrB" | "nextOcrC" | "nextOcrCMode">;

export const CHOICE_KEYS: (keyof Choices)[] = ["nextPreset", "nextModel", "nextDetector", "nextOcrA", "nextOcrB", "nextOcrC", "nextOcrCMode"];

export function pickChoices(s: Choices): Choices {
  return Object.fromEntries(CHOICE_KEYS.map((k) => [k, s[k]])) as Choices;
}

/** A site's remembered choices replace the popup's Next jobs entirely; other sites use the popup's. */
export function choicesFor(s: Choices & { siteChoices: Record<string, Choices> }, host: string): Choices {
  return s.siteChoices[host] ?? pickChoices(s);
}

export function jobOverrides(s: Omit<Choices, "nextPreset">): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (s.nextModel) out.llm_model = s.nextModel;
  if (s.nextDetector) out.detector = s.nextDetector;
  if (s.nextOcrA) out.ocr_a = s.nextOcrA;
  if (s.nextOcrB) out.ocr_b = s.nextOcrB === "none" ? null : s.nextOcrB;
  if (s.nextOcrC === "none") out.ocr_c_mode = "off";
  else {
    if (s.nextOcrC) out.ocr_c = s.nextOcrC;
    if (s.nextOcrCMode) out.ocr_c_mode = s.nextOcrCMode;
  }
  return out;
}

/** "Translate all images on this page": which images qualify (minimum size, default 300 × 300 px). */
export function eligibleForAll(
  img: { naturalWidth: number; naturalHeight: number; rendered: boolean; hasNotes: boolean; busy: boolean },
  minSide: number,
): boolean {
  return img.rendered && !img.hasNotes && !img.busy && img.naturalWidth >= minSide && img.naturalHeight >= minSide;
}

export function hostOf(url: string): string {
  try {
    return /^https?:/i.test(url) ? new URL(url).hostname : "";
  } catch {
    return "";
  }
}
