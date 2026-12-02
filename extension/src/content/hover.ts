// The hover button (mockup §1), opt-in. A chip at the image's top-right
// corner replaces the per-image badge: "文A Translate" while the pointer is on a big enough image, then the job's
// states, "✓ n notes" (click: show/hide), and "⋯" with the right-click menu's actions. Nothing scans the page: an
// image is checked only where the pointer is (elementsFromPoint also finds images under transparent cover layers).
// The chip takes clicks only on itself.
import type { ChipAction, ChipView } from "../shared/chip";
import { canvasAtPoint } from "./canvas";
import { openChipMenu } from "./panel";
import { t } from "../i18n/index.ts";
import type { Entry, Picture, Tracker } from "./tracker";

export interface HoverDeps {
  ensure(): { tracker: Tracker; root: HTMLElement; host: HTMLElement };
  minSide(): number;
  canvases(): boolean; // canvas pages are on: a big canvas under the pointer gets the chip too
  hovered?(e: Entry): void; // the pointer came onto this picture (a canvas: find its page, so the chip sits on it)
  view(e: Entry): ChipView;
  click(e: Entry, action: NonNullable<ChipAction>): void;
  menu(e: Entry): { id: string; title: string }[];
  pick(e: Entry, id: string): void;
}

export class HoverButton {
  private on = false;
  private hovered: Entry | null = null;
  private x = 0;
  private y = 0;
  private overChip = false;
  private frame = 0;
  private readonly onMove = (ev: PointerEvent) => {
    this.x = ev.clientX;
    this.y = ev.clientY;
    // over our own chip or menu (events from the closed shadow root arrive retargeted to the host)
    this.overChip = ev.target === this.deps.ensure().host;
    if (!this.frame) this.frame = requestAnimationFrame(() => this.check());
  };

  constructor(private readonly deps: HoverDeps) {}

  get enabled(): boolean {
    return this.on;
  }

  start(): void {
    if (this.on) return;
    this.on = true;
    document.addEventListener("pointermove", this.onMove, { capture: true, passive: true });
  }

  stop(): void {
    if (!this.on) return;
    this.on = false;
    document.removeEventListener("pointermove", this.onMove, { capture: true });
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.hovered = null;
  }

  /**
   * The image under the pointer, big enough for the chip; cover layers in front of it don't hide it. Where there's no
   * image, a canvas page (canvas pages on).
   */
  private imageAt(): Picture | null {
    const min = this.deps.minSide();
    const stack = document.elementsFromPoint(this.x, this.y); // one hit test, for images and canvases both
    for (const el of stack) {
      if (el instanceof HTMLImageElement && el.naturalWidth >= min && el.naturalHeight >= min) return el;
    }
    return this.deps.canvases() ? canvasAtPoint(this.x, this.y, min, stack) : null;
  }

  private check(): void {
    this.frame = 0;
    if (!this.on || this.overChip) return; // moving onto the chip keeps its image hovered
    const img = this.imageAt();
    const { tracker } = this.deps.ensure();
    const next = img ? tracker.track(img) : null;
    if (next === this.hovered) return;
    const previous = this.hovered;
    this.hovered = next;
    if (previous) this.render(previous);
    if (next) {
      this.deps.hovered?.(next);
      this.render(next);
    }
  }

  /** Draw (or remove) an image's chip from its state; called on hover changes and on every badge change. */
  render(e: Entry): void {
    const { tracker } = this.deps.ensure();
    const view = this.deps.view(e);
    const hovered = e === this.hovered;
    if (view.hoverOnly && !hovered && view.action === "translate") {
      // nothing to show for an image without a job or notes once the pointer leaves
      tracker.setBadge(e, null);
      tracker.prune(e);
      return;
    }
    const chip = document.createElement("div");
    chip.className = `badge chip tone-${view.tone}`;
    chip.classList.toggle("hover-only", view.hoverOnly);
    chip.classList.toggle("hovered", hovered);
    const main = document.createElement("button");
    main.className = "main";
    main.textContent = view.text;
    if (e.state?.kind === "failed") main.title = e.state.message; // the error, on hover
    const action = view.action;
    if (action) main.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.deps.click(e, action);
    });
    else main.disabled = true;
    chip.append(main);
    if (view.menu) {
      const more = document.createElement("button");
      more.className = "more";
      more.textContent = "⋯";
      more.title = t("chip.more");
      more.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const { root, host } = this.deps.ensure();
        openChipMenu(root, host, more.getBoundingClientRect(), this.deps.menu(e), (id) => this.deps.pick(e, id));
      });
      chip.append(more);
    }
    tracker.setBadge(e, chip);
  }
}
