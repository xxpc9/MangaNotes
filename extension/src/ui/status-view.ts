// Renders a backend status reply (options page and popup). Text only: model names come from other programs.
import type { StatusReply } from "../shared/messages";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function renderStatus(target: HTMLElement, reply: StatusReply): void {
  target.replaceChildren();
  if (!reply.ok) {
    target.append(el("p", reply.message, "bad"));
    return;
  }
  const s = reply.status;
  target.append(el("p", `Connected to backend ${s.version}`, "ok"));
  const rows: [string, string, string?][] = [
    ["Device", s.gpu ? `${s.gpu.name} (${s.gpu.vram_used_mb} / ${s.gpu.vram_total_mb} MB VRAM used)` : (s.device ?? (s.device_checking ? "checking for a GPU…" : "unknown"))],
    ["Models loaded", s.models_loaded.length ? s.models_loaded.join(", ") : "none yet (they load on the first job)"],
  ];
  if (s.llm.reachable) {
    rows.push(["LLM server", `${s.llm.base_url} · ${s.llm.models?.length ? s.llm.models.join(", ") : "no model loaded"}`,
      s.llm.models?.length ? undefined : "bad"]);
  } else {
    rows.push(["LLM server", `${s.llm.base_url} · not reachable${s.llm.error ? ` (${s.llm.error})` : ""}`, "bad"]);
  }
  rows.push(["Queue", `${s.queue.queued} queued${s.queue.running ? ", 1 running" : ""}${s.queue.paused ? " · paused" : ""}`]);
  const list = el("dl");
  for (const [name, value, cls] of rows) list.append(el("dt", name), el("dd", value, cls));
  target.append(list);
}
