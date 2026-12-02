// The settings page's own English texts, on top of the popup's (./ui.ts). Only the settings page imports this.
import { registerEnglish, type Locale } from "./index.ts";
import { settings as en } from "./settings/en.ts";
import "./ui.ts";

registerEnglish(en);

/**
 * Each language's own name, as the settings page's language picker shows it (so anyone can find their own). Here, not
 * in ./index.ts, so the page script, the background and the popup don't carry it.
 */
export const LOCALE_NAMES: Record<Locale, string> = {
  en: "English", "zh-CN": "简体中文", "zh-TW": "繁體中文", ja: "日本語", ko: "한국어", es: "Español",
  "pt-BR": "Português (Brasil)", fr: "Français", de: "Deutsch", it: "Italiano", ru: "Русский", uk: "Українська",
  ro: "Română", id: "Bahasa Indonesia", ms: "Bahasa Melayu", fil: "Filipino", vi: "Tiếng Việt", th: "ไทย",
  hi: "हिन्दी", ar: "العربية",
};

export * from "./ui.ts";
