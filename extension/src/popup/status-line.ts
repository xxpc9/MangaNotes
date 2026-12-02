// The popup's status: one line while everything works; otherwise the problem
// and numbered steps that fix it. Pure, so it can be tested.
import { t } from "../i18n/index.ts";
import { INSTALL_GUIDE_URL } from "../i18n/ui.ts";
import type { Status } from "../shared/api";
import type { StatusReply } from "../shared/messages";

/** A step: its text, or its text followed by a link (opened in a new tab). */
export type Step = string | { text: string; link: string; url: string };

export interface StatusView {
  ok: boolean;
  title: string;
  steps: Step[];
  /** A note under a working status (not a problem): nothing is collapsed. */
  hint?: string;
  /** Which sections stay open: a problem collapses Display, and Next jobs too unless it's where the fix is. */
  keepNextJobs: boolean;
}

const tokenSteps = () => [t("status.tokenStep1"), t("status.tokenStep2")];

/**
 * chosenModel: the Next jobs model ("" = the preset's, else the first the server lists); presetThinking: the
 * preset's Thinking field (engine / off / on); presetKey: the Next jobs preset (no CPU note while it's Light).
 */
export function describeStatus(
  reply: StatusReply | null, chosenModel: string, presetModel: string | null, presetThinking = "engine", presetKey = "",
): StatusView {
  if (!reply) return { ok: true, title: t("status.checking"), steps: [], keepNextJobs: true };
  if (!reply.ok) {
    switch (reply.problem) {
      case "offline":
        return {
          ok: false, title: t("status.offline"), keepNextJobs: false,
          steps: [
            t("status.offlineStep1"), t("status.offlineStep2"),
            // someone who found the extension in a store may not have the backend at all
            { text: t("status.install"), link: t("status.installLink"), url: INSTALL_GUIDE_URL },
          ],
        };
      case "no-token":
        return { ok: false, title: t("status.noToken"), steps: tokenSteps(), keepNextJobs: false };
      case "unauthorized":
        return { ok: false, title: t("status.unauthorized"), steps: tokenSteps(), keepNextJobs: false };
      default:
        return { ok: false, title: reply.message, steps: [t("status.errorStep"), t("status.checkAgainStep")], keepNextJobs: false };
    }
  }
  const { llm } = reply.status;
  const host = llm.base_url.replace(/^https?:\/\//i, "").replace(/\/v1\/?$/, "");
  if (!llm.reachable) {
    return {
      ok: false, title: t("status.llmUnreachable", { host }), keepNextJobs: false,
      steps: [t("status.llmStep1"), t("status.llmStep2")],
    };
  }
  const view = readyView(reply.status, chosenModel, presetModel, presetThinking, host);
  const notes: string[] = [];
  if (llm.remote && view.ok) {
    // a server the user set up elsewhere: say so every time the popup opens
    notes.push(t("status.remote", { host }));
  }
  if (reply.status.device === "cpu" && view.ok && presetKey !== "light") {
    // works, but the larger readers take minutes per page on a CPU (measured 2026-11-22)
    const why = reply.status.cpu_reason ? ` (${reply.status.cpu_reason})` : "";
    notes.push(t("status.cpu", { why }));
  }
  const fallbacks = Object.entries(reply.status.cpu_fallbacks ?? {});
  if (fallbacks.length && view.ok) {
    // the model manager's safety net moved these to the CPU: they work, slower, until the backend restarts
    const list = fallbacks.map(([model, why]) => `${model} (${why})`).join("; ");
    notes.push(t("status.fallbacks", { list }));
  }
  if (notes.length) view.hint = [...notes, view.hint].filter(Boolean).join(" ");
  return view;
}

/** The backend and the LLM server answer: ready, paused, or no model (the remote note is added by the caller). */
function readyView(status: Status, chosenModel: string, presetModel: string | null, presetThinking: string, host: string): StatusView {
  const { llm, queue } = status;
  const models = llm.models ?? [];
  if (!models.length) {
    return { ok: false, title: t("status.noModel"), steps: [t("status.noModelStep"), t("status.checkAgainStep")], keepNextJobs: false };
  }
  if (queue.paused) {
    return { ok: false, title: t("status.paused"), steps: [t("status.pausedStep1"), t("status.pausedStep2")], keepNextJobs: true };
  }
  const model = chosenModel || presetModel;
  // whether the model's latest reply contained reasoning (unknown until it has translated something)
  const thinks = llm.thinking?.[model || models[0]];
  const thinking = thinks === undefined ? "" : t(thinks ? "status.thinkingOn" : "status.thinkingOff");
  if (!model && models.length > 1) {
    // Works (jobs use the first listed model), but some servers list every downloaded model, not only the loaded one.
    return {
      ok: true, title: t("status.readyFirst", { model: models[0], thinking, host }), steps: [], keepNextJobs: true,
      hint: t("status.manyModels", { n: models.length }),
    };
  }
  const view: StatusView = { ok: true, title: t("status.ready", { model: model || models[0], thinking, host }), steps: [], keepNextJobs: true };
  if (presetThinking === "off" && thinks) view.hint = t("status.thinkingIgnored");
  return view;
}
