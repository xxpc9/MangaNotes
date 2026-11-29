// Which right-click items show for an image, and what the toolbar
// icon's badge says. Pure functions, so they can be tested without a browser.
import type { MenuState } from "./messages";

export const ITEMS = [
  "offline", "translate", "options", "toggle", "restore", "rerun", "forget", "prioritize", "cancel", "translate-all", "snip", "turn-on",
] as const;
export type ItemId = (typeof ITEMS)[number];

/** The items' default titles (the right-click menu and the hover button's "⋯" menu). */
export const ITEM_TITLES: Record<ItemId, string> = {
  offline: "Backend offline · requests wait",
  translate: "Translate now",
  options: "Translate with options…",
  "translate-all": "Translate all images on this page",
  toggle: "Hide notes",
  restore: "Restore deleted notes",
  rerun: "Re-run",
  forget: "Forget",
  prioritize: "Run next",
  cancel: "Remove from queue",
  snip: "Snip and translate",
  "turn-on": "Turn Manga Notes on",
};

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
  items.options.title = kind === "notes" ? "Re-run with options…" : "Translate with options…";
  items["translate-all"].visible = allCount > 0;
  items["translate-all"].title = `Translate all images on this page (${allCount})`;
  items.snip.visible = true;
  if (offline) items.offline.visible = true;
  if (state?.kind === "notes") {
    items.toggle.title = state.hidden ? "Show notes" : "Hide notes";
    items.restore.visible = state.deleted > 0;
    items.restore.title = `Restore deleted notes (${state.deleted})`;
  }
  items.cancel.title = kind === "running" ? "Cancel" : "Remove from queue";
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
