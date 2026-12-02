// Hovering notes (mockup: ui-mockups-proposed.html §2). The layer ignores the
// pointer, so the site gets every click; a pointermove listener (attached only while the page shows notes)
// hit-tests the pointer against the boxes. The popup has Copy · Copy original · Edit · Delete; Edit turns it into an
// editor of the original text in place: Cancel · Save · Save & retranslate. No keyboard shortcuts (Esc closes).
import type { Block } from "../shared/api";
import { t } from "../i18n/index.ts";
import { languagesLabel } from "../shared/languages";
import type { NotePosition } from "../shared/settings";
import { boxToScreen, contains, intersect, type Rect } from "./mapping";
import { placeNote, sideOrder } from "./placement";
import type { Entry, Tracker } from "./tracker";

const GRACE_MS = 150;
const GAP = 8;

/** What the popup's buttons do; the content script does the talking to the backend. */
export interface NoteActions {
  /** Save the corrected original text, and translate the note again if asked. Resolves with an error, or null. */
  edit(entry: Entry, block: Block, text: string, retranslate: boolean): Promise<string | null>;
  remove(entry: Entry, block: Block): void;
}

function readingsDiffer(b: Block): boolean {
  const norm = (s: string | null) => (s ?? "").replace(/\s+/g, "");
  const readings = [b.ocr_a, b.ocr_b, b.ocr_c].filter((r) => r != null).map(norm);
  return new Set(readings).size > 1;
}

/** The original text with the LLM's 【】 corrections highlighted. */
function sourceWithMarks(text: string): (string | HTMLElement)[] {
  return text.split(/(【[^】]*】)/).filter(Boolean).map((part) => {
    if (!part.startsWith("【")) return part;
    const mark = document.createElement("mark");
    mark.textContent = part;
    return mark;
  });
}

function button(label: string, onClick: (ev: MouseEvent) => void, className?: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.textContent = label;
  if (className) b.className = className;
  b.addEventListener("click", onClick);
  return b;
}

export class Notes {
  private listening = false;
  private x = -1;
  private y = -1;
  private hovered: Entry | null = null;
  private active: { entry: Entry; index: number; block: Block } | null = null;
  private popup: HTMLDivElement | null = null;
  private hideTimer: number | undefined;
  private editing = false; // the popup is an editor: it stays put until Cancel, Save, Esc or a click outside
  private readonly onMove = (ev: PointerEvent) => {
    this.x = ev.clientX;
    this.y = ev.clientY;
    if (ev.target === this.host) {
      // over our own popup (events from the closed shadow root arrive retargeted to the host)
      window.clearTimeout(this.hideTimer);
      return;
    }
    if (!this.editing) this.hitTest();
  };
  private readonly onDown = (ev: PointerEvent) => {
    if (this.editing && ev.target !== this.host) this.hide(); // a click outside the editor cancels it
  };

  /** false while notes are off (the Notes display setting): no hover popups. */
  shown = true;

  /** The Note position setting; an open note moves at once when it changes. */
  set position(value: NotePosition) {
    this._position = value;
    this.placePopup();
  }
  get position(): NotePosition {
    return this._position;
  }
  private _position: NotePosition = "auto";

  constructor(
    private readonly tracker: Tracker,
    private readonly root: HTMLElement,
    private readonly host: HTMLElement,
    private readonly actions: NoteActions,
  ) {
    tracker.onSynced = () => {
      if (this.listening && this.x >= 0 && !this.editing) this.hitTest();
      this.placePopup();
    };
  }

  /** Attach the pointer listeners while any image shows notes; detach otherwise. */
  refresh(): void {
    const any = this.shown && [...this.tracker.all()].some((e) => e.result && !e.hidden);
    if (any && !this.listening) {
      document.addEventListener("pointermove", this.onMove, { capture: true, passive: true });
      document.addEventListener("pointerdown", this.onDown, { capture: true, passive: true });
    }
    if (!any && this.listening) {
      document.removeEventListener("pointermove", this.onMove, { capture: true });
      document.removeEventListener("pointerdown", this.onDown, { capture: true });
      this.hovered?.group.classList.remove("outlined");
      this.hovered = null;
      this.hide();
    }
    this.listening = any;
  }

  /** Close the popup (its note changed or went away). */
  close(): void {
    this.hide();
  }

  private boxRect(e: Entry, b: Block): Rect {
    return intersect(boxToScreen(e.drawn, b.box), e.visible);
  }

  private hitTest(): void {
    let hovered: Entry | null = null;
    let active: Notes["active"] = null;
    for (const e of this.tracker.all()) {
      if (!e.result || e.hidden || !contains(e.visible, this.x, this.y)) continue;
      hovered = e;
      e.result.blocks.forEach((b, index) => {
        if (!active && !b.deleted && contains(this.boxRect(e, b), this.x, this.y)) active = { entry: e, index, block: b };
      });
      break;
    }
    if (hovered !== this.hovered) {
      this.hovered?.group.classList.remove("outlined");
      hovered?.group.classList.add("outlined");
      this.hovered = hovered;
    }
    const a = active as Notes["active"];
    if (a && (a.entry !== this.active?.entry || a.block !== this.active?.block)) {
      window.clearTimeout(this.hideTimer);
      this.show(a);
    } else if (a) {
      window.clearTimeout(this.hideTimer);
    } else if (this.active) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = window.setTimeout(() => this.hide(), GRACE_MS);
    }
  }

  private hide(): void {
    this.editing = false;
    this.popup?.remove();
    this.popup = null;
    this.setActiveBox(null);
  }

  private setActiveBox(next: Notes["active"]): void {
    if (this.active) this.activeBoxEl(this.active)?.classList.remove("active");
    this.active = next;
    if (next) this.activeBoxEl(next)?.classList.add("active");
  }

  private activeBoxEl(a: NonNullable<Notes["active"]>): HTMLDivElement | undefined {
    // boxes skip deleted blocks, so count only the shown ones before this one
    const shown = a.entry.result!.blocks.slice(0, a.index).filter((b) => !b.deleted).length;
    return a.entry.boxes[shown];
  }

  private newPopup(): HTMLDivElement {
    this.popup?.remove();
    const popup = document.createElement("div");
    popup.className = "popup";
    popup.addEventListener("pointerleave", () => {
      if (!this.editing) this.hideTimer = window.setTimeout(() => this.hide(), GRACE_MS);
    });
    this.root.append(popup);
    this.popup = popup;
    return popup;
  }

  private show(a: NonNullable<Notes["active"]>): void {
    this.editing = false;
    this.setActiveBox(a);
    const b = a.block;
    const popup = this.newPopup();

    const tr = document.createElement("div");
    tr.className = b.translation ? "tr" : "tr missing";
    tr.textContent = b.translation ?? t("note.notTranslated");
    popup.append(tr);

    if (b.source) {
      const src = document.createElement("div");
      src.className = "src";
      src.append(...sourceWithMarks(b.source));
      popup.append(src);
    }

    if (readingsDiffer(b)) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = t("note.readings");
      details.append(summary);
      for (const [name, text] of [["A", b.ocr_a], ["B", b.ocr_b], ["C", b.ocr_c]] as const) {
        if (text == null) continue;
        const line = document.createElement("div");
        line.className = "reading";
        const label = document.createElement("b");
        label.textContent = name;
        line.append(label, text);
        details.append(line);
      }
      popup.append(details);
    }

    const languages = languagesLabel(a.entry.result?.source_language, a.entry.result?.target_language);
    if (languages) {
      const lang = document.createElement("div");
      lang.className = "lang";
      lang.textContent = languages;
      lang.title = t("note.languagesTitle");
      popup.append(lang);
    }

    const footer = document.createElement("footer");
    const copier =(label: string, text: string | null, title: string) => {
      const btn = button(label, async () => {
        if (!text) return;
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = t("note.copied");
        } catch {
          btn.textContent = t("note.copyFailed");
        }
        window.setTimeout(() => (btn.textContent = label), 1200);
      });
      btn.title = title;
      btn.disabled = !text;
      return btn;
    };
    const copy = copier(t("note.copy"), b.translation, t("note.copyTitle"));
    const copyOriginal = copier(t("note.copyOriginal"), b.source, t("note.copyOriginalTitle"));
    const edit = button(t("note.edit"), () => this.startEdit());
    edit.title = t("note.editTitle");
    const del = button(t("note.delete"), () => {
      const { entry } = a;
      this.hide();
      this.actions.remove(entry, b);
    });
    del.title = t("note.deleteTitle");
    footer.append(copy, copyOriginal, edit, del);
    popup.append(footer);
    this.placePopup();
  }

  /** The popup becomes an editor of the note's original text. */
  private startEdit(): void {
    const a = this.active;
    if (!a) return;
    window.clearTimeout(this.hideTimer);
    const b = a.block;
    const popup = this.newPopup();
    this.editing = true;
    popup.classList.add("editing");

    const label = document.createElement("div");
    label.className = "field";
    label.textContent = t("note.editLabel");
    const area = document.createElement("textarea");
    area.dir = "auto"; // the original text's own direction
    area.value = (b.source ?? b.ocr_a ?? "").replace(/【([^】]*)】/g, "$1");
    area.rows = Math.min(6, Math.max(2, area.value.split("\n").length + 1));
    const was = document.createElement("div");
    was.className = "was";
    was.textContent = t("note.was", { text: b.source ?? b.ocr_a ?? "" });
    const error = document.createElement("div");
    error.className = "error";
    error.hidden = true;

    const save = async (retranslate: boolean) => {
      for (const el of Array.from(popup.querySelectorAll("button, textarea"))) (el as HTMLButtonElement).disabled = true;
      const problem = await this.actions.edit(a.entry, b, area.value, retranslate);
      if (problem) {
        for (const el of Array.from(popup.querySelectorAll("button, textarea"))) (el as HTMLButtonElement).disabled = false;
        error.textContent = problem;
        error.hidden = false;
        return;
      }
      this.hide();
    };
    // Keys stay inside the editor: the site's shortcuts (j/k, arrows) mustn't fire while typing. Esc cancels.
    for (const type of ["keydown", "keypress", "keyup"]) area.addEventListener(type, (ev) => ev.stopPropagation());
    area.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        this.hide();
      }
    });

    const footer = document.createElement("footer");
    footer.append(
      button(t("note.cancel"), () => this.hide()),
      button(t("note.save"), () => save(false)),
      button(t("note.saveRetranslate"), () => save(true), "primary"),
    );
    popup.append(label, area, was, error, footer);
    this.placePopup();
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
  }

  /** Next to the box, on the side the Note position setting prefers (placement.ts); always inside the viewport. */
  private placePopup(): void {
    const popup = this.popup;
    const a = this.active;
    if (!popup || !a) return;
    const box = this.boxRect(a.entry, a.block);
    if (!box.w || !box.h) {
      if (!this.editing) this.hide();
      return;
    }
    const viewport = {
      w: document.documentElement.clientWidth || innerWidth,
      h: document.documentElement.clientHeight || innerHeight,
    };
    const order = sideOrder(this.position, box, a.entry.visible);
    const { x, y } = placeNote(box, { w: popup.offsetWidth, h: popup.offsetHeight }, viewport, order, GAP);
    popup.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }
}
