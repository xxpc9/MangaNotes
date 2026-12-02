// Which right-click items show for an image, and what the toolbar
// icon's badge says. Pure functions, so they can be tested without a browser.
import { t, type PageKey } from "../i18n/index.ts";
import type { MenuState } from "./messages";

export const ITEMS = [
  "offline", "translate", "options", "toggle", "restore", "rerun", "forget", "prioritize", "cancel", "translate-all", "snip", "turn-on",
] as const;
export type ItemId = (typeof ITEMS)[number];

const TITLE_KEYS: Record<ItemId, PageKey> = {
  offline: "menu.offline",
  translate: "menu.translate",
  options: "menu.options",
  "translate-all": "menu.translateAll",
  toggle: "menu.hide",
  restore: "menu.restore",
  rerun: "menu.rerun",
  forget: "menu.forget",
  prioritize: "menu.prioritize",
  cancel: "menu.remove",
  snip: "menu.snip",
  "turn-on": "menu.turnOn",
};

/** An item's default title (the right-click menu and the hover button's "⋯" menu), in the current language. */
export function itemTitle(item: ItemId): string {
  return t(TITLE_KEYS[item]);
}

/** Items for images only; the others show wherever the page is right-clicked. */
export const IMAGE_ONLY: readonly ItemId[] = ["translate", "options", "toggle", "restore", "rerun", "forget", "prioritize", "cancel"];

export interface ItemView {
  visible: boolean;
  title?: string;
}

/**
 * state null: not on an image, or no content script answered (a page the extension can't enter: there, only
 * Translate now can work). allCount: images "Translate all images on this page" would queue (0 hides it).
 */
export function menuItems(state: MenuState | null, enabled: boolean, offline: boolean, allCount = 0): Record<ItemId, ItemView> {
  const show = (...ids: ItemId[]) => Object.fromEntries(ITEMS.map((id) => [id, { visible: ids.includes(id) }])) as Record<ItemId, ItemView>;
  if (!enabled) return show("turn-on");
  const kind = state?.kind ?? "new";
  const items =
    kind === "notes" ? show("toggle", "options", "rerun", "forget")
    : kind === "queued" ? show("prioritize", "cancel")
    : kind === "running" ? show("cancel")
    : kind === "pending" ? show()
    : state ? show("translate", "options")
    : show("translate"); // no page to open the job panel on
  items.options.title = t(kind === "notes" ? "menu.optionsRerun" : "menu.options");
  items["translate-all"].visible = allCount > 0;
  items["translate-all"].title = t("menu.translateAllCount", { n: allCount });
  items.snip.visible = true;
  if (offline) items.offline.visible = true;
  if (state?.kind === "notes") {
    items.toggle.title = t(state.hidden ? "menu.show" : "menu.hide");
    items.restore.visible = state.deleted > 0;
    items.restore.title = t("menu.restoreCount", { n: state.deleted });
  }
  items.cancel.title = t(kind === "running" ? "menu.cancel" : "menu.remove");
  return items;
}

/**
 * The right-click menu on a canvas page. The browser's image slot never matches a canvas, so each image-only item has
 * a canvas twin that shows wherever the page is right-clicked. On a canvas the twins take the image items' places
 * (same visibility and titles); anywhere else they stay hidden and the image items are exactly as menuItems() says.
 */
export function canvasTwins(items: Record<ItemId, ItemView>, onCanvas: boolean): {
  image: Record<ItemId, ItemView>;
  twins: Record<string, ItemView>;
} {
  if (!onCanvas) return { image: items, twins: Object.fromEntries(IMAGE_ONLY.map((id) => [id, { visible: false }])) };
  const image = { ...items };
  const twins: Record<string, ItemView> = {};
  for (const id of IMAGE_ONLY) {
    twins[id] = { ...items[id] };
    image[id] = { ...items[id], visible: false };
  }
  return { image, twins };
}

export interface IconBadge {
  text: string;
  color: string;
}

export const ICON_COLORS = { normal: "#3b6fd8", failed: "#c0392b", gray: "#8a8a90" };

/** Off → OFF; backend unreachable → gray !; a failed job not yet seen → red !; else the job count. */
export function iconBadge(enabled: boolean, reachable: boolean, failedUnseen: boolean, jobs: number): IconBadge {
  if (!enabled) return { text: "OFF", color: ICON_COLORS.gray };
  if (!reachable) return { text: "!", color: ICON_COLORS.gray };
  if (failedUnseen) return { text: "!", color: ICON_COLORS.failed };
  return { text: jobs > 0 ? String(jobs) : "", color: ICON_COLORS.normal };
}
