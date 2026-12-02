// The one overlay layer. It never goes into the site's layout: a fixed,
// pointer-transparent host on <html>, shown in the browser's top layer so site headers and modals can't cover it.
import { textDirection } from "../i18n/index.ts";
import { LAYER_CSS } from "./styles";

export interface Layer {
  root: HTMLElement; // inside the closed shadow root; groups, badges and popups go here
  host: HTMLElement;
  destroy(): void; // removes the host and its listeners (the extension was switched off)
}

const HOST_STYLE: Record<string, string> = {
  position: "fixed",
  inset: "0",
  width: "100vw",
  height: "100vh",
  margin: "0",
  padding: "0",
  border: "0",
  background: "transparent",
  overflow: "visible",
  "pointer-events": "none",
  "z-index": "2147483647",
  display: "block",
  contain: "layout style",
};

function setHostStyle(host: HTMLElement): void {
  for (const [name, value] of Object.entries(HOST_STYLE)) host.style.setProperty(name, value, "important");
}

function raise(host: HTMLElement): void {
  if (!("showPopover" in host)) return; // fallback: the z-index above
  try {
    if (host.matches(":popover-open")) host.hidePopover();
    host.showPopover();
  } catch {
    // not connected yet, or the browser refused; the z-index still applies
  }
}

export function createLayer(): Layer {
  const host = document.createElement("manga-notes-layer");
  host.setAttribute("popover", "manual");
  setHostStyle(host);
  const shadow = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = LAYER_CSS;
  const root = document.createElement("div");
  // the interface language's direction, whatever the site's (an English chip on an Arabic site stays left to right);
  // note texts take their own direction from their text (styles.ts). No lang here: the notes' original text keeps
  // the site's, which picks its fonts.
  root.dir = textDirection();
  shadow.append(style, root);
  document.documentElement.append(host);
  raise(host);

  // Another top-layer element opened (a site popover): show ours again so it stays on top.
  const onToggle = (e: Event) => {
    if (e.target !== host && (e as ToggleEvent).newState === "open") raise(host);
  };
  document.addEventListener("toggle", onToggle, true);

  // Fullscreen readers: move into the fullscreen element so the notes stay visible.
  const onFullscreen = () => {
    const parent = document.fullscreenElement ?? document.documentElement;
    if (host.parentNode !== parent) parent.append(host);
    raise(host);
  };
  document.addEventListener("fullscreenchange", onFullscreen);

  // Sites that rebuild <html>'s children (rare) drop the host; put it back.
  const observer = new MutationObserver(() => {
    if (!host.isConnected) {
      (document.fullscreenElement ?? document.documentElement).append(host);
      raise(host);
    }
  });
  observer.observe(document.documentElement, { childList: true });

  return {
    root,
    host,
    destroy() {
      observer.disconnect();
      document.removeEventListener("toggle", onToggle, true);
      document.removeEventListener("fullscreenchange", onFullscreen);
      host.remove();
    },
  };
}
