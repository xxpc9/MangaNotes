// The toolbar popup's live view: while a popup is open it holds a port, and the background asks the backend for the
// job list every second and the status every 10 s, pushing both with this browser's thumbnails and job locations.
import browser from "webextension-polyfill";
import type { JobsSnapshot } from "../shared/api";
import type { PopupState } from "../shared/messages";
import { BackendError, call } from "./backend";
import { refreshIcon } from "./icon";
import { getSession, setSession, updateSession } from "./session";
import { checkSoon, checkStatus, onStatus } from "./status";

const JOBS_MS = 1000;
const STATUS_MS = 10000;

const ports = new Set<browser.Runtime.Port>();
let snapshot: JobsSnapshot | null = null;
let snapshotAt = 0;
const FRESH_MS = 5000; // a job list this recent is shown at once when a popup opens; an older one could mislead
let timer: ReturnType<typeof setInterval> | undefined;
let lastStatusAt = 0;

async function push(): Promise<void> {
  if (!ports.size) return;
  const [status, thumbs, mine, restricted] = await Promise.all([
    getSession("status"), getSession("thumbs"), getSession("mine"), getSession("restricted"),
  ]);
  const state: PopupState = { status, snapshot, thumbs, mine, restricted };
  for (const port of ports) {
    try {
      port.postMessage(state);
    } catch {
      ports.delete(port);
    }
  }
}

/** Thumbnails and locations of jobs that left the backend's list aren't needed any more. */
async function prune(s: JobsSnapshot): Promise<void> {
  const listed = new Set([...s.queued, ...s.recent, ...(s.running ? [s.running] : [])].map((j) => j.id));
  const drop = <T>(map: Record<string, T>) => {
    for (const id of Object.keys(map)) if (!listed.has(id)) delete map[id];
  };
  await updateSession("thumbs", drop);
  await updateSession("mine", drop);
}

async function tick(): Promise<void> {
  // the status (every STATUS_MS) runs alongside: it pushes to the popup itself when it arrives (onStatus below), so
  // the job list never waits for it (the status asks the LLM server too, which can take a while)
  if (Date.now() - lastStatusAt > STATUS_MS) {
    lastStatusAt = Date.now();
    checkStatus().catch(() => undefined);
  }
  try {
    snapshot = await call<JobsSnapshot>("/jobs");
    snapshotAt = Date.now();
    await prune(snapshot);
  } catch (e) {
    snapshot = null;
    if (e instanceof BackendError) checkSoon(0);
  }
  await push();
}

/** Called right after a popup action, so the list doesn't wait a second to change. */
export function refreshPopup(): void {
  if (ports.size) tick().catch(() => undefined);
}

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== "popup") return;
  ports.add(port);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (!ports.size && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  });
  // opening the popup is "seeing" any failure
  setSession({ failedUnseen: false }).then(refreshIcon);
  lastStatusAt = 0;
  // a popup opened again soon: what's known already (the last status and job list), at once
  if (Date.now() - snapshotAt <= FRESH_MS) push().catch(() => undefined);
  else snapshot = null;
  tick().catch(() => undefined);
  timer ??= setInterval(() => tick().catch(() => undefined), JOBS_MS);
});

onStatus(() => {
  push().catch(() => undefined);
});
