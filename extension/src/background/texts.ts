// The extension's language, background side. Only English is built into the code; every other language is a data file
// in the package (texts/<locale>.json, from build.mjs). When the chosen language (settings → Display) or the
// extension's version changes, the background reads that one file and keeps its texts in storage.local, one entry per
// group (TEXT_GROUPS: the page script's and background's, the popup's, the settings page's). Each part of the extension
// reads only its groups from there, so languages that aren't chosen are never loaded.
import browser from "webextension-polyfill";
import { resolveLocale, setTexts, TEXT_GROUPS, validTexts, type Locale } from "../i18n/index.ts";

type Group = keyof typeof TEXT_GROUPS;
const KEYS = Object.values(TEXT_GROUPS);

/** One language's file: its texts per group. */
type TextsFile = Record<Group, Record<string, string>>;

async function readFile(locale: Locale): Promise<TextsFile> {
  const response = await fetch(browser.runtime.getURL(`texts/${locale}.json`));
  if (!response.ok) throw new Error(`texts/${locale}.json: ${response.status}`);
  return (await response.json()) as TextsFile;
}

/**
 * Makes the stored texts match the language setting, then shows them in the background too (its menus and messages).
 * Reads the language's file only when the stored texts are of another language or another version; English removes
 * them. Anything failing leaves English, never blank.
 */
export async function refreshTexts(setting: string | undefined): Promise<void> {
  const locale = resolveLocale(setting);
  const version = browser.runtime.getManifest().version;
  const stored = await browser.storage.local.get(KEYS);
  if (locale === "en") {
    if (KEYS.some((key) => stored[key])) await browser.storage.local.remove(KEYS);
    setTexts("en");
    return;
  }
  const parts = KEYS.map((key) => validTexts(stored[key]));
  if (parts.every((p) => p && p.locale === locale && p.version === version)) {
    setTexts(locale, parts[0]!.texts); // already stored (parts[0] is the page group): nothing to read or write
    return;
  }
  try {
    const file = await readFile(locale);
    const entries = (Object.entries(TEXT_GROUPS) as [Group, string][]).map(([group, key]) => [key, { locale, version, texts: file[group] }]);
    await browser.storage.local.set(Object.fromEntries(entries));
    setTexts(locale, file.page);
  } catch (e) {
    console.warn("Manga Notes: the interface language's texts couldn't be read; English is shown", e);
    setTexts("en");
  }
}
