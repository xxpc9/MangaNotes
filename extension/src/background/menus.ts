// Right-click menu. Items adapt to the image: new (Translate now),
// with notes (Show/Hide · Re-run · Forget), queued (Run next · Remove), plus "Backend offline" and, while the
// extension is off, only "Turn Manga Notes on". Firefox asks the page when the menu opens; Chrome has no such
// event, so the page reports the image on the right-button press, just before the menu opens.
import browser from "webextension-polyfill";
import { t } from "../i18n/index.ts";
import { canvasTwins, IMAGE_ONLY, itemTitle, ITEMS, menuItems, type ItemId } from "../shared/menu-items";
import { sendToTab, type MenuAction, type MenuInfo, type Reply } from "../shared/messages";
import { getSettings, saveSettings } from "../shared/settings";
import { call } from "./backend";
import { jobForKey, translate } from "./jobs";
import { startSnip } from "./snip";
import { isOffline, lastStatus } from "./status";

const ROOT = "mn-root";
const ANYWHERE: browser.Menus.ContextType[] = ["page", "frame", "image", "link", "selection", "video", "audio", "editable"];

// Firefox names the API menus (its "menus" permission), Chrome contextMenus.
const menus = (__BROWSER__ === "firefox" ? browser.menus : browser.contextMenus) as typeof browser.contextMenus;

const id = (item: ItemId) => `mn-${item}`;
const twinId = (item: ItemId) => `mn-c-${item}`; // an image item's canvas twin
// a canvas page right-click is a page click (a link, when a site's cover layer is a link); Chrome shows no extension
// menu on a bare canvas at all, so there the hover button and the popup's ▣ Canvas are the way in
const CANVAS_CONTEXTS: browser.Menus.ContextType[] = ["page", "frame", "link"];
const PROBE = "mn-canvas-probe"; // diagnostics (settings → Advanced): the Canvas test

export async function createMenus(): Promise<void> {
  await menus.removeAll();
  menus.create({ id: ROOT, title: "Manga Notes", contexts: ANYWHERE });
  for (const item of ITEMS) {
    const contexts = IMAGE_ONLY.includes(item) ? ["image" as const] : ANYWHERE;
    menus.create({ id: id(item), parentId: ROOT, title: itemTitle(item), contexts, enabled: item !== "offline" });
    if (IMAGE_ONLY.includes(item)) menus.create({ id: twinId(item), parentId: ROOT, title: itemTitle(item), contexts: CANVAS_CONTEXTS, visible: false });
  }
  // diagnostics: a canvas right-click is a "page" click, or a link or image when a site layer covers it
  menus.create({ id: PROBE, parentId: ROOT, title: t("menu.probe"), contexts: ["page", "frame", "link", "image"], visible: false });
  await applyMenuState({ state: { kind: "new" }, allCount: 0 });
}

/** Shows the items that fit what was right-clicked; null means no content script answered. */
export async function applyMenuState(info: MenuInfo | null): Promise<void> {
  const [{ enabled, diagnostics }, status] = await Promise.all([getSettings(), lastStatus()]);
  menus.update(PROBE, { visible: enabled && diagnostics }).catch(() => undefined);
  const { image: items, twins } = canvasTwins(menuItems(info?.state ?? null, enabled, isOffline(status), info?.allCount ?? 0), !!info?.canvas);
  await Promise.all([
    ...ITEMS.map((item) =>
      menus.update(id(item), { visible: items[item].visible, title: items[item].title ?? itemTitle(item) }).catch(() => undefined)),
    ...IMAGE_ONLY.map((item) =>
      menus.update(twinId(item), { visible: twins[item].visible, title: twins[item].title ?? itemTitle(item) }).catch(() => undefined)),
  ]);
}

export function listenToMenus(): void {
  menus.onClicked.addListener((info, tab) => {
    onClicked(info, tab).catch((e) => console.warn("Manga Notes: menu action failed", e));
  });
  if (__BROWSER__ === "firefox") {
    browser.menus.onShown.addListener(async (info, tab) => {
      if (!info.menuIds.includes(ROOT) || tab?.id == null) return;
      // onShown doesn't name the frame: ask them all; only the frame that was just right-clicked answers
      const answer = (await sendToTab(tab.id, undefined, "menu/query", {}).catch(() => null)) ?? null;
      await applyMenuState(answer);
      browser.menus.refresh();
    });
  }
}

async function onClicked(info: browser.Menus.OnClickData, tab: browser.Tabs.Tab | undefined): Promise<void> {
  if (info.menuItemId === PROBE) {
    // diagnostics: the frame that was right-clicked tests its canvas and shows the report
    if (tab?.id != null) await sendToTab(tab.id, info.frameId ?? 0, "canvas/probe", {}).catch(() => undefined);
    return;
  }
  const clicked = String(info.menuItemId);
  if (clicked.startsWith("mn-c-")) {
    // a canvas twin: the content script acts on the canvas page it saw right-clicked
    if (tab?.id == null) return;
    const action = clicked.slice("mn-c-".length) as MenuAction;
    await sendToTab(tab.id, info.frameId ?? 0, "menu/action", { action, srcUrl: "", canvas: true }).catch(() => null);
    return;
  }
  const item = clicked.replace(/^mn-/, "") as ItemId;
  if (item === "turn-on") {
    await saveSettings({ enabled: true });
    return;
  }
  if (item === "snip") {
    if (tab?.id != null) await startSnip(tab.id);
    return;
  }
  if (tab?.id == null) return;
  const action = item as MenuAction;
  if (!info.srcUrl && action !== "translate-all") return;
  const frameId = info.frameId ?? 0;
  // The content script finds the clicked <img> and acts on it (badge, notes, its job), or on the whole page.
  const reply = await sendToTab(tab.id, frameId, "menu/action", { action, srcUrl: info.srcUrl ?? "" }).catch(() => null);
  if (reply?.found || action !== "translate") return;
  // No content script (a page the extension can't enter, or a tab opened before it loaded): translate without the
  // page. The tab's icon shows the progress and the result is saved for wherever the image shows next.
  await translate({
    key: "", tabId: tab.id, frameId, srcUrl: info.srcUrl!, pageUrl: info.pageUrl ?? tab.url ?? "", pageTitle: tab.title ?? "",
  });
}

/** Run next / Remove for the job behind an image's key. */
export async function jobAction(key: string, action: "prioritize" | "cancel"): Promise<Reply> {
  const jobId = await jobForKey(key);
  if (!jobId) return { ok: false, message: t("job.none") };
  try {
    await call(`/jobs/${jobId}/${action}`, { method: "POST" });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

// Chrome keeps the last image's items until the next report; start each page from the plain menu.
browser.tabs.onActivated.addListener(() => {
  applyMenuState({ state: { kind: "new" }, allCount: 0 }).catch(() => undefined);
});
