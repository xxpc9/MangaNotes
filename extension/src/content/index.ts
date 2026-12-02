// Content script (all frames, document_idle). The overlay layer, sync engine and pointer listener start only once an
// image gets a badge or notes; with auto-show on, an image observer looks up saved notes for the page's images.
// Settings apply live: the On/Off switch starts or removes everything without a reload, and the display settings
// (notes mode, original text, note size) restyle the layer at once.
import browser from "webextension-polyfill";
import { t as tr, TEXTS_PAGE, useStoredTexts } from "../i18n/index.ts";
import type { Result } from "../shared/api";
import {
  send, type BadgeState, type ContentMessage, type ContentMessageMap, type MenuAction, type MenuInfo, type MenuState,
} from "../shared/messages";
import { chipView } from "../shared/chip";
import { IMAGE_ONLY, itemTitle, ITEMS, menuItems } from "../shared/menu-items";
import type { LanguagePick } from "../shared/languages";
import { choicesFor, eligibleForAll, type Choices } from "../shared/overrides";
import { samePage } from "../shared/canvas-math";
import {
  autoShowFor, getSettingsWith, hoverButtonFor, isDark, NOTE_SCALE, noteOpacity, onSettingsChanged, saveSettings, type NotesMode, type Settings,
} from "../shared/settings";
import { AutoShow } from "./autoshow";
import {
  CanvasWatch, canvasAtPoint, isShown, isStill, pageNow, setOwnLayer, readsFast, pictureForJob, visibleCanvases, type CanvasPage,
} from "./canvas";
import { noteContextClick, probe, trackPointerForProbe } from "./canvas-probe"; // diagnostics (settings → Advanced): the Canvas test
import { canvasLabel, diag, setDiagnostics, shortId } from "./diag"; // diagnostics: the canvas page-flip log
import { renderBadge, renderToast } from "./badge";
import { createLayer, type Layer } from "./layer";
import type { Rect } from "./mapping";
import { HoverButton } from "./hover";
import { JOB_ACTIVE, replacementIndex } from "./jobs";
import { Notes, type NoteActions } from "./notes";
import { closeDialogs, confirmTranslateAll, openJobPanel } from "./panel";
import { anchorFor, imageAnchor } from "./anchor";
import { selectRegion, SnipCards } from "./snip";
import { clampedSelection, cropOf, pickImage } from "./snipmath";
import { measureImage, Tracker, type Entry, type Picture } from "./tracker";

const DONE_FADE_MS = 2500;

let settings: Settings | null = null;
let layer: Layer | null = null;
let tracker: Tracker | null = null;
let notes: Notes | null = null;
let cards: SnipCards | null = null;

const on = () => !!settings?.enabled;

function ensure(): { tracker: Tracker; notes: Notes } {
  if (!layer || !tracker || !notes) {
    layer = createLayer();
    tracker = new Tracker(layer.root);
    notes = new Notes(tracker, layer.root, layer.host, noteActions);
    cards = new SnipCards(layer.root, layer.host, () => settings?.showOriginal ?? true);
    tracker.onSwap = (e) => {
      // the image (or canvas) now shows another page; auto-show looks the new one up (it saw the same load event;
      // for a canvas, the page-flip check queues it)
      tracker!.untrack(e);
      notes!.refresh();
    };
    applyDisplay();
  }
  return { tracker, notes };
}

// ------------------------------------------------------------ fixing, deleting and restoring notes

const UNDO_MS = 5000;

/** The image's result changed (an edit, a delete, a restore): redraw its notes. */
function updateResult(e: Entry, result: Result): void {
  notes?.close();
  tracker?.setResult(e, result);
  rememberResult(e, result);
  notes?.refresh();
}

const noteActions: NoteActions = {
  async edit(e, block, text, retranslate) {
    const reply = await send("note/edit", { blockId: block.id, source: text });
    if (!reply.ok) return reply.message;
    updateResult(e, reply.result);
    if (!retranslate) return null;
    jobUrls.set(e.key, e.src);
    const queued = await send("note/retranslate", {
      key: e.key, blockId: block.id, pageTitle: document.title, target: e.result?.target_language ?? null,
    });
    return queued.ok ? null : queued.message; // progress and the new translation arrive on the image's badge
  },
  async remove(e, block) {
    const reply = await send("note/edit", { blockId: block.id, deleted: true });
    if (!reply.ok) {
      setBadge(e, { kind: "failed", message: reply.message });
      return;
    }
    updateResult(e, reply.result);
    const toast = renderToast(tr("toast.noteDeleted"), tr("toast.undo"), async () => {
      tracker?.setBadge(e, null);
      const undo = await send("note/edit", { blockId: block.id, deleted: false });
      if (undo.ok) updateResult(e, undo.result);
    });
    tracker?.setBadge(e, toast);
    window.setTimeout(() => {
      if (e.badge === toast) tracker?.setBadge(e, null);
    }, UNDO_MS);
  },
};

async function restoreNotes(e: Entry): Promise<void> {
  if (!e.result) return;
  const reply = await send("note/restore", { imageId: e.result.image_id });
  if (reply.ok) updateResult(e, reply.result);
  else setBadge(e, { kind: "failed", message: reply.message });
}

function notesMode(): NotesMode {
  return settings?.notesMode ?? "hover";
}

/** Display settings onto the layer. */
function applyDisplay(): void {
  if (!layer || !settings || !notes) return;
  const mode = notesMode();
  layer.root.classList.toggle("mode-always", mode === "always");
  layer.root.classList.toggle("mode-off", mode === "off");
  layer.root.classList.toggle("no-src", !settings.showOriginal);
  layer.root.style.setProperty("--mn-scale", String(NOTE_SCALE[settings.noteSize] ?? 1));
  const opacity = noteOpacity(settings.noteOpacity);
  layer.root.style.setProperty("--mn-note-opacity", String(opacity / 100));
  layer.root.classList.toggle("see-through", opacity < 100);
  notes.position = settings.notePosition;
  layer.root.classList.toggle("dark", isDark(settings.theme));
  notes.shown = mode !== "off";
  notes.refresh();
}

/** page: a canvas's page (its id and place inside the canvas), which the notes belong to. */
function showResult(img: Picture, result: Result, page?: CanvasPage): void {
  const { tracker: t, notes: n } = ensure();
  const e = t.track(img);
  if (page && img instanceof HTMLCanvasElement) {
    diag(`  ${canvasLabel(img)}: notes shown for ${shortId(page.id)} (${result.blocks.length} notes, image ${result.image_id})`);
    e.box = page.box;
    e.src = page.id;
    canvasWatch.remember(img, page);
  }
  t.setResult(e, result);
  n.refresh();
}

/** Does this image already show notes for what it currently displays? (A canvas: its notes go when the page flips.) */
function hasNotesFor(img: Picture): boolean {
  const e = tracker?.get(img);
  if (img instanceof HTMLCanvasElement) return !!e?.result;
  return !!e?.result && e.src === (img.currentSrc || img.src);
}

/** Later elements (or a canvas flipped back to this page) show this result at once. */
function rememberResult(e: Entry, result: Result): void {
  if (e.el instanceof HTMLImageElement) autoShow.remember(e.el, result);
  else {
    diag(`${canvasLabel(e.el)}: translated; remembered as ${shortId(e.src)} (${result.width}×${result.height})`);
    autoShow.rememberUrl(e.src, result);
  }
}

const autoShow = new AutoShow(showResult, hasNotesFor);
autoShow.attachCanvas = (canvas, result, page) => showResult(canvas, result, page);

// ------------------------------------------------------------ canvas pages (canvas.ts)

/** Canvas support is on (settings → Translate canvas pages). */
function canvasOn(): boolean {
  return on() && !!settings?.canvasPages;
}

/** A site where a canvas page was translated: only there are canvases looked up by themselves. */
function canvasSite(): boolean {
  return canvasOn() && !!settings?.canvasSites.includes(location.hostname);
}

const canvasWatch = new CanvasWatch({
  canvases: () => {
    const watched = new Set<HTMLCanvasElement>();
    // canvases with notes or a job (not ones only tracked because the pointer passed over them)
    for (const e of tracker?.all() ?? []) if (e.el instanceof HTMLCanvasElement && e.visible.w > 0 && (e.result || e.state)) watched.add(e.el);
    if (canvasSite() && autoShowHere()) for (const c of visibleCanvases(minSide())) watched.add(c);
    return [...watched];
  },
  changed: (canvas, page) => {
    const e = tracker?.get(canvas);
    if (e && e.src !== page.id) {
      if (e.state?.kind === "fetching") return; // its page is being read for a job right now: that finishes first
      // the old page's notes and badge go; a job running for it goes on, and its notes wait for its page to come back
      diag(`  ${canvasLabel(canvas)}: ${page.blank ? "no page now" : "another page"}: the notes of ${shortId(e.src)} (${e.result ? "shown" : "none"}) go`);
      tracker!.onSwap(e);
    }
    const job = canvasJobFor(page);
    if (job) {
      // this page's own job is queued or running: show its progress (its notes come with its result)
      diag(`  ${canvasLabel(canvas)}: ${shortId(page.id)} has a job (${job[1].state.kind}): showing its progress`);
      showCanvasJob(canvas, page, job[0], job[1]);
      return;
    }
    if (page.blank) diag(`  ${canvasLabel(canvas)}: no page (one plain colour): not looked up`);
    else if (canvasSite() && autoShowHere()) autoShow.queueCanvas(canvas, page);
    else diag(`  ${canvasLabel(canvas)}: no lookup (${canvasSite() ? "auto-show is off for this site" : "not a canvas site yet"})`);
  },
  moved: (canvas, page) => {
    const e = tracker?.get(canvas);
    if (!e?.result) return;
    e.box = page.box;
    tracker!.touch(e);
  },
  slowNeeded: () => [...(tracker?.all() ?? [])].some((e) => e.el instanceof HTMLCanvasElement && !!e.result && readsFast(e.el)),
  ownHost: () => layer?.host ?? null,
});

function minSide(): number {
  return settings?.minTranslateAll ?? 300;
}

/** Start or stop watching canvases as the settings say. */
function applyCanvas(): void {
  if (canvasOn()) canvasWatch.start();
  else canvasWatch.stop();
}

const placing = new WeakSet<HTMLCanvasElement>();
// where the page was found for the chip (kept apart from the page-flip check's own record, which this mustn't move)
const placed = new WeakMap<HTMLCanvasElement, CanvasPage>();

/**
 * Readers that draw into one window-sized canvas: the chip and badge belong on the page inside it, not the window's
 * corner. Its place is known once the canvas was looked at (a translation, a page-flip check); else it's found now,
 * once per canvas at a time (a canvas the page won't let us read takes one screen capture).
 */
function placeOnPage(e: Entry, canvas: HTMLCanvasElement): void {
  // a canvas we read quickly is looked at afresh (the reader may show one page now, two later); the others keep the
  // place found last, rather than a screen capture on every hover
  const seen = canvasWatch.last(canvas) ?? placed.get(canvas);
  if (seen && !readsFast(canvas)) {
    e.box = seen.box;
    tracker?.touch(e);
    return;
  }
  if (placing.has(canvas)) return;
  placing.add(canvas);
  pageNow(canvas).then((page) => {
    if ("error" in page) return;
    placed.set(canvas, page);
    if (!e.box && tracker?.get(canvas) === e) {
      e.box = page.box;
      tracker.touch(e);
    }
  }).catch(() => undefined).finally(() => placing.delete(canvas));
}

/** Canvas pages "Translate all" and the popup's ▣ Canvas take: big, visible, not animating, no notes or job yet. */
async function canvasesForAll(): Promise<HTMLCanvasElement[]> {
  if (!canvasOn()) return [];
  const out: HTMLCanvasElement[] = [];
  for (const c of visibleCanvases(minSide())) {
    // busy: the page it shows has a job (another page on the same canvas can still be translated)
    if (hasNotesFor(c) || canvasBusy(c) || canvasWatch.isAnimated(c)) continue;
    if (canvasWatch.last(c)?.blank) continue; // showed no page at the last look (a blank spare canvas)
    if (await isStill(c)) out.push(c);
  }
  return out;
}

/** The same without the animation check (counting for the menu's title, which must answer at once). */
function canvasCount(): number {
  if (!canvasOn()) return 0;
  return visibleCanvases(minSide()).filter((c) =>
    !hasNotesFor(c) && !canvasBusy(c) && !canvasWatch.isAnimated(c) && !canvasWatch.last(c)?.blank).length;
}

/** Hides our layer for a screen capture, so notes and badges never appear in it. */
async function hideLayer(hidden: boolean): Promise<void> {
  if (hidden) {
    layer?.host.style.setProperty("visibility", "hidden", "important");
    await frames(2);
  } else {
    layer?.host.style.removeProperty("visibility");
  }
}

/**
 * Where our visible parts are on screen: each note box (not the group around them, which spans the whole picture),
 * badge, hover chip and popup. Screen captures of a canvas leave these areas out of the page's fingerprint.
 */
function layerRects(): DOMRect[] {
  if (!layer || layer.host.style.visibility === "hidden") return [];
  const out: DOMRect[] = [];
  const add = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width && r.height) out.push(r);
  };
  for (const el of Array.from(layer.root.children)) {
    if (!(el instanceof HTMLElement) || getComputedStyle(el).display === "none") continue;
    if (el.classList.contains("group")) for (const box of Array.from(el.children)) add(box);
    else add(el);
  }
  return out;
}
setOwnLayer({ rects: layerRects, hide: hideLayer });

function autoShowHere(): boolean {
  return !!settings && autoShowFor(settings, location.hostname);
}

// ------------------------------------------------------------ on / off

function start(): void {
  if (autoShowHere()) autoShow.start();
  if (hoverHere()) hover.start();
  applyCanvas();
}

function stop(): void {
  autoShow.stop();
  hover.stop();
  canvasWatch.stop();
  autoShow.clear();
  if (notes) {
    notes.shown = false;
    notes.refresh(); // detaches the pointer listener and closes any popup
  }
  cards?.closeAll();
  closeDialogs();
  tracker?.destroy();
  layer?.destroy();
  layer = tracker = notes = cards = null;
}

// After the extension is reloaded or updated, the browser can leave the previous copy of this script running in open
// pages, cut off from the extension: it keeps its hover chips and notes but never hears a settings change again.
// Each new copy announces itself; an older copy that hears it removes everything it added and goes quiet.
const RELOADED = "manga-notes:reloaded";
let retired = false;
// The page-wide listeners this copy keeps for the page's whole life (pointer, right-click, theme): all removed at once
// when a newer copy takes over, so copies left by updates don't pile up listeners in a long-open tab.
const pageListeners = new AbortController();
const forPage = { capture: true, passive: true, signal: pageListeners.signal };
document.dispatchEvent(new CustomEvent(RELOADED));
document.addEventListener(RELOADED, () => {
  retired = true;
  stop();
  settings = null; // on() is false from now on: menus, messages and listeners do nothing
  pageListeners.abort();
}, { once: true });
trackPointerForProbe(pageListeners.signal); // diagnostics: where the Canvas test's countdown should look

// the settings and the chosen language's page texts in one read (English, the built-in one, stores none)
getSettingsWith([TEXTS_PAGE]).then(([s, extra]) => {
  if (retired) return;
  settings = s;
  useStoredTexts(extra[TEXTS_PAGE]); // before anything is drawn: chips, menus and note buttons in the chosen language
  setDiagnostics(s.diagnostics);
  if (s.enabled) start();
});

// Another interface language (the background stores its texts): what's drawn from now on uses it; a refresh redraws
// everything in it.
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && TEXTS_PAGE in changes && !retired) useStoredTexts(changes[TEXTS_PAGE].newValue);
});

// "Follow the system": the system switching between light and dark restyles the notes too
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => applyDisplay(), { signal: pageListeners.signal });

onSettingsChanged((changes) => {
  if (!settings || retired) return;
  const was = settings;
  settings = { ...settings, ...changes };
  setDiagnostics(settings.diagnostics);
  if ("enabled" in changes && changes.enabled !== was.enabled) {
    if (settings.enabled) start();
    else stop();
    return;
  }
  if (!settings.enabled) return;
  if ("autoShow" in changes || "autoShowSites" in changes) {
    if (autoShowHere()) autoShow.start();
    else autoShow.stop();
  }
  if (("hoverButton" in changes || "hoverButtonSites" in changes) && hoverHere() !== hover.enabled) applyHover();
  if ("canvasPages" in changes || "canvasSites" in changes) {
    applyCanvas();
    if ("canvasPages" in changes && !settings.canvasPages && tracker) {
      // switched off: canvases are left alone, their notes and badges go
      for (const e of [...tracker.all()]) if (e.el instanceof HTMLCanvasElement) tracker.untrack(e);
      notes?.refresh();
    }
  }
  applyDisplay();
});

// ------------------------------------------------------------ which image was right-clicked

let lastContext: { img: Picture | null; at: number } | null = null; // img null: not on an image or canvas page

function imageAt(ev: Event): HTMLImageElement | null {
  return ev.composedPath().find((n): n is HTMLImageElement => n instanceof HTMLImageElement) ?? null;
}

/** What was right-clicked: an image exactly as before; only where there's none, a canvas page (also under a cover). */
function pictureAt(ev: MouseEvent): Picture | null {
  return imageAt(ev) ?? (canvasOn() ? canvasAtPoint(ev.clientX, ev.clientY, minSide()) : null);
}

/** Images "Translate all images on this page" would queue, in page order. */
function imagesForAll(): HTMLImageElement[] {
  const min = settings?.minTranslateAll ?? 300;
  return Array.from(document.images).filter((img) => {
    const e = tracker?.get(img);
    const busy = !!e?.state && JOB_ACTIVE.includes(e.state.kind);
    const rendered = img.complete && img.getClientRects().length > 0 && getComputedStyle(img).visibility !== "hidden";
    return eligibleForAll({ naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, rendered, hasNotes: hasNotesFor(img), busy }, min);
  });
}

function menuInfo(img: Picture | null): MenuInfo {
  const info: MenuInfo = { state: img ? menuState(img) : null, allCount: on() ? imagesForAll().length + canvasCount() : 0 };
  if (img instanceof HTMLCanvasElement) info.canvas = true;
  return info;
}

document.addEventListener("contextmenu", (ev) => {
  const img = pictureAt(ev);
  lastContext = { img, at: Date.now() };
  if (__BROWSER__ === "chrome") send("menu/state", menuInfo(img)).catch(() => undefined);
  try {
    noteContextClick(ev as MouseEvent); // diagnostics: which canvas the Canvas test should look at
  } catch {
    // never let diagnostics disturb the menu
  }
}, forPage);

// Chrome: the right-button press comes before the menu opens; report what's under it so the menu shows its items.
if (__BROWSER__ === "chrome") {
  document.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 2) return;
    send("menu/state", menuInfo(pictureAt(ev))).catch(() => undefined);
  }, forPage);
}

function menuState(img: Picture): MenuState {
  if (!on()) return { kind: "new" };
  const e = tracker?.get(img);
  if (!e) return { kind: "new" };
  if (hasNotesFor(img)) return { kind: "notes", hidden: e.hidden, deleted: e.result!.blocks.filter((b) => b.deleted).length };
  switch (e.state?.kind) {
    case "queued":
      return { kind: "queued" };
    case "running":
      return { kind: "running" };
    case "fetching":
    case "waiting":
      return { kind: "pending" };
    default:
      return { kind: "new" };
  }
}

function findImage(srcUrl: string): HTMLImageElement | null {
  const recent = lastContext && Date.now() - lastContext.at < 30000 ? lastContext.img : null;
  const last = recent instanceof HTMLImageElement ? recent : null; // an image: exactly as before canvas pages
  if (last?.isConnected && (last.currentSrc === srcUrl || last.src === srcUrl)) return last;
  for (const img of Array.from(document.images)) if (img.currentSrc === srcUrl || img.src === srcUrl) return img;
  return last?.isConnected ? last : null;
}

/** The canvas page right-clicked last (a canvas twin of the menu was picked). */
function lastCanvas(): HTMLCanvasElement | null {
  const recent = lastContext && Date.now() - lastContext.at < 30000 ? lastContext.img : null;
  return recent instanceof HTMLCanvasElement && recent.isConnected ? recent : null;
}

// ------------------------------------------------------------ jobs whose image was replaced (see jobs.ts)

const jobUrls = new Map<string, string>(); // job key → the URL of the picture it reads, while the job runs
const jobPages = new Map<string, CanvasPage>(); // job key → the canvas page it reads, while the job runs

// Canvas jobs: one per page. Readers redraw or reuse a canvas, so while one page's job runs the same canvas can show
// other pages, and those can be translated too. Each job has its own key (an alias of the canvas's entry while that
// canvas shows the job's page) and belongs to its page, not to the canvas: its badge shows while its page is on screen,
// and its notes go to its page whenever that's shown (canvasWatch's changed, and job/result).
interface CanvasJob {
  canvas: HTMLCanvasElement; // where its page was shown last
  page: CanvasPage;
  state: BadgeState; // its latest progress, to show again when its page comes back
}
const canvasJobs = new Map<string, CanvasJob>();
let canvasJobSeq = 0;

/** The job queued or running for this page (a close fingerprint counts), on any canvas. */
function canvasJobFor(page: CanvasPage | undefined): [string, CanvasJob] | undefined {
  if (!page || page.blank) return undefined;
  for (const entry of canvasJobs) if (samePage(entry[1].page, page)) return entry;
  return undefined;
}

/** This canvas shows a page whose job runs: its entry finds the job by its key and shows its progress. */
function showCanvasJob(canvas: HTMLCanvasElement, page: CanvasPage, key: string, job: CanvasJob): void {
  const { tracker: t } = ensure();
  const e = t.track(canvas);
  job.canvas = canvas;
  e.src = page.id;
  e.box = page.box;
  t.alias(e, key);
  setBadge(e, job.state);
}

/** Busy: the page it shows is being read for a job, or has a job queued or running (Translate all, ▣ Canvas, keys). */
function canvasBusy(canvas: HTMLCanvasElement): boolean {
  const e = tracker?.get(canvas);
  if (e?.state && (e.state.kind === "fetching" || e.state.kind === "waiting")) return true;
  return !!canvasJobFor(canvasWatch.last(canvas));
}

/** The key the background knows an entry's job by (Run next, Remove): a canvas's is its page's job's own. */
function activeKey(e: Entry): string {
  if (!(e.el instanceof HTMLCanvasElement)) return e.key;
  return canvasJobFor(canvasWatch.last(e.el))?.[0] ?? e.key;
}

/** The entry a job's messages go to: its own, else a new element that shows the same picture (it takes the key). */
function jobEntry(key: string): Entry | undefined {
  const own = tracker?.byId(key);
  const url = jobUrls.get(key);
  if (own || !tracker || !url) return own;
  const images = Array.from(document.images);
  const i = replacementIndex(url, images.map((img) => {
    const state = tracker!.get(img)?.state;
    return { shows: img.currentSrc || img.src, connected: img.isConnected, busy: !!state && JOB_ACTIVE.includes(state.kind) };
  }));
  if (i < 0) return undefined;
  const e = tracker.track(images[i]);
  tracker.rekey(e, key);
  return e.key === key ? e : undefined;
}

// ------------------------------------------------------------ the hover button (opt-in)

const DONE_SHOWN_MS = 3000; // "✓ n notes" stays fully visible this long, then shows only on hover
const justDone = new WeakMap<Entry, number>();
const BUSY = ["fetching", "waiting", "queued", "running", "failed"];

const hover = new HoverButton({
  ensure: () => {
    const { tracker: t } = ensure();
    return { tracker: t, root: layer!.root, host: layer!.host };
  },
  minSide: () => settings?.minTranslateAll ?? 300,
  canvases: () => canvasOn(),
  hovered: (e) => {
    if (!(e.el instanceof HTMLCanvasElement)) return;
    // the page it shows has a job running: the chip shows its progress, not Translate
    const shows = canvasWatch.last(e.el);
    if (e.state && (e.state.kind === "queued" || e.state.kind === "running") && !canvasJobFor(shows)) {
      // a job state with no job behind it any more (a message lost on the way): not shown as if it still ran
      setBadge(e, { kind: "none" });
      return;
    }
    const job = !e.state && !e.result ? canvasJobFor(shows) : undefined;
    if (job && shows) showCanvasJob(e.el, shows, job[0], job[1]);
    else if (!e.box) placeOnPage(e, e.el);
  },
  view: (e) => chipView(
    e.state, hasNotesFor(e.el) ? e.result!.blocks.filter((b) => !b.deleted).length : null, e.hidden,
    Date.now() - (justDone.get(e) ?? 0) < DONE_SHOWN_MS,
  ),
  click: (e, action) => {
    if (action === "toggle") menuAction("toggle", e.el).then(() => hover.render(e));
    else translate(e); // Translate, or Retry
  },
  menu: (e) => {
    const items = menuItems(menuState(e.el), true, false, imagesForAll().length + canvasCount());
    return [
      ...ITEMS.filter((id) => items[id].visible && (IMAGE_ONLY.includes(id) || id === "translate-all"))
        .map((id) => ({ id, title: items[id].title ?? itemTitle(id) })),
      { id: HIDE_HOVER, title: tr("chip.turnOff") },
    ];
  },
  pick: (e, id) => {
    if (id === HIDE_HOVER) turnOffHover();
    else if (id === "translate-all") translateAll();
    else menuAction(id as MenuAction, e.el).then(() => hover.render(e));
  },
});

function hoverHere(): boolean {
  return !!settings && hoverButtonFor(settings, location.hostname);
}

const HIDE_HOVER = "hide-hover";

/**
 * The chip's last menu item: the hover button off everywhere until it's turned on again in settings (or for a site
 * in the popup). Sites set to On in the popup are set back to following the global setting, so it's off there too.
 */
function turnOffHover(): void {
  if (!settings) return;
  const sites = Object.fromEntries(Object.entries(settings.hoverButtonSites).filter(([, v]) => v !== "on"));
  saveSettings({ hoverButton: false, hoverButtonSites: sites });
}

/** The hover button was switched on or off here: images with a job switch between chip and badge. */
function applyHover(): void {
  if (hoverHere() && on()) hover.start();
  else hover.stop();
  if (!tracker) return;
  for (const e of [...tracker.all()]) {
    if (hover.enabled) hover.render(e);
    else if (e.state && BUSY.includes(e.state.kind)) setBadge(e, e.state);
    else {
      tracker.setBadge(e, null);
      tracker.prune(e);
    }
  }
}

function setBadge(e: Entry, state: BadgeState): void {
  const { tracker } = ensure();
  // the same job state again (job checks repeat it): the badge already shows it; redrawing would replace the chip
  // under the pointer, and a click landing just then would be lost
  if (e.badge && e.state && JSON.stringify(e.state) === JSON.stringify(state)) return;
  if (hover.enabled) {
    // the chip shows the job's state; once done, "✓ n notes" from the result
    e.state = state.kind === "done" || state.kind === "none" ? null : state;
    if (state.kind === "done") {
      justDone.set(e, Date.now());
      window.setTimeout(() => hover.render(e), DONE_SHOWN_MS + 50);
    }
    hover.render(e);
    return;
  }
  e.state = state;
  const badge = renderBadge(state, () => translate(e));
  tracker.setBadge(e, badge);
  if (state.kind === "done" && badge) {
    window.setTimeout(() => badge.classList.add("fading"), DONE_FADE_MS);
    window.setTimeout(() => {
      if (e.badge === badge) tracker.setBadge(e, null);
    }, DONE_FADE_MS + 700);
  }
  if (state.kind === "none") tracker.prune(e);
}

async function bytesOf(url: string): Promise<{ base64: string; type: string }> {
  const blob = await (await fetch(url)).blob();
  const data = new Uint8Array(await blob.arrayBuffer());
  let raw = "";
  for (let i = 0; i < data.length; i += 0x8000) raw += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return { base64: btoa(raw), type: blob.type };
}

/**
 * A blob: image's bytes. Readers often revoke the blob: URL as soon as the image is shown (the address then can't be
 * read any more); the picture as the image draws it, read in memory, is the same page. Only tried when the address
 * fails; if that can't be read either, the address's error stands.
 */
async function blobBytes(img: HTMLImageElement, url: string): Promise<{ base64: string; type: string }> {
  try {
    return await bytesOf(url);
  } catch (err) {
    try {
      return drawnBytes(img);
    } catch (drawn) {
      throw new Error(`${(err as Error).message}; reading the picture as drawn failed too: ${(drawn as Error).message}`);
    }
  }
}

/**
 * The picture as an image draws it, as PNG (base64), in memory: drawn on a canvas that never joins the page.
 * toDataURL is the plainest way to read it, also from Firefox's content-script sandbox.
 */
function drawnBytes(img: HTMLImageElement): { base64: string; type: string } {
  if (!img.naturalWidth || !img.naturalHeight) throw new Error("the image has no picture loaded");
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  c.getContext("2d")!.drawImage(img, 0, 0);
  const data = c.toDataURL("image/png");
  return { base64: data.slice(data.indexOf(",") + 1), type: "image/png" };
}

/**
 * choices: the job panel's (else the background uses this site's remembered ones, or the popup's).
 * languages: the job panel's (else the popup's From / Into).
 */
async function translate(e: Entry, force = false, choices?: Choices, priority = false, languages?: LanguagePick): Promise<void> {
  if (e.el instanceof HTMLCanvasElement) return translateCanvas(e, e.el, force, choices, priority, languages);
  const img = e.el;
  setBadge(e, { kind: "fetching" });
  const srcUrl = img.currentSrc || img.src;
  e.src = srcUrl;
  jobUrls.set(e.key, srcUrl);
  try {
    // blob: URLs belong to the page; only this script can read them
    const bytes = srcUrl.startsWith("blob:") ? await blobBytes(img, srcUrl) : undefined;
    const reply = await send("image/translate", {
      key: e.key, srcUrl, pageUrl: location.href, pageTitle: document.title, force, bytes, choices, priority, languages,
    });
    if (!reply.ok) setBadge(e, { kind: "failed", message: reply.message });
  } catch (err) {
    setBadge(e, { kind: "failed", message: tr("error.reachExtension", { error: (err as Error).message }) });
  }
}

/**
 * A canvas page: its picture is read (or captured from the screen) in memory, and only the page's part is sent, as
 * the job's upload. The page's id (canvas:<site>/<fingerprint>) stands for an address.
 */
async function translateCanvas(
  e: Entry, canvas: HTMLCanvasElement, force: boolean, choices?: Choices, priority = false, languages?: LanguagePick,
): Promise<void> {
  setBadge(e, { kind: "fetching" });
  try {
    const got = await pictureForJob(canvas, canvasWatch.last(canvas));
    if ("error" in got) {
      setBadge(e, { kind: "failed", message: got.error });
      return;
    }
    const { page, bytes } = got;
    canvasWatch.remember(canvas, page);
    const running = canvasJobFor(page);
    if (running) {
      // this page is already being translated (a job started before the reader flipped away and back): show it
      diag(`  ${canvasLabel(canvas)}: ${shortId(page.id)} already has a job (${running[1].state.kind}): showing it, not queuing another`);
      showCanvasJob(canvas, page, running[0], running[1]);
      return;
    }
    e.box = page.box;
    e.src = page.id;
    // the job's own key: its messages find this entry while the canvas shows its page, and nothing once it doesn't
    const key = `${e.key}-p${++canvasJobSeq}`;
    ensure().tracker.alias(e, key);
    canvasJobs.set(key, { canvas, page, state: { kind: "fetching" } });
    jobUrls.set(key, page.id);
    jobPages.set(key, page);
    await rememberCanvasSite();
    const reply = await send("image/translate", {
      key, srcUrl: page.id, pageUrl: location.href, pageTitle: document.title, force, bytes, choices, priority, languages,
    });
    if (!reply.ok) {
      canvasJobs.delete(key);
      setBadge(e, { kind: "failed", message: reply.message });
    }
  } catch (err) {
    setBadge(e, { kind: "failed", message: tr("canvas.readFailed", { error: (err as Error).message }) });
  }
}

/** From now on this site's canvases are looked up by themselves (auto-show, page flips). */
async function rememberCanvasSite(): Promise<void> {
  const host = site();
  if (!host || !settings || settings.canvasSites.includes(host)) return;
  await saveSettings({ canvasSites: [...settings.canvasSites, host] });
}

async function forget(e: Entry): Promise<void> {
  if (!e.result) return;
  const reply = await send("image/forget", { imageId: e.result.image_id });
  if (!reply.ok) {
    setBadge(e, { kind: "failed", message: reply.message });
    return;
  }
  if (e.el instanceof HTMLImageElement) autoShow.forget(e.el);
  else autoShow.forgetId(e.src);
  tracker?.untrack(e);
  notes?.refresh();
}

// ------------------------------------------------------------ Translate all, and the job panel

function site(): string {
  return /^https?:$/.test(location.protocol) ? location.hostname : "";
}

/** Asks first (it can be a big job), then queues every eligible image in page order, then the canvas pages. */
async function translateAll(): Promise<void> {
  const images = imagesForAll();
  const all: Picture[] = [...images, ...(await canvasesForAll())];
  if (!all.length || !settings) return;
  const { tracker: t } = ensure();
  const own = site() && settings.siteChoices[site()];
  confirmTranslateAll(layer!.root, layer!.host, all.length, tr(own ? "all.siteChoices" : "all.popupChoices"), async () => {
    for (const img of all) if (img.isConnected) await translate(t.track(img));
  });
}

// ------------------------------------------------------------ keyboard shortcuts (settings → Keyboard shortcuts)

// Where the pointer is in this frame (a shortcut acts on what's under it; only the frame the pointer is in acts).
const pointer = { x: 0, y: 0, inside: false };
document.addEventListener("pointermove", (ev) => {
  pointer.x = ev.clientX;
  pointer.y = ev.clientY;
  pointer.inside = true;
}, forPage);
document.addEventListener("mouseout", (ev) => {
  if (!ev.relatedTarget) pointer.inside = false; // the pointer left this frame's window
}, forPage);

/** The image (big enough, like the hover button's) or canvas page under a point; cover layers don't hide them. */
function pictureUnder(x: number, y: number): Picture | null {
  const min = minSide();
  for (const el of document.elementsFromPoint(x, y)) {
    if (el instanceof HTMLImageElement && el.naturalWidth >= min && el.naturalHeight >= min) return el;
  }
  return canvasOn() ? canvasAtPoint(x, y, min) : null;
}

/** Translate here: the picture under the pointer (if it has no notes or job yet); none there, the canvas pages. */
async function translateHere(): Promise<void> {
  const here = pointer.inside ? pictureUnder(pointer.x, pointer.y) : null;
  if (here) {
    const { tracker: t } = ensure();
    const e = t.track(here);
    if (hasNotesFor(here) || (here instanceof HTMLCanvasElement ? canvasBusy(here) : !!e.state && JOB_ACTIVE.includes(e.state.kind))) return;
    await translate(e);
    return;
  }
  if (pointer.inside || window === window.top) await translateCanvases();
}

/** Show or hide every note on the page at once (as each image's Hide notes does). */
function toggleAllNotes(): void {
  if (!tracker || !notes) return;
  const withNotes = [...tracker.all()].filter((e) => e.result);
  if (!withNotes.length) return;
  const hide = withNotes.some((e) => !e.hidden);
  for (const e of withNotes) {
    e.hidden = hide;
    tracker.touch(e);
    if (hover.enabled) hover.render(e);
  }
  notes.refresh();
}

/** The popup's ▣ Canvas: this frame's canvas pages, without asking (there are only a few). */
async function translateCanvases(): Promise<void> {
  const canvases = await canvasesForAll();
  if (!canvases.length) return;
  const { tracker: t } = ensure();
  for (const c of canvases) if (c.isConnected) await translate(t.track(c));
}

async function openPanel(e: Entry): Promise<void> {
  if (!settings || !layer) return;
  const lists = await send("choices/get", {});
  const host = site();
  const rect = e.visible.w ? e.visible : measureImage(e.el, e.box).visible;
  const rerun = hasNotesFor(e.el);
  openJobPanel(layer.root, layer.host, {
    image: e.el, rect, site: host, presets: lists.presets, slots: lists.slots, models: lists.models,
    initial: choicesFor(settings, host), remembered: !!(host && settings.siteChoices[host]), rerun,
    languages: settings.languages, initialLanguages: { source: settings.nextSource, target: settings.nextTarget },
    defaultTarget: lists.defaultTarget,
    onSubmit: async (choices, languages, remember, priority) => {
      if (host) {
        const sites = { ...settings!.siteChoices };
        if (remember) sites[host] = choices;
        else delete sites[host];
        await saveSettings({ siteChoices: sites });
      }
      e.hidden = false;
      await translate(e, rerun, choices, priority, languages);
    },
  });
}

async function menuAction(action: MenuAction, img: Picture): Promise<void> {
  const { tracker: t, notes: n } = ensure();
  const e = t.track(img);
  switch (action) {
    case "translate":
      return translate(e);
    case "options":
      return openPanel(e);
    case "rerun":
      e.hidden = false;
      return translate(e, true);
    case "toggle":
      e.hidden = !e.hidden;
      t.touch(e);
      n.refresh();
      return;
    case "forget":
      return forget(e);
    case "restore":
      return restoreNotes(e);
    case "prioritize":
    case "cancel": {
      const reply = await send("job/action", { key: activeKey(e), action });
      if (!reply.ok) setBadge(e, { kind: "failed", message: reply.message });
      return;
    }
  }
}

// ------------------------------------------------------------ snipping tool

const snipCrops = new Map<string, [number, number, number, number]>(); // image snips in progress, by the image's key
let snipping = false;

function frames(n: number): Promise<void> {
  return new Promise((resolve) => {
    const next = () => (n-- <= 0 ? resolve() : requestAnimationFrame(next));
    next();
  });
}

/** Images under the selection's corners and centre, including ones under transparent cover layers. */
function imagesUnder(s: Rect): { img: HTMLImageElement; drawn: Rect; visible: Rect }[] {
  const points = [[s.x + s.w / 2, s.y + s.h / 2], [s.x + 2, s.y + 2], [s.x + s.w - 2, s.y + 2], [s.x + 2, s.y + s.h - 2], [s.x + s.w - 2, s.y + s.h - 2]];
  const found = new Set<HTMLImageElement>();
  for (const [x, y] of points) {
    for (const el of document.elementsFromPoint(x, y)) {
      if (el instanceof HTMLImageElement && el.naturalWidth > 16 && el.naturalHeight > 16) found.add(el);
    }
  }
  return [...found].map((img) => ({ img, ...measureImage(img) }));
}

/** Where a screenshot snip was taken: page position and a short hint naming the element under it. */
function anchorOf(s: Rect): Record<string, unknown> {
  const parts: string[] = [];
  for (let el = document.elementFromPoint(s.x + s.w / 2, s.y + s.h / 2); el && el !== document.body && parts.length < 3; el = el.parentElement) {
    const cls = typeof el.className === "string" && el.className.trim() ? `.${el.className.trim().split(/\s+/)[0]}` : "";
    parts.unshift(`${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls}`);
  }
  return { x: Math.round(s.x + scrollX), y: Math.round(s.y + scrollY), w: Math.round(s.w), h: Math.round(s.h), hint: parts.join(" > ") };
}

async function startSnip(): Promise<void> {
  if (!on() || window !== window.top || snipping) return;
  snipping = true;
  try {
    const { tracker: t } = ensure();
    const selection = await selectRegion(layer!.root);
    if (!selection) return;
    const candidates = imagesUnder(selection);
    const i = pickImage(selection, candidates);
    if (i >= 0) {
      // image snip: the original file, read only in the selected region; its notes join the image's
      const c = candidates[i];
      const crop = cropOf(selection, c.drawn, c.visible);
      const e = t.track(c.img);
      const srcUrl = c.img.currentSrc || c.img.src;
      e.src = srcUrl;
      e.hidden = false;
      snipCrops.set(e.key, crop);
      jobUrls.set(e.key, srcUrl);
      const snipped = clampedSelection(selection, c.visible);
      cards!.open(e.key, snipped, tr("badge.fetching"), imageAnchor(c.img, snipped)); // outline follows the image
      setBadge(e, { kind: "fetching" });
      const bytes = srcUrl.startsWith("blob:") ? await blobBytes(c.img, srcUrl) : undefined;
      const reply = await send("snip/image", { key: e.key, srcUrl, pageUrl: location.href, pageTitle: document.title, crop, bytes });
      if (!reply.ok) setBadge(e, { kind: "failed", message: reply.message });
      return;
    }
    // screenshot snip: hide the notes for the capture, so they never appear in it
    const key = `snip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const anchor = anchorOf(selection);
    const found = anchorFor(selection, layer!.host); // the snipped text, for the card's outline (in memory only)
    layer!.host.style.setProperty("visibility", "hidden", "important");
    await frames(2);
    let reply;
    try {
      reply = await send("snip/screen", {
        key, rect: selection, viewportWidth: innerWidth, pageUrl: location.href, pageTitle: document.title, anchor,
      });
    } finally {
      layer?.host.style.removeProperty("visibility");
    }
    cards?.open(key, selection, reply.ok ? tr("stage.queued") : reply.message, found);
    if (!reply.ok) cards?.status(key, { kind: "failed", message: reply.message });
  } catch (err) {
    console.warn("Manga Notes: snip failed", err);
  } finally {
    snipping = false;
  }
}

/** An image snip finished: its card lists the notes inside the snipped region. */
function snipResult(key: string, result: Result): void {
  const crop = snipCrops.get(key);
  if (!crop || !cards?.has(key)) return;
  snipCrops.delete(key);
  const [x1, y1, x2, y2] = crop;
  const inside = result.blocks.filter((b) => {
    const cx = (b.box[0] + b.box[2]) / 2;
    const cy = (b.box[1] + b.box[3]) / 2;
    return !b.deleted && cx >= x1 && cx <= x2 && cy >= y1 && cy <= y2;
  });
  cards.result(key, inside);
}

// ------------------------------------------------------------ messages from the background script

type Handlers = { [K in keyof ContentMessageMap]: (p: ContentMessageMap[K]["payload"]) => ContentMessageMap[K]["reply"] | Promise<ContentMessageMap[K]["reply"]> };

const handlers: Handlers = {
  "menu/action": ({ action, srcUrl, canvas }) => {
    if (!on()) return { found: false };
    if (action === "translate-all") {
      translateAll();
      return { found: true };
    }
    const img = canvas ? lastCanvas() : findImage(srcUrl);
    if (!img) return { found: false };
    menuAction(action, img).catch((err) => console.warn("Manga Notes: menu action failed", err));
    return { found: true };
  },
  "menu/query": () => {
    // only reached in the frame that was just right-clicked (see the listener below)
    return menuInfo(lastContext!.img?.isConnected ? lastContext!.img : null);
  },
  // while off, pages stay untouched: jobs still finish and save, their notes show when switched on again
  "job/badge": ({ key, badge }) => {
    const ended = badge.kind === "failed" || badge.kind === "none";
    const job = canvasJobs.get(key);
    if (job) {
      // a canvas page's job: its badge shows only while its page is on screen (its key finds the entry only then)
      job.state = badge;
      if (ended) canvasJobs.delete(key);
    }
    if (on()) {
      cards?.status(key, badge);
      // a job that ended needs no new element; any other state follows the picture to a replacement element
      const e = ended || job ? tracker?.byId(key) : jobEntry(key);
      if (e) setBadge(e, badge);
    }
    if (ended) {
      // a job that failed or was refused, removed or cancelled: nothing of it is needed any more
      jobUrls.delete(key);
      jobPages.delete(key);
      snipCrops.delete(key);
    }
  },
  "job/result": async ({ key, result }) => {
    const job = canvasJobs.get(key);
    canvasJobs.delete(key);
    const e = on() ? (job ? tracker?.byId(key) : jobEntry(key)) : undefined;
    const url = jobUrls.get(key);
    const page = jobPages.get(key);
    jobUrls.delete(key);
    jobPages.delete(key);
    if (!on()) return;
    if (job && page) {
      // a canvas page's notes belong to the page: shown on the canvas that shows it now, if one does, and kept for
      // whenever it's shown again. The page on screen otherwise (the reader flipped while the job ran) keeps its own.
      autoShow.rememberUrl(page.id, result);
      tracker?.unalias(key);
      const showing = (c: HTMLCanvasElement) => isShown(c) && samePage(canvasWatch.last(c) ?? page, page);
      let target = e?.el instanceof HTMLCanvasElement && showing(e.el)
        ? e.el : Array.from(document.querySelectorAll("canvas")).find((c) => canvasWatch.last(c) && showing(c));
      if (!target && e?.el instanceof HTMLCanvasElement && isShown(e.el)) {
        // the canvas that showed the job's progress may still show its page (its last look can be out of date): one
        // fresh look before the notes wait for the page to come back
        const now = await pageNow(e.el, page);
        if (!("error" in now) && samePage(now, page)) {
          canvasWatch.remember(e.el, now);
          target = e.el;
        }
      }
      // the canvas that showed this job's progress: cleared unless its notes go there now (else it would keep
      // showing "Fetching image…", "OCR…" or "Translating…" for a job that's over)
      if (e && e.el !== target && e.state && JOB_ACTIVE.includes(e.state.kind)) setBadge(e, { kind: "none" });
      if (!target) {
        diag(`${shortId(page.id)}: translated; not on screen now: its notes show when it comes back`);
        return;
      }
      const shown = { ...page, ...(canvasWatch.last(target) ?? {}) }; // where the page is in that canvas now
      showResult(target, result, shown);
      const t = tracker!.get(target)!;
      rememberResult(t, result);
      setBadge(t, { kind: "done", notes: result.blocks.filter((b) => !b.deleted).length });
      return;
    }
    if (!e) {
      // no element shows the picture right now: one that shows it later gets the notes (auto-show)
      if (url) autoShow.rememberUrl(url, result);
      snipResult(key, result);
      return;
    }
    showResult(e.el, result, page);
    rememberResult(e, result);
    setBadge(e, { kind: "done", notes: result.blocks.filter((b) => !b.deleted).length });
    snipResult(key, result);
  },
  "snip/start": () => {
    startSnip();
  },
  "snip/result": ({ key, blocks }) => {
    if (on()) cards?.result(key, blocks);
  },
  "image/reveal": ({ key }) => {
    const e = jobEntry(key);
    if (!e || !e.el.isConnected) return { found: false };
    tracker!.reveal(e);
    return { found: true };
  },
  "notes/cleared": () => {
    autoShow.clear();
    if (!tracker) return;
    for (const e of [...tracker.all()]) if (e.result) tracker.untrack(e);
    notes?.refresh();
  },
  "ping": () => true,
  "shortcut": ({ name }) => {
    if (!on()) return;
    if (name === "toggle-notes") toggleAllNotes();
    else if (name === "translate-canvases") {
      if (canvasOn()) translateCanvases().catch((err) => console.warn("Manga Notes: shortcut failed", err));
    } else translateHere().catch((err) => console.warn("Manga Notes: shortcut failed", err));
  },
  // the popup's ▣ Canvas (frames without canvas pages don't answer find: see the listener below)
  "canvas/find": () => ({ count: canvasCount() }),
  "canvas/translate": () => {
    if (canvasOn()) translateCanvases().catch((err) => console.warn("Manga Notes: translating canvases failed", err));
  },
  // diagnostics (settings → Advanced): the Canvas test runs on its own; the click that started it doesn't wait
  "canvas/probe": ({ auto }) => {
    if (!on() || !settings?.diagnostics) return;
    ensure();
    probe(layer!.root, async (hidden) => {
      if (hidden) {
        layer?.host.style.setProperty("visibility", "hidden", "important");
        await frames(2);
      } else {
        layer?.host.style.removeProperty("visibility");
      }
    }, auto, minSide(), hover.enabled).catch((err) => console.warn("Manga Notes: canvas test failed", err));
  },
};

browser.runtime.onMessage.addListener((message: unknown) => {
  const m = message as ContentMessage;
  const handler = handlers[m?.type] as ((p: unknown) => unknown) | undefined;
  if (!handler) return undefined;
  // Sent to every frame: frames without a fresh right-click on an image stay silent so the right one answers.
  if (m.type === "menu/query" && !(lastContext && Date.now() - lastContext.at < 3000)) return undefined;
  // Sent to every frame too: only a frame with canvas pages answers, so the popup hears from the one that has them.
  if (m.type === "canvas/find" && !canvasCount()) return undefined;
  return Promise.resolve(handler(m.payload));
});
