// Job languages: picked per job (the popup's Next jobs, or the job panel), never per preset or per site. Sent as
// POST /jobs meta.languages.
import { t } from "../i18n/index.ts";

export interface Language {
  name: string; // as the LLM reads it, e.g. "Traditional Chinese (繁體中文)"
  notes: string; // extra instructions when translating into it ("" = none)
}

export const AUTO = "auto"; // source language: the LLM tells it from the text

/** The starting list; the user adds, removes and annotates entries in settings → Languages. */
export const DEFAULT_LANGUAGES: Language[] = [
  "English", "Simplified Chinese (简体中文)", "Traditional Chinese (繁體中文)", "Japanese (日本語)", "Korean (한국어)",
  "Spanish (Español)", "Portuguese (Português)", "French (Français)", "German (Deutsch)", "Italian (Italiano)",
  "Russian (Русский)", "Indonesian (Bahasa Indonesia)", "Vietnamese (Tiếng Việt)", "Thai (ไทย)", "Arabic (العربية)",
  "Hindi (हिन्दी)", "Malay (Bahasa Melayu)", "Filipino (Tagalog)", "Ukrainian (Українська)", "Romanian (Română)",
].map((name) => ({ name, notes: "" }));

/** A job's language pick: source "auto" or a name; target "" = the backend's default (English). */
export interface LanguagePick {
  source: string;
  target: string;
}

export interface JobLanguages {
  source_language: string;
  target_language?: string;
  language_notes?: string;
}

/** The languages a job is sent with. A chosen target carries its notes from the list; "" leaves the backend's. */
export function jobLanguages(pick: LanguagePick, list: Language[]): JobLanguages {
  const out: JobLanguages = { source_language: pick.source.trim() || AUTO };
  if (pick.target.trim()) {
    out.target_language = pick.target.trim();
    out.language_notes = list.find((l) => l.name === out.target_language)?.notes.trim() ?? "";
  }
  return out;
}

/** Dropdown entries for a language select: the list's names, plus the current value if it's no longer listed. */
export function languageOptions(list: Language[], current: string): [string, string][] {
  const options = list.map((l) => [l.name, l.name] as [string, string]);
  if (current && current !== AUTO && !list.some((l) => l.name === current)) options.push([current, `${current} (not listed now)`]);
  return options;
}

/** The list after an edit in settings: names trimmed, blanks dropped, the first of any duplicate kept. */
export function cleanLanguages(list: Language[]): Language[] {
  const seen = new Set<string>();
  const out: Language[] = [];
  for (const l of list) {
    const name = l.name.trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key) || key === AUTO) continue;
    seen.add(key);
    out.push({ name, notes: l.notes.trim() });
  }
  return out;
}

/** "Korean → English" for a result's recorded languages (Auto shows as "Auto"); "" when none was recorded. */
export function languagesLabel(source: string | null | undefined, target: string | null | undefined): string {
  if (!target) return "";
  const short = (name: string) => name.replace(/\s*\(.*\)\s*$/, "") || name;
  return `${!source || source === AUTO ? t("lang.auto") : short(source)} → ${short(target)}`;
}
