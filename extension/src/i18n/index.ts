// The extension's own interface languages (not the languages notes are translated from and into: those are picked per
// job and sent to the LLM). English is the master copy and the only language built into the code. Every other
// language is a data file in the package (texts/<locale>.json, written by build.mjs); the background reads the chosen
// one once and keeps its texts in storage, where the page script, the popup and the settings page pick them up. So
// each part holds English plus at most one language, however many languages there are. A text the chosen language
// lacks falls back to English, so nothing shows blank.
// No browser imports: the tests run this directly.
import { page as en } from "./page/en.ts";
import type { popup as popupEn } from "./popup/en.ts";
import type { settings as settingsEn } from "./settings/en.ts";

// Adding a language: its code here and its own name in LOCALE_NAMES (./settings.ts), its three text files (page/, popup/, settings/:
// copies of en.ts, translated, plus the extra counted forms its plural rules use) and its manifest texts
// (manifest.ts); a right-to-left language also goes in RTL_LOCALES. The build, the language picker and the browser
// language match follow from this list; the tests check every text is there.
export const LOCALES = [
  "en", "zh-CN", "zh-TW", "ja", "ko", "es", "pt-BR", "fr", "de", "it", "ru", "uk", "ro",
  "id", "ms", "fil", "vi", "th", "hi", "ar",
] as const;
export type Locale = (typeof LOCALES)[number];
/** The setting: "auto" follows the browser's language. */
export type UiLanguage = "auto" | Locale;

/** The languages written right to left: the extension's pages and its page layer turn around for them. */
const RTL_LOCALES: readonly Locale[] = ["ar"];

/** Other codes a browser may give for one of the languages (Firefox's Tagalog is our Filipino). */
const ALIASES: Record<string, Locale> = { tl: "fil" };

/**
 * A counted text's extra forms: English has key_one and key_other; a language whose plural rules have more (Russian's
 * few and many, Arabic's zero, two, few and many) adds them as key_few and so on.
 */
export type PluralForms<K> = K extends `${infer B}_one` ? `${B}_${"zero" | "two" | "few" | "many"}` : never;

export type PageKey = keyof typeof en;
export type PopupKey = keyof typeof popupEn;
export type SettingsKey = keyof typeof settingsEn;
export type Key = PageKey | PopupKey | SettingsKey;
type Params = Record<string, string | number>;

/** One language's texts as kept in storage: the chosen language, the extension version that wrote them, the texts. */
export interface StoredTexts {
  locale: Locale;
  version: string;
  texts: Record<string, string>;
}

/**
 * storage.local keys, one per group of texts: the page script's and background's; the popup's (the settings page uses
 * them too); the settings page's own. Each part of the extension reads only the groups it shows.
 */
export const TEXTS_PAGE = "textsPage";
export const TEXTS_POPUP = "textsPopup";
export const TEXTS_SETTINGS = "textsSettings";
export const TEXT_GROUPS = { page: TEXTS_PAGE, popup: TEXTS_POPUP, settings: TEXTS_SETTINGS } as const;

const english: Partial<Record<Key, string>> = { ...en };
let chosen: Partial<Record<Key, string>> = {};
let locale: Locale = "en";
/** The current language's plural rules (the browser's own), made on its first counted text. */
let plurals: Intl.PluralRules | null = null;

/** Adds English texts (the popup's from ./ui.ts, the settings page's from ./settings.ts). */
export function registerEnglish(texts: Partial<Record<Key, string>>): void {
  Object.assign(english, texts);
}

/** The language shown from now on, with its texts (English needs none). */
export function setTexts(l: Locale, texts: Partial<Record<Key, string>> = {}): void {
  locale = l;
  chosen = l === "en" ? {} : texts;
  plurals = null;
}

export function getLocale(): Locale {
  return locale;
}

/** The current language's writing direction, for a dir attribute. */
export function textDirection(): "ltr" | "rtl" {
  return RTL_LOCALES.includes(locale) ? "rtl" : "ltr";
}

/** Stored texts if they're usable, else null (then English shows). */
export function validTexts(stored: unknown): StoredTexts | null {
  const s = stored as Partial<StoredTexts> | null | undefined;
  return s && (LOCALES as readonly string[]).includes(s.locale ?? "") && s.texts && typeof s.texts === "object" ? (s as StoredTexts) : null;
}

/** Shows the stored texts (several parts of one language may be given), or English when there are none. */
export function useStoredTexts(...parts: unknown[]): void {
  const valid = parts.map(validTexts).filter((p): p is StoredTexts => !!p);
  if (!valid.length) return setTexts("en");
  setTexts(valid[0].locale, Object.assign({}, ...valid.filter((p) => p.locale === valid[0].locale).map((p) => p.texts)));
}

/** The browser's own interface language ("" when it can't be read). */
export function browserLanguage(): string {
  const g = globalThis as { browser?: { i18n?: { getUILanguage?(): string } }; chrome?: { i18n?: { getUILanguage?(): string } } };
  try {
    return g.browser?.i18n?.getUILanguage?.() ?? g.chrome?.i18n?.getUILanguage?.() ?? globalThis.navigator?.language ?? "";
  } catch {
    return "";
  }
}

/**
 * The language a browser language tag picks: the same tag, else Chinese by script or region (Traditional for Hant,
 * Taiwan, Hong Kong, Macau), else the same language in any region ("es-MX" picks "es"), else English.
 */
export function localeFor(tag: string): Locale {
  const t = tag.toLowerCase().replace(/_/g, "-");
  const exact = LOCALES.find((l) => l.toLowerCase() === t);
  if (exact) return exact;
  if (t.startsWith("zh")) return /-(hant|tw|hk|mo)\b/.test(t) ? "zh-TW" : "zh-CN";
  const base = t.split("-")[0];
  return ALIASES[base] ?? LOCALES.find((l) => l.toLowerCase() === base || l.toLowerCase().startsWith(`${base}-`)) ?? "en";
}

/** The setting's language: its own pick, or the browser's language for "auto" (and anything unknown). */
export function resolveLocale(setting: string | undefined, browserTag = browserLanguage()): Locale {
  return (LOCALES as readonly string[]).includes(setting ?? "") ? (setting as Locale) : localeFor(browserTag);
}

/**
 * Fills {placeholders}. In a right-to-left language each value is isolated (Unicode FSI…PDI, invisible), so an
 * English message, a URL or a file path inside an Arabic sentence keeps its own direction and punctuation.
 */
function fill(text: string, params?: Params): string {
  if (!params) return text;
  const [open, close] = RTL_LOCALES.includes(locale) ? ["⁨", "⁩"] : ["", ""];
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? `${open}${params[name]}${close}` : m));
}

/** A text in the current language, its {placeholders} filled in. */
export function t(key: Key, params?: Params): string {
  return fill(chosen[key] ?? english[key] ?? key, params);
}

type PluralBase = { [K in Key]: K extends `${infer B}_one` ? (`${B}_other` extends Key ? B : never) : never }[Key];

/**
 * A counted text: the form the language's plural rules pick for n (English: key_one for exactly 1, else key_other;
 * Russian: key_one, key_few, key_many…), else key_other; {n} is the count.
 */
export function tp(base: PluralBase, n: number, params?: Params): string {
  const form = locale === "en" ? (n === 1 ? "one" : "other") : (plurals ??= new Intl.PluralRules(locale)).select(n);
  const key = `${base}_${form}`;
  return t((key in chosen || key in english ? key : `${base}_other`) as Key, { n, ...params });
}

/** The stages a job goes through, as its badge, chip and the popup name them. */
export function stageName(stage: string): string {
  const key = `stage.${stage}` as Key;
  return key in english ? t(key) : stage;
}
