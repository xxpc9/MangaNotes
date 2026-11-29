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
import { canvasId, samePage, type Box } from "../shared/canvas-math";
import { analyzePage, pagePng, toBase64, type PageInfo } from "../shared/canvas-pixels";
import { send } from "../shared/messages";

/** A page shown in a canvas: its id, where it is inside the canvas, and its size in canvas pixels (the shape check). */
export interface CanvasPage {
  id: string;
  box: Box;
  hash: string;
  w: number;
  h: number;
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

/** Reading the canvas ourselves: a small copy (fast), else through toBlob (Firefox allows that more often). */
async function read(canvas: HTMLCanvasElement, full: boolean): Promise<{ info: PageInfo; png?: string } | null> {
  const method = methods.get(canvas);
  if (method !== "blob" && method !== "capture") {
    try {
      const info = analyzePage(canvas, 0, 0, canvas.width, canvas.height);
      if (!info.blank) {
        methods.set(canvas, "read");
        if (!full) return { info };
        const png = await pagePng(canvas, 0, 0, canvas.width, canvas.height, info.box, { w: canvas.width, h: canvas.height });
        return { info, png: await toBase64(png.blob) };
      }
    } catch {
      // the page doesn't let us read it this way
    }
  }
  if (method !== "capture") {
    try {
      const bitmap = await createImageBitmap(await toBlob(canvas));
      try {
        const info = analyzePage(bitmap, 0, 0, bitmap.width, bitmap.height);
        if (!info.blank) {
          methods.set(canvas, "blob");
          if (!full) return { info };
          const png = await pagePng(bitmap, 0, 0, bitmap.width, bitmap.height, info.box, { w: canvas.width, h: canvas.height });
          return { info, png: await toBase64(png.blob) };
        }
      } finally {
        bitmap.close();
      }
    } catch {
      // not readable at all (a "tainted" canvas): the screen capture below
    }
  }
  methods.set(canvas, "capture");
  return null;
}

/** Whether a canvas can be read quickly (a small copy; not through toBlob or a screen capture): the slow check's own. */
export function readsFast(canvas: HTMLCanvasElement): boolean {
  return methods.get(canvas) === "read";
}

async function captureOf(canvas: HTMLCanvasElement, full: boolean): Promise<{ info: PageInfo; png?: string } | { error: string }> {
  if (window !== window.top) return { error: "This reader's canvas is inside a frame and doesn't let Manga Notes read it." };
  const { rect, view, whole } = onScreen(canvas);
  if (!view.w || !view.h) return { error: "The canvas isn't on screen." };
  if (__BROWSER__ !== "firefox" && !whole) return { error: "Scroll so the whole canvas is visible, then try again." };
  const reply = await send("canvas/picture", {
    page: { x: rect.left + scrollX, y: rect.top + scrollY, w: rect.width, h: rect.height }, view, viewport: viewport(),
    windowWidth: innerWidth, // what a screen capture spans (scrollbar included): its scale
    dpr: devicePixelRatio, ratio: rect.width ? canvas.width / rect.width : 1, natural: { w: canvas.width, h: canvas.height }, full,
  });
  if (!reply.ok) return { error: reply.message };
  return { info: { box: reply.box, hash: reply.hash, blank: false }, png: reply.png };
}

/** The page the canvas shows now (for lookups and page-flip checks), or why it can't be had. */
export async function pageNow(canvas: HTMLCanvasElement): Promise<CanvasPage | { error: string }> {
  if (!canvas.width || !canvas.height) return { error: "The canvas is empty." };
  const got = (await read(canvas, false)) ?? (await captureOf(canvas, false));
  return "error" in got ? got : pageOf(canvas, got.info);
}

/**
 * The page to translate: its id and place, and its PNG (base64). hideLayer hides our notes during a screen
 * capture, so they never appear in it.
 */
export async function pictureForJob(
  canvas: HTMLCanvasElement, hideLayer: (hidden: boolean) => Promise<void>,
): Promise<{ page: CanvasPage; bytes: { base64: string; type: string } } | { error: string }> {
  if (!canvas.width || !canvas.height) return { error: "The canvas is empty." };
  let got: { info: PageInfo; png?: string } | { error: string } | null = await read(canvas, true);
  if (!got) {
    await hideLayer(true);
    try {
      got = await captureOf(canvas, true);
    } finally {
      await hideLayer(false);
    }
  }
  if ("error" in got) return got;
  if (!got.png) return { error: "Couldn't get the canvas's picture." };
  return { page: pageOf(canvas, got.info), bytes: { base64: got.png, type: "image/png" } };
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
export function canvasAtPoint(x: number, y: number, min: number): HTMLCanvasElement | null {
  for (const el of document.elementsFromPoint(x, y)) if (el instanceof HTMLCanvasElement && bigCanvas(el, min)) return el;
  let best: HTMLCanvasElement | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const c of Array.from(document.querySelectorAll("canvas"))) {
    if (!bigCanvas(c, min)) continue;
    const r = c.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
    const s = getComputedStyle(c);
    if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0) continue;
    if (r.width * r.height < bestArea) {
      best = c;
      bestArea = r.width * r.height;
    }
  }
  return best;
}

/** Big canvases with a visible part, largest visible area first. */
export function visibleCanvases(min: number): HTMLCanvasElement[] {
  const v = viewport();
  return Array.from(document.querySelectorAll("canvas"))
    .filter((c) => bigCanvas(c, min))
    .map((c) => {
      const r = c.getBoundingClientRect();
      return { c, area: Math.max(0, Math.min(v.w, r.right) - Math.max(0, r.left)) * Math.max(0, Math.min(v.h, r.bottom) - Math.max(0, r.top)) };
    })
    .filter((x) => x.area > 0)
    .sort((a, b) => b.area - a.area)
    .map((x) => x.c);
}

// ------------------------------------------------------------ page flips

// After input, readers draw the next page at once, or after a page-turn animation: look again a few times
const INPUT_CHECKS_MS = [350, 1000, 2500];
const INPUT_GRACE_MS = 3000; // a change this soon after input is the user's page turn, not an animation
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
}

export class CanvasWatch {
  private on = false;
  private timer: number | undefined;
  private followUps: number[] = [];
  private slow: number | undefined;
  private checking = false;
  private again = false;
  private lastInput = 0;
  private readonly seen = new WeakMap<HTMLCanvasElement, CanvasPage>(); // the page each canvas showed last
  private readonly changes = new WeakMap<HTMLCanvasElement, number[]>(); // when it changed without input
  private readonly animated = new WeakSet<HTMLCanvasElement>();
  private readonly onInput = () => {
    this.lastInput = Date.now();
    for (const t of this.followUps) window.clearTimeout(t);
    this.followUps = INPUT_CHECKS_MS.slice(1).map((ms) => window.setTimeout(() => this.check(), ms));
    this.soon(INPUT_CHECKS_MS[0]);
  };
  private readonly onResize = () => this.soon(RESIZE_DELAY_MS);

  constructor(private readonly deps: WatchDeps) {}

  start(): void {
    if (this.on) return;
    this.on = true;
    for (const type of ["pointerup", "keyup", "wheel", "touchend"]) document.addEventListener(type, this.onInput, { capture: true, passive: true });
    window.addEventListener("resize", this.onResize, { passive: true });
    this.slow = window.setInterval(() => {
      if (this.deps.slowNeeded()) this.check();
    }, SLOW_CHECK_MS);
    this.soon();
  }

  stop(): void {
    if (!this.on) return;
    this.on = false;
    for (const type of ["pointerup", "keyup", "wheel", "touchend"]) document.removeEventListener(type, this.onInput, { capture: true });
    window.removeEventListener("resize", this.onResize);
    window.clearTimeout(this.timer);
    for (const t of this.followUps) window.clearTimeout(t);
    this.followUps = [];
    window.clearInterval(this.slow);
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
  soon(delay = INPUT_CHECKS_MS[0]): void {
    if (!this.on) return;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.check(), delay);
  }

  private async check(): Promise<void> {
    if (this.checking) {
      this.again = true;
      return;
    }
    this.checking = true;
    try {
      for (const canvas of this.deps.canvases()) {
        if (!canvas.isConnected) continue;
        const page = await pageNow(canvas);
        if ("error" in page) continue;
        const before = this.seen.get(canvas);
        if (before && samePage(before, page)) {
          if (page.box.some((v, i) => Math.abs(v - before.box[i]) > 0.005)) {
            this.seen.set(canvas, { ...before, box: page.box });
            this.deps.moved(canvas, page);
          }
          continue;
        }
        this.seen.set(canvas, page);
        if (before && this.noteChange(canvas)) continue; // an animation: its notes stay
        this.deps.changed(canvas, page);
      }
    } finally {
      this.checking = false;
      if (this.again) {
        this.again = false;
        this.soon();
      }
    }
  }

  /** A change without recent input; true once the canvas counts as animated. */
  private noteChange(canvas: HTMLCanvasElement): boolean {
    if (this.animated.has(canvas)) return true;
    const now = Date.now();
    if (now - this.lastInput < INPUT_GRACE_MS) return false; // the user turned the page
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
