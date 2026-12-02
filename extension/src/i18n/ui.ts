// The extension pages' texts (the toolbar popup and the settings page) and filling a page's marked elements with them.
// This registers the popup's English texts; the settings page adds its own through ./settings.ts, so the popup
// doesn't carry them. Other languages come from storage (written by the background), and each page keeps a copy in
// the extension's localStorage so it shows the language before it's first drawn (storage is only readable later).
import { getLocale, registerEnglish, setTexts, t, TEXT_GROUPS, textDirection, validTexts, type Key, type Locale } from "./index.ts";
import { popup as en } from "./popup/en.ts";

registerEnglish(en);

/** The README's install steps: where someone who found the extension in a store gets the backend. */
export const INSTALL_GUIDE_URL = "https://github.com/xxpc9/MangaNotes#install";

/** Which extension page: the groups of texts it shows (the settings page uses some of the popup's too). */
export type PageKind = "popup" | "settings";
const GROUPS: Record<PageKind, string[]> = {
  popup: [TEXT_GROUPS.page, TEXT_GROUPS.popup],
  settings: [TEXT_GROUPS.page, TEXT_GROUPS.popup, TEXT_GROUPS.settings],
};

/** The storage keys a page reads its language's texts from. */
export function textKeys(kind: PageKind): string[] {
  return GROUPS[kind];
}

const RICH = /(<(?:strong|b|code)>.*?<\/(?:strong|b|code)>)/;

/** Puts a text into an element; <strong>, <b> and <code> in it become those elements (nothing else is markup). */
export function setRich(el: HTMLElement, text: string): void {
  el.replaceChildren();
  for (const part of text.split(RICH)) {
    const m = /^<(strong|b|code)>(.*)<\/\1>$/.exec(part);
    if (m) el.append(Object.assign(document.createElement(m[1]), { textContent: m[2] }));
    else if (part) el.append(part);
  }
}

/**
 * Fills the page's marked elements in the current language: data-i18n (the text), data-i18n-title,
 * data-i18n-placeholder and data-i18n-aria-label. Can run again after the language changes.
 */
export function localizePage(root: ParentNode = document): void {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("[data-i18n]"))) setRich(el, t(el.dataset.i18n as Key));
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("[data-i18n-title]"))) el.title = t(el.dataset.i18nTitle as Key);
  for (const el of Array.from(root.querySelectorAll<HTMLInputElement>("[data-i18n-placeholder]"))) el.placeholder = t(el.dataset.i18nPlaceholder as Key);
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("[data-i18n-aria-label]"))) el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel as Key));
  document.documentElement.lang = getLocale();
  document.documentElement.dir = textDirection();
}

/** localStorage: the page's copy of its language's texts, one JSON string ("" = English). */
const copyKey = (kind: PageKind) => `mn-texts-${kind}`;

/** A copy as texts to show: [language, texts] (all its groups must be of one language). */
function fromCopy(copy: string): [Locale, Record<string, string>] {
  try {
    const parts = (JSON.parse(copy) as unknown[]).map(validTexts);
    if (parts[0] && parts.every((p) => p && p.locale === parts[0]!.locale)) {
      return [parts[0].locale, Object.assign({}, ...parts.map((p) => p!.texts))];
    }
  } catch {
    // no copy, or not readable: English
  }
  return ["en", {}];
}

function readCopy(kind: PageKind): string {
  try {
    return localStorage.getItem(copyKey(kind)) ?? "";
  } catch {
    return ""; // no localStorage: English until storage is read
  }
}

/** Before the page is first drawn: the language of its kept copy, then the page's texts. */
export function bootTexts(kind: PageKind): void {
  setTexts(...fromCopy(readCopy(kind)));
  localizePage();
}

/**
 * The language's texts as kept in storage now (read with browser.storage.local.get(textKeys(kind))): updates the copy
 * and the page's texts when they changed. True when the language or its texts changed.
 */
export function syncTexts(kind: PageKind, stored: Record<string, unknown>): boolean {
  const parts = GROUPS[kind].map((key) => validTexts(stored[key]));
  const complete = parts.every((p) => p && p.locale === parts[0]!.locale);
  const copy = complete ? JSON.stringify(parts) : "";
  if (copy === readCopy(kind)) return false;
  try {
    if (copy) localStorage.setItem(copyKey(kind), copy);
    else localStorage.removeItem(copyKey(kind));
  } catch {
    // as above
  }
  setTexts(...fromCopy(copy));
  localizePage();
  return true;
}
