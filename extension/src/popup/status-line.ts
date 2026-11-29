// The popup's status: one line while everything works; otherwise the problem
// and numbered steps that fix it. Pure, so it can be tested.
import type { Status } from "../shared/api";
import type { StatusReply } from "../shared/messages";

export interface StatusView {
  ok: boolean;
  title: string;
  steps: string[];
  /** A note under a working status (not a problem): nothing is collapsed. */
  hint?: string;
  /** Which sections stay open: a problem collapses Display, and Next jobs too unless it's where the fix is. */
  keepNextJobs: boolean;
}

const TOKEN_STEPS = ["Open All settings below.", "Paste the contents of backend/data/token.txt into Token, then Save and test."];

/**
 * chosenModel: the Next jobs model ("" = the preset's, else the first the server lists); presetThinking: the
 * preset's Thinking field (engine / off / on); presetKey: the Next jobs preset (no CPU note while it's Light).
 */
export function describeStatus(
  reply: StatusReply | null, chosenModel: string, presetModel: string | null, presetThinking = "engine", presetKey = "",
): StatusView {
  if (!reply) return { ok: true, title: "Checking the backend…", steps: [], keepNextJobs: true };
  if (!reply.ok) {
    switch (reply.problem) {
      case "offline":
        return {
          ok: false, title: "Backend offline", keepNextJobs: false,
          steps: ["Run start_backend.bat in the backend folder (start_backend.sh on Linux).", "Keep its window open while you read. Right-clicks wait until it's back."],
        };
      case "no-token":
        return { ok: false, title: "No token set", steps: TOKEN_STEPS, keepNextJobs: false };
      case "unauthorized":
        return { ok: false, title: "The backend rejected the token", steps: TOKEN_STEPS, keepNextJobs: false };
      default:
        return { ok: false, title: reply.message, steps: ["Check the backend window for an error.", "Then press Check again."], keepNextJobs: false };
    }
  }
  const { llm } = reply.status;
  const host = llm.base_url.replace(/^https?:\/\//i, "").replace(/\/v1\/?$/, "");
  if (!llm.reachable) {
    return {
      ok: false, title: `LLM server not reachable at ${host}`, keepNextJobs: false,
      steps: [
        "Start your LLM server (LM Studio, Ollama, koboldcpp, llama.cpp…) and load a model.",
        "Or change its address in All settings → LLM server.",
      ],
    };
  }
  const view = readyView(reply.status, chosenModel, presetModel, presetThinking, host);
  const notes: string[] = [];
  if (llm.remote && view.ok) {
    // a server the user set up elsewhere: say so every time the popup opens
    notes.push(`Translating with a server that isn't on this computer (${host}): page text is sent there.`);
  }
  if (reply.status.device === "cpu" && view.ok && presetKey !== "light") {
    // works, but the larger readers take minutes per page on a CPU (measured 2026-11-22)
    const why = reply.status.cpu_reason ? ` (${reply.status.cpu_reason})` : "";
    notes.push(`OCR runs on the CPU${why}. The Light preset is recommended: about 10 s per page, where Quality takes minutes.`);
  }
  const fallbacks = Object.entries(reply.status.cpu_fallbacks ?? {});
  if (fallbacks.length && view.ok) {
    // the model manager's safety net moved these to the CPU: they work, slower, until the backend restarts
    const list = fallbacks.map(([model, why]) => `${model} (${why})`).join("; ");
    notes.push(`Running on the CPU after their GPU code failed: ${list}.`);
  }
  if (notes.length) view.hint = [...notes, view.hint].filter(Boolean).join(" ");
  return view;
}

/** The backend and the LLM server answer: ready, paused, or no model (the remote note is added by the caller). */
function readyView(status: Status, chosenModel: string, presetModel: string | null, presetThinking: string, host: string): StatusView {
  const { llm, queue } = status;
  const models = llm.models ?? [];
  if (!models.length) {
    return { ok: false, title: "The LLM server lists no model", steps: ["Load a model in your LLM server.", "Then press Check again."], keepNextJobs: false };
  }
  if (queue.paused) {
    return { ok: false, title: "Paused", steps: ["The running job finishes; the rest wait.", "Press ▶ above to resume."], keepNextJobs: true };
  }
  const model = chosenModel || presetModel;
  // whether the model's latest reply contained reasoning (unknown until it has translated something)
  const thinks = llm.thinking?.[model || models[0]];
  const thinking = thinks === undefined ? "" : ` · thinking ${thinks ? "on" : "off"}`;
  if (!model && models.length > 1) {
    // Works (jobs use the first listed model), but some servers list every downloaded model, not only the loaded one.
    return {
      ok: true, title: `Ready · ${models[0]} (first listed)${thinking} · ${host}`, steps: [], keepNextJobs: true,
      hint: `Your LLM server lists ${models.length} models, and it may list ones that aren't loaded. Pick the loaded one under Next jobs → Model; it's remembered.`,
    };
  }
  const view: StatusView = { ok: true, title: `Ready · ${model || models[0]}${thinking} · ${host}`, steps: [], keepNextJobs: true };
  if (presetThinking === "off" && thinks) {
    view.hint = "The model still thinks although the preset's Thinking is Off: this LLM server takes it only in its own settings (for example, the model's Enable Thinking switch).";
  }
  return view;
}
