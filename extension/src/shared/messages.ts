// Typed messages. Extension pages and content scripts talk to the background script, which alone talks to the
// backend; the background script pushes job progress and results to the content script in the image's frame, and
// live state to the toolbar popup over a port.
import browser from "webextension-polyfill";
import type { BackendModelSettings, JobsSnapshot, LlmServerInfo, ModelChoices, ModelInfo, PresetInfo, Result, SiteStorage, SnipBlock, Status, StorageInfo } from "./api";
import type { LanguagePick } from "./languages";
import type { Choices } from "./overrides";

export type Problem = "no-token" | "unauthorized" | "offline" | "error";

export type StatusReply = { ok: true; status: Status } | { ok: false; problem: Problem; message: string };

export type Reply = { ok: true } | { ok: false; message: string };

/** What the per-image badge shows. */
export type BadgeState =
  | { kind: "fetching" }
  | { kind: "waiting" } // held while the backend is offline
  | { kind: "queued"; position: number | null }
  | { kind: "running"; stage: string; detail?: string | null }
  | { kind: "done"; notes: number }
  | { kind: "failed"; message: string }
  | { kind: "none" };

/** The right-clicked image, as the menu needs it. */
export type MenuState =
  | { kind: "new" }
  | { kind: "notes"; hidden: boolean; deleted: number } // deleted: notes the user deleted (restorable)
  | { kind: "queued" }
  | { kind: "running" }
  | { kind: "pending" }; // fetching or waiting for the backend

export type MenuAction = "translate" | "translate-all" | "options" | "toggle" | "rerun" | "forget" | "restore" | "prioritize" | "cancel";

/** What the right-click menu needs from the page: the image's state (null: not on an image) and how many images
 * "Translate all images on this page" would queue. */
export interface MenuInfo {
  state: MenuState | null;
  allCount: number;
  canvas?: boolean; // the right-click was on a canvas page (the menu shows the canvas twins of the image items)
}

/** A job this browser submitted: where its image is, for the popup's thumbnails and "jump to image". */
export interface LocalJob {
  tabId: number;
  frameId: number;
  key: string; // "" when the page can't run the content script
  title: string;
}

/** What the background pushes to an open toolbar popup. */
export interface PopupState {
  status: StatusReply | null;
  snapshot: JobsSnapshot | null;
  thumbs: Record<string, string>; // job id → small JPEG data: URL, in memory only
  mine: Record<string, LocalJob>;
  restricted: Record<number, "working" | "done" | "failed">; // tabs where Translate now ran without the page
}

/** To the background script: each message type with its payload and reply. */
export interface MessageMap {
  /** fresh: ask the backend now (else the last known status, or a fresh one if none). */
  "backend/status": { payload: { fresh?: boolean }; reply: StatusReply };
  "backend/test": { payload: { url: string; token: string }; reply: StatusReply };
  /** Fetch the image (or use bytes the content script read itself) and queue it. Progress arrives by key. */
  "image/translate": {
    payload: {
      key: string; srcUrl: string; pageUrl: string; pageTitle: string; force?: boolean; bytes?: { base64: string; type: string };
      choices?: Choices; // the job panel's; otherwise the site's remembered ones, else the popup's Next jobs
      languages?: LanguagePick; // the job panel's; otherwise the popup's From / Into
      priority?: boolean; // the job panel's Run next
    };
    reply: Reply;
  };
  /** Saved results for image URLs (null where none); empty when the backend can't be reached. */
  "results/lookup": { payload: { urls: string[] }; reply: { results: Record<string, Result | null> } };
  /** Forget: delete one image's saved notes. */
  "image/forget": { payload: { imageId: number }; reply: Reply };
  /** A note's Edit (source: the corrected original text; "" = back to the model's) or Delete/Undo (deleted). */
  "note/edit": { payload: { blockId: number; source?: string; deleted?: boolean }; reply: { ok: true; result: Result } | { ok: false; message: string } };
  /** Save & retranslate: one note again (LLM only); progress and the new result arrive by the image's key. */
  // target: the note's result's language (it's translated again into that one, with that language's notes)
  "note/retranslate": { payload: { key: string; blockId: number; pageTitle: string; target: string | null }; reply: Reply };
  /** Restore deleted notes (the right-click menu). */
  "note/restore": { payload: { imageId: number }; reply: { ok: true; result: Result } | { ok: false; message: string } };
  /** Run next / remove the job that belongs to an image's key. */
  "job/action": { payload: { key: string; action: "prioritize" | "cancel" }; reply: Reply };
  /** Chrome: what's about to be right-clicked, so the menu shows the right items. */
  "menu/state": { payload: MenuInfo; reply: void };
  /** From the popup. */
  "popup/job": { payload: { jobId: string; action: "prioritize" | "cancel" | "reveal" }; reply: Reply };
  "queue/pause": { payload: { paused: boolean }; reply: Reply };
  "choices/get": {
    payload: {};
    reply: {
      presets: PresetInfo[]; slots: ModelChoices; profiles: string[]; addons: string[]; promptVersions: string[];
      models: string[]; error: string | null;
      defaultTarget: string; // the backend's target language when none is picked (English)
    };
  };
  /** Presets editor: create (base: duplicate it) or update (key) one of the user's presets. */
  "presets/save": {
    payload: { key?: string; base?: string; name?: string; fields?: Record<string, unknown> };
    reply: { ok: true; preset: PresetInfo } | { ok: false; message: string };
  };
  "presets/delete": { payload: { key: string }; reply: Reply };
  /** From the options page. */
  "storage/get": { payload: {}; reply: { ok: true; storage: StorageInfo } | { ok: false; message: string } };
  "storage/clear": { payload: { confirm: string }; reply: Reply };
  "storage/sites": { payload: {}; reply: { ok: true; sites: SiteStorage[] } | { ok: false; message: string } };
  "storage/clear-site": { payload: { site: string; confirm: string }; reply: Reply };
  /** Detector and OCR models (options → Models): status, and the Download button. */
  "models/get": {
    payload: {};
    reply: { ok: true; models: ModelInfo[]; offline: boolean; auto_download: boolean } | { ok: false; message: string };
  };
  /** Pressing a Download button is the user's confirmation; nothing else starts a download (unless auto_download). */
  "models/download": { payload: { name: string }; reply: Reply };
  /** The models new jobs (the Next jobs choices) would use that aren't downloaded yet; empty when unknown. */
  "models/needed": { payload: { host?: string }; reply: { missing: ModelInfo[]; offline: boolean; auto_download: boolean } };
  /**
   * The backend's own settings, kept in its database (options → Models: download without asking, offline, free GPU
   * memory before translating; options → LLM server: the address and key). An empty payload reads them. The key is
   * write-only: replies say only whether one is set.
   */
  "backend/settings": {
    payload: Partial<BackendModelSettings> & { llm_base_url?: string; llm_api_key?: string; llm_reset?: boolean };
    reply: ({ ok: true; llm?: LlmServerInfo } & BackendModelSettings) | { ok: false; message: string };
  };
  /** The LLM server's model list, through the backend (options → LLM server → Test connection). */
  "llm/models": { payload: {}; reply: { ok: true; models: string[]; error: string | null } | { ok: false; message: string } };
  /** Snipping tool: start in the active tab (popup's Snip button). */
  "snip/start": { payload: {}; reply: Reply };
  /** A region of one image: the original file is fetched and read only there; its notes join the image's. */
  "snip/image": {
    payload: { key: string; srcUrl: string; pageUrl: string; pageTitle: string; crop: [number, number, number, number]; bytes?: { base64: string; type: string } };
    reply: Reply;
  };
  /** Saved results for canvas pages: the exact id, else the site's closest saved page (empty when offline). */
  "results/lookup-canvas": {
    // ignore: fingerprint bits a capture had under our own notes or chip (left out of the close match)
    payload: { site: string; items: { id: string; width: number; height: number; ignore?: string }[] };
    reply: { results: Record<string, Result | null> };
  };
  /** A screen capture of a canvas the page won't let us read: the page's place and fingerprint; full: its PNG too. */
  // how long until a screen capture may be taken (captures are spaced out): the page waits that long with its notes
  // showing, then hides them only for the capture itself
  "canvas/capture-wait": { payload: Record<string, never>; reply: { waitMs: number } };
  "canvas/picture": {
    payload: {
      page: { x: number; y: number; w: number; h: number }; // the canvas, CSS px of the page (Firefox)
      view: { x: number; y: number; w: number; h: number }; // its part on screen, CSS px of the viewport (Chrome)
      viewport: { w: number; h: number };
      windowWidth: number; // innerWidth: a capture of the visible tab spans it, scrollbar included
      dpr: number;
      ratio: number; // the canvas's drawing pixels per CSS pixel
      natural: { w: number; h: number }; // its drawing size
      full: boolean;
      // where our own notes, badges and chip are over the captured area (fractions of it): left out of the page's box
      // and fingerprint, so a look needn't hide them (a capture for translating hides them instead)
      masks?: [number, number, number, number][];
      // the page this canvas showed at its last look: when the capture still shows it (compared inside its box, so
      // the reader's own toolbar over the edges doesn't count), the reply keeps its box and fingerprint
      known?: { box: [number, number, number, number]; hash: string; w: number; h: number; ignore?: string };
    };
    reply: { ok: true; box: [number, number, number, number]; hash: string; png?: string; ignore?: string } | { ok: false; message: string };
  };
  /** The popup's ▣ Canvas button: how many canvas pages the active tab has (0: none, or it can't be asked). */
  "canvas/find": { payload: {}; reply: { count: number } };
  "canvas/translate": { payload: {}; reply: Reply };
  /** Diagnostics (the Canvas test): can the background fetch this image, as Translate would? Measured, then dropped. */
  "canvas/fetch-test": {
    payload: { url: string; pageUrl: string };
    reply: { ok: true; bytes: number; type: string } | { ok: false; message: string };
  };
  /** Diagnostics (the Canvas test): the popup's button, for sites that block right-clicks. */
  "canvas/probe-page": { payload: {}; reply: Reply };
  /** Diagnostics (the Canvas test): screen captures of the canvas, measured only; nothing is kept. */
  "canvas/capture": {
    payload: {
      visible: { x: number; y: number; w: number; h: number } | null; // the canvas's visible part, CSS px of the viewport
      page: { x: number; y: number; w: number; h: number }; // the whole canvas, CSS px of the page
      scroll: { x: number; y: number };
      viewport: { w: number; h: number };
      windowWidth: number; // innerWidth: a capture of the visible tab spans it, scrollbar included
      dpr: number;
      top: boolean; // the canvas is in the tab's top frame
    };
    reply: { lines: string[] };
  };
  /** A region of the screen (CSS pixels of the viewport): captured, cropped in memory and read; text-only result. */
  "snip/screen": {
    payload: { key: string; rect: { x: number; y: number; w: number; h: number }; viewportWidth: number; pageUrl: string; pageTitle: string; anchor: Record<string, unknown> };
    reply: Reply;
  };
}

/** To a content script (tabs.sendMessage to the image's frame). */
export interface ContentMessageMap {
  /** canvas: one of the canvas twins (the canvas right-clicked last; srcUrl is then ""). */
  "menu/action": { payload: { action: MenuAction; srcUrl: string; canvas?: boolean }; reply: { found: boolean } };
  /** A keyboard shortcut the user set (settings → Keyboard shortcuts), sent to every frame of the active tab. */
  "shortcut": { payload: { name: "translate-here" | "translate-canvases" | "toggle-notes" }; reply: void };
  /** The popup's ▣ Canvas button. Only frames with canvas pages answer find. */
  "canvas/find": { payload: {}; reply: { count: number } };
  "canvas/translate": { payload: {}; reply: void };
  /** Firefox: asked when the menu opens (every frame; only the right-clicked one answers). */
  "menu/query": { payload: {}; reply: MenuInfo };
  "job/badge": { payload: { key: string; badge: BadgeState }; reply: void };
  "job/result": { payload: { key: string; result: Result }; reply: void };
  "image/reveal": { payload: { key: string }; reply: { found: boolean } };
  /** After Clear all: drop every overlay and cached result. */
  "notes/cleared": { payload: {}; reply: void };
  /** Is the content script running in this tab? */
  "ping": { payload: {}; reply: boolean };
  /** Start the snipping tool (top frame only). */
  "snip/start": { payload: {}; reply: void };
  /** Diagnostics (the Canvas test): test the canvas just right-clicked (auto: the largest visible one) and report. */
  "canvas/probe": { payload: { auto?: boolean }; reply: void };
  /** A screenshot snip finished: its notes for the result card. */
  "snip/result": { payload: { key: string; blocks: SnipBlock[] }; reply: void };
}

type Envelope<M> = { [K in keyof M]: { type: K; payload: M[K] extends { payload: infer P } ? P : never } }[keyof M];
export type Message = Envelope<MessageMap>;
export type ContentMessage = Envelope<ContentMessageMap>;
export type MessageType = keyof MessageMap;

export function send<K extends MessageType>(type: K, payload: MessageMap[K]["payload"]): Promise<MessageMap[K]["reply"]> {
  return browser.runtime.sendMessage({ type, payload });
}

/** To one frame, or with frameId undefined to every frame of the tab. */
export function sendToTab<K extends keyof ContentMessageMap>(
  tabId: number,
  frameId: number | undefined,
  type: K,
  payload: ContentMessageMap[K]["payload"],
): Promise<ContentMessageMap[K]["reply"]> {
  return browser.tabs.sendMessage(tabId, { type, payload }, frameId === undefined ? undefined : { frameId });
}
