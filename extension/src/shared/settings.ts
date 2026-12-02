// Extension-side settings in storage.local.
import browser from "webextension-polyfill";
import type { UiLanguage } from "../i18n/index.ts";
import { AUTO, DEFAULT_LANGUAGES, type Language } from "./languages";

export type NotesMode = "hover" | "always" | "off";
export type NoteSize = "S" | "M" | "L" | "XL" | "XXL";
/** Which side of its text box a note opens on first (content/placement.ts); auto: toward the image's nearer edge. */
export type NotePosition = "auto" | "right" | "left" | "below" | "above";
export type Theme = "system" | "light" | "dark";
export type PopupWidth = "compact" | "wide" | "large";
export type OcrCMode = "" | "always" | "on_disagreement";

export interface Settings {
  backendUrl: string;
  token: string;
  enabled: boolean; // the popup's On/Off switch: off, pages are untouched in this browser
  autoShow: boolean; // show saved notes on images as pages load
  autoShowSites: Record<string, "on" | "off">; // per-site override by host name; missing = follow autoShow
  notesMode: NotesMode;
  showOriginal: boolean;
  noteSize: NoteSize;
  noteOpacity: number; // the note box's background, NOTE_OPACITY_MIN–100 (%); its text stays solid
  notePosition: NotePosition;
  uiLanguage: UiLanguage; // the extension's own language (settings → Display); "auto" follows the browser's
  theme: Theme; // the extension's own look (popup, settings, notes): follow the system, or always light/dark
  popupWidth: PopupWidth; // the toolbar popup's width (settings page only: set once)
  nextPreset: string; // for new jobs; "" = the backend's default preset
  nextModel: string; // for new jobs; "" = the preset's model, else the first one the LLM server lists
  // For new jobs, each "" = the preset's own. Model names come from the backend (GET /presets).
  nextDetector: string;
  nextOcrA: string;
  nextOcrB: string; // "none" = no second reader
  nextOcrC: string; // "none" = no third reader
  nextOcrCMode: OcrCMode;
  /** The job panel's "Remember for this site": by host name, replacing the Next jobs choices there. */
  siteChoices: Record<string, Pick<Settings, "nextPreset" | "nextModel" | "nextDetector" | "nextOcrA" | "nextOcrB" | "nextOcrC" | "nextOcrCMode">>;
  minTranslateAll: number; // "Translate all images on this page" skips images smaller than this (natural px, each side)
  hoverButton: boolean; // the hover button (off by default); it shows on images at least minTranslateAll in size
  hoverButtonSites: Record<string, "on" | "off">; // per-site override by host name; missing = follow hoverButton
  canvasPages: boolean; // readers that draw pages on a <canvas>: off, canvases are left alone everywhere
  canvasSites: string[]; // sites (host names) where a canvas page was translated: only there are canvases looked up
  diagnostics: boolean; // settings → Advanced: the Canvas test (popup button, right-click item) for sites that misbehave
  // Languages: picked per job (popup's Next jobs, the job panel), never per preset or per site.
  nextSource: string; // "auto" = the LLM tells it from the text; else a language name
  nextTarget: string; // "" = the backend's default (English); else a language name
  languages: Language[]; // the dropdowns' list (settings → Languages), each with its own notes
}

export const DEFAULTS: Settings = {
  backendUrl: "http://127.0.0.1:47800",
  token: "",
  enabled: true,
  autoShow: true,
  autoShowSites: {},
  notesMode: "hover",
  showOriginal: true,
  noteSize: "M",
  noteOpacity: 100,
  notePosition: "auto",
  uiLanguage: "auto",
  theme: "system",
  popupWidth: "compact",
  nextPreset: "",
  nextModel: "",
  nextDetector: "",
  nextOcrA: "",
  nextOcrB: "",
  nextOcrC: "",
  nextOcrCMode: "",
  siteChoices: {},
  minTranslateAll: 300,
  hoverButton: false,
  hoverButtonSites: {},
  canvasPages: true,
  canvasSites: [],
  diagnostics: false,
  nextSource: AUTO,
  nextTarget: "",
  languages: DEFAULT_LANGUAGES,
};

/** Is the extension's look dark now? */
export function isDark(theme: Theme): boolean {
  return theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
}

/**
 * Extension pages (popup, settings): the theme as data-theme on <html>, which common.css reads. A copy goes to the
 * extension's localStorage for ui/theme-boot.ts, which applies it before the next page is first drawn.
 */
export function applyPageTheme(theme: Theme): void {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem("mn-theme", theme);
  } catch {
    // no localStorage: pages show the system theme until the setting loads
  }
}

/** The toolbar popup's width, and the copy ui/theme-boot.ts applies before the popup is first drawn. */
export function applyPopupWidth(width: PopupWidth): void {
  const px = POPUP_WIDTH[width] ?? POPUP_WIDTH.compact;
  document.documentElement.style.setProperty("--mn-popup-width", `${px}px`);
  try {
    localStorage.setItem("mn-popup-width", String(px));
  } catch {
    // as above
  }
}

/** The toolbar popup's width in px per choice (browsers cap popups at about 800 px). */
export const POPUP_WIDTH: Record<PopupWidth, number> = { compact: 360, wide: 480, large: 640 };

/** How much each note size scales the popup's text and width (M is the original look). */
export const NOTE_SCALE: Record<NoteSize, number> = { S: 0.875, M: 1, L: 1.25, XL: 1.5, XXL: 2 };

/** Note opacity's lowest value: a faint hint of the box stays, so it still reads as a note. */
export const NOTE_OPACITY_MIN = 10;

/** A stored or typed opacity as a whole percent in NOTE_OPACITY_MIN–100 (anything unreadable: 100). */
export function noteOpacity(value: unknown): number {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(100, Math.max(NOTE_OPACITY_MIN, n)) : 100;
}

export async function getSettings(): Promise<Settings> {
  const stored = await browser.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...(stored as Partial<Settings>) };
}

/** The settings and some other stored values (e.g. the interface language's texts), in one storage read. */
export async function getSettingsWith(extra: string[]): Promise<[Settings, Record<string, unknown>]> {
  const stored = await browser.storage.local.get([...Object.keys(DEFAULTS), ...extra]);
  const values = Object.fromEntries(extra.map((key) => [key, stored[key]]));
  for (const key of extra) delete stored[key];
  return [{ ...DEFAULTS, ...(stored as Partial<Settings>) }, values];
}

export async function saveSettings(changes: Partial<Settings>): Promise<void> {
  await browser.storage.local.set(changes);
}

/** Calls back with the settings that changed (new values only). */
export function onSettingsChanged(callback: (changes: Partial<Settings>) => void): void {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const out: Partial<Record<keyof Settings, unknown>> = {};
    for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
      if (key in changes) out[key] = changes[key].newValue ?? DEFAULTS[key];
    }
    if (Object.keys(out).length) callback(out as Partial<Settings>);
  });
}

/** Is auto-show on for this host name? The per-site choice wins over the global switch. */
export function autoShowFor(settings: Pick<Settings, "autoShow" | "autoShowSites">, host: string): boolean {
  const site = settings.autoShowSites[host];
  return site ? site === "on" : settings.autoShow;
}

/** Is the hover button on for this host name? The per-site choice wins over the global switch. */
export function hoverButtonFor(settings: Pick<Settings, "hoverButton" | "hoverButtonSites">, host: string): boolean {
  const site = settings.hoverButtonSites[host];
  return site ? site === "on" : settings.hoverButton;
}

/** "http://127.0.0.1:47800/" and "127.0.0.1:47800" both become "http://127.0.0.1:47800". */
export function normalizeUrl(url: string): string {
  url = url.trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(url) ? url : `http://${url}`;
}
