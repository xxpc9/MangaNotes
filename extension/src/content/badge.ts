// Per-image badge: queue position, stage, a done tick that fades, or an error with Retry.
import type { BadgeState } from "../shared/messages";

const STAGES: Record<string, string> = {
  queued: "Queued",
  decoding: "Preparing",
  downloading: "Loading models",
  detecting: "Detecting",
  ocr: "OCR",
  translating: "Translating",
};

/** A short message in the badge's place with one action, e.g. "Note deleted · Undo". */
export function renderToast(text: string, label: string, onClick: () => void): HTMLDivElement {
  const toast = document.createElement("div");
  toast.className = "badge toast";
  toast.append(text);
  const b = document.createElement("button");
  b.textContent = label;
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick();
  });
  toast.append(b);
  return toast;
}

export function renderBadge(state: BadgeState, onRetry: () => void): HTMLDivElement | null {
  if (state.kind === "none") return null;
  const badge = document.createElement("div");
  badge.className = "badge";
  switch (state.kind) {
    case "fetching":
      badge.textContent = "Fetching image…";
      break;
    case "waiting":
      badge.classList.add("waiting");
      badge.textContent = "Waiting for backend…";
      break;
    case "queued":
      badge.textContent = state.position ? `#${state.position} in queue` : "Queued";
      break;
    case "running":
      // first use of a model: "Downloading Hayai · 45%"
      badge.textContent = state.stage === "downloading" && state.detail ? `Downloading ${state.detail}` : `${STAGES[state.stage] ?? state.stage}…`;
      break;
    case "done":
      badge.classList.add("done");
      badge.textContent = state.notes === 1 ? "✓ 1 note" : `✓ ${state.notes} notes`;
      break;
    case "failed": {
      badge.classList.add("failed");
      badge.append(`✕ ${state.message}`);
      const retry = document.createElement("button");
      retry.textContent = "Retry";
      retry.addEventListener("click", (e) => {
        e.stopPropagation();
        onRetry();
      });
      badge.append(retry);
      break;
    }
  }
  return badge;
}
