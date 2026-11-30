// Submitting images and following their jobs. The jobs this browser submitted live in storage.local (the background
// may be stopped at any time); the backend holds the real job state. While any are tracked, a WebSocket to
// WS /events relays progress to the image's tab; after a reconnect (or a backend restart) catchUp() asks the backend
// where each job stands and resubmits interrupted ones from their URLs. While the backend is offline, Translate now
// on a web image is held by address and sent when it returns.
import browser from "webextension-polyfill";
import type { BackendEvent, Job, JobsSnapshot, Result, SubmitReply } from "../shared/api";
import { sendToTab, type BadgeState, type Reply } from "../shared/messages";
import { isCanvasId } from "../shared/canvas-math";
import { jobLanguages, type LanguagePick } from "../shared/languages";
import { choicesFor, hostOf, jobOverrides, type Choices } from "../shared/overrides";
import { getSettings, normalizeUrl } from "../shared/settings";
import { BackendError, call } from "./backend";
import { refreshIcon, setTabBadge } from "./icon";
import { FetchError, fetchImage, fromBase64, thumbnail } from "./image";
import { capJobEntries, getSession, setSession, updateSession } from "./session";
import { checkSoon, checkStatus, isOffline, lastStatus, onStatus } from "./status";

const STORE = "trackedJobs";
const HELD = "heldJobs";
const ALARM = "mn-jobs";
const MAX_RESUBMITS = 2;
const HOLD_MS = 10 * 60 * 1000; // a held right-click fails if the backend stays offline this long
const HELD_CHECK_MS = 3000;

export type JobKind = "page" | "snip" | "snip_screen" | "retranslate";
type Crop = [number, number, number, number];

interface Tracked {
  jobId: string;
  key: string; // "" when the page can't run the content script: the tab's icon shows the progress instead
  tabId: number;
  frameId: number;
  imageUrl: string | null; // null for blob: and data: images and screenshots, which can't be fetched again
  pageUrl: string;
  pageTitle: string;
  resubmits: number;
  kind?: JobKind;
  crop?: Crop;
}

export interface Source {
  key: string;
  tabId: number;
  frameId: number;
  srcUrl: string; // "" for a screenshot snip
  pageUrl: string;
  pageTitle: string;
  force?: boolean; // Re-run: translate again even though a result is saved
  kind?: JobKind; // default page
  crop?: Crop; // snip: the region, fractions of the image
  anchor?: Record<string, unknown>; // snip_screen: where on the page
  choices?: Choices; // the job panel's; otherwise the site's remembered ones, else the popup's Next jobs
  languages?: LanguagePick; // the job panel's; otherwise the popup's Next jobs (never remembered per site)
  priority?: boolean; // the job panel's Run next
  bytes?: { base64: string; type: string };
  blob?: Blob; // snip_screen: the cropped screenshot, in memory only
}

// ------------------------------------------------------------ tracked jobs (storage.local)

type Store = Record<string, Tracked>;
let lock: Promise<unknown> = Promise.resolve();

async function load(): Promise<Store> {
  return ((await browser.storage.local.get(STORE))[STORE] as Store | undefined) ?? {};
}

/** Read-modify-write of the store, one at a time. */
function update<T>(change: (jobs: Store) => T): Promise<T> {
  const run = lock.then(async () => {
    const jobs = await load();
    const result = change(jobs);
    await browser.storage.local.set({ [STORE]: jobs });
    return result;
  });
  lock = run.catch(() => undefined);
  return run;
}

async function track(t: Tracked): Promise<void> {
  await update((jobs) => {
    jobs[t.jobId] = t;
  });
  browser.alarms.create(ALARM, { periodInMinutes: 0.5 });
  await ensureSocket();
}

async function untrack(jobId: string): Promise<void> {
  const left = await update((jobs) => {
    delete jobs[jobId];
    return Object.keys(jobs).length;
  });
  if (!left) {
    browser.alarms.clear(ALARM);
    socket?.close();
  }
}

/** The tracked job showing on an image (Run next / Remove from the right-click menu). */
export async function jobForKey(key: string): Promise<string | null> {
  if (!key) return null;
  return Object.values(await load()).find((t) => t.key === key)?.jobId ?? null;
}

function badge(t: { tabId: number; frameId: number; key: string }, state: BadgeState): void {
  if (!t.key) {
    // a page the extension can't enter: the tab's icon tells instead
    const tab = state.kind === "done" ? "done" : state.kind === "failed" ? "failed" : state.kind === "none" ? null : "working";
    setTabBadge(t.tabId, tab);
    return;
  }
  sendToTab(t.tabId, t.frameId, "job/badge", { key: t.key, badge: state }).catch(() => undefined); // tab gone
}

async function failed(t: { tabId: number; frameId: number; key: string }, message: string): Promise<void> {
  badge(t, { kind: "failed", message });
  await setSession({ failedUnseen: true });
  await refreshIcon();
}

// ------------------------------------------------------------ submitting

function fileName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() || "image") || "image";
  } catch {
    return "image";
  }
}

async function submit(src: Source): Promise<{ reply: SubmitReply; thumb: string | null }> {
  const fetchable = /^https?:/i.test(src.srcUrl);
  const canvasPage = !fetchable && isCanvasId(src.srcUrl); // canvas:<site>/<fingerprint>: its bytes come along
  const image = src.blob ?? (src.bytes ? fromBase64(src.bytes.base64, src.bytes.type) : await fetchImage(src.srcUrl, src.pageUrl));
  const settings = await getSettings();
  const choices = src.choices ?? choicesFor(settings, hostOf(src.pageUrl));
  const languages = jobLanguages(src.languages ?? { source: settings.nextSource, target: settings.nextTarget }, settings.languages);
  const nextPreset = choices.nextPreset;
  const overrides = jobOverrides(choices);
  const form = new FormData();
  form.append("image", image, src.kind === "snip_screen" ? "screen-snip.png" : fetchable ? fileName(src.srcUrl) : canvasPage ? "canvas.png" : "image");
  form.append("meta", JSON.stringify({
    kind: src.kind ?? "page",
    ...(src.kind === "snip" ? { crop: src.crop } : {}),
    ...(src.kind === "snip_screen" ? { anchor: src.anchor ?? {} } : {}),
    image_url: fetchable || canvasPage ? src.srcUrl : null,
    page_url: src.pageUrl || null,
    page_title: src.pageTitle,
    force: !!src.force,
    priority: !!src.priority,
    ...(nextPreset ? { preset: nextPreset } : {}),
    ...(Object.keys(overrides).length ? { overrides } : {}),
    languages,
  }));
  const reply = await call<SubmitReply>("/jobs", { method: "POST", body: form, signal: AbortSignal.timeout(60000) });
  return { reply, thumb: reply.cached ? null : await thumbnail(image) };
}

function errorText(e: unknown): string {
  return e instanceof FetchError || e instanceof BackendError ? e.message : `Unexpected error: ${String(e)}`;
}

/**
 * Only a web page's address is kept. A data: page's address is the image itself, which must not reach the backend's
 * database or storage.local (images are temporary).
 */
function webPage(url: string): string {
  return /^https?:/i.test(url) ? url : "";
}

/** Queues one image; the badge follows by key. */
export async function translate(src: Source, resubmits = 0): Promise<Reply> {
  src = { ...src, pageUrl: webPage(src.pageUrl), pageTitle: src.pageTitle.slice(0, 500) };
  if (isOffline(await lastStatus())) return hold(src);
  try {
    badge(src, { kind: "fetching" });
    const { reply, thumb } = await submit(src);
    if (reply.cached) {
      showResult(src, reply.result);
      return { ok: true };
    }
    const jobId = reply.job.id;
    await track({
      jobId, key: src.key, tabId: src.tabId, frameId: src.frameId,
      imageUrl: /^https?:/i.test(src.srcUrl) ? src.srcUrl : null, pageUrl: src.pageUrl, pageTitle: src.pageTitle, resubmits,
      kind: src.kind, crop: src.crop,
    });
    await updateSession("mine", (mine) => {
      mine[jobId] = { tabId: src.tabId, frameId: src.frameId, key: src.key, title: src.pageTitle };
      capJobEntries(mine);
    });
    if (thumb) await updateSession("thumbs", (thumbs) => {
      thumbs[jobId] = thumb;
      capJobEntries(thumbs);
    });
    badge(src, { kind: "queued", position: position(jobId) });
    return { ok: true };
  } catch (e) {
    if (e instanceof BackendError && e.problem === "offline") {
      checkSoon();
      return hold(src);
    }
    const message = errorText(e);
    await failed(src, message);
    return { ok: false, message };
  }
}

/** Follow a job the backend queued for another reason (a note's Save & retranslate): badge and result by key. */
export async function follow(job: Job, t: { key: string; tabId: number; frameId: number; pageTitle: string }): Promise<void> {
  await track({ jobId: job.id, key: t.key, tabId: t.tabId, frameId: t.frameId, imageUrl: null, pageUrl: "", pageTitle: t.pageTitle, resubmits: 0, kind: job.kind as JobKind });
  await updateSession("mine", (mine) => {
    mine[job.id] = { tabId: t.tabId, frameId: t.frameId, key: t.key, title: t.pageTitle };
    capJobEntries(mine);
  });
  badge(t, { kind: "queued", position: position(job.id) });
}

function showResult(t: { tabId: number; frameId: number; key: string }, result: Result): void {
  if (!t.key) {
    badge(t, { kind: "done", notes: result.blocks.length });
    return;
  }
  sendToTab(t.tabId, t.frameId, "job/result", { key: t.key, result }).catch(() => undefined);
}

// ------------------------------------------------------------ held while the backend is offline (storage.local)

interface Held {
  src: Omit<Source, "bytes" | "blob">; // addresses only, never image bytes
  at: number;
}

async function loadHeld(): Promise<Held[]> {
  return ((await browser.storage.local.get(HELD))[HELD] as Held[] | undefined) ?? [];
}

async function hold(src: Source): Promise<Reply> {
  if (src.bytes || src.blob || !/^https?:/i.test(src.srcUrl)) {
    // data: and blob: images and screenshots would have to be kept as bytes, which must not be written to disk
    const message = "The backend is offline. Start it (start_backend.bat, or start_backend.sh on Linux), then Retry.";
    await failed(src, message);
    return { ok: false, message };
  }
  const { bytes: _b, blob: _s, ...address } = src;
  const held = (await loadHeld()).filter((h) => !(h.src.key === src.key && h.src.srcUrl === src.srcUrl));
  held.push({ src: address, at: Date.now() });
  await browser.storage.local.set({ [HELD]: held });
  badge(src, { kind: "waiting" });
  watchHeld();
  return { ok: true };
}

let heldTimer: ReturnType<typeof setTimeout> | undefined;

/** While images are held, check the backend every few seconds (the status alarm covers a stopped background). */
function watchHeld(): void {
  if (heldTimer !== undefined) return;
  heldTimer = setTimeout(async () => {
    heldTimer = undefined;
    if (!(await loadHeld()).length) return;
    const status = await checkStatus().catch(() => null);
    if (isOffline(status)) {
      await expireHeld();
      if ((await loadHeld()).length) watchHeld();
    }
  }, HELD_CHECK_MS);
}

async function expireHeld(): Promise<void> {
  const held = await loadHeld();
  const now = Date.now();
  const expired = held.filter((h) => now - h.at > HOLD_MS);
  if (!expired.length) return;
  await browser.storage.local.set({ [HELD]: held.filter((h) => now - h.at <= HOLD_MS) });
  for (const h of expired) await failed(h.src, "The backend stayed offline for 10 minutes. Start it, then Retry.");
}

async function flushHeld(): Promise<void> {
  await expireHeld();
  const held = await loadHeld();
  if (!held.length) return;
  await browser.storage.local.set({ [HELD]: [] });
  for (const h of held) await translate(h.src);
}

onStatus((status) => {
  if (status.ok) flushHeld().catch((e) => console.warn("Manga Notes: sending held images failed", e));
});

// ------------------------------------------------------------ following jobs

let socket: WebSocket | null = null;
let order: string[] = []; // queued job ids, next first

function position(jobId: string): number | null {
  const i = order.indexOf(jobId);
  return i < 0 ? null : i + 1;
}

async function setJobCount(count: number): Promise<void> {
  if ((await getSession("jobCount")) === count) return; // every job check reports it; only a change redraws the icon
  await setSession({ jobCount: count });
  await refreshIcon();
}

async function apply(t: Tracked, job: Job): Promise<void> {
  switch (job.state) {
    case "queued":
      badge(t, { kind: "queued", position: position(job.id) });
      break;
    case "running":
      badge(t, { kind: "running", stage: job.stage, detail: job.detail });
      break;
    case "done": {
      if (job.kind === "snip_screen") {
        // text only: the page shows it in the snip's result card
        sendToTab(t.tabId, t.frameId, "snip/result", { key: t.key, blocks: job.snip?.blocks ?? [] }).catch(() => undefined);
        await untrack(job.id);
        break;
      }
      const result = job.result ?? (job.image_id != null ? await call<Result>(`/results/${job.image_id}`) : null);
      if (result) showResult(t, result);
      else await failed(t, "The job finished but its result is missing.");
      await untrack(job.id);
      break;
    }
    case "failed":
      await failed(t, job.error ?? "The job failed.");
      await untrack(job.id);
      checkSoon(); // often the LLM server stopped: the popup should say so
      break;
    case "cancelled":
      badge(t, { kind: "none" });
      await untrack(job.id);
      break;
    case "interrupted":
      await untrack(job.id);
      if (t.imageUrl && t.resubmits < MAX_RESUBMITS) {
        await translate({ ...t, srcUrl: t.imageUrl }, t.resubmits + 1);
      } else {
        await failed(t, "Interrupted by a backend restart.");
      }
      break;
  }
}

async function onEvent(event: BackendEvent): Promise<void> {
  if (event.type === "hello") return catchUp();
  if (event.type === "order") {
    order = event.queued;
    await setJobCount(order.length + (event.running ? 1 : 0));
    const jobs = await load();
    for (const id of order) if (jobs[id]) badge(jobs[id], { kind: "queued", position: position(id) });
    return;
  }
  if (event.type === "job") {
    const t = (await load())[event.job.id];
    if (t) await apply(t, event.job);
  }
}

/** Where every tracked job stands now: after (re)connecting, missed events and backend restarts are covered. */
export async function catchUp(): Promise<void> {
  const jobs = await load();
  if (!Object.keys(jobs).length) return;
  let snapshot: JobsSnapshot;
  try {
    snapshot = await call<JobsSnapshot>("/jobs");
  } catch (e) {
    if (e instanceof BackendError) checkSoon();
    throw e;
  }
  order = snapshot.queued.map((j) => j.id);
  await setJobCount(order.length + (snapshot.running ? 1 : 0));
  const known = new Map<string, Job>();
  for (const j of [...snapshot.recent, ...snapshot.queued, ...(snapshot.running ? [snapshot.running] : [])]) known.set(j.id, j);
  for (const t of Object.values(jobs)) {
    try {
      await apply(t, known.get(t.jobId) ?? (await call<Job>(`/jobs/${t.jobId}`)));
    } catch (e) {
      if (e instanceof BackendError && e.problem === "error") {
        await failed(t, "The backend no longer knows this job.");
        await untrack(t.jobId);
      }
    }
  }
}

// Firefox upgrades an extension's ws:// to wss://, which the plain-HTTP backend can't accept, so Firefox follows
// jobs over HTTP only: often (a check is about 2 ms on this computer), so notes appear right as the job finishes.
// Polling runs only while jobs are tracked. In Chrome this is the fallback while the socket is down.
const SOCKETS = __BROWSER__ !== "firefox";
const POLL_MS = SOCKETS ? 2000 : 400;
let pollTimer: ReturnType<typeof setTimeout> | undefined;

/** Without an open socket, ask the backend over HTTP while jobs are tracked. */
function poll(): void {
  if (pollTimer !== undefined) return;
  pollTimer = setTimeout(async () => {
    pollTimer = undefined;
    if (socket?.readyState === WebSocket.OPEN) return;
    try {
      await catchUp();
    } catch (e) {
      console.warn("Manga Notes: catching up failed", e);
    }
    if (Object.keys(await load()).length) poll();
  }, POLL_MS);
}

export async function ensureSocket(): Promise<void> {
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  if (!Object.keys(await load()).length) return;
  if (!SOCKETS) return poll();
  const { backendUrl, token } = await getSettings();
  if (!token) return;
  const base = `${normalizeUrl(backendUrl).replace(/^http/i, "ws")}/events`;
  const ws = new WebSocket(`${base}?token=${encodeURIComponent(token)}`);
  socket = ws;
  poll(); // until the socket says hello
  ws.onmessage = (m) => {
    onEvent(JSON.parse(m.data) as BackendEvent).catch((e) => console.warn("Manga Notes: event failed", e));
  };
  ws.onerror = () => console.warn(`Manga Notes: WebSocket to ${base} failed; following jobs over HTTP instead`);
  ws.onclose = (e) => {
    if (socket !== ws) return;
    socket = null;
    console.info(`Manga Notes: WebSocket closed (code ${e.code})`);
    checkSoon();
    poll();
    setTimeout(() => ensureSocket(), 3000); // gives up by itself once nothing is tracked
  };
}

/** After a cold start: images held before the background stopped keep waiting for the backend. */
export async function resumeHeld(): Promise<void> {
  if ((await loadHeld()).length) watchHeld();
}

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM) return;
  ensureSocket();
  catchUp().catch((e) => console.warn("Manga Notes: catching up failed", e));
});
