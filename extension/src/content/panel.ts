// In-page dialogs in the layer's shadow root: the job panel ("Translate with
// options…") next to its image, and the confirmation for "Translate all images on this page". Esc, Cancel or a
// click outside closes them; they take the pointer only on themselves.
import type { ModelChoices, PresetInfo } from "../shared/api";
import { t, tp } from "../i18n/index.ts";
import { cModes, modelLabel } from "../shared/labels";
import { AUTO, languageOptions, type Language, type LanguagePick } from "../shared/languages";
import type { Choices } from "../shared/overrides";
import type { Rect } from "./mapping";

const GAP = 10;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** One dialog at a time; it closes on Esc, a click outside, or its own buttons. */
class Dialog {
  readonly box: HTMLDivElement;
  private readonly onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      this.close();
    }
  };
  private readonly onDown = (ev: PointerEvent) => {
    if (ev.target !== this.host) this.close(); // our own clicks arrive retargeted to the layer's host
  };

  constructor(root: HTMLElement, private readonly host: HTMLElement, className: string) {
    current?.close();
    current = this;
    this.box = el("div", `dialog ${className}`);
    // keys typed in our selects and checkboxes stay ours: the site's shortcuts mustn't fire
    for (const type of ["keydown", "keypress", "keyup"]) this.box.addEventListener(type, (ev) => ev.stopPropagation());
    root.append(this.box);
    document.addEventListener("keydown", this.onKey, true);
    document.addEventListener("pointerdown", this.onDown, true);
  }

  close(): void {
    this.box.remove();
    document.removeEventListener("keydown", this.onKey, true);
    document.removeEventListener("pointerdown", this.onDown, true);
    if (current === this) current = null;
  }

  /** Next to the image: right of it, else left, else over its top; inside the viewport. */
  placeBeside(r: Rect): void {
    const vw = document.documentElement.clientWidth || innerWidth;
    const vh = document.documentElement.clientHeight || innerHeight;
    const w = this.box.offsetWidth;
    const h = this.box.offsetHeight;
    let x = r.x + r.w + GAP;
    if (x + w > vw) x = r.x - GAP - w;
    if (x < 0) x = r.x + GAP;
    const y = Math.max(4, Math.min(r.y + GAP, vh - h - 4));
    this.box.style.transform = `translate(${Math.round(Math.max(4, Math.min(x, vw - w - 4)))}px, ${Math.round(y)}px)`;
  }

  /** Under an element on screen (the hover chip), right-aligned with it; inside the viewport. */
  placeUnder(r: DOMRect): void {
    const vw = document.documentElement.clientWidth || innerWidth;
    const vh = document.documentElement.clientHeight || innerHeight;
    const w = this.box.offsetWidth;
    const h = this.box.offsetHeight;
    const x = Math.max(4, Math.min(r.right - w, vw - w - 4));
    const y = r.bottom + 4 + h <= vh ? r.bottom + 4 : Math.max(4, r.top - 4 - h);
    this.box.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  placeTop(): void {
    const vw = document.documentElement.clientWidth || innerWidth;
    this.box.style.transform = `translate(${Math.round((vw - this.box.offsetWidth) / 2)}px, 24px)`;
  }
}

let current: Dialog | null = null;

export function closeDialogs(): void {
  current?.close();
}

/** The hover chip's "⋯": the same actions as the right-click menu for this image. */
export function openChipMenu(root: HTMLElement, host: HTMLElement, anchor: DOMRect, items: { id: string; title: string }[], onPick: (id: string) => void): void {
  const d = new Dialog(root, host, "chip-menu");
  for (const item of items) {
    const b = el("button", undefined, item.title);
    b.addEventListener("click", () => {
      d.close();
      onPick(item.id);
    });
    d.box.append(b);
  }
  d.placeUnder(anchor);
}

/** "Translate all images on this page": nothing is queued until the user confirms. */
export function confirmTranslateAll(root: HTMLElement, host: HTMLElement, count: number, choicesText: string, onConfirm: () => void): void {
  const d = new Dialog(root, host, "confirm");
  d.box.append(
    el("div", "title", tp("all.title", count)),
    el("p", undefined, choicesText ? t("all.bodyWith", { choices: choicesText }) : t("all.body")),
  );
  const actions = el("div", "actions");
  const cancel = el("button", undefined, t("panel.cancel"));
  cancel.addEventListener("click", () => d.close());
  const ok = el("button", "primary", tp("all.go", count));
  ok.addEventListener("click", () => {
    d.close();
    onConfirm();
  });
  actions.append(cancel, ok);
  d.box.append(actions);
  d.placeTop();
  ok.focus();
}

export interface PanelOptions {
  image: HTMLImageElement | HTMLCanvasElement;
  rect: Rect; // where the image is on screen
  site: string;
  presets: PresetInfo[];
  slots: ModelChoices;
  models: string[]; // the LLM server's
  initial: Choices;
  languages: Language[]; // settings → Languages
  initialLanguages: LanguagePick; // the popup's From / Into
  defaultTarget: string; // the backend's, when Into is left at its default
  remembered: boolean; // this site already has remembered choices
  rerun: boolean; // the image has notes: this translates it again
  onSubmit: (choices: Choices, languages: LanguagePick, remember: boolean, priority: boolean) => void;
}

/**
 * The job panel: thumbnail, name, site and size; From, Into (this job only), Preset, Model, Detector & OCR;
 * Remember for this site (which keeps everything but the languages).
 */
export function openJobPanel(root: HTMLElement, host: HTMLElement, o: PanelOptions): void {
  const d = new Dialog(root, host, "job-panel");
  const head = el("div", "head");
  const meta = el("div", "meta");
  const img = o.image;
  if (img instanceof HTMLImageElement) {
    const src = img.currentSrc || img.src;
    const thumb = el("img", "thumb");
    thumb.src = src;
    thumb.alt = "";
    let name = t("panel.image");
    try {
      name = decodeURIComponent(new URL(src).pathname.split("/").pop() || "") || name;
    } catch {
      // a data: or blob: image
    }
    meta.append(el("div", "name", name), el("div", "sub", [o.site, `${img.naturalWidth} × ${img.naturalHeight}`].filter(Boolean).join(" · ")));
    head.append(thumb, meta);
  } else {
    // a canvas page: no address and no thumbnail (its picture is only read when the job starts)
    meta.append(el("div", "name", t("panel.canvasPage")), el("div", "sub", [o.site, `${img.width} × ${img.height}`].filter(Boolean).join(" · ")));
    head.append(meta);
  }

  const grid = el("div", "grid");
  const select = (label: string, options: [string, string][], value: string) => {
    const s = el("select");
    for (const [v, text] of options) s.append(new Option(text, v));
    s.value = options.some(([v]) => v === value) ? value : options[0]?.[0] ?? "";
    grid.append(el("label", undefined, label), s);
    return s;
  };
  const preset = o.presets.find((p) => p.key === (o.initial.nextPreset || o.presets[0]?.key));
  const presetC = preset && preset.ocr_c && preset.ocr_c_mode !== "off" ? preset.ocr_c : "none";
  const ocr = o.slots.ocr.map((n) => [n, modelLabel(n)] as [string, string]);
  const def = (v: string | null | undefined) => [["", t("choice.presetDefault", { value: v == null || v === "none" ? t("choice.noneValue") : v })]] as [string, string][];
  const C_MODES = cModes();
  const { source, target } = o.initialLanguages;
  const sSource = select(t("panel.from"), [[AUTO, t("lang.autoTells")], ...languageOptions(o.languages, source)], source || AUTO);
  const sTarget = select(t("panel.into"), [["", t("lang.backendDefault", { language: o.defaultTarget || "English" })], ...languageOptions(o.languages, target)], target);
  const sPreset =select(t("panel.preset"), o.presets.map((p) => [p.key, p.name] as [string, string]), o.initial.nextPreset || o.presets[0]?.key || "");
  const sModel = select(t("panel.model"), [...def(preset?.llm_model ?? o.models[0]), ...o.models.map((m) => [m, m] as [string, string])], o.initial.nextModel);
  const sDetector = select(t("panel.detector"), [...def(preset?.detector), ...o.slots.detectors.map((n) => [n, modelLabel(n)] as [string, string])], o.initial.nextDetector);
  const sA = select(t("panel.ocrA"), [...def(preset?.ocr_a), ...ocr], o.initial.nextOcrA);
  const sB = select(t("panel.ocrB"), [...def(preset?.ocr_b), ["none", t("choice.none")], ...ocr], o.initial.nextOcrB);
  const sC = select(t("panel.ocrC"), [...def(presetC), ["none", t("choice.none")], ...ocr], o.initial.nextOcrC);
  const sMode = select(t("panel.cReads"), [...def(C_MODES[preset?.ocr_c_mode ?? ""] ?? t("cmode.off")), ...Object.entries(C_MODES)], o.initial.nextOcrCMode);

  const remember = el("input");
  remember.type = "checkbox";
  remember.checked = o.remembered;
  const rememberLabel = el("label", "remember");
  rememberLabel.append(remember, ` ${t("panel.remember", { site: o.site || t("panel.thisSite") })}`);
  if (!o.site) remember.disabled = true;

  const choices = (): Choices => ({
    nextPreset: sPreset.value === o.presets[0]?.key ? "" : sPreset.value,
    nextModel: sModel.value, nextDetector: sDetector.value, nextOcrA: sA.value, nextOcrB: sB.value,
    nextOcrC: sC.value, nextOcrCMode: sMode.value as Choices["nextOcrCMode"],
  });
  const actions = el("div", "actions");
  const submit = (priority: boolean) => {
    d.close();
    o.onSubmit(choices(), { source: sSource.value, target: sTarget.value }, remember.checked, priority);
  };
  const next = el("button", undefined, t("panel.runNext"));
  next.addEventListener("click", () => submit(true));
  const add = el("button", "primary", t(o.rerun ? "panel.rerun" : "panel.add"));
  add.addEventListener("click", () => submit(false));
  const cancel = el("button", undefined, t("panel.cancel"));
  cancel.addEventListener("click", () => d.close());
  actions.append(cancel, next, add);

  d.box.append(head, grid, rememberLabel, actions);
  d.placeBeside(o.rect);
}
