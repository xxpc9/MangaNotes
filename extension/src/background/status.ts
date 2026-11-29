// Backend status. Checked every 30 s on an alarm, at once
// when the popup opens, and soon after a submit or catch-up fails; while jobs run, a failing poll reports a stopped
// backend within a second or two. The last status lives in storage.session for the popup and the icon.
import browser from "webextension-polyfill";
import type { StatusReply } from "../shared/messages";
import { getSettings } from "../shared/settings";
import * as backend from "./backend";
import { refreshIcon } from "./icon";
import { getSession, setSession } from "./session";

const ALARM = "mn-status";
const listeners = new Set<(status: StatusReply, previous: StatusReply | null) => void>();

/** Called after every check with the new and the previous status. */
export function onStatus(listener: (status: StatusReply, previous: StatusReply | null) => void): void {
  listeners.add(listener);
}

export function lastStatus(): Promise<StatusReply | null> {
  return getSession("status");
}

/** Only an unreachable backend counts; a wrong token or a backend error is a different problem. */
export function isOffline(status: StatusReply | null): boolean {
  return !!status && !status.ok && status.problem === "offline";
}

let running: Promise<StatusReply> | null = null;

export function checkStatus(): Promise<StatusReply> {
  running ??= (async () => {
    try {
      const previous = await lastStatus();
      const status = await backend.status();
      await setSession({ status, ...(status.ok ? { jobCount: status.status.queue.queued + (status.status.queue.running ? 1 : 0) } : {}) });
      await refreshIcon();
      for (const listener of listeners) {
        try {
          listener(status, previous);
        } catch (e) {
          console.warn("Manga Notes: status listener failed", e);
        }
      }
      return status;
    } finally {
      running = null;
    }
  })();
  return running;
}

let soonTimer: ReturnType<typeof setTimeout> | undefined;

/** A request just failed: check soon, once, however many failed together. */
export function checkSoon(delayMs = 300): void {
  if (soonTimer !== undefined) return;
  soonTimer = setTimeout(() => {
    soonTimer = undefined;
    checkStatus().catch(() => undefined);
  }, delayMs);
}

export async function startStatusChecks(): Promise<void> {
  if (!(await getSettings()).enabled) {
    await browser.alarms.clear(ALARM);
    await refreshIcon();
    return;
  }
  browser.alarms.create(ALARM, { periodInMinutes: 0.5 });
  await checkStatus().catch(() => undefined);
}

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) checkStatus().catch(() => undefined);
});
