// Caps on what the extension keeps in memory for a long-running browser or page. Pure, so tests can check them.

/**
 * Per-job entries kept at most (thumbnails, job locations): the backend lists only its last 50 finished jobs and the
 * popup the last 10, so older ones are never shown. Without a cap they'd grow until the browser restarts (the popup
 * prunes only while it's open), and storage.session has a quota (10 MB in Chrome): a full one fails every write.
 */
export const MAX_JOB_ENTRIES = 300;

/** Drops a per-job map's oldest entries (insertion order) beyond `max`. */
export function capJobEntries<T>(map: Record<string, T>, max = MAX_JOB_ENTRIES): void {
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length - max; i++) delete map[keys[i]];
}
