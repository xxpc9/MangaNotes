// Diagnostics (settings → Advanced, the Canvas test): measures a picture without keeping it.
// Used by the content script (reading the canvas) and the background script (screen captures).

export interface PictureStats {
  width: number;
  height: number;
  spread: number; // standard deviation of brightness (0–255); near 0 means blank or one colour
  transparent: number; // percent of fully transparent pixels
  hash: string; // 64-bit difference hash of a 9×8 grey thumbnail, in hex (similar pictures: similar hashes)
}

/** Brightness spread, transparency and a small fingerprint of a picture, from a downscaled copy in memory. */
export function analyze(source: ImageBitmap): PictureStats {
  const small = new OffscreenCanvas(64, 64);
  const ctx = small.getContext("2d")!;
  ctx.drawImage(source, 0, 0, 64, 64);
  const px = ctx.getImageData(0, 0, 64, 64).data;
  let sum = 0;
  let sq = 0;
  let clear = 0;
  for (let i = 0; i < px.length; i += 4) {
    const y = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    sum += y;
    sq += y * y;
    if (px[i + 3] === 0) clear++;
  }
  const n = px.length / 4;
  const mean = sum / n;
  const thumb = new OffscreenCanvas(9, 8);
  const tctx = thumb.getContext("2d")!;
  tctx.drawImage(source, 0, 0, 9, 8);
  const t = tctx.getImageData(0, 0, 9, 8).data;
  let bits = "";
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const a = (row * 9 + col) * 4;
      const b = a + 4;
      bits += t[a] + t[a + 1] + t[a + 2] > t[b] + t[b + 1] + t[b + 2] ? "1" : "0";
    }
  }
  const hash = BigInt(`0b${bits}`).toString(16).padStart(16, "0");
  return {
    width: source.width, height: source.height,
    spread: Math.round(Math.sqrt(Math.max(0, sq / n - mean * mean))), transparent: Math.round((clear / n) * 100), hash,
  };
}

/** How many of the 64 fingerprint bits differ (0: same picture; above ~10: different pictures). */
export function hashDistance(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

export function describeStats(s: PictureStats): string {
  const blank = s.spread < 3 ? " (looks BLANK)" : "";
  return `${s.width}×${s.height} px, brightness spread ${s.spread}${blank}, ${s.transparent}% transparent, fingerprint ${s.hash}`;
}
