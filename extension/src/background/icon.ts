// Toolbar icon badge. The global badge shows the job count and problems; a tab
// where Translate now ran without the page (one the extension can't enter) gets its own ✓/…/! instead.
import browser from "webextension-polyfill";
import { ICON_COLORS, iconBadge } from "../shared/menu-items";
import { getSettings } from "../shared/settings";
import { getSession, updateSession } from "./session";

// The icon is greyed out while the extension is off (the OFF badge says so too).
const ICONS = {
  on: { 16: "icons/icon-16.png", 32: "icons/icon-32.png" },
  off: { 16: "icons/icon-off-16.png", 32: "icons/icon-off-32.png" },
};

export async function refreshIcon(): Promise<void> {
  const [{ enabled }, status, failedUnseen, jobCount] = await Promise.all([
    getSettings(), getSession("status"), getSession("failedUnseen"), getSession("jobCount"),
  ]);
  await browser.action.setIcon({ path: enabled ? ICONS.on : ICONS.off });
  const badge = iconBadge(enabled, status?.ok !== false, failedUnseen, jobCount);
  await browser.action.setBadgeText({ text: badge.text });
  await browser.action.setBadgeBackgroundColor({ color: badge.color });
}

const TAB_BADGE = {
  working: { text: "…", color: ICON_COLORS.normal },
  done: { text: "✓", color: "#1f8a4c" },
  failed: { text: "!", color: ICON_COLORS.failed },
};

/** A restricted tab's own badge; null goes back to the global one. */
export async function setTabBadge(tabId: number, state: keyof typeof TAB_BADGE | null): Promise<void> {
  await updateSession("restricted", (tabs) => {
    if (state) tabs[tabId] = state;
    else delete tabs[tabId];
  });
  try {
    if (!state) {
      // null text means "use the global text again" in both browsers; the polyfill's type doesn't allow it
      await browser.action.setBadgeText({ tabId, text: null as unknown as string });
      return;
    }
    await browser.action.setBadgeText({ tabId, text: TAB_BADGE[state].text });
    await browser.action.setBadgeBackgroundColor({ tabId, color: TAB_BADGE[state].color });
  } catch {
    // the tab is gone
  }
}

// A restricted tab's badge belongs to the page it was set on.
browser.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url === undefined) return;
  getSession("restricted").then((tabs) => {
    if (tabs[tabId]) setTabBadge(tabId, null);
  });
});
browser.tabs.onRemoved.addListener((tabId) => {
  getSession("restricted").then((tabs) => {
    if (tabs[tabId]) updateSession("restricted", (t) => void delete t[tabId]);
  });
});
