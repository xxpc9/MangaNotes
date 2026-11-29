// Jobs whose image element was replaced. Some sites swap an <img> for a new element that shows the same picture while
// a job runs (lazy loaders, re-renders, lightboxes). The job's progress and result then go to the element that shows
// the picture now, instead of being lost until the page is reloaded.

/** Badge states in which an image has a job of its own in progress. */
export const JOB_ACTIVE = ["fetching", "waiting", "queued", "running"];

export interface Candidate {
  shows: string; // the URL the element displays (currentSrc, else src)
  connected: boolean;
  busy: boolean; // it has a job of its own in progress
}

/** The first element that now shows the job's picture and has no job of its own; -1 if none. */
export function replacementIndex(url: string, candidates: Candidate[]): number {
  if (!url) return -1;
  return candidates.findIndex((c) => c.connected && !c.busy && c.shows === url);
}
