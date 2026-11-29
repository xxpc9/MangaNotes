// Diagnostics (the Canvas test): screen captures of the tested canvas. Each capture is decoded in memory, measured
// (size, blank or not, a small fingerprint) and dropped; nothing is kept or uploaded.
import browser from "webextension-polyfill";
import type { MessageMap } from "../shared/messages";
import { analyze, describeStats } from "../shared/probe";

type Request = MessageMap["canvas/capture"]["payload"];

async function bitmapOf(dataUrl: string): Promise<ImageBitmap> {
  return createImageBitmap(await (await fetch(dataUrl)).blob());
}

/** A part of a bitmap, measured. */
function measurePart(shot: ImageBitmap, sx: number, sy: number, sw: number, sh: number): string {
  const x = Math.max(0, Math.round(sx)), y = Math.max(0, Math.round(sy));
  const w = Math.min(shot.width - x, Math.round(sw)), h = Math.min(shot.height - y, Math.round(sh));
  if (w < 8 || h < 8) return "too small to measure";
  const part = new OffscreenCanvas(w, h);
  part.getContext("2d")!.drawImage(shot, x, y, w, h, 0, 0, w, h);
  const bitmap = part.transferToImageBitmap();
  const text = describeStats(analyze(bitmap));
  bitmap.close();
  return text;
}

export async function captureProbe(p: Request, tabId: number): Promise<{ lines: string[] }> {
  const lines: string[] = [];
  if (!p.top) {
    lines.push("2. Captures: skipped (the canvas is inside a frame; the test only converts top-frame positions)");
    return { lines };
  }
  const tab = await browser.tabs.get(tabId);

  // 2a. The visible area (both browsers), cropped to the canvas's visible part
  if (!p.visible) {
    lines.push("2a. Capture of the visible area: skipped (no part of the canvas is on screen)");
  } else {
    const t0 = performance.now();
    try {
      const shot = await bitmapOf(await browser.tabs.captureVisibleTab(tab.windowId!, { format: "png" }));
      const ms = Math.round(performance.now() - t0);
      const scale = shot.width / p.windowWidth; // the capture includes the scrollbar
      lines.push(`2a. Capture of the visible area: YES in ${ms} ms (screen ${shot.width}×${shot.height})`,
        `    canvas part: ${measurePart(shot, p.visible.x * scale, p.visible.y * scale, p.visible.w * scale, p.visible.h * scale)}`);
      shot.close();
    } catch (e) {
      lines.push(`2a. Capture of the visible area: NO (${(e as Error).message})`);
    }
  }

  // 2b. Firefox only: the whole canvas by its page position, also the part outside the window
  if (__BROWSER__ !== "firefox") {
    lines.push("2b. Capture of the whole canvas by position: not available in Chrome");
    return { lines };
  }
  const t0 = performance.now();
  try {
    const rect = { x: p.page.x, y: p.page.y, width: p.page.w, height: p.page.h };
    const tabs = browser.tabs as unknown as { captureTab(id: number, o: object): Promise<string> };
    const shot = await bitmapOf(await tabs.captureTab(tabId, { format: "png", rect, scale: p.dpr }));
    const ms = Math.round(performance.now() - t0);
    lines.push(`2b. Capture of the whole canvas by position: YES in ${ms} ms`, `    whole canvas: ${measurePart(shot, 0, 0, shot.width, shot.height)}`);
    // the part below or above the window, if any: is it really captured, or blank?
    const k = shot.width / p.page.w;
    const viewTop = p.scroll.y, viewBottom = p.scroll.y + p.viewport.h;
    const below = p.page.y + p.page.h - Math.max(viewBottom, p.page.y);
    const above = Math.min(viewTop, p.page.y + p.page.h) - p.page.y;
    if (below > 20) lines.push(`    part below the window (${Math.round(below)} CSS px): ${measurePart(shot, 0, (p.page.h - below) * k, shot.width, below * k)}`);
    if (above > 20) lines.push(`    part above the window (${Math.round(above)} CSS px): ${measurePart(shot, 0, 0, shot.width, above * k)}`);
    if (below <= 20 && above <= 20) lines.push("    (the whole canvas is on screen; scroll so part of it is outside the window and test again to check off-screen capture)");
    shot.close();
  } catch (e) {
    lines.push(`2b. Capture of the whole canvas by position: NO (${(e as Error).message})`);
  }
  return { lines };
}
