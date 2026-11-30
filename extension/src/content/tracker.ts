// Keeping notes and badges on their images.
// Only images with notes or a badge are tracked. Events wake a requestAnimationFrame loop that reads every visible
// tracked image first, then writes only the groups whose geometry changed; it sleeps after ~500 ms without change,
// and a slow 500 ms check catches movement no event reports.
import type { Result } from "../shared/api";
import type { Box } from "../shared/canvas-math";
import type { BadgeState } from "../shared/messages";
import { EMPTY, contentBox, drawnRect, intersect, type Edges, type Rect } from "./mapping";

/** What notes go on: an image, or a canvas a reader draws its pages on. */
export type Picture = HTMLImageElement | HTMLCanvasElement;

/** The picture's own size in pixels: an image's natural size, a canvas's drawing size. */
export function naturalSize(el: Picture): { w: number; h: number } {
  return el instanceof HTMLImageElement ? { w: el.naturalWidth, h: el.naturalHeight } : { w: el.width, h: el.height };
}

/** The URL an image shows (currentSrc, else src); "" for a canvas, whose id comes from its fingerprint. */
export function shownUrl(el: Picture): string {
  return el instanceof HTMLImageElement ? el.currentSrc || el.src : "";
}

const SLEEP_AFTER_MS = 500;
const SLOW_CHECK_MS = 500;
const COVER_CHECK_MS = 250;
const REPLACED = new Set(["IMG", "CANVAS", "VIDEO", "IFRAME", "EMBED", "OBJECT", "PICTURE"]);

export interface Entry {
  el: Picture;
  key: string;
  src: string; // the URL the notes or job belong to (a canvas: its page's id, canvas:<site>/<fingerprint>)
  box?: Box; // a canvas: where the page is inside it (fractions); notes are placed on this part. Images: none.
  group: HTMLDivElement; // note boxes, clipped to the visible part of the picture
  boxes: HTMLDivElement[];
  badge: HTMLDivElement | null;
  state: BadgeState | null; // what the badge last showed (the right-click menu needs it)
  result: Result | null;
  hidden: boolean; // Hide notes from the right-click menu
  style: CSSStyleDeclaration; // live
  edges: { borders: Edges; padding: Edges };
  clippers: Element[]; // ancestors whose overflow clips the image
  near: boolean;
  covered: boolean; // something solid is on top (a site's zoom view, a modal)
  coverCheckedAt: number;
  last: string;
  drawn: Rect; // where the picture is drawn, from the last sync
  visible: Rect; // the part of it on screen
}

function px(value: string): number {
  return parseFloat(value) || 0;
}

function readEdges(s: CSSStyleDeclaration): Entry["edges"] {
  return {
    borders: [px(s.borderTopWidth), px(s.borderRightWidth), px(s.borderBottomWidth), px(s.borderLeftWidth)],
    padding: [px(s.paddingTop), px(s.paddingRight), px(s.paddingBottom), px(s.paddingLeft)],
  };
}

function findClippers(img: Element): Element[] {
  const out: Element[] = [];
  for (let el = img.parentElement; el && el !== document.documentElement; el = el.parentElement) {
    const s = getComputedStyle(el);
    // overflow doesn't apply to inline boxes (an <a> around the image): its box is one text line, not a clip
    if (s.display === "inline" || s.display === "contents") continue;
    if (s.overflowX !== "visible" || s.overflowY !== "visible") out.push(el);
  }
  return out;
}

/** An element that hides what's under it: replaced content, or a mostly opaque background. */
function isSolid(el: Element): boolean {
  if (REPLACED.has(el.tagName)) {
    // transparent 1 px cover images that readers stretch over pages don't count
    return !(el instanceof HTMLImageElement && el.naturalWidth <= 16 && el.naturalHeight <= 16);
  }
  const s = getComputedStyle(el);
  if (s.backgroundImage !== "none" && !s.backgroundImage.startsWith("linear-gradient")) return true;
  const alpha = s.backgroundColor.match(/rgba?\(([^)]+)\)/)?.[1].split(/[\s,/]+/)[3];
  return s.backgroundColor !== "transparent" && (alpha === undefined || parseFloat(alpha) >= 0.5);
}

/**
 * Is the image covered at the middle of its visible part? Elements above it at that point come first in
 * elementsFromPoint. If the image itself isn't hit-testable (pointer-events: none), we can't tell: not covered.
 */
function isCovered(img: Picture, visible: Rect): boolean {
  const stack = document.elementsFromPoint(visible.x + visible.w / 2, visible.y + visible.h / 2);
  const at = stack.indexOf(img);
  if (at < 0) return false;
  for (let i = 0; i < at; i++) {
    const el = stack[i];
    if (el.contains(img)) continue; // an ancestor drawn as one layer with it
    if (isSolid(el)) return true;
  }
  return false;
}

function clipRect(el: Element): Rect {
  const r = el.getBoundingClientRect();
  // the padding box: inside the borders
  return { x: r.left + el.clientLeft, y: r.top + el.clientTop, w: el.clientWidth || r.width, h: el.clientHeight || r.height };
}

/**
 * Where the picture is drawn on screen, and the part of it that's visible (viewport and clipping ancestors).
 * box (a canvas's page inside it): the drawn picture is that part of the canvas.
 */
function geometry(img: Picture, style: CSSStyleDeclaration, edges: Entry["edges"], clippers: Element[], box?: Box): { drawn: Rect; visible: Rect } {
  if (!img.isConnected || style.display === "none" || style.visibility === "hidden") return { drawn: EMPTY, visible: EMPTY };
  const r = img.getBoundingClientRect();
  if (!r.width || !r.height) return { drawn: EMPTY, visible: EMPTY };
  // on-screen scale from CSS transforms: bounding size over layout size
  const sx = img.offsetWidth ? r.width / img.offsetWidth : 1;
  const sy = img.offsetHeight ? r.height / img.offsetHeight : 1;
  const content = contentBox({ x: r.left, y: r.top, w: r.width, h: r.height }, edges.borders, edges.padding, sx, sy);
  const natural = naturalSize(img);
  let drawn = drawnRect(content, natural.w, natural.h, style.objectFit, style.objectPosition, sx, sy);
  if (box) {
    const [x1, y1, x2, y2] = box;
    drawn = { x: drawn.x + drawn.w * x1, y: drawn.y + drawn.h * y1, w: drawn.w * (x2 - x1), h: drawn.h * (y2 - y1) };
  }
  const viewport: Rect = { x: 0, y: 0, w: document.documentElement.clientWidth || innerWidth, h: document.documentElement.clientHeight || innerHeight };
  let visible = intersect(intersect(drawn, content), viewport);
  for (const c of clippers) {
    if (visible === EMPTY) break;
    visible = intersect(visible, clipRect(c));
  }
  return { drawn, visible };
}

/** The same for any picture, tracked or not (the snipping tool, the job panel); box: a canvas's page inside it. */
export function measureImage(img: Picture, box?: Box): { drawn: Rect; visible: Rect } {
  const style = getComputedStyle(img);
  return geometry(img, style, readEdges(style), findClippers(img), box);
}

let keySeq = 0;

export class Tracker {
  private entries = new Map<Picture, Entry>();
  private byKey = new Map<string, Entry>();
  private awake = false;
  private lastChange = 0;
  private slowTimer: number | undefined;
  private listening = false;
  private readonly intersection: IntersectionObserver;
  private readonly resize: ResizeObserver;
  private readonly mutation: MutationObserver;
  private readonly wake = () => this.wakeUp();
  private readonly onResize = () => {
    for (const e of this.entries.values()) e.clippers = findClippers(e.el);
    this.wakeUp();
  };
  private readonly onLoad = (ev: Event) => {
    const e = this.entries.get(ev.target as Picture);
    if (e && e.el instanceof HTMLImageElement && e.el.currentSrc && e.el.currentSrc !== e.src) this.onSwap(e);
    else this.wakeUp();
  };

  /** Called after each sync that moved something, so hover state can follow. */
  onSynced: () => void = () => undefined;
  /** The image now shows another URL (readers that reuse one <img>), or a canvas another page. */
  onSwap: (e: Entry) => void = (e) => this.untrack(e);

  constructor(private readonly root: HTMLElement) {
    this.intersection = new IntersectionObserver((records) => {
      for (const r of records) {
        const e = this.entries.get(r.target as Picture);
        if (e) e.near = r.isIntersecting;
      }
      this.wakeUp();
    }, { rootMargin: "300px" });
    this.resize = new ResizeObserver(this.wake);
    this.mutation = new MutationObserver(this.wake);
  }

  get(img: Picture): Entry | undefined {
    return this.entries.get(img);
  }

  byId(key: string): Entry | undefined {
    return this.byKey.get(key);
  }

  all(): IterableIterator<Entry> {
    return this.entries.values();
  }

  track(img: Picture): Entry {
    const existing = this.entries.get(img);
    if (existing) return existing;
    const group = document.createElement("div");
    group.className = "group";
    group.style.display = "none";
    this.root.append(group);
    const style = getComputedStyle(img);
    const e: Entry = {
      el: img, key: `img${++keySeq}-${Math.random().toString(36).slice(2, 8)}`, src: shownUrl(img),
      group, boxes: [], badge: null, state: null, result: null, hidden: false, style, edges: readEdges(style), clippers: findClippers(img),
      near: true, covered: false, coverCheckedAt: 0, last: "", drawn: EMPTY, visible: EMPTY,
    };
    this.entries.set(img, e);
    this.byKey.set(e.key, e);
    this.intersection.observe(img);
    this.resize.observe(img);
    if (img instanceof HTMLImageElement) img.addEventListener("load", this.onLoad); // a canvas has no load event
    this.listen();
    this.wakeUp();
    return e;
  }

  untrack(e: Entry): void {
    e.group.remove();
    e.badge?.remove();
    this.entries.delete(e.el);
    for (const [key, other] of this.byKey) if (other === e) this.byKey.delete(key); // its key and any earlier ones
    this.intersection.unobserve(e.el);
    this.resize.unobserve(e.el);
    if (e.el instanceof HTMLImageElement) e.el.removeEventListener("load", this.onLoad);
    if (!this.entries.size) this.unlisten();
  }

  /**
   * A job's element was replaced by this one (same picture): it takes over the job's key, which messages use. Its
   * earlier key keeps pointing to it (the popup can still jump to an earlier job's image).
   */
  rekey(e: Entry, key: string): void {
    if (e.key === key || this.byKey.has(key)) return;
    e.key = key;
    this.byKey.set(key, e);
  }

  /** Another key that finds this entry, its own key unchanged (a canvas's job: each page it translates has one). */
  alias(e: Entry, key: string): void {
    if (this.entries.get(e.el) === e) this.byKey.set(key, e);
  }

  /** That key no longer finds any entry (the canvas shows another page than its job's). */
  unalias(key: string): void {
    const e = this.byKey.get(key);
    if (e && e.key !== key) this.byKey.delete(key);
  }

  setResult(e: Entry, result: Result): void {
    e.result = result;
    if (e.el instanceof HTMLImageElement) e.src = e.el.currentSrc || e.el.src; // a canvas keeps its page's id
    e.group.replaceChildren();
    e.boxes = [];
    for (const block of result.blocks) {
      if (block.deleted) continue;
      const [x1, y1, x2, y2] = block.box;
      const box = document.createElement("div");
      box.className = block.failed || !block.translation ? "box failed" : "box";
      // fractions of the group, which is sized to the drawn picture: scrolling moves only the group
      box.style.left = `${x1 * 100}%`;
      box.style.top = `${y1 * 100}%`;
      box.style.width = `${(x2 - x1) * 100}%`;
      box.style.height = `${(y2 - y1) * 100}%`;
      e.group.append(box);
      e.boxes.push(box);
    }
    e.last = "";
    this.wakeUp();
  }

  setBadge(e: Entry, badge: HTMLDivElement | null): void {
    if (e.badge && e.badge !== badge) e.badge.remove();
    if (this.entries.get(e.el) !== e) {
      // an entry no longer tracked (its picture changed or left, while a job, a timer or the hover button still held
      // it): nothing of it is placed any more, so a badge added now would sit at the window's top-left for good
      badge?.remove();
      e.badge = null;
      return;
    }
    e.badge = badge;
    if (badge && !badge.isConnected) {
      badge.style.display = "none"; // until the next sync places it: never shown at the window's corner first
      this.root.append(badge);
    }
    e.last = "";
    this.wakeUp();
  }

  /** Drops entries whose image left the page, or that hold nothing any more. */
  prune(e: Entry): void {
    if (!e.result && !e.badge) this.untrack(e);
  }

  /** Re-place an entry after a change that isn't geometry (shown/hidden). */
  touch(e: Entry): void {
    e.last = "";
    this.wakeUp();
  }

  /** Jump to image: scroll it into view and outline it briefly. */
  reveal(e: Entry): void {
    e.el.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
    window.setTimeout(() => {
      const r = e.visible.w ? e.visible : e.drawn;
      if (!r.w) return;
      const flash = document.createElement("div");
      flash.className = "flash";
      flash.style.transform = `translate(${r.x}px, ${r.y}px)`;
      flash.style.width = `${r.w}px`;
      flash.style.height = `${r.h}px`;
      this.root.append(flash);
      window.setTimeout(() => flash.remove(), 1400);
    }, 500);
  }

  /** Everything off (the extension was switched off): no entries, listeners or observers left. */
  destroy(): void {
    for (const e of [...this.entries.values()]) this.untrack(e);
    this.unlisten();
    this.intersection.disconnect();
    this.resize.disconnect();
  }

  // ------------------------------------------------------------ events

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    document.addEventListener("scroll", this.wake, { capture: true, passive: true });
    window.addEventListener("resize", this.onResize, { passive: true });
    window.visualViewport?.addEventListener("resize", this.wake, { passive: true });
    window.visualViewport?.addEventListener("scroll", this.wake, { passive: true });
    this.mutation.observe(document.documentElement, { attributes: true, childList: true, subtree: true });
    this.slowTimer = window.setInterval(() => {
      if (!this.awake && this.sync()) this.wakeUp();
    }, SLOW_CHECK_MS);
  }

  private unlisten(): void {
    this.listening = false;
    document.removeEventListener("scroll", this.wake, { capture: true });
    window.removeEventListener("resize", this.onResize);
    window.visualViewport?.removeEventListener("resize", this.wake);
    window.visualViewport?.removeEventListener("scroll", this.wake);
    this.mutation.disconnect();
    window.clearInterval(this.slowTimer);
  }

  private wakeUp(): void {
    this.lastChange = performance.now();
    if (this.awake) return;
    this.awake = true;
    requestAnimationFrame(this.frame);
  }

  private readonly frame = () => {
    if (this.sync()) this.lastChange = performance.now();
    if (performance.now() - this.lastChange > SLEEP_AFTER_MS) this.awake = false;
    else requestAnimationFrame(this.frame);
  };

  // ------------------------------------------------------------ geometry

  private measure(e: Entry): { drawn: Rect; visible: Rect } {
    return geometry(e.el, e.style, e.edges, e.clippers, e.box);
  }

  /** One read-then-write pass; true if anything moved. */
  private sync(): boolean {
    const measured: [Entry, { drawn: Rect; visible: Rect }][] = [];
    for (const e of this.entries.values()) {
      if (!e.el.isConnected) {
        this.untrack(e);
        continue;
      }
      measured.push([e, e.near ? this.measure(e) : { drawn: EMPTY, visible: EMPTY }]);
    }
    const now = performance.now();
    for (const [e, geo] of measured) {
      if (geo.visible === EMPTY || now - e.coverCheckedAt < COVER_CHECK_MS) continue;
      e.coverCheckedAt = now;
      e.covered = isCovered(e.el, geo.visible);
    }
    let moved = false;
    for (const [e, geo] of measured) {
      const drawn = geo.drawn;
      const visible = e.covered ? EMPTY : geo.visible;
      const key = [drawn.x, drawn.y, drawn.w, drawn.h, visible.x, visible.y, visible.w, visible.h].map((n) => n.toFixed(1)).join();
      if (key === e.last) continue;
      e.last = key;
      e.drawn = drawn;
      e.visible = visible;
      moved = true;
      this.place(e);
    }
    if (moved) this.onSynced();
    return moved;
  }

  private place(e: Entry): void {
    const { drawn, visible, group, badge } = e;
    const shown = visible.w > 0 && visible.h > 0;
    const notes = shown && !!e.result && !e.hidden;
    group.style.display = notes ? "block" : "none";
    if (notes) {
      group.style.transform = `translate(${drawn.x}px, ${drawn.y}px)`;
      group.style.width = `${drawn.w}px`;
      group.style.height = `${drawn.h}px`;
      const top = visible.y - drawn.y;
      const left = visible.x - drawn.x;
      const right = drawn.x + drawn.w - (visible.x + visible.w);
      const bottom = drawn.y + drawn.h - (visible.y + visible.h);
      group.style.clipPath = `inset(${top}px ${right}px ${bottom}px ${left}px)`;
    }
    if (badge) {
      badge.style.display = shown ? "" : "none"; // "": the badge's own CSS (the hover chip is a flex row)
      // top-right corner of the visible picture, 6 px inside
      if (shown) badge.style.transform = `translate(calc(${visible.x + visible.w - 6}px - 100%), ${visible.y + 6}px)`;
    }
  }
}
