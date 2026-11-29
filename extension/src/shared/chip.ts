// The hover button's chip (mockup: ui-mockups-proposed.html §1). With the
// hover button on, it replaces the per-image badge. Pure, so it can be tested.
import type { BadgeState } from "./messages";

export type ChipAction = "translate" | "toggle" | "retry" | null; // what a click on the chip's main part does

export interface ChipView {
  text: string;
  tone: "go" | "muted" | "busy" | "ok" | "err";
  hoverOnly: boolean; // shown only while the pointer is on the image
  action: ChipAction;
  menu: boolean; // has the "⋯" part
}

const STAGES: Record<string, string> = {
  queued: "Queued", decoding: "Preparing", downloading: "Loading models", detecting: "Detecting", ocr: "OCR", translating: "Translating",
};

/**
 * state: the image's job state (null: none yet); notes: its shown notes (null: no result); justDone: a job finished
 * moments ago (the chip stays fully visible for a few seconds, then shows only on hover).
 */
export function chipView(state: BadgeState | null, notes: number | null, hidden: boolean, justDone: boolean): ChipView {
  switch (state?.kind) {
    case "fetching":
      return { text: "Fetching image…", tone: "busy", hoverOnly: false, action: null, menu: false };
    case "waiting":
      return { text: "Waiting for backend…", tone: "muted", hoverOnly: false, action: null, menu: true };
    case "queued":
      return { text: state.position ? `#${state.position} in queue` : "Queued", tone: "muted", hoverOnly: false, action: null, menu: true };
    case "running": {
      const text = state.stage === "downloading" && state.detail ? `Downloading ${state.detail}` : `${STAGES[state.stage] ?? state.stage}…`;
      return { text, tone: "busy", hoverOnly: false, action: null, menu: false };
    }
    case "failed":
      return { text: "! Failed · Retry", tone: "err", hoverOnly: false, action: "retry", menu: true };
  }
  if (notes !== null) {
    if (hidden) return { text: `${notes} note${notes === 1 ? "" : "s"} hidden`, tone: "muted", hoverOnly: true, action: "toggle", menu: true };
    return { text: `✓ ${notes} note${notes === 1 ? "" : "s"}`, tone: "ok", hoverOnly: !justDone, action: "toggle", menu: true };
  }
  return { text: "文A Translate", tone: "go", hoverOnly: true, action: "translate", menu: true };
}
