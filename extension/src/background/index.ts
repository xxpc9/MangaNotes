// Background script: Firefox event page / Chrome service worker. Keeps nothing important in memory; every handler
// must work after a cold start. Listeners are registered at the top level so a wake-up event finds them.
import browser from "webextension-polyfill";
import { t } from "../i18n/index.ts";
import type { BackendModelSettings, Job, LlmServerInfo, ModelChoices, ModelInfo, PresetInfo, Result, SiteStorage, StorageInfo } from "../shared/api";
import type { Message, MessageMap, MessageType, Reply } from "../shared/messages";
import { sendToTab } from "../shared/messages";
import { jobLanguages } from "../shared/languages";
import { choicesFor, hostOf, jobOverrides } from "../shared/overrides";
import { getSettings, onSettingsChanged } from "../shared/settings";
import * as backend from "./backend";
import { canvasPicture, captureWait } from "./canvas";
import { captureProbe } from "./canvas-probe"; // diagnostics: the Canvas test
import { refreshIcon } from "./icon";
import { fetchImage } from "./image"; // diagnostics: the Canvas test's fetch check
import { ensureSocket, follow, resumeHeld, translate } from "./jobs";
import { refreshPopup } from "./live";
import { applyMenuState, createMenus, jobAction, listenToMenus } from "./menus";
import { getSession, setSession } from "./session";
import { screenSnip, startSnip, startSnipInActiveTab } from "./snip";
import { checkSoon, checkStatus, lastStatus, startStatusChecks } from "./status";
import { refreshTexts } from "./texts";

// The extension's language (settings → Display): every message and menu title from here is in it. Read before any
// message is answered, so a cold start doesn't answer in English.
let localeReady = getSettings().then((s) => refreshTexts(s.uiLanguage)).catch(() => undefined);

type Sender = browser.Runtime.MessageSender;
type Handlers = { [K in MessageType]: (payload: MessageMap[K]["payload"], sender: Sender) => Promise<MessageMap[K]["reply"]> };

async function act(path: string, init: RequestInit = { method: "POST" }): Promise<Reply> {
  try {
    await backend.call(path, init);
    return { ok: true };
  } catch (e) {
    if (e instanceof backend.BackendError) checkSoon();
    return { ok: false, message: (e as Error).message };
  }
}

const handlers: Handlers = {
  "backend/status": async ({ fresh }) => (!fresh && (await lastStatus())) || checkStatus(),
  "backend/test": ({ url, token }) => backend.status({ url, token }),
  "image/translate": async (p, sender) => {
    if (sender.tab?.id == null) return { ok: false, message: t("tab.none") };
    return translate({ ...p, tabId: sender.tab.id, frameId: sender.frameId ?? 0 });
  },
  "results/lookup": async ({ urls }) => {
    try {
      return await backend.call<{ results: Record<string, Result | null> }>("/lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ urls }),
      });
    } catch {
      return { results: {} }; // offline or no token: nothing to show; the page asks again on its next batch
    }
  },
  "image/forget": ({ imageId }) => act(`/results/${imageId}`, { method: "DELETE" }),
  "note/edit": async ({ blockId, ...change }) => {
    try {
      const result = await backend.call<Result>(`/blocks/${blockId}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change),
      });
      return { ok: true, result };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "note/retranslate": async ({ key, blockId, pageTitle, target }, sender) => {
    if (sender.tab?.id == null) return { ok: false, message: t("tab.none") };
    const settings = await getSettings();
    const choices = choicesFor(settings, hostOf(sender.tab.url ?? ""));
    // the backend keeps the note's own result language; this sends that language's notes along
    const languages = jobLanguages({ source: settings.nextSource, target: target ?? settings.nextTarget }, settings.languages);
    try {
      const { job } = await backend.call<{ job: Job }>(`/blocks/${blockId}/retranslate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          preset: choices.nextPreset || null, overrides: jobOverrides(choices), languages, page_title: pageTitle.slice(0, 500),
        }),
      });
      await follow(job, { key, tabId: sender.tab.id, frameId: sender.frameId ?? 0, pageTitle });
      return { ok: true };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "note/restore": async ({ imageId }) => {
    try {
      const { result } = await backend.call<{ result: Result }>(`/results/${imageId}/restore`, { method: "POST" });
      return { ok: true, result };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "job/action": async ({ key, action }) => {
    const reply = await jobAction(key, action);
    refreshPopup();
    return reply;
  },
  "menu/state": async (info) => applyMenuState(info),
  "popup/job": async ({ jobId, action }) => {
    if (action !== "reveal") {
      const reply = await act(`/jobs/${jobId}/${action}`);
      refreshPopup();
      return reply;
    }
    const where = (await getSession("mine"))[jobId];
    if (!where) return { ok: false, message: t("tab.otherBrowser") };
    try {
      const tab = await browser.tabs.update(where.tabId, { active: true });
      if (tab?.windowId !== undefined) await browser.windows.update(tab.windowId, { focused: true });
      if (!where.key) return { ok: true };
      const found = await sendToTab(where.tabId, where.frameId, "image/reveal", { key: where.key });
      return found?.found ? { ok: true } : { ok: false, message: t("tab.imageGone") };
    } catch {
      return { ok: false, message: t("tab.closed") };
    }
  },
  "queue/pause": async ({ paused }) => {
    const reply = await act(paused ? "/queue/pause" : "/queue/resume");
    await checkStatus().catch(() => undefined);
    refreshPopup();
    return reply;
  },
  "choices/get": async () => {
    try {
      const [{ presets, models: slots, profiles, addons, prompt_versions, languages }, { models, error }] = await Promise.all([
        backend.call<{
          presets: PresetInfo[]; models: ModelChoices; profiles: string[]; addons?: string[]; prompt_versions?: string[];
          languages?: { target_language: string };
        }>("/presets"),
        backend.call<{ models: string[]; error: string | null }>("/models/llm"),
      ]);
      return {
        presets, slots, profiles, addons: addons ?? [], promptVersions: prompt_versions ?? [], models, error,
        defaultTarget: languages?.target_language ?? "",
      };
    } catch (e) {
      const none = {
        presets: [], slots: { detectors: [], ocr: [] }, profiles: [], addons: [], promptVersions: [], models: [], defaultTarget: "",
      };
      return { ...none, error: (e as Error).message };
    }
  },
  "presets/save": async ({ key, ...body }) => {
    try {
      const preset = await backend.call<PresetInfo>(key ? `/presets/${encodeURIComponent(key)}` : "/presets", {
        method: key ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      return { ok: true, preset };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "presets/delete": ({ key }) => act(`/presets/${encodeURIComponent(key)}`, { method: "DELETE" }),
  "storage/get": async () => {
    try {
      return { ok: true, storage: await backend.call<StorageInfo>("/storage") };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "storage/clear": async ({ confirm }) => {
    const reply = await act("/storage/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm }),
    });
    if (!reply.ok) return reply;
    await setSession({ thumbs: {}, mine: {} });
    // open pages drop their notes and the results they had looked up
    for (const tab of await browser.tabs.query({})) {
      if (tab.id != null) sendToTab(tab.id, undefined, "notes/cleared", {}).catch(() => undefined);
    }
    return reply;
  },
  "storage/sites": async () => {
    try {
      return { ok: true, ...(await backend.call<{ sites: SiteStorage[] }>("/storage/sites")) };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "storage/clear-site": async ({ site, confirm }) => {
    const reply = await act("/storage/clear-site", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ site, confirm }),
    });
    if (!reply.ok) return reply;
    // open pages on that site drop their notes; pages elsewhere keep theirs
    for (const tab of await browser.tabs.query({})) {
      if (tab.id != null && hostOf(tab.url ?? "") === site) sendToTab(tab.id, undefined, "notes/cleared", {}).catch(() => undefined);
    }
    return reply;
  },
  "models/get": async () => {
    try {
      return { ok: true, ...(await backend.call<{ models: ModelInfo[]; offline: boolean; auto_download: boolean }>("/models")) };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "models/download": ({ name }) => act(`/models/${encodeURIComponent(name)}/download`),
  "models/needed": async ({ host }) => {
    const choices = choicesFor(await getSettings(), host ?? "");
    try {
      return await backend.call<{ missing: ModelInfo[]; offline: boolean; auto_download: boolean }>("/models/needed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset: choices.nextPreset || null, overrides: jobOverrides(choices) }),
      });
    } catch {
      return { missing: [], offline: false, auto_download: false }; // the status line already tells why the backend can't answer
    }
  },
  "backend/settings": async (changes) => {
    try {
      const init: RequestInit = Object.keys(changes).length
        ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(changes) }
        : {};
      const reply = await backend.call<BackendModelSettings & { llm?: LlmServerInfo }>("/settings", init);
      if ("llm_base_url" in changes || "llm_api_key" in changes || "llm_reset" in changes) checkSoon(0); // status line
      return { ok: true, ...reply };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "llm/models": async () => {
    try {
      return { ok: true, ...(await backend.call<{ models: string[]; error: string | null }>("/models/llm")) };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "snip/start": () => startSnipInActiveTab(),
  "snip/image": async (p, sender) => {
    if (sender.tab?.id == null) return { ok: false, message: t("tab.none") };
    return translate({ ...p, tabId: sender.tab.id, frameId: sender.frameId ?? 0, kind: "snip" });
  },
  "snip/screen": async (p, sender) => {
    if (sender.tab?.id == null) return { ok: false, message: t("tab.none") };
    return screenSnip(p, sender.tab.id, sender.frameId ?? 0);
  },
  "results/lookup-canvas": async (body) => {
    try {
      return await backend.call<{ results: Record<string, Result | null> }>("/lookup/canvas", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      return { results: {} }; // offline or no token: nothing to show
    }
  },
  "canvas/capture-wait": async () => ({ waitMs: captureWait() }),
  "canvas/picture": async (p, sender) =>
    sender.tab?.id == null ? { ok: false, message: t("tab.none") } : canvasPicture(p, sender.tab.id),
  "canvas/find": async () => {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id == null) return { count: 0 };
    // every frame is asked; only frames with canvas pages answer (none: the message fails, so 0)
    const reply = await sendToTab(tab.id, undefined, "canvas/find", {}).catch(() => null);
    return { count: reply?.count ?? 0 };
  },
  "canvas/translate": async () => {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id == null) return { ok: false, message: t("tab.none") };
    try {
      await sendToTab(tab.id, undefined, "canvas/translate", {});
      return { ok: true };
    } catch (e) {
      return { ok: false, message: t("tab.notRunning", { error: (e as Error).message }) };
    }
  },
  // diagnostics (settings → Advanced): the Canvas test
  "canvas/fetch-test": async ({ url, pageUrl }) => {
    try {
      const blob = await fetchImage(url, pageUrl);
      return { ok: true, bytes: blob.size, type: blob.type || "no type" };
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  },
  "canvas/capture": async (p, sender) => (sender.tab?.id == null ? { lines: ["2. Captures: no tab"] } : captureProbe(p, sender.tab.id)),
  "canvas/probe-page": async () => {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id == null) return { ok: false, message: t("tab.none") };
    try {
      // every frame; those with a canvas report. A page that never answers shouldn't leave the popup waiting.
      const answered = await Promise.race([
        sendToTab(tab.id, undefined, "canvas/probe", { auto: true }).then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 5000)),
      ]);
      return answered ? { ok: true } : { ok: false, message: t("tab.noAnswer") };
    } catch (e) {
      return { ok: false, message: t("tab.notRunning", { error: (e as Error).message }) };
    }
  },
};

browser.runtime.onMessage.addListener((message: unknown, sender: Sender) => {
  const m = message as Message;
  const handler = handlers[m?.type] as ((payload: unknown, sender: Sender) => Promise<unknown>) | undefined;
  return handler ? localeReady.then(() => handler(m.payload, sender)) : undefined;
});

// After the message listener, so a menu failure can't leave the popup and options page without answers.
try {
  listenToMenus();
} catch (e) {
  console.error("Manga Notes: right-click menu unavailable", e);
}
// Keyboard shortcuts (settings → Keyboard shortcuts): none has a key until the user gives it one. The browser handles
// them, so they work in fullscreen and on pages that block keys and right-clicks, and never clash with a site's keys.
browser.commands.onCommand.addListener((name, tab) => {
  (async () => {
    if (!(await getSettings()).enabled) return;
    const tabId = tab?.id ?? (await browser.tabs.query({ active: true, currentWindow: true }))[0]?.id;
    if (tabId == null) return;
    if (name === "snip") await startSnip(tabId);
    else if (name === "translate-here" || name === "translate-canvases" || name === "toggle-notes") {
      await sendToTab(tabId, undefined, "shortcut", { name }).catch(() => undefined);
    }
  })().catch((e) => console.warn("Manga Notes: shortcut failed", e));
});

const setUpMenus = () => localeReady.then(createMenus).catch((e) => console.error("Manga Notes: menu setup failed", e));
browser.runtime.onInstalled.addListener(setUpMenus);
browser.runtime.onStartup.addListener(setUpMenus);

onSettingsChanged((changes) => {
  if ("uiLanguage" in changes) {
    localeReady = refreshTexts(changes.uiLanguage).catch(() => undefined);
    setUpMenus(); // the menu's titles in the new language
  }
  if ("enabled" in changes) startStatusChecks().catch(() => undefined);
  if ("enabled" in changes || "diagnostics" in changes) applyMenuState({ state: { kind: "new" }, allCount: 0 }).catch(() => undefined);
  if ("token" in changes || "backendUrl" in changes) checkSoon(0);
  refreshIcon().catch(() => undefined);
});

// Jobs submitted before the background was stopped: reconnect and catch up; held images keep waiting.
ensureSocket();
resumeHeld();
startStatusChecks().catch(() => undefined);
