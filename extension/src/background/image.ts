// Image bytes: fetched with the site's cookies and the page as Referer, set by a
// declarativeNetRequest rule that exists only for this one request. No other workarounds.
import browser from "webextension-polyfill";

const TIMEOUT_MS = 60000;

export class FetchError extends Error {}

export function fromBase64(base64: string, type: string): Blob {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type });
}

const THUMB_SIDE = 96;

/**
 * A small JPEG of the image for the popup's job list, as a data: URL that stays in memory (storage.session). Made
 * here from the bytes being submitted: a page's canvas can't read cross-origin pixels. Null if it can't be decoded.
 */
export async function thumbnail(image: Blob): Promise<string | null> {
  try {
    const bitmap = await createImageBitmap(image);
    const scale = Math.min(1, THUMB_SIDE / Math.min(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.min(Math.round(bitmap.height * scale), THUMB_SIDE * 4)); // tall strips: the top part
    const canvas = new OffscreenCanvas(w, h);
    try {
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0, w, Math.round(bitmap.height * scale));
    } finally {
      bitmap.close(); // the decoded image goes at once, also when drawing fails
    }
    const jpeg = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.75 })).arrayBuffer());
    let raw = "";
    for (let i = 0; i < jpeg.length; i += 0x8000) raw += String.fromCharCode(...jpeg.subarray(i, i + 0x8000));
    return `data:image/jpeg;base64,${btoa(raw)}`;
  } catch {
    return null;
  }
}

// urlFilter can't escape its own special characters (* ^ |) and must be ASCII; such URLs go without a Referer, as do
// images from pages that aren't web pages.
function refererRule(id: number, url: string, referer: string) {
  if (!referer || /[*^|]/.test(url) || /[^\x20-\x7e]/.test(url)) return null;
  return {
    id,
    priority: 1,
    action: {
      type: "modifyHeaders" as const,
      requestHeaders: [{ header: "referer", operation: "set" as const, value: referer }],
    },
    // tabIds -1: requests made by the extension itself, never the site's own
    condition: { urlFilter: `|${url}|`, resourceTypes: ["xmlhttprequest" as const], tabIds: [-1] },
  };
}

export async function fetchImage(url: string, pageUrl: string): Promise<Blob> {
  if (url.startsWith("data:")) return (await fetch(url)).blob();
  if (!/^https?:/i.test(url)) throw new FetchError(`Can't fetch ${url.split(":")[0]}: URLs from the background`);

  const id = 1 + Math.floor(Math.random() * 1_000_000_000);
  const rule = refererRule(id, url, pageUrl);
  const dnr = browser.declarativeNetRequest;
  if (rule) await dnr.updateSessionRules({ addRules: [rule] });
  try {
    let response: Response;
    try {
      response = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new FetchError(`Couldn't download the image (${(e as Error).message}).`);
    }
    if (!response.ok) throw new FetchError(`The site refused the image download (HTTP ${response.status}).`);
    const blob = await response.blob();
    if (!blob.size) throw new FetchError("The site returned an empty image.");
    return blob;
  } finally {
    if (rule) await dnr.updateSessionRules({ removeRuleIds: [id] });
  }
}
