/**
 * Whether the server pushes the nine feeds behind "Needs you" (PAN-7177).
 *
 * While `pushed` is true, `NeedsYouSync` writes every change into the feeds'
 * own query keys, so no reader of a feed polls. It is false while the event
 * stream is down, after a failed read, and against an older server without
 * `GET /api/needs-you/feeds`; each reader then polls its own route as before.
 */
import { create } from 'zustand';

export const useNeedsYouPush = create<{
  pushed: boolean;
  /** PAN-7255: keys of projects whose issue states the server does not know since its start. */
  issueStatesPending: readonly string[];
}>(() => ({ pushed: false, issueStatesPending: [] }));

/** How many projects may still add to "Needs you"; with a key, whether that project may (1 or 0). */
export function useNeedsYouPending(projectKey?: string): number {
  return useNeedsYouPush(({ issueStatesPending }) => (projectKey === undefined
    ? issueStatesPending.length
    : issueStatesPending.includes(projectKey) ? 1 : 0));
}

/** The words for a "Needs you" list that may not be complete: never "nothing needs you". */
export function needsYouPendingLine(projects: number, some: boolean): string {
  const what = `${projects} project${projects === 1 ? '' : 's'}`;
  return some ? `More may follow: ${what} still being read.` : `Not known yet: the issues of ${what} are still being read.`;
}

/** The polling options of one feed's query; `intervalMs` applies while the feeds are not pushed. */
export function useNeedsYouPolling(intervalMs = 5_000): { refetchInterval: number | false; refetchOnWindowFocus: boolean } {
  const pushed = useNeedsYouPush((state) => state.pushed);
  return { refetchInterval: pushed ? false : intervalMs, refetchOnWindowFocus: !pushed };
}
