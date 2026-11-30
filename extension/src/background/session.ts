// storage.session: in memory only (never written to disk) and kept while the browser runs, so it survives the
// background being stopped. Holds the last status, job counts, thumbnails and this browser's job locations.
import browser from "webextension-polyfill";
import type { StatusReply } from "../shared/messages";
import type { LocalJob } from "../shared/messages";

export interface SessionData {
  status: StatusReply | null;
  jobCount: number; // queued + running on the backend
  failedUnseen: boolean; // a job failed since the popup was last opened
  thumbs: Record<string, string>;
  mine: Record<string, LocalJob>;
  restricted: Record<number, "working" | "done" | "failed">;
}

const DEFAULTS: SessionData = { status: null, jobCount: 0, failedUnseen: false, thumbs: {}, mine: {}, restricted: {} };

export async function getSession<K extends keyof SessionData>(key: K): Promise<SessionData[K]> {
  const stored = await browser.storage.session.get(key);
  return (stored[key] as SessionData[K] | undefined) ?? DEFAULTS[key];
}

export async function setSession(changes: Partial<SessionData>): Promise<void> {
  await browser.storage.session.set(changes);
}

export { capJobEntries } from "../shared/caps"; // thumbnails and job locations stay within storage.session's quota

let lock: Promise<unknown> = Promise.resolve();

/** Read-modify-write of one session key, one at a time. */
export function updateSession<K extends keyof SessionData>(key: K, change: (value: SessionData[K]) => void): Promise<void> {
  const run = lock.then(async () => {
    const value = await getSession(key);
    change(value);
    await setSession({ [key]: value } as Partial<SessionData>);
  });
  lock = run.catch(() => undefined);
  return run;
}
