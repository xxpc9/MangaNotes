// The hover button's chip (mockup: ui-mockups-proposed.html §1). With the
// hover button on, it replaces the per-image badge. Pure, so it can be tested.
import { stageName, t, tp } from "../i18n/index.ts";
import type { BadgeState } from "./messages";

export type ChipAction = "translate" | "toggle" | "retry" | null; // what a click on the chip's main part does

export interface ChipView {
  text: string;
  tone: "go" | "muted" | "busy" | "ok" | "err";
  hoverOnly: boolean; // shown only while the pointer is on the image
  action: ChipAction;
  menu: boolean; // has the "⋯" part
}

/** A job's progress as its badge, chip and snip card say it: "#3 in queue", "Downloading Hayai · 45%", "OCR…". */
export function progressText(state: Extract<BadgeState, { kind: "queued" | "running" }>): string {
  if (state.kind === "queued") return state.position ? t("badge.inQueue", { n: state.position }) : t("stage.queued");
  if (state.stage === "downloading" && state.detail) return t("badge.downloading", { detail: state.detail });
  return t("badge.busy", { stage: stageName(state.stage) });
}

/**
 * state: the image's job state (null: none yet); notes: its shown notes (null: no result); justDone: a job finished
 * moments ago (the chip stays fully visible for a few seconds, then shows only on hover).
 */
export function chipView(state: BadgeState | null, notes: number | null, hidden: boolean, justDone: boolean): ChipView {
  switch (state?.kind) {
    case "fetching":
      return { text: t("badge.fetching"), tone: "busy", hoverOnly: false, action: null, menu: false };
    case "waiting":
      return { text: t("badge.waiting"), tone: "muted", hoverOnly: false, action: null, menu: true };
    case "queued":
      return { text: progressText(state), tone: "muted", hoverOnly: false, action: null, menu: true };
    case "running":
      return { text: progressText(state), tone: "busy", hoverOnly: false, action: null, menu: false };
    case "failed":
      return { text: t("chip.failed"), tone: "err", hoverOnly: false, action: "retry", menu: true };
  }
  if (notes !== null) {
    if (hidden) return { text: tp("chip.hidden", notes), tone: "muted", hoverOnly: true, action: "toggle", menu: true };
    return { text: tp("badge.notes", notes), tone: "ok", hoverOnly: !justDone, action: "toggle", menu: true };
  }
  return { text: t("chip.translate"), tone: "go", hoverOnly: true, action: "translate", menu: true };
}
