// Diagnostics log for canvas pages (settings → Advanced → Diagnostics; off by default). One console line per step of
// a page flip: each look at a canvas, what it found, how the canvas is shown, the lookup and its answer. Short
// fingerprints, sizes, timings and the page's own element names only: no images, no page text, no addresses.

let enabled = false;
let inputAt = 0;
let seq = 0;
const labels = new WeakMap<HTMLCanvasElement, string>();

export function setDiagnostics(on: boolean): void {
  enabled = on;
}

export function diagOn(): boolean {
  return enabled;
}

/** The user's input (a click, key, scroll, tap): later lines show the time since it. */
export function markInput(): void {
  inputAt = performance.now();
}

/** canvas#1 1600×1200: the same canvas element keeps its number for the page's lifetime. */
export function canvasLabel(canvas: HTMLCanvasElement): string {
  let label = labels.get(canvas);
  if (!label) labels.set(canvas, (label = `canvas#${++seq}`));
  return `${label} ${canvas.width}×${canvas.height}`;
}

/** A page id's fingerprint, shortened: canvas:<site>/<64 hex> → its first 10 hex. */
export function shortId(id: string | null | undefined): string {
  if (!id) return "none";
  const slash = id.lastIndexOf("/");
  return id.startsWith("canvas:") && slash > 0 ? id.slice(slash + 1, slash + 11) : "(an image)";
}

const styles = new WeakMap<HTMLCanvasElement, string>();

/**
 * How a canvas is shown: its opacity with its ancestors', visibility, the z-index that places it, its place among the
 * page's canvases, its box on screen, and its parent element. Readers that keep two or three canvases hide the spare
 * ones with one of these. Returned only when it changed since the last call for this canvas (else null).
 */
export function canvasStyleChange(canvas: HTMLCanvasElement): string | null {
  let opacity = 1;
  let zIndex = "auto";
  let hidden = "";
  for (let el: Element | null = canvas; el && el !== document.documentElement; el = el.parentElement) {
    const s = getComputedStyle(el);
    opacity *= Number(s.opacity);
    if (zIndex === "auto" && s.zIndex !== "auto" && s.position !== "static") zIndex = `${s.zIndex} (on ${el === canvas ? "the canvas" : el.tagName.toLowerCase()})`;
    if (!hidden && s.display === "none") hidden = "an ancestor has display: none";
  }
  const s = getComputedStyle(canvas);
  const r = canvas.getBoundingClientRect();
  const order = Array.from(document.querySelectorAll("canvas")).indexOf(canvas);
  const parent = canvas.parentElement;
  const parentText = parent ? `${parent.tagName.toLowerCase()}${parent.id ? `#${parent.id}` : ""}${parent.classList[0] ? `.${parent.classList[0]}` : ""}`.slice(0, 40) : "none";
  const text = `opacity ${opacity.toFixed(2)}, visibility ${s.visibility}${hidden ? `, ${hidden}` : ""}, z-index ${zIndex}, ` +
    `canvas ${order + 1} of the page's, at ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)}, ` +
    `transform ${s.transform === "none" ? "none" : s.transform.slice(0, 40)}, parent ${parentText}`;
  if (styles.get(canvas) === text) return null;
  styles.set(canvas, text);
  return text;
}

export function diag(...parts: unknown[]): void {
  if (!enabled) return;
  const since = inputAt ? `+${Math.round(performance.now() - inputAt)}ms` : "";
  console.log(`Manga Notes [canvas] ${since}`, ...parts);
}
