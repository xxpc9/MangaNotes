// Per-image badge: queue position, stage, a done tick that fades, or an error with Retry.
import { t, tp } from "../i18n/index.ts";
import { progressText } from "../shared/chip";
import type { BadgeState } from "../shared/messages";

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
      badge.textContent = t("badge.fetching");
      break;
    case "waiting":
      badge.classList.add("waiting");
      badge.textContent = t("badge.waiting");
      break;
    case "queued":
    case "running":
      // first use of a model: "Downloading Hayai · 45%"
      badge.textContent = progressText(state);
      break;
    case "done":
      badge.classList.add("done");
      badge.textContent = tp("badge.notes", state.notes);
      break;
    case "failed": {
      badge.classList.add("failed");
      badge.append(`✕ ${state.message}`);
      const retry = document.createElement("button");
      retry.textContent = t("badge.retry");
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
