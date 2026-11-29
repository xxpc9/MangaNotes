// Snipping tool, page side: the selection overlay and the result cards.
// Both live in the layer's shadow root; the overlay takes the pointer only while selecting.
import type { BadgeState } from "../shared/messages";
import type { Rect } from "./mapping";
import { anchorRect, pageAnchor, type SnipAnchor } from "./anchor";
import { cardOnScreen, keepHeaderOnScreen } from "./snipmath";

const MIN_SIDE = 8;
const GAP = 10;

/** Drag a rectangle over the page; resolves with it (viewport pixels), or null on Esc or a click without a drag. */
export function selectRegion(root: HTMLElement): Promise<Rect | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "snip-overlay";
    const box = document.createElement("div");
    box.className = "snip-box";
    box.hidden = true;
    const hint = document.createElement("div");
    hint.className = "snip-hint";
    hint.textContent = "Drag over the text to translate · Esc cancels";
    overlay.append(box, hint);
    root.append(overlay);

    let start: { x: number; y: number } | null = null;
    let rect: Rect | null = null;
    const finish = (result: Rect | null) => {
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(result);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(null);
    };
    document.addEventListener("keydown", onKey, true);

    overlay.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return finish(null);
      ev.preventDefault();
      overlay.setPointerCapture(ev.pointerId);
      start = { x: ev.clientX, y: ev.clientY };
      hint.hidden = true;
    });
    overlay.addEventListener("pointermove", (ev) => {
      if (!start) return;
      rect = {
        x: Math.min(start.x, ev.clientX), y: Math.min(start.y, ev.clientY),
        w: Math.abs(ev.clientX - start.x), h: Math.abs(ev.clientY - start.y),
      };
      box.hidden = false;
      box.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
      box.style.width = `${rect.w}px`;
      box.style.height = `${rect.h}px`;
    });
    overlay.addEventListener("pointerup", () => {
      if (!start) return;
      finish(rect && rect.w >= MIN_SIDE && rect.h >= MIN_SIDE ? rect : null);
    });
    overlay.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      finish(null);
    });
  });
}

export interface CardBlock {
  translation: string | null;
  source: string | null;
}

const STAGES: Record<string, string> = {
  queued: "Queued", decoding: "Preparing", downloading: "Loading models", detecting: "Detecting", ocr: "Reading", translating: "Translating",
};

/**
 * One result card per snip, next to its selection. Cards are temporary: nothing of them is saved, and a reload
 * clears them.
 * - ✕ closes one card; Esc closes every card, pinned ones too (so cards can't pile up).
 * - A click outside closes the cards that already show their result, except pinned ones, so a snip still being read
 *   isn't lost to a stray click.
 * - Pin: the card stays open and sticks next to what was snipped (it moves with it through scrolling, zoom and
 *   re-wrapping); unpinned, it floats on the screen.
 * - Drag a card by its header to move it; the header stays on screen, so it can always be dragged back or closed.
 * - While the pointer is on a card, what it was snipped from is outlined on the page (anchor.ts: the snipped text
 *   for screenshot snips, the snipped area of the image for image snips).
 */
interface Card {
  key: string;
  el: HTMLDivElement;
  at: { x: number; y: number }; // top-left: viewport pixels, or (pinned) the offset from its anchor's top-left
  pinned: boolean;
}

function viewport(): { w: number; h: number } {
  return { w: document.documentElement.clientWidth || innerWidth, h: document.documentElement.clientHeight || innerHeight };
}

export class SnipCards {
  private cards = new Map<string, Card>();
  private anchors = new Map<string, SnipAnchor>(); // where each card's snip was taken (anchor.ts)
  private outline: HTMLDivElement | null = null;
  private outlined: string | null = null;
  private frame = 0;
  // scrolling (the page's or an inner panel's: capture) and resizing (zoom resizes too) move anchored things;
  // redrawn once per frame
  private readonly onScroll = () => {
    if (!this.frame) this.frame = requestAnimationFrame(() => ((this.frame = 0), this.redraw()));
  };
  private readonly onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape" && this.cards.size) this.closeAll();
  };
  private readonly onDown = (ev: PointerEvent) => {
    // clicks on our own cards arrive retargeted to the layer's host
    if (ev.target === this.host) return;
    for (const [key, card] of [...this.cards]) if (!card.pinned && card.el.classList.contains("done")) this.close(key);
  };

  constructor(
    private readonly root: HTMLElement,
    private readonly host: HTMLElement,
    private readonly showOriginal: () => boolean,
  ) {}

  has(key: string): boolean {
    return this.cards.has(key);
  }

  /** anchor: where the snip was taken; by default its page position. */
  open(key: string, selection: Rect, status: string, anchor: SnipAnchor = pageAnchor(selection)): void {
    this.close(key);
    const el = document.createElement("div");
    el.className = "snip-card";
    const head = document.createElement("header");
    head.title = "Drag to move";
    const title = Object.assign(document.createElement("span"), { className: "title", textContent: "Snip" });
    const pin = document.createElement("button");
    pin.className = "pin";
    pin.textContent = "Pin";
    pin.title = "Keep this card open and on the page (a click elsewhere won't close it; ✕ and Esc still do)";
    pin.addEventListener("click", () => this.togglePin(key));
    const close = document.createElement("button");
    close.textContent = "✕";
    close.title = "Close (Esc closes every card)";
    close.addEventListener("click", () => this.close(key));
    head.append(title, pin, close);
    const body = document.createElement("div");
    body.className = "snip-body";
    body.append(Object.assign(document.createElement("p"), { className: "snip-status", textContent: status }));
    el.append(head, body);
    this.root.append(el);
    const card: Card = { key, el, at: { x: 0, y: 0 }, pinned: false };
    this.cards.set(key, card);
    this.anchors.set(key, anchor);
    el.addEventListener("pointerenter", () => this.showOutline(key));
    el.addEventListener("pointerleave", () => this.hideOutline());
    this.dragByHeader(card, head);
    this.place(card, selection);
    if (this.cards.size === 1) {
      document.addEventListener("keydown", this.onKey, true);
      document.addEventListener("pointerdown", this.onDown, true);
      document.addEventListener("scroll", this.onScroll, { capture: true, passive: true });
      addEventListener("resize", this.onScroll, { passive: true });
    }
  }

  status(key: string, state: BadgeState): void {
    const p = this.cards.get(key)?.el.querySelector(".snip-status");
    if (!p) return;
    p.classList.toggle("bad", state.kind === "failed");
    switch (state.kind) {
      case "fetching": p.textContent = "Fetching…"; break;
      case "waiting": p.textContent = "Waiting for the backend…"; break;
      case "queued": p.textContent = state.position ? `#${state.position} in queue` : "Queued"; break;
      case "running":
        p.textContent = state.stage === "downloading" && state.detail ? `Downloading ${state.detail}` : `${STAGES[state.stage] ?? state.stage}…`;
        break;
      case "failed":
        p.textContent = state.message;
        this.cards.get(key)!.el.classList.add("done");
        break;
      case "none": this.close(key); break;
      default: break;
    }
  }

  result(key: string, blocks: CardBlock[]): void {
    const card = this.cards.get(key);
    if (!card) return;
    card.el.classList.add("done");
    const body = card.el.querySelector(".snip-body")!;
    body.replaceChildren();
    if (!blocks.length) body.append(Object.assign(document.createElement("p"), { className: "snip-status", textContent: "No text found in the selection." }));
    for (const b of blocks) {
      const item = document.createElement("div");
      item.className = "snip-item";
      item.append(Object.assign(document.createElement("div"), { className: "tr", textContent: b.translation ?? "(not translated)" }));
      if (b.source && this.showOriginal()) item.append(Object.assign(document.createElement("div"), { className: "src", textContent: b.source }));
      const actions = document.createElement("div");
      actions.className = "snip-actions";
      actions.append(this.copy("Copy", b.translation), this.copy("Copy original", b.source));
      item.append(actions);
      body.append(item);
    }
    // the card grew: keep it on screen
    const r = card.el.getBoundingClientRect();
    const vh = viewport().h;
    if (r.bottom > vh - 4) this.moveTo(card, r.left, Math.max(4, vh - 4 - r.height));
  }

  close(key: string): void {
    if (this.outlined === key) this.hideOutline();
    this.cards.get(key)?.el.remove();
    this.cards.delete(key);
    this.anchors.delete(key);
    if (!this.cards.size) {
      document.removeEventListener("keydown", this.onKey, true);
      document.removeEventListener("pointerdown", this.onDown, true);
      document.removeEventListener("scroll", this.onScroll, { capture: true });
      removeEventListener("resize", this.onScroll);
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
  }

  closeAll(): void {
    for (const key of [...this.cards.keys()]) this.close(key);
  }

  private togglePin(key: string): void {
    const card = this.cards.get(key);
    if (!card) return;
    const now = this.onScreen(card);
    card.pinned = !card.pinned;
    card.el.classList.toggle("pinned", card.pinned);
    const pin = card.el.querySelector<HTMLButtonElement>("button.pin")!;
    pin.textContent = card.pinned ? "Unpin" : "Pin";
    // unpinned: it floats again, from where it is now (back on screen if it had scrolled away)
    const p = card.pinned ? now : keepHeaderOnScreen(now.x, now.y, this.size(card), viewport());
    this.moveTo(card, p.x, p.y);
  }

  /** Header drag: the card follows the pointer; pointer capture keeps the events on the header until release. */
  private dragByHeader(card: Card, head: HTMLElement): void {
    head.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || (ev.target as HTMLElement).closest("button")) return;
      ev.preventDefault(); // no text selection while dragging
      head.setPointerCapture(ev.pointerId);
      const start = this.onScreen(card);
      const dx = ev.clientX - start.x;
      const dy = ev.clientY - start.y;
      const move = (e: PointerEvent) => {
        const p = keepHeaderOnScreen(e.clientX - dx, e.clientY - dy, this.size(card), viewport());
        this.moveTo(card, p.x, p.y);
      };
      const end = () => {
        head.removeEventListener("pointermove", move);
        head.removeEventListener("pointerup", end);
        head.removeEventListener("pointercancel", end);
        card.el.classList.remove("dragging");
      };
      head.addEventListener("pointermove", move);
      head.addEventListener("pointerup", end);
      head.addEventListener("pointercancel", end);
      card.el.classList.add("dragging");
    });
  }

  private size(card: Card): { w: number; header: number } {
    return { w: card.el.offsetWidth, header: card.el.querySelector("header")?.offsetHeight ?? 32 };
  }

  /** Where the card's snip is now: its anchor's top-left, viewport pixels. */
  private origin(card: Card): { x: number; y: number } {
    const anchor = this.anchors.get(card.key);
    if (!anchor) return { x: 0, y: 0 };
    const r = anchorRect(anchor);
    return { x: r.x, y: r.y };
  }

  private onScreen(card: Card): { x: number; y: number } {
    return cardOnScreen(card.at, card.pinned, card.pinned ? this.origin(card) : { x: 0, y: 0 });
  }

  /** Puts the card's top-left corner at x, y (viewport pixels); a pinned card remembers it relative to its snip. */
  private moveTo(card: Card, x: number, y: number): void {
    if (card.pinned) {
      const o = this.origin(card);
      card.at = { x: x - o.x, y: y - o.y };
    } else {
      card.at = { x, y };
    }
    this.draw(card);
  }

  private draw(card: Card): void {
    const p = this.onScreen(card);
    card.el.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px)`;
  }

  /** The page scrolled, zoomed or resized: pinned cards and the outline follow what was snipped. */
  private redraw(): void {
    for (const card of this.cards.values()) if (card.pinned) this.draw(card);
    this.drawOutline();
  }

  private showOutline(key: string): void {
    if (!this.anchors.has(key)) return;
    this.outlined = key;
    if (!this.outline) {
      this.outline = document.createElement("div");
      this.outline.className = "snip-outline";
      this.root.prepend(this.outline); // under the cards
    }
    this.drawOutline();
  }

  private hideOutline(): void {
    this.outline?.remove();
    this.outline = null;
    this.outlined = null;
  }

  private drawOutline(): void {
    const anchor = this.outlined ? this.anchors.get(this.outlined) : undefined;
    if (!anchor || !this.outline) return;
    const r = anchorRect(anchor);
    this.outline.style.transform = `translate(${Math.round(r.x)}px, ${Math.round(r.y)}px)`;
    this.outline.style.width = `${Math.round(r.w)}px`;
    this.outline.style.height = `${Math.round(r.h)}px`;
  }

  private copy(label: string, text: string | null): HTMLButtonElement {
    const button = document.createElement("button");
    button.textContent = label;
    button.disabled = !text;
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(text ?? "");
        button.textContent = "Copied";
      } catch {
        button.textContent = "Copy failed";
      }
      window.setTimeout(() => (button.textContent = label), 1200);
    });
    return button;
  }

  /** Right of the selection, else left, else below, else above; inside the viewport. */
  private place(card: Card, s: Rect): void {
    const { w: vw, h: vh } = viewport();
    const w = card.el.offsetWidth;
    const h = card.el.offsetHeight;
    let x = s.x + s.w + GAP;
    let y = s.y;
    if (x + w > vw) {
      x = s.x - GAP - w;
      if (x < 0) {
        x = s.x;
        y = s.y + s.h + GAP + h <= vh ? s.y + s.h + GAP : s.y - GAP - h;
      }
    }
    x = Math.max(4, Math.min(x, vw - w - 4));
    y = Math.max(4, Math.min(y, vh - h - 4));
    this.moveTo(card, x, y);
  }
}
