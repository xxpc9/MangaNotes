// Canvas pages, background side: screen captures of a canvas the page won't let us read (a "tainted" canvas).
// The capture is decoded, measured and cropped in memory and dropped; only the page's PNG goes on, as the job's
// upload. Firefox captures the canvas's area by its page position, at the canvas's own detail, even the part outside
// the window; Chrome captures what's on screen, so the canvas must be fully visible.
import browser from "webextension-polyfill";
import { t } from "../i18n/index.ts";
import { samePage } from "../shared/canvas-math";
import { analyzeSmall, fingerprintSmall, pagePng, smallCopy, toBase64 } from "../shared/canvas-pixels";
import type { MessageMap } from "../shared/messages";

type Request = MessageMap["canvas/picture"]["payload"];
type Reply = MessageMap["canvas/picture"]["reply"];

const MIN_GAP_MS = 600; // Chrome allows 2 captures a second; checks after input stay well under that
let last = 0;
let queue: Promise<unknown> = Promise.resolve();

/** One capture at a time, spaced out. */
function spaced<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(async () => {
    const wait = last + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      return await run();
    } finally {
      last = Date.now();
    }
  });
  queue = next.catch(() => undefined);
  return next;
}

/** How long until the next capture may be taken (0: now). */
export function captureWait(): number {
  return Math.max(0, last + MIN_GAP_MS - Date.now());
}

async function bitmapOf(dataUrl: string): Promise<ImageBitmap> {
  return createImageBitmap(await (await fetch(dataUrl)).blob());
}

/**
 * A look (checking which page a canvas shows) only needs a small copy for its fingerprint: a JPEG captures and
 * decodes several times faster than a PNG of a big screen, and its small differences vanish at that size. An upload
 * for translating stays PNG, exact.
 */
function format(p: Request): { format: "png" } | { format: "jpeg"; quality: number } {
  return p.full ? { format: "png" } : { format: "jpeg", quality: 90 };
}

/** The canvas's area as a bitmap, and where in it the canvas is. */
async function capture(p: Request, tabId: number): Promise<{ shot: ImageBitmap; sx: number; sy: number; sw: number; sh: number }> {
  if (__BROWSER__ === "firefox") {
    // the full page detail for an upload (the canvas's own pixels per CSS pixel, at most 4); a small copy for checks
    const scale = p.full ? Math.min(4, Math.max(p.dpr, p.ratio)) : Math.min(p.dpr, 640 / Math.max(p.page.w, p.page.h));
    const tabs = browser.tabs as unknown as { captureTab(id: number, o: object): Promise<string> };
    const shot = await bitmapOf(await tabs.captureTab(tabId, {
      ...format(p), rect: { x: p.page.x, y: p.page.y, width: p.page.w, height: p.page.h }, scale,
    }));
    return { shot, sx: 0, sy: 0, sw: shot.width, sh: shot.height };
  }
  // Chrome captures whatever tab is in front in the window, not a chosen one: only while this tab is in front, else
  // the picture would be another tab's (its fingerprint "another page", and the notes would go)
  const inFront = async () => (await browser.tabs.get(tabId)).active;
  const tab = await browser.tabs.get(tabId);
  if (!tab.active) throw new Error(t("capture.notInFront"));
  const url = await browser.tabs.captureVisibleTab(tab.windowId!, format(p));
  if (!(await inFront())) throw new Error(t("capture.switched"));
  const shot = await bitmapOf(url);
  const k = shot.width / p.windowWidth; // device pixels per CSS pixel (the capture includes the scrollbar)
  return { shot, sx: p.view.x * k, sy: p.view.y * k, sw: p.view.w * k, sh: p.view.h * k };
}

export async function canvasPicture(p: Request, tabId: number): Promise<Reply> {
  try {
    return await spaced(async () => {
      const { shot, sx, sy, sw, sh } = await capture(p, tabId);
      try {
        const small = smallCopy(shot, sx, sy, sw, sh); // one small copy of the capture for both readings below
        let info = analyzeSmall(small, p.masks ?? []);
        // Still the page this canvas showed at its last look? Compared inside that page's box: in a screen capture the
        // reader's own toolbar or menu sits on top, and over the canvas's edges it would move the box found afresh and
        // make the same page look like another one. A translation takes the known page's identity only when that
        // came from a clean reading (none of it left out under our own notes), so the job's fingerprint stays exact.
        if (p.known && !(p.full && p.known.ignore)) {
          const inside = fingerprintSmall(small, p.known.box, p.masks ?? []);
          if (samePage({ ...inside, w: p.known.w, h: p.known.h }, p.known)) {
            info = { box: p.known.box, hash: p.known.hash, blank: false, ...(inside.ignore ? { ignore: inside.ignore } : {}) };
          }
        }
        if (!p.full) return { ok: true, box: info.box, hash: info.hash, ...(info.ignore ? { ignore: info.ignore } : {}) };
        const png = await pagePng(shot, sx, sy, sw, sh, info.box, p.natural);
        return { ok: true, box: info.box, hash: info.hash, png: await toBase64(png.blob) };
      } finally {
        shot.close();
      }
    });
  } catch (e) {
    return { ok: false, message: t("capture.failed", { error: (e as Error).message }) };
  }
}
