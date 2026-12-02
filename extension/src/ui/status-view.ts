// Renders a backend status reply (options page and popup). Text only: model names come from other programs.
import { t } from "../i18n/index.ts";
import { INSTALL_GUIDE_URL } from "../i18n/settings.ts";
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
    if (reply.problem === "offline") {
      // someone who found the extension in a store may not have the backend at all
      const line = el("p", `${t("status.install")} `, "hint");
      const link = el("a", t("status.installLink"));
      link.href = INSTALL_GUIDE_URL;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      line.append(link);
      target.append(line);
    }
    return;
  }
  const s = reply.status;
  target.append(el("p", t("sv.connected", { version: s.version }), "ok"));
  const gpu = s.gpu ? t("sv.gpu", { name: s.gpu.name, used: s.gpu.vram_used_mb, total: s.gpu.vram_total_mb }) : null;
  const rows: [string, string, string?][] = [
    [t("sv.device"), gpu ?? s.device ?? (s.device_checking ? t("sv.checkingGpu") : t("sv.unknown"))],
    [t("sv.modelsLoaded"), s.models_loaded.length ? s.models_loaded.join(", ") : t("sv.noneYet")],
  ];
  if (s.llm.reachable) {
    rows.push([t("sv.llm"), `${s.llm.base_url} · ${s.llm.models?.length ? s.llm.models.join(", ") : t("sv.noModelLoaded")}`,
      s.llm.models?.length ? undefined : "bad"]);
  } else {
    rows.push([t("sv.llm"), `${s.llm.base_url} · ${t("sv.notReachable")}${s.llm.error ? ` (${s.llm.error})` : ""}`, "bad"]);
  }
  rows.push([t("sv.queue"), `${t("sv.queued", { n: s.queue.queued })}${s.queue.running ? t("sv.running") : ""}${s.queue.paused ? t("sv.paused") : ""}`]);
  const list = el("dl");
  for (const [name, value, cls] of rows) list.append(el("dt", name), el("dd", value, cls));
  target.append(list);
}
