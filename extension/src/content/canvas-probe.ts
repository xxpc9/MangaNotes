// Diagnostics (settings → Advanced → Show diagnostics): the Canvas test, from the popup's button or the right-click
// menu. For a site that misbehaves, it reports what the page shows (canvases, images, fullscreen, what's under the
// pointer) and whether the extension can read it or capture it from the screen.
// Pictures are only measured in memory (size, blank or not, a small fingerprint): nothing is kept, and nothing is sent
// to the backend. The report holds numbers only.
import { send } from "../shared/messages";
import { analyze, describeStats, hashDistance, type PictureStats } from "../shared/probe";

let last: { canvas: HTMLCanvasElement; how: string; at: number } | null = null;

/** On every right-click: the canvas under the pointer, also when a transparent layer of the site covers it. */
export function noteContextClick(ev: MouseEvent): void {
  const direct = ev.composedPath().find((n): n is HTMLCanvasElement => n instanceof HTMLCanvasElement);
  if (direct) {
    last = { canvas: direct, how: "right-clicked directly", at: Date.now() };
    return;
  }
  const under = document.elementsFromPoint(ev.clientX, ev.clientY);
  const i = under.findIndex((el) => el instanceof HTMLCanvasElement);
  last = i >= 0 ? { canvas: under[i] as HTMLCanvasElement, how: `under ${i} other element(s) of the site (a cover layer)`, at: Date.now() } : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function browserName(): string {
  const m = navigator.userAgent.match(/(Firefox|Chrome)\/(\d+)/);
  return m ? `${m[1]} ${m[2]}` : __BROWSER__;
}

/** Reads the canvas's pixels the way the real feature would (toBlob), and measures them. */
async function read(canvas: HTMLCanvasElement): Promise<{ stats: PictureStats; ms: number; bytes: number } | { error: string }> {
  const t0 = performance.now();
  try {
    const blob = await new Promise<Blob>((resolve, reject) => {
      try {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob gave nothing (an empty canvas?)"))), "image/png");
      } catch (e) {
        reject(e);
      }
    });
    const ms = Math.round(performance.now() - t0);
    const bitmap = await createImageBitmap(blob);
    const stats = analyze(bitmap);
    bitmap.close();
    return { stats, ms, bytes: blob.size };
  } catch (e) {
    const err = e as Error;
    return { error: `${err.name}: ${err.message}` };
  }
}

/** The canvas with the largest visible area in this frame (the popup's button: sites that block right-clicks). */
function largestVisible(): HTMLCanvasElement | null {
  const vw = document.documentElement.clientWidth || innerWidth;
  const vh = document.documentElement.clientHeight || innerHeight;
  let best: HTMLCanvasElement | null = null;
  let bestArea = 100 * 100; // smaller ones (icons, effects) don't count
  for (const c of Array.from(document.querySelectorAll("canvas"))) {
    const r = c.getBoundingClientRect();
    const area = Math.max(0, Math.min(vw, r.right) - Math.max(0, r.left)) * Math.max(0, Math.min(vh, r.bottom) - Math.max(0, r.top));
    if (area > bestArea) {
      best = c;
      bestArea = area;
    }
  }
  return best;
}

/**
 * Runs the test and shows the report in a small panel: on the last right-clicked canvas, or (auto: the popup's
 * button) on the largest visible one. With auto, a frame without a visible canvas stays silent, except the top frame.
 */
export async function probe(
  root: HTMLElement, hideLayer: (hidden: boolean) => Promise<void>, auto = false, minSide = 300, hoverOn = false,
): Promise<void> {
  if (auto) {
    // time to enter the reader's fullscreen first (the popup's button can't be pressed in fullscreen)
    const countdown = window === window.top ? openPanel(root) : null;
    for (let s = COUNTDOWN_S; s > 0; s--) {
      countdown?.set(`Manga Notes canvas test starts in ${s} s.\n\nTo test fullscreen: enter the reader's fullscreen now and keep the pointer on the manga page.`);
      await sleep(1000);
    }
    const canvas = largestVisible();
    if (!canvas && window !== window.top) return;
    last = canvas ? { canvas, how: "picked by the popup's button (the largest visible canvas)", at: Date.now() } : null;
  }
  const lines: string[] = [];
  const panel = openPanel(root);
  const update = (done = false) => panel.set(lines.join("\n") + (done ? "" : "\n\nTesting…"));
  lines.push(`Manga Notes canvas test · ${browserName()} · ${location.hostname} · ${window === window.top ? "top frame" : "inside a frame"}`);
  const all = Array.from(document.querySelectorAll("canvas"));
  lines.push(`Canvases on this page (this frame): ${all.length}, of which at least 300 px on a side: ${all.filter((c) => Math.max(c.width, c.height) >= 300).length}`);
  const frames = document.querySelectorAll("iframe, frame").length;
  if (frames) lines.push(`Frames on this page: ${frames} (a reader inside a frame shows its own report there)`);
  fullscreenReport(lines, root, minSide, hoverOn);

  if (!last || Date.now() - last.at > 60000 || !last.canvas.isConnected) {
    lines.push("", auto
      ? "No canvas is visible in this frame. If the manga is inside a frame, its report shows there; otherwise this reader doesn't use a canvas."
      : "No canvas under the pointer where you right-clicked. Right-click directly on the manga page and try again.");
    update();
    await imageReport(lines, update);
    lines.push("", "Nothing was kept or sent to the backend. Press Copy and paste the report into the chat.");
    update(true);
    return;
  }
  const { canvas, how } = last;
  const r = canvas.getBoundingClientRect();
  const dpr = devicePixelRatio;
  const vw = document.documentElement.clientWidth || innerWidth;
  const vh = document.documentElement.clientHeight || innerHeight;
  const vx = Math.max(0, r.left), vy = Math.max(0, r.top);
  const vr = Math.min(vw, r.right), vb = Math.min(vh, r.bottom);
  const visible = vr > vx && vb > vy ? { x: vx, y: vy, w: vr - vx, h: vb - vy } : null;
  const visiblePct = visible ? Math.round(((visible.w * visible.h) / (r.width * r.height)) * 100) : 0;
  const style = getComputedStyle(canvas);
  lines.push(
    "",
    `This canvas: found ${how}`,
    `  drawing size ${canvas.width}×${canvas.height} px; on screen ${Math.round(r.width)}×${Math.round(r.height)} CSS px; screen density ${dpr}`,
    `  drawing pixels per screen pixel: ${(canvas.width / Math.max(1, r.width * dpr)).toFixed(2)} (1.00: same detail as the screen)`,
    `  visible: ${visiblePct}%; window ${vw}×${vh}; about the window's size: ${r.width >= vw * 0.9 && r.height >= vh * 0.9 ? "YES (may be a 'window' canvas)" : "no"}`,
    `  object-fit ${style.objectFit}; transform ${style.transform === "none" ? "none" : "yes"}`,
  );
  update();

  // 1. Read the pixels directly (the main method)
  const first = await read(canvas);
  if ("error" in first) {
    lines.push("", `1. Read directly: NO (${first.error})`);
  } else {
    lines.push("", `1. Read directly: YES in ${first.ms} ms, ${Math.round(first.bytes / 1024)} KB PNG`, `   ${describeStats(first.stats)}`);
    update();
    await sleep(1000);
    const again = await read(canvas);
    if (!("error" in again)) {
      const d = hashDistance(first.stats.hash, again.stats.hash);
      lines.push(`   read again 1 s later: fingerprint differs by ${d}/64 bits (${d === 0 ? "unchanged" : d <= 10 ? "nearly the same" : "CHANGED: the canvas is animating or redrawing"})`);
    }
  }
  update();

  // 2. Screen captures, with our own layer hidden so it never appears in them
  await hideLayer(true);
  let captured: { lines: string[] };
  try {
    captured = await send("canvas/capture", {
      visible, page: { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height }, scroll: { x: scrollX, y: scrollY },
      viewport: { w: vw, h: vh }, windowWidth: innerWidth, dpr, top: window === window.top,
    });
  } catch (e) {
    captured = { lines: [`2. Captures: failed (${(e as Error).message})`] };
  } finally {
    await hideLayer(false);
  }
  lines.push("", ...captured.lines);

  // How close the captures are to the canvas's own pixels (could fingerprints from both methods match?)
  if (!("error" in first)) {
    for (const line of captured.lines) {
      const m = line.match(/fingerprint ([0-9a-f]{16})/);
      if (m) lines.push(`   ↳ vs. the read pixels: differs by ${hashDistance(first.stats.hash, m[1])}/64 bits`);
    }
  }
  lines.push("", "Nothing was kept or sent to the backend. Press Copy and paste the report into the chat.");
  update(true);
}

const COUNTDOWN_S = 6;
const pointer = { x: -1, y: -1, at: 0 };

/** Where the pointer is (the Canvas test looks there after its countdown): one object updated in place, no garbage
 * per move; the listener goes when signal aborts (a newer copy of the script took over). */
export function trackPointerForProbe(signal: AbortSignal): void {
  document.addEventListener("pointermove", (ev) => {
    pointer.x = ev.clientX;
    pointer.y = ev.clientY;
    pointer.at = Date.now();
  }, { capture: true, passive: true, signal });
}

/** An element named briefly: tag, id and first class. */
function describe(el: Element | null): string {
  if (!el) return "none";
  const cls = typeof el.className === "string" && el.className.trim() ? `.${el.className.trim().split(/\s+/)[0]}` : "";
  const r = el.getBoundingClientRect();
  return `<${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${cls}> ${Math.round(r.width)}×${Math.round(r.height)}`;
}

/** Fullscreen: which element is fullscreen, where our layer is, and what the hover button finds under the pointer. */
function fullscreenReport(lines: string[], root: HTMLElement, minSide: number, hoverOn: boolean): void {
  const fs = document.fullscreenElement;
  const host = (root.getRootNode() as ShadowRoot).host as HTMLElement | undefined;
  lines.push("", `Fullscreen: ${fs ? `YES, ${describe(fs)}` : "no"}`);
  if (host) {
    const s = getComputedStyle(host);
    let open = "?";
    try {
      open = String(host.matches(":popover-open"));
    } catch {
      // no popover support
    }
    lines.push(`  our layer: inside ${describe(host.parentElement)}; connected ${host.isConnected}; in the top layer ${open}; display ${s.display}; visibility ${s.visibility}`);
    if (fs) lines.push(`  our layer is inside the fullscreen element: ${fs.contains(host)}${fs instanceof HTMLCanvasElement ? " (a canvas: nothing inside it is ever drawn)" : ""}`);
  }
  lines.push(`  hover button on here: ${hoverOn}`);
  if (Date.now() - pointer.at > 60000) {
    lines.push("  pointer: not moved over the page in the last minute (move it over the manga page during the countdown)");
    return;
  }
  const stack = document.elementsFromPoint(pointer.x, pointer.y);
  lines.push(`  under the pointer (top first): ${stack.slice(0, 5).map(describe).join(" › ") || "nothing"}`);
  const canvas = stack.find((el): el is HTMLCanvasElement => el instanceof HTMLCanvasElement);
  const img = stack.find((el): el is HTMLImageElement => el instanceof HTMLImageElement);
  if (canvas) lines.push(`  canvas under it: drawing ${canvas.width}×${canvas.height} (the hover button needs at least ${minSide} each way: ${canvas.width >= minSide && canvas.height >= minSide ? "OK" : "TOO SMALL"})`);
  else if (img) lines.push(`  image under it: ${img.naturalWidth}×${img.naturalHeight}`);
  else lines.push("  no canvas or image under the pointer");
}

/** An address without its path: the kind of address and its site (enough to tell what's going on, nothing more). */
function addressKind(url: string): string {
  if (!url) return "none";
  if (url.startsWith("data:")) return `data: (${url.slice(5, url.indexOf(";") > 0 ? url.indexOf(";") : 20)})`;
  try {
    const u = new URL(url);
    return u.protocol === "blob:" ? `blob: (${new URL(u.pathname).host})` : `${u.protocol}//${u.host}/…`;
  } catch {
    return url.slice(0, 12) + "…";
  }
}

/** The page's biggest visible images (and CSS background pictures): their addresses and whether they can be read. */
async function imageReport(lines: string[], update: () => void): Promise<void> {
  const vw = document.documentElement.clientWidth || innerWidth;
  const vh = document.documentElement.clientHeight || innerHeight;
  const visibleArea = (el: Element) => {
    const r = el.getBoundingClientRect();
    return Math.max(0, Math.min(vw, r.right) - Math.max(0, r.left)) * Math.max(0, Math.min(vh, r.bottom) - Math.max(0, r.top));
  };
  const images = Array.from(document.images)
    .filter((img) => img.naturalWidth >= 200 && img.naturalHeight >= 200 && visibleArea(img) > 0)
    .sort((a, b) => visibleArea(b) - visibleArea(a))
    .slice(0, 3);
  lines.push("", `Images in this frame: ${document.images.length}; big and visible: ${images.length}`);
  for (const [i, img] of images.entries()) {
    const r = img.getBoundingClientRect();
    const src = img.currentSrc || img.src;
    const stack = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const at = stack.indexOf(img);
    lines.push(
      `${i + 1}. <img> ${img.naturalWidth}×${img.naturalHeight} px, on screen ${Math.round(r.width)}×${Math.round(r.height)}, loaded: ${img.complete}`,
      `   address: ${addressKind(src)}`,
      `   under the pointer at its middle: ${at < 0 ? "NOT reachable (pointer-events: none, or hidden)" : at === 0 ? "itself" : `under ${at} other element(s)`}`,
    );
    update();
    // what Translate does: blob:/data: read here, web addresses fetched by the background
    if (/^(blob|data):/.test(src)) {
      try {
        const blob = await (await fetch(src)).blob();
        lines.push(`   read its address here: YES (${Math.round(blob.size / 1024)} KB, ${blob.type || "no type"})`);
      } catch (e) {
        lines.push(`   read its address here: NO (${(e as Error).name}: ${(e as Error).message})`);
      }
    } else if (/^https?:/.test(src)) {
      const reply = await send("canvas/fetch-test", { url: src, pageUrl: location.href }).catch((e) => ({ ok: false as const, message: (e as Error).message }));
      lines.push(`   fetched by the background: ${reply.ok ? `YES (${Math.round(reply.bytes / 1024)} KB, ${reply.type})` : `NO (${reply.message})`}`);
    }
    try {
      const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
      c.getContext("2d")!.drawImage(img, 0, 0);
      const blob = await c.convertToBlob({ type: "image/png" });
      lines.push(`   read as drawn: YES (${Math.round(blob.size / 1024)} KB PNG)`);
    } catch (e) {
      lines.push(`   read as drawn: NO (${(e as Error).name}: ${(e as Error).message})`);
    }
    update();
  }
  // pages shown as CSS background pictures instead of images
  const backgrounds = Array.from(document.querySelectorAll<HTMLElement>("body *"))
    .filter((el) => visibleArea(el) > 200 * 200 && /url\(/.test(getComputedStyle(el).backgroundImage))
    .sort((a, b) => visibleArea(b) - visibleArea(a))
    .slice(0, 2);
  for (const el of backgrounds) {
    const m = getComputedStyle(el).backgroundImage.match(/url\("?([^")]+)"?\)/);
    const r = el.getBoundingClientRect();
    lines.push(`Background picture on <${el.tagName.toLowerCase()}> ${Math.round(r.width)}×${Math.round(r.height)}: ${addressKind(m?.[1] ?? "")}`);
  }
}

function openPanel(root: HTMLElement): { set(text: string): void } {
  root.querySelector(".mn-canvas-probe")?.remove();
  const box = document.createElement("div");
  box.className = "mn-canvas-probe";
  box.setAttribute("style", [
    "position:fixed", "top:12px", "right:12px", "width:min(620px, calc(100vw - 24px))", "max-height:75vh", "overflow:auto",
    "background:#fff", "color:#111", "border:1px solid #888", "border-radius:8px", "padding:12px", "pointer-events:auto",
    "font:12px/1.45 ui-monospace,Consolas,monospace", "box-shadow:0 4px 18px rgba(0,0,0,.3)", "z-index:2147483647",
  ].join(";"));
  const text = document.createElement("pre");
  text.setAttribute("style", "margin:0 0 10px;white-space:pre-wrap;word-break:break-word;font:inherit");
  const copy = document.createElement("button");
  copy.textContent = "Copy";
  const close = document.createElement("button");
  close.textContent = "Close";
  for (const b of [copy, close]) b.setAttribute("style", "margin-right:8px;padding:4px 12px;font:13px system-ui,sans-serif;cursor:pointer");
  copy.addEventListener("click", () => {
    navigator.clipboard.writeText(text.textContent ?? "").then(() => (copy.textContent = "Copied"), () => (copy.textContent = "Couldn't copy: select the text"));
  });
  close.addEventListener("click", () => box.remove());
  box.append(text, copy, close);
  root.append(box);
  return { set: (t) => (text.textContent = t) };
}
