// The only code that holds the token and calls the backend.
import type { Status } from "../shared/api";
import type { Problem, StatusReply } from "../shared/messages";
import { getSettings, normalizeUrl } from "../shared/settings";

const TIMEOUT_MS = 8000;

export class BackendError extends Error {
  constructor(
    readonly problem: Problem,
    message: string,
    readonly code?: string, // the backend's own, e.g. "models_needed"
  ) {
    super(message);
  }
}

export async function call<T>(path: string, init: RequestInit = {}, target?: { url: string; token: string }): Promise<T> {
  const { backendUrl, token } = target ? { backendUrl: target.url, token: target.token } : await getSettings();
  if (!token) throw new BackendError("no-token", "No token set. Paste it from backend/data/token.txt in the options page.");
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  let response: Response;
  try {
    response = await fetch(`${normalizeUrl(backendUrl)}${path}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new BackendError("offline", `Backend not reachable at ${backendUrl} (${(e as Error).message}). Is the backend running (start_backend.bat, or start_backend.sh on Linux)?`);
  }
  if (response.status === 401) throw new BackendError("unauthorized", "The backend rejected the token. Paste it again from backend/data/token.txt.");
  if (!response.ok) {
    const detail = await response.json().then((b) => b.detail, () => response.statusText);
    // {code, message}: a refusal the user can act on, shown as its message alone
    if (detail && typeof detail === "object" && typeof detail.message === "string") throw new BackendError("error", detail.message, detail.code);
    throw new BackendError("error", `Backend error ${response.status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
  return response.json() as Promise<T>;
}

export async function status(target?: { url: string; token: string }): Promise<StatusReply> {
  try {
    return { ok: true, status: await call<Status>("/status", {}, target) };
  } catch (e) {
    if (e instanceof BackendError) return { ok: false, problem: e.problem, message: e.message };
    return { ok: false, problem: "error", message: String(e) };
  }
}
