// Auto-show: images on the page, and ones added or swapped later
// (infinite scroll, lightboxes, single-image readers), are looked up by URL in batches and get their saved notes.
// Only URLs are sent, and only to the backend; nothing is downloaded.
import type { Result } from "../shared/api";
import { parseCanvasId, samePage, sameShape } from "../shared/canvas-math";
import { send } from "../shared/messages";
import type { CanvasPage } from "./canvas";
import { canvasLabel, diag, diagOn, shortId } from "./diag";

const BATCH_MS = 250;
const MAX_URLS = 200; // per request
const MIN_SIDE = 100; // natural size below this (icons, avatars) isn't looked up
const ASPECT_TOLERANCE = 0.01;
const MAX_KNOWN = 5000; // looked-up addresses remembered per page

/** Every URL an image can show, the displayed one first: currentSrc, src, srcset and <picture> sources. */
export function candidateUrls(img: HTMLImageElement): string[] {
  const urls: string[] = [];
  const add = (u: string | null | undefined) => {
    if (!u) return;
    try {
      const abs = new URL(u, img.baseURI).href;
      if (/^https?:/i.test(abs) && !urls.includes(abs)) urls.push(abs);
    } catch {
      // not a URL
    }
  };
  const addSrcset = (srcset: string | null) => {
    // "a.jpg 1x, b.jpg 2x" or "a.jpg 600w,b.jpg 1200w". URLs may contain commas (Cloudinary's "w_300,h_200"), so
    // split only at a comma followed by a space or by the start of the next URL.
    for (const part of (srcset ?? "").split(/,\s+|,(?=https?:|\/)/)) add(part.trim().split(/\s+/)[0]);
  };
  add(img.currentSrc);
  add(img.getAttribute("src"));
  addSrcset(img.getAttribute("srcset"));
  if (img.parentElement instanceof HTMLPictureElement) {
    for (const source of Array.from(img.parentElement.querySelectorAll("source"))) addSrcset(source.getAttribute("srcset"));
  }
  return urls;
}

/** A result found under another URL than the displayed one must be the same picture: same aspect ratio. */
function fits(img: HTMLImageElement, result: Result): boolean {
  if (!img.naturalWidth || !img.naturalHeight || !result.width || !result.height) return true;
  const a = img.naturalWidth / img.naturalHeight;
  const b = result.width / result.height;
  return Math.abs(a - b) / b <= ASPECT_TOLERANCE;
}

export class AutoShow {
  // url (or canvas page id) → result, for this page's lifetime; at most MAX_KNOWN, the oldest go first (a dropped
  // one is simply looked up again if it shows up: endless-scroll pages see thousands of images)
  private known = new Map<string, Result | null>();

  private know(key: string, result: Result | null): void {
    this.known.delete(key); // re-added at the end: the newest is kept longest
    this.known.set(key, result);
    if (this.known.size > MAX_KNOWN) this.known.delete(this.known.keys().next().value!);
  }
  private pending = new Set<HTMLImageElement>();
  private canvasPending = new Map<HTMLCanvasElement, CanvasPage>();
  /** Canvas pages (content/canvas.ts): a saved result for the page a canvas shows. */
  attachCanvas: (canvas: HTMLCanvasElement, result: Result, page: CanvasPage) => void = () => undefined;
  private timer: number | undefined;
  private quick = false; // the next lookup runs at once (the first one after start), not after BATCH_MS
  private observer: MutationObserver | null = null;
  private readonly onLoad = (ev: Event) => {
    if (ev.target instanceof HTMLImageElement) this.queue(ev.target);
  };

  constructor(
    private readonly attach: (img: HTMLImageElement, result: Result) => void,
    private readonly hasNotesFor: (img: HTMLImageElement) => boolean,
  ) {}

  start(): void {
    if (this.observer) return;
    this.observer = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === "attributes") {
          if (r.target instanceof HTMLImageElement) this.queue(r.target);
          else if (r.target instanceof HTMLSourceElement && r.target.parentElement) this.queueAll(r.target.parentElement);
        } else {
          for (const node of Array.from(r.addedNodes)) if (node instanceof Element) this.queueAll(node);
        }
      }
    });
    this.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcset"] });
    // load doesn't bubble, but its capture phase passes the document: catches lazy images and srcset switches
    document.addEventListener("load", this.onLoad, true);
    this.quick = true; // the images already on the page: looked up at once
    this.queueAll(document.documentElement);
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    document.removeEventListener("load", this.onLoad, true);
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.canvasPending.clear();
  }

  /** A result this page just got (a finished job): later elements with the same URL show it at once. */
  remember(img: HTMLImageElement, result: Result): void {
    for (const url of candidateUrls(img).slice(0, 2)) this.know(url, result);
  }

  /** A job finished for a picture no element shows right now: an element that shows it later gets the notes. */
  rememberUrl(url: string, result: Result): void {
    this.know(url, result);
  }

  /** Forget: the image's URLs have no notes any more. */
  forget(img: HTMLImageElement): void {
    for (const url of candidateUrls(img)) this.know(url, null);
  }

  /** Forget a canvas page: its id has no notes any more. */
  forgetId(id: string): void {
    this.know(id, null);
  }

  /** A canvas shows this page (on a site where canvas pages were translated): look its notes up with the next batch. */
  queueCanvas(canvas: HTMLCanvasElement, page: CanvasPage): void {
    if (page.blank) return; // no page: nothing to look up (a blank page's fingerprint would match every other blank one)
    this.canvasPending.set(canvas, page);
    this.schedule();
  }

  /** The next lookup: at once for the page's images on start (their notes show sooner), then in batches. */
  private schedule(): void {
    if (this.timer === undefined) this.timer = window.setTimeout(() => this.flush(), this.quick ? 0 : BATCH_MS);
  }

  /** Clear all: nothing this page looked up is valid any more. */
  clear(): void {
    this.known.clear();
  }

  private queueAll(root: Element): void {
    if (root instanceof HTMLImageElement) this.queue(root);
    for (const img of Array.from(root.getElementsByTagName("img"))) this.queue(img);
  }

  queue(img: HTMLImageElement): void {
    this.pending.add(img);
    this.schedule();
  }

  private async flush(): Promise<void> {
    this.timer = undefined;
    this.quick = false;
    const imgs = [...this.pending].filter((img) => {
      if (!img.isConnected) return false;
      if (img.complete && img.naturalWidth && Math.max(img.naturalWidth, img.naturalHeight) < MIN_SIDE) return false;
      return !this.hasNotesFor(img);
    });
    this.pending.clear();
    const unknown = new Set<string>();
    for (const img of imgs) for (const url of candidateUrls(img)) if (!this.known.has(url)) unknown.add(url);

    const urls = [...unknown];
    for (let i = 0; i < urls.length; i += MAX_URLS) {
      const chunk = urls.slice(i, i + MAX_URLS);
      const { results } = await send("results/lookup", { urls: chunk }).catch(() => ({ results: {} as Record<string, Result | null> }));
      // a URL the backend didn't answer (offline) stays unknown and is asked again next time
      for (const url of chunk) if (url in results) this.know(url, results[url] ?? null);
    }

    for (const img of imgs) {
      if (!img.isConnected || this.hasNotesFor(img)) continue;
      for (const url of candidateUrls(img)) {
        const result = this.known.get(url);
        if (result && fits(img, result)) {
          this.attach(img, result);
          break;
        }
      }
    }
    await this.flushCanvases();
  }

  /** Canvas pages: by id first; the backend also finds a close fingerprint of the same site (redrawn, captured). */
  private async flushCanvases(): Promise<void> {
    if (!this.canvasPending.size) return;
    const canvases = [...this.canvasPending];
    this.canvasPending.clear();
    const ask = canvases.filter(([, page]) => !this.known.has(page.id));
    if (diagOn()) {
      for (const [canvas, page] of canvases) {
        const k = this.known.get(page.id);
        diag(`  lookup ${canvasLabel(canvas)} page ${shortId(page.id)}: ` +
          (!this.known.has(page.id) ? "not known on this page yet: asking the backend" : k ? "known: has notes" : "known: no notes (asked before)") +
          `; ${[...this.known.values()].filter(Boolean).length} pages with notes known here`);
      }
    }
    if (ask.length) {
      const items = ask.map(([, page]) => ({ id: page.id, width: page.w, height: page.h, ...(page.ignore ? { ignore: page.ignore } : {}) }));
      const { results } = await send("results/lookup-canvas", { site: location.hostname, items })
        .catch(() => ({ results: {} as Record<string, Result | null> }));
      for (const { id } of items) {
        diag(`  backend: ${shortId(id)} → ${!(id in results) ? "no answer (offline?)" : results[id] ? `notes (image ${results[id]!.image_id})` : "no notes"}`);
        if (id in results) this.know(id, results[id] ?? null);
      }
    }
    for (const [canvas, page] of canvases) {
      const exact = this.known.get(page.id);
      const near = exact && sameShape(page.w, page.h, exact.width, exact.height) ? null : this.nearKnown(page);
      const result = near ?? (exact && sameShape(page.w, page.h, exact.width, exact.height) ? exact : null);
      if (diagOn()) {
        const why = exact && !sameShape(page.w, page.h, exact.width, exact.height)
          ? `its notes are for another shape (${exact.width}×${exact.height} vs ${page.w}×${page.h})` : "";
        diag(`  ${canvasLabel(canvas)} ${shortId(page.id)}: ` + (result
          ? (near ? "notes from a close page known here" : "notes for this page") + (canvas.isConnected ? "" : ", but the canvas left the page")
          : `no notes${why ? `: ${why}` : ""}`));
      }
      if (canvas.isConnected && result) this.attachCanvas(canvas, result, page);
    }
  }

  /** A result this page already knows for a close fingerprint (the page translated or seen under a slightly other id). */
  private nearKnown(page: CanvasPage): Result | null {
    for (const [id, result] of this.known) {
      const other = result && parseCanvasId(id);
      if (other && samePage({ hash: other.hash, w: result.width, h: result.height }, page)) return result; // its masked bits left out
    }
    return null;
  }
}
