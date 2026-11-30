// Canvas pages, page side: readers that draw manga pages on a <canvas> instead of an <img>.
//
// A canvas's picture is read directly where the page allows it (a small copy for finding the page and its
// fingerprint; the page's part as a PNG for translating), else captured from the screen by the background. The page
// inside the canvas (readers draw it centred on a plain or transparent background) is what gets translated, placed
// on and fingerprinted: canvas:<site>/<fingerprint> is its id, since a canvas has no address. Everything stays in
// memory; the PNG goes only to the backend, as the job's upload.
//
// Page flips: readers redraw the same canvas. After the user's input (and every few seconds on readable canvases
// that show notes) the visible canvases are fingerprinted again; another page is reported like an image swap.
import { canvasId, hashDistance, isFlat, samePage, type Box } from "../shared/canvas-math";
import { analyzePage, pageBase64, type PageInfo } from "../shared/canvas-pixels";
import { send } from "../shared/messages";
import { canvasLabel, canvasStyleChange, diag, diagOn, markInput, shortId } from "./diag";

/** A page shown in a canvas: its id, where it is inside the canvas, and its size in canvas pixels (the shape check). */
export interface CanvasPage {
  id: string;
  box: Box;
  hash: string;
  w: number;
  h: number;
  blank: boolean; // no page: the canvas is one plain colour (isFlat); never translated, looked up or matched
  ignore?: string; // a capture's fingerprint bits under our own notes or chip: left out when pages are compared
}

type Method = "read" | "blob" | "capture";
const methods = new WeakMap<HTMLCanvasElement, Method>(); // what worked last time, per canvas

function site(): string {
  return /^https?:$/.test(location.protocol) ? location.hostname : "";
}

function pageOf(canvas: HTMLCanvasElement, info: PageInfo): CanvasPage {
  const [x1, y1, x2, y2] = info.box;
  return {
    id: canvasId(site(), info.hash), box: info.box, hash: info.hash,
    w: Math.max(1, Math.round(canvas.width * (x2 - x1))), h: Math.max(1, Math.round(canvas.height * (y2 - y1))),
    blank: info.blank || isFlat(info.hash),
    ...(info.ignore ? { ignore: info.ignore } : {}),
  };
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("the canvas gave no picture"))), "image/png");
    } catch (e) {
      reject(e);
    }
  });
}

function viewport(): { w: number; h: number } {
  return { w: document.documentElement.clientWidth || innerWidth, h: document.documentElement.clientHeight || innerHeight };
}

/** The canvas's box in the viewport, and whether all of it is on screen (Chrome captures only what's on screen). */
function onScreen(canvas: HTMLCanvasElement): { rect: DOMRect; view: { x: number; y: number; w: number; h: number }; whole: boolean } {
  const r = canvas.getBoundingClientRect();
  const v = viewport();
  const x = Math.max(0, r.left), y = Math.max(0, r.top);
  const right = Math.min(v.w, r.right), bottom = Math.min(v.h, r.bottom);
  const view = { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
  const whole = r.left >= -1 && r.top >= -1 && r.right <= v.w + 1 && r.bottom <= v.h + 1;
  return { rect: r, view, whole };
}

// Canvases read directly with a picture in them at least once. Such a canvas reading back fully transparent later
// was cleared (readers clear a spare canvas between pages): no page, not a reason for a screen capture.
const readBefore = new WeakSet<HTMLCanvasElement>();
const CLEARED: PageInfo = { box: [0, 0, 1, 1], hash: "0".repeat(64), blank: true };

/**
 * Reading the canvas ourselves: a small copy (fast), else through toBlob (Firefox allows that more often). null: this
 * look needs a screen capture. Only a canvas never read directly (a WebGL canvas reads back transparent while it
 * shows a picture; a "tainted" one can't be read) is marked capture-only; a canvas read before keeps trying the
 * direct ways, so one failed look never turns it into screen captures for good.
 */
async function read(canvas: HTMLCanvasElement, full: boolean): Promise<{ info: PageInfo; png?: string } | null> {
  const method = methods.get(canvas);
  let transparent = false;
  if (method !== "blob" && method !== "capture") {
    try {
      const info = analyzePage(canvas, 0, 0, canvas.width, canvas.height);
      transparent = info.blank;
      if (!info.blank) {
        methods.set(canvas, "read");
        readBefore.add(canvas);
        if (!full) return { info };
        const png = await pageBase64(canvas, 0, 0, canvas.width, canvas.height, info.box, { w: canvas.width, h: canvas.height });
        return { info, png };
      }
    } catch (e) {
      if (readBefore.has(canvas)) diag(`  ${canvasLabel(canvas)}: small copy failed (${(e as Error).message})`);
    }
  }
  if (method !== "capture") {
    try {
      const bitmap = await createImageBitmap(await toBlob(canvas));
      try {
        const info = analyzePage(bitmap, 0, 0, bitmap.width, bitmap.height);
        transparent = info.blank;
        if (!info.blank) {
          methods.set(canvas, "blob");
          readBefore.add(canvas);
          if (!full) return { info };
          const png = await pageBase64(bitmap, 0, 0, bitmap.width, bitmap.height, info.box, { w: canvas.width, h: canvas.height });
          return { info, png };
        }
      } finally {
        bitmap.close();
      }
    } catch (e) {
      // not readable at all (a "tainted" canvas): the screen capture below
      if (readBefore.has(canvas)) diag(`  ${canvasLabel(canvas)}: reading through toBlob failed (${(e as Error).message})`);
    }
  }
  if (readBefore.has(canvas)) {
    if (transparent) return { info: CLEARED }; // cleared: no page (a capture would show what's behind it)
    return null; // read before, failed this time: a capture for this look only
  }
  methods.set(canvas, "capture");
  return null;
}

/** A text field, password field, list or editable area: typing there isn't turning a page. */
function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable);
}

/**
 * Shown on the page: not visibility: hidden (also inherited from a parent) and not (nearly) transparent, its parents'
 * opacity included. Readers keep spare canvases hidden this way and swap them in on a page turn; a hidden canvas is
 * never watched, looked up, translated or captured (a capture would show what's in front of it instead).
 */
export function isShown(canvas: HTMLCanvasElement): boolean {
  if (getComputedStyle(canvas).visibility !== "visible") return false;
  let opacity = 1;
  for (let el: Element | null = canvas; el; el = el.parentElement) {
    opacity *= Number(getComputedStyle(el).opacity);
    if (opacity < 0.05) return false;
  }
  return true;
}

/** Whether a canvas can be read quickly (a small copy; not through toBlob or a screen capture): the slow check's own. */
export function readsFast(canvas: HTMLCanvasElement): boolean {
  return methods.get(canvas) === "read";
}

async function captureOf(
  canvas: HTMLCanvasElement, full: boolean, known?: CanvasPage,
): Promise<{ info: PageInfo; png?: string } | { error: string }> {
  if (window !== window.top) return { error: "This reader's canvas is inside a frame and doesn't let Manga Notes read it." };
  if (!isShown(canvas)) return { error: "The canvas is hidden right now." };
  const { rect, view, whole } = onScreen(canvas);
  if (!view.w || !view.h) return { error: "The canvas isn't on screen." };
  if (__BROWSER__ !== "firefox" && !whole) return { error: "Scroll so the whole canvas is visible, then try again." };
  // Our own notes, badges or hover chip over the canvas are in a capture too. A look leaves their areas out of the
  // page's box and fingerprint (masks), so nothing on screen changes. A capture for translating must be clean: they're
  // hidden for it, only when they overlap it, after the wait for a capture slot (with them still showing), so they're
  // gone only for the capture itself.
  const area = __BROWSER__ === "firefox" ? { x: rect.left, y: rect.top, w: rect.width, h: rect.height } : view;
  const mine = ownLayer?.rects().filter((r) => r.right > area.x && r.left < area.x + area.w && r.bottom > area.y && r.top < area.y + area.h) ?? [];
  const masks = full ? [] : mine.map((r): Box => [
    Math.max(0, (r.left - MASK_PAD - area.x) / area.w), Math.max(0, (r.top - MASK_PAD - area.y) / area.h),
    Math.min(1, (r.right + MASK_PAD - area.x) / area.w), Math.min(1, (r.bottom + MASK_PAD - area.y) / area.h),
  ]);
  // a capture for translating always hides our layer: a chip that appeared a moment ago (Fetching image…) may not be
  // placed yet when overlaps are checked, and would then be read and translated as part of the page
  const hide = full ? ownLayer : null;
  if (hide) {
    const { waitMs } = await send("canvas/capture-wait", {}).catch(() => ({ waitMs: 0 }));
    if (waitMs) await new Promise((resolve) => window.setTimeout(resolve, waitMs));
    await hide.hide(true);
  }
  let reply;
  try {
    reply = await send("canvas/picture", {
      page: { x: rect.left + scrollX, y: rect.top + scrollY, w: rect.width, h: rect.height }, view, viewport: viewport(),
      windowWidth: innerWidth, // what a screen capture spans (scrollbar included): its scale
      dpr: devicePixelRatio, ratio: rect.width ? canvas.width / rect.width : 1, natural: { w: canvas.width, h: canvas.height }, full,
      ...(masks.length ? { masks } : {}),
      // what it showed at its last look: compared inside its box, so the reader's own toolbar doesn't count
      ...(known && !known.blank
        ? { known: { box: known.box, hash: known.hash, w: known.w, h: known.h, ...(known.ignore ? { ignore: known.ignore } : {}) } }
        : {}),
    });
  } finally {
    if (hide) await hide.hide(false);
  }
  if (!reply.ok) return { error: reply.message };
  return { info: { box: reply.box, hash: reply.hash, blank: false, ...(reply.ignore ? { ignore: reply.ignore } : {}) }, png: reply.png };
}

const MASK_PAD = 3; // CSS px around our elements (shadows, anti-aliased edges) also left out

/** Our own layer on the page (index.ts): where its visible parts are, and hiding it for a screen capture. */
interface OwnLayer {
  rects(): DOMRect[];
  hide(hidden: boolean): Promise<void>;
}
let ownLayer: OwnLayer | null = null;

export function setOwnLayer(layer: OwnLayer): void {
  ownLayer = layer;
}

/**
 * The page the canvas shows now (for lookups and page-flip checks), or why it can't be had. known: the page it showed
 * at its last look; a screen capture that still shows it keeps its box and fingerprint (see captureOf).
 */
export async function pageNow(canvas: HTMLCanvasElement, known?: CanvasPage): Promise<CanvasPage | { error: string }> {
  if (!canvas.width || !canvas.height) return { error: "The canvas is empty." };
  const got = (await read(canvas, false)) ?? (await captureOf(canvas, false, known));
  return "error" in got ? got : pageOf(canvas, got.info);
}

/**
 * The page to translate: its id and place, and its PNG (base64). A screen capture hides our notes and badges while
 * it's taken (captureOf), so they never appear in it, as in the page-flip looks' captures.
 */
export async function pictureForJob(
  canvas: HTMLCanvasElement, known?: CanvasPage,
): Promise<{ page: CanvasPage; bytes: { base64: string; type: string } } | { error: string }> {
  if (!canvas.width || !canvas.height) return { error: "The canvas is empty." };
  if (!isShown(canvas)) return { error: "This canvas is hidden right now (the reader shows another one)." };
  let got: { info: PageInfo; png?: string } | { error: string } | null = await read(canvas, true);
  let captured = false;
  if (!got) {
    // a canvas looks read directly but that took a capture here: the job's fingerprint would come from another
    // reading than the looks' (it may not match them later). Worth knowing when a reader misbehaves.
    if (readBefore.has(canvas)) diag(`  ${canvasLabel(canvas)}: the full read for translating failed: translating a screen capture instead`);
    got = await captureOf(canvas, true, known); // the page on screen keeps the identity its looks gave it
    captured = true;
  }
  if ("error" in got) return got;
  if (!got.png) return { error: "Couldn't get the canvas's picture." };
  const page = pageOf(canvas, got.info);
  if (page.blank) return { error: "This canvas shows no page right now (it's one plain colour)." };
  if (captured && !(await capturedCleanly(canvas, page, known))) return { error: TURNING };
  return { page, bytes: { base64: got.png, type: "image/png" } };
}

const TURNING = "The page was turning while it was read. Translate it again once it's shown.";
const SETTLE_CHECK_MAX_MS = 3000; // how long the check below waits for the page to settle, at most

/**
 * The capture a translation took can be of a page caught half-turned: a capture shows whatever is on screen at that
 * moment, and takes up to a second (Chrome allows two a second; the page-flip looks use them too). Decided by
 * comparing pictures, never by timing: it's clean when it shows the page the canvas showed before (the last look:
 * the page in front of you when you pressed Translate) or the page it settles on now (looked at until two looks in a
 * row agree). Only a capture that is neither page is refused. When it matches the page before, as when you wait for
 * "Fetching image", there's no extra capture at all.
 */
async function capturedCleanly(canvas: HTMLCanvasElement, page: CanvasPage, before?: CanvasPage): Promise<boolean> {
  if (before && !before.blank && samePage(page, before)) return true;
  const until = Date.now() + SETTLE_CHECK_MAX_MS;
  let previous: CanvasPage | null = null;
  while (Date.now() < until) {
    const now = await pageNow(canvas, page); // compared against the capture, so the reader's toolbar doesn't count
    if ("error" in now) break;
    if (previous && samePage(previous, now)) {
      const clean = samePage(now, page);
      diag(`  ${canvasLabel(canvas)}: translating: the page settled on ${shortId(now.id)}; the capture ${clean ? "shows it" : "showed neither it nor the page before: not translated"}`);
      return clean;
    }
    previous = now;
  }
  // never settled (or couldn't be looked at): the capture shows neither the page before nor a settled one
  diag(`  ${canvasLabel(canvas)}: translating: the page didn't settle within ${SETTLE_CHECK_MAX_MS} ms: not translated`);
  return false;
}

/**
 * Not animating (an ugoira, a game, a chart): two looks 400 ms apart show the same page. Only canvases we can read
 * are checked; one that only a screen capture can see counts as still (captures are kept for real requests).
 */
export async function isStill(canvas: HTMLCanvasElement): Promise<boolean> {
  if (methods.get(canvas) === "capture") return true;
  const a = await read(canvas, false);
  if (!a) return true;
  await new Promise((resolve) => window.setTimeout(resolve, 400));
  const b = await read(canvas, false);
  return !b || samePage(pageOf(canvas, a.info), pageOf(canvas, b.info));
}

// ------------------------------------------------------------ which canvases count

/** Big enough to be a page (its drawing size, like an image's natural size), and drawn on screen. */
export function bigCanvas(c: HTMLCanvasElement, min: number): boolean {
  if (c.width < min || c.height < min) return false;
  const r = c.getBoundingClientRect();
  return r.width >= 100 && r.height >= 100;
}

/**
 * The canvas under a point, also below transparent cover layers (readers put click layers over their pages). Readers
 * often make their canvases ignore the pointer (pointer-events: none), which hides them from the browser's
 * hit test; then the canvas whose box holds the point counts (the smallest, when boxes nest).
 */
export function canvasAtPoint(x: number, y: number, min: number, stack?: Element[]): HTMLCanvasElement | null {
  // stack: elementsFromPoint(x, y), when the caller already has it (the hover button asks on every pointer frame)
  if (!CANVASES.length) return null; // most pages have none: no hit test, no search
  for (const el of stack ?? document.elementsFromPoint(x, y)) if (el instanceof HTMLCanvasElement && bigCanvas(el, min)) return el;
  let best: HTMLCanvasElement | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const c of Array.from(CANVASES)) {
    if (!bigCanvas(c, min)) continue;
    const r = c.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
    if (!isShown(c)) continue; // a spare canvas the reader keeps hidden
    if (r.width * r.height < bestArea) {
      best = c;
      bestArea = r.width * r.height;
    }
  }
  return best;
}

/** Big canvases with a visible part, largest visible area first. */
export function visibleCanvases(min: number): HTMLCanvasElement[] {
  if (!CANVASES.length) return [];
  const v = viewport();
  return Array.from(CANVASES)
    .filter((c) => bigCanvas(c, min))
    .map((c) => {
      const r = c.getBoundingClientRect();
      return { c, area: Math.max(0, Math.min(v.w, r.right) - Math.max(0, r.left)) * Math.max(0, Math.min(v.h, r.bottom) - Math.max(0, r.top)) };
    })
    .filter((x) => x.area > 0 && isShown(x.c)) // the style check (it walks the parents) only for canvases on screen
    .sort((a, b) => b.area - a.area)
    .map((x) => x.c);
}

/**
 * The page's canvases, kept up to date by the browser: "any canvas?" is a length check, not a walk through the whole
 * page (the page-flip watch asks on every input, wheel ticks included; most pages have no canvas at all).
 */
const CANVASES = document.getElementsByTagName("canvas");

// ------------------------------------------------------------ page flips

// After input, readers draw the next page at once, or after a page-turn animation, or after loading it again (some
// draw a blurry preview first). A canvas gives no signal when it's done, and the reader's own code is never touched,
// so the extension looks:
// - every canvas at INPUT_CHECKS_MS after the input (these include canvases only a screen capture can read);
// - canvases read directly (nothing on screen changes) every SETTLE_EVERY_MS from the input until the page has
//   settled: it changed, then held still for SETTLE_STABLE_MS. A small copy takes a few ms; a canvas read through
//   toBlob (the whole canvas encoded first) is looked at every BLOB_EVERY_MS at most;
// - and, until SETTLE_MAX_MS after the input, at once when the page around it changes (a page counter, the address, a
//   swapped element: readers change those when they turn a page), so a late redraw is caught too.
const INPUT_CHECKS_MS = [350, 1000, 2500];
// A canvas only a screen capture can read (a capture can take over half a second) that showed no page at its last
// look is looked at once per input, at this fixed look, not at all three
const BLANK_CAPTURE_LOOK_MS = 1000;
const SETTLE_EVERY_MS = 250;
const SETTLE_STABLE_MS = 1250; // at least one look at a toBlob canvas after its change
const BLOB_EVERY_MS = 1000;
const STILL_MS = 2000; // a canvas taken for an animation that shows the same page this long isn't animating
const SETTLE_MAX_MS = 10000;
const SETTLE_IDLE_MS = 4000; // the settle looks stop this soon when the input changed no page at all
const PAGE_CHANGE_DELAY_MS = 150; // after a change around the canvas: one look, once the reader has drawn (at most ~6 a second)
const INPUT_GRACE_MS = 3000; // a change this soon after input is the user's page turn, not an animation (or while settling)
const RESIZE_DELAY_MS = 600; // and redraw the page, re-centred, once the window stops resizing
const SLOW_CHECK_MS = 2000; // readable canvases that show notes: an auto-advancing reader is noticed too
const ANIMATED_CHANGES = 3; // changes within ANIMATED_WINDOW_MS without input: an animation, not page flips
const ANIMATED_WINDOW_MS = 5000;

export interface WatchDeps {
  /** The canvases to keep an eye on now (those with notes or a job; on canvas sites, every visible big one). */
  canvases(): HTMLCanvasElement[];
  /** The canvas shows another page than before. */
  changed(canvas: HTMLCanvasElement, page: CanvasPage): void;
  /** The same page, drawn elsewhere inside the canvas (the reader re-centred it after a resize). */
  moved(canvas: HTMLCanvasElement, page: CanvasPage): void;
  /** Whether any watched canvas is readable and shows notes (the slow check only runs then). */
  slowNeeded(): boolean;
  /** Our own element on the page (the notes layer): its changes aren't the reader's. */
  ownHost(): Element | null;
}

export class CanvasWatch {
  private on = false;
  private timer: number | undefined;
  private followUps: number[] = [];
  private slow: number | undefined;
  private checking = false;
  private again = false;
  private lastInput = 0;
  private settling = false; // within SETTLE_MAX_MS of the last input (see INPUT_CHECKS_MS)
  private looping = false; // looking every SETTLE_EVERY_MS until the page settles
  private changedSinceInput = false;
  private lastChangeAt = 0;
  private settleTimer: number | undefined;
  private windowTimer: number | undefined;
  private pageChangeTimer: number | undefined;
  private pageChanges: MutationObserver | null = null;
  private readonly onPageChange = (records?: MutationRecord[]) => {
    const host = this.deps.ownHost();
    if (records && host && records.every((r) => r.target === host || host.contains(r.target))) return; // our own
    if (this.pageChangeTimer !== undefined) return;
    this.pageChangeTimer = window.setTimeout(() => {
      this.pageChangeTimer = undefined;
      if (this.settling && !this.looping) this.check(true, "page changed around it"); // else the loop's next look covers it
    }, PAGE_CHANGE_DELAY_MS);
  };
  private readonly onAddressChange = () => this.onPageChange();
  private readonly seen = new WeakMap<HTMLCanvasElement, CanvasPage>(); // the page each canvas showed last
  private readonly changes = new WeakMap<HTMLCanvasElement, number[]>(); // when it changed without input
  private readonly animated = new WeakSet<HTMLCanvasElement>();
  private readonly changedAt = new WeakMap<HTMLCanvasElement, number>(); // when a look last found another page
  private readonly skipped = new WeakSet<HTMLCanvasElement>(); // its latest change was taken for animation
  private readonly lookedAt = new WeakMap<HTMLCanvasElement, number>();
  private readonly onInput = (ev: Event) => {
    // nothing to do on a page without canvases (most of the web): no timers, no observer
    if (!CANVASES.length) return;
    // typing in a field (a search box, a login form) never turns a page; which key it was is never read
    if (ev.type === "keyup" && isEditable(ev.target)) return;
    if (diagOn() && Date.now() - this.lastInput > 200) diag(`input (${ev.type})`); // not every wheel tick
    markInput();
    this.lastInput = Date.now();
    this.changedSinceInput = false;
    for (const t of this.followUps) window.clearTimeout(t);
    this.followUps = INPUT_CHECKS_MS.slice(1).map((ms) => window.setTimeout(
      () => this.check(false, `fixed look ${ms} ms`, ms === BLANK_CAPTURE_LOOK_MS), ms));
    this.soon(INPUT_CHECKS_MS[0], `fixed look ${INPUT_CHECKS_MS[0]} ms`);
    this.openWindow();
  };
  private readonly onResize = () => this.soon(RESIZE_DELAY_MS, "window resized");

  constructor(private readonly deps: WatchDeps) {}

  start(): void {
    if (this.on) return;
    this.on = true;
    for (const type of ["pointerup", "keyup", "wheel", "touchend"]) document.addEventListener(type, this.onInput, { capture: true, passive: true });
    window.addEventListener("resize", this.onResize, { passive: true });
    this.slow = window.setInterval(() => {
      if (this.deps.slowNeeded()) this.check(false, "every 2 s (notes shown)");
    }, SLOW_CHECK_MS);
    this.soon(undefined, "start");
  }

  stop(): void {
    if (!this.on) return;
    this.on = false;
    for (const type of ["pointerup", "keyup", "wheel", "touchend"]) document.removeEventListener(type, this.onInput, { capture: true });
    window.removeEventListener("resize", this.onResize);
    window.clearTimeout(this.timer);
    for (const t of this.followUps) window.clearTimeout(t);
    this.followUps = [];
    this.closeWindow();
    window.clearInterval(this.slow);
  }

  /**
   * The SETTLE_MAX_MS after an input: the settle loop, and looks when the page around the canvas changes. Opened only
   * when there are canvases to watch (a reader page), checked once per window rather than on every wheel tick.
   */
  private openWindow(): void {
    if (!this.settling && !this.deps.canvases().length) return;
    this.settling = true;
    window.clearTimeout(this.windowTimer);
    this.windowTimer = window.setTimeout(() => this.closeWindow(), SETTLE_MAX_MS);
    if (!this.pageChanges) {
      this.pageChanges = new MutationObserver(this.onPageChange);
      this.pageChanges.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      window.addEventListener("popstate", this.onAddressChange);
      window.addEventListener("hashchange", this.onAddressChange);
    }
    if (!this.looping) {
      this.looping = true;
      this.settleTimer = window.setTimeout(() => this.settleLook(), SETTLE_EVERY_MS);
    }
  }

  private closeWindow(): void {
    this.settling = false;
    this.looping = false;
    window.clearTimeout(this.windowTimer);
    window.clearTimeout(this.settleTimer);
    window.clearTimeout(this.pageChangeTimer);
    this.pageChangeTimer = undefined;
    this.pageChanges?.disconnect();
    this.pageChanges = null;
    window.removeEventListener("popstate", this.onAddressChange);
    window.removeEventListener("hashchange", this.onAddressChange);
  }

  /** One look of the settle loop at directly read canvases; it ends once the page changed and then held still. */
  private async settleLook(): Promise<void> {
    if (!this.on || !this.looping) return;
    if (this.changedSinceInput && Date.now() - this.lastChangeAt >= SETTLE_STABLE_MS) {
      this.looping = false; // settled; a change around the canvas still gets a look until the window closes
      diag("settled: the settle looks stop");
      return;
    }
    if (!this.changedSinceInput && Date.now() - this.lastInput >= SETTLE_IDLE_MS) {
      // the input turned no page (a click on the page, a scroll): stop reading; a change around the canvas still
      // gets a look until the window closes, so a very slow page load is caught too
      this.looping = false;
      diag(`no page change in ${SETTLE_IDLE_MS} ms: the settle looks stop`);
      return;
    }
    await this.check(true, "settle look");
    if (this.looping) this.settleTimer = window.setTimeout(() => this.settleLook(), SETTLE_EVERY_MS);
  }

  /** What a canvas showed last (set when it's translated, or found by a check). */
  remember(canvas: HTMLCanvasElement, page: CanvasPage): void {
    this.seen.set(canvas, page);
  }

  last(canvas: HTMLCanvasElement): CanvasPage | undefined {
    return this.seen.get(canvas);
  }

  isAnimated(canvas: HTMLCanvasElement): boolean {
    return this.animated.has(canvas);
  }

  /** Check shortly (after input, a new canvas, a resize). */
  soon(delay = INPUT_CHECKS_MS[0], why = "a new canvas or job"): void {
    if (!this.on) return;
    window.clearTimeout(this.timer);
    // after input, the first fixed look leaves blank captured canvases to BLANK_CAPTURE_LOOK_MS; other looks take them
    const blankCaptures = why !== `fixed look ${INPUT_CHECKS_MS[0]} ms`;
    this.timer = window.setTimeout(() => this.check(false, why, blankCaptures), delay);
  }

  /**
   * Looks at every watched canvas; true if one shows another page than at the last look (or the look was put off
   * because one was already running). directOnly: skip canvases that can only be captured from the screen.
   */
  private async check(directOnly = false, why = "", blankCaptures = false): Promise<boolean> {
    if (this.checking) {
      if (!directOnly) this.again = true; // the settle loop and page changes look again soon by themselves
      diag(`look (${why}): put off, one is running`);
      return true;
    }
    this.checking = true;
    let changedAny = false;
    try {
      const watched = this.deps.canvases();
      if (diagOn()) {
        const all = Array.from(document.querySelectorAll("canvas")).filter((c) => c.width >= 300 && c.height >= 300);
        diag(`look (${why}): watching ${watched.map(canvasLabel).join(", ") || "no canvas"}; big canvases on the page: ` +
          all.map((c) => {
            const r = c.getBoundingClientRect();
            const onScreen = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && r.width > 0;
            return `${canvasLabel(c)} ${onScreen ? "on screen" : "off screen"}`;
          }).join(", "));
        for (const c of all) {
          const style = canvasStyleChange(c);
          if (style) diag(`  ${canvasLabel(c)} shown with: ${style}`);
        }
      }
      for (const canvas of watched) {
        if (!canvas.isConnected) continue;
        if (!isShown(canvas)) {
          diag(`  ${canvasLabel(canvas)}: hidden: not looked at`);
          continue; // a spare canvas the reader keeps hidden: looked at again once it's shown
        }
        if (directOnly) {
          const method = methods.get(canvas);
          // not looked at yet (its way of reading is unknown, it could take a screen capture), or only by a screen
          // capture, which would hide the notes for a moment: the fixed looks only
          if (method === undefined || method === "capture") continue;
          // read through toBlob (encodes the whole canvas, heavier): at most every BLOB_EVERY_MS
          if (method === "blob" && Date.now() - (this.lookedAt.get(canvas) ?? 0) < BLOB_EVERY_MS) continue;
        }
        if (!blankCaptures && methods.get(canvas) === "capture" && this.seen.get(canvas)?.blank) continue;
        this.lookedAt.set(canvas, Date.now());
        const started = performance.now();
        const page = await pageNow(canvas, this.seen.get(canvas));
        if ("error" in page) {
          diag(`  ${canvasLabel(canvas)}: can't read (${page.error})`);
          continue;
        }
        const before = this.seen.get(canvas);
        if (diagOn()) {
          const distance = before ? hashDistance(before.hash, page.hash) : null;
          diag(`  ${canvasLabel(canvas)} read by ${methods.get(canvas)} in ${Math.round(performance.now() - started)} ms: ` +
            `page ${page.blank ? "NONE (one plain colour)" : shortId(page.id)} ${page.w}×${page.h} box ${page.box.map((v) => v.toFixed(2)).join(",")}; ` +
            (before ? `last ${shortId(before.id)} ${before.w}×${before.h}, ${distance} bits apart → ` +
              (samePage(before, page) ? "same page" : "another page") : "first look"));
        }
        if (before && samePage(before, page)) {
          // the same page for STILL_MS: not animating any more (a reader taken for an animation while it loaded a
          // page). A page change skipped as animation is handled now.
          const still = Date.now() - (this.changedAt.get(canvas) ?? 0) >= STILL_MS;
          if (still && this.animated.delete(canvas)) {
            diag(`  ${canvasLabel(canvas)}: still for ${STILL_MS} ms, no longer taken for an animation`);
            if (this.skipped.delete(canvas)) this.deps.changed(canvas, page);
          }
          if (page.box.some((v, i) => Math.abs(v - before.box[i]) > 0.005)) {
            this.seen.set(canvas, { ...before, box: page.box });
            this.deps.moved(canvas, page);
          }
          continue;
        }
        this.seen.set(canvas, page);
        this.changedAt.set(canvas, Date.now());
        changedAny = true;
        if (this.settling) {
          this.changedSinceInput = true;
          this.lastChangeAt = Date.now();
        }
        if (before && this.noteChange(canvas)) {
          this.skipped.add(canvas); // an animation: its notes stay
          diag(`  ${canvasLabel(canvas)}: taken for an animation, change skipped`);
          continue;
        }
        this.skipped.delete(canvas);
        this.deps.changed(canvas, page);
      }
    } finally {
      this.checking = false;
      if (this.again) {
        this.again = false;
        this.soon();
      }
    }
    return changedAny;
  }

  /** A change without recent input; true once the canvas counts as animated. */
  private noteChange(canvas: HTMLCanvasElement): boolean {
    if (this.animated.has(canvas)) return true;
    const now = Date.now();
    if (this.settling || now - this.lastInput < INPUT_GRACE_MS) return false; // the user turned the page
    const times = (this.changes.get(canvas) ?? []).filter((t) => now - t < ANIMATED_WINDOW_MS);
    times.push(now);
    this.changes.set(canvas, times);
    if (times.length >= ANIMATED_CHANGES) {
      this.animated.add(canvas);
      return true;
    }
    return false;
  }
}
