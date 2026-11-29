// Snipping tool, background side. Starts the selection in the tab's top
// frame (popup button, right-click), and for screenshot snips captures the visible tab and crops it in
// memory: the PNG never leaves RAM except as the job's upload.
import browser from "webextension-polyfill";
import { sendToTab, type Reply } from "../shared/messages";
import { translate } from "./jobs";

/** Snips run in the top frame: its selection covers the whole tab, and a screenshot is of the whole tab. */
export async function startSnip(tabId: number): Promise<Reply> {
  try {
    await sendToTab(tabId, 0, "snip/start", {});
    return { ok: true };
  } catch {
    return { ok: false, message: "Manga Notes can't run on this page, so it can't be snipped." };
  }
}

export async function startSnipInActiveTab(): Promise<Reply> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (tab?.id == null) return { ok: false, message: "No tab" };
  return startSnip(tab.id);
}

/** The selection (CSS pixels of the viewport) cut out of a capture of the visible tab. */
async function capture(windowId: number, rect: { x: number; y: number; w: number; h: number }, viewportWidth: number): Promise<Blob> {
  const dataUrl = await browser.tabs.captureVisibleTab(windowId, { format: "png" });
  const shot = await createImageBitmap(await (await fetch(dataUrl)).blob());
  // device pixels per CSS pixel: devicePixelRatio and page zoom together
  const scale = shot.width / viewportWidth;
  const sx = Math.max(0, Math.round(rect.x * scale));
  const sy = Math.max(0, Math.round(rect.y * scale));
  const sw = Math.min(shot.width - sx, Math.round(rect.w * scale));
  const sh = Math.min(shot.height - sy, Math.round(rect.h * scale));
  if (sw < 8 || sh < 8) throw new Error("The selection is too small.");
  const canvas = new OffscreenCanvas(sw, sh);
  canvas.getContext("2d")!.drawImage(shot, sx, sy, sw, sh, 0, 0, sw, sh);
  shot.close();
  return canvas.convertToBlob({ type: "image/png" });
}

export async function screenSnip(
  p: { key: string; rect: { x: number; y: number; w: number; h: number }; viewportWidth: number; pageUrl: string; pageTitle: string; anchor: Record<string, unknown> },
  tabId: number,
  frameId: number,
): Promise<Reply> {
  let blob: Blob;
  try {
    const tab = await browser.tabs.get(tabId);
    blob = await capture(tab.windowId!, p.rect, p.viewportWidth);
  } catch (e) {
    return { ok: false, message: `Couldn't capture the screen (${(e as Error).message}).` };
  }
  // the page shows its notes again as soon as the capture is done; progress arrives on the result card by key
  translate({ key: p.key, tabId, frameId, srcUrl: "", pageUrl: p.pageUrl, pageTitle: p.pageTitle, kind: "snip_screen", anchor: p.anchor, blob })
    .catch((e) => console.warn("Manga Notes: screen snip failed", e));
  return { ok: true };
}
