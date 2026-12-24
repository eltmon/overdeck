/**
 * Whether the server pushes the nine feeds behind "Needs you" (PAN-7177).
 *
 * While `pushed` is true, `NeedsYouSync` writes every change into the feeds'
 * own query keys, so no reader of a feed polls. It is false while the event
 * stream is down, after a failed read, and against an older server without
 * `GET /api/needs-you/feeds`; each reader then polls its own route as before.
 */
import type { ProjectScanGap } from '../components/CommandDeck/projectScan';
import { create } from 'zustand';

/** PAN-7255: keys of projects whose issue states the server does not know since its start. */
export interface IssueStateGaps { waiting: readonly string[]; failed: readonly string[] }
export const NO_ISSUE_STATE_GAPS: IssueStateGaps = { waiting: [], failed: [] };

export const useNeedsYouPush = create<{ pushed: boolean; gaps: IssueStateGaps }>(() => ({ pushed: false, gaps: NO_ISSUE_STATE_GAPS }));

export const useNeedsYouGaps = (): IssueStateGaps => useNeedsYouPush((state) => state.gaps);

/** Why one project's "Needs you" may miss issues, or undefined when it is complete. */
export function useProjectNeedsYouGap(projectKey: string | undefined): ProjectScanGap | undefined {
  return useNeedsYouPush(({ gaps }) => (projectKey === undefined ? undefined
    : gaps.waiting.includes(projectKey) ? 'waiting' : gaps.failed.includes(projectKey) ? 'failed' : undefined));
}

/**
 * The words for a "Needs you" list that may miss issues; null when it is complete.
 * Only a `waiting` project makes the count unknown: one that fails on every try
 * would otherwise hide the count forever, so it is named beside it instead.
 */
export function needsYouGapLine({ waiting, failed }: IssueStateGaps, some: boolean): string | null {
  const projects = (count: number) => `${count} project${count === 1 ? '' : 's'}`;
  const unread = failed.length > 0 ? `The issues of ${projects(failed.length)} could not be read.` : null;
  if (waiting.length > 0) {
    const line = some ? `More may follow: ${projects(waiting.length)} still being read.` : `Not known yet: the issues of ${projects(waiting.length)} are still being read.`;
    return unread ? `${line} ${unread}` : line;
  }
  return unread && !some ? `Nothing known needs you right now. ${unread}` : unread;
}

/** The polling options of one feed's query; `intervalMs` applies while the feeds are not pushed. */
export function useNeedsYouPolling(intervalMs = 5_000): { refetchInterval: number | false; refetchOnWindowFocus: boolean } {
  const pushed = useNeedsYouPush((state) => state.pushed);
  return { refetchInterval: pushed ? false : intervalMs, refetchOnWindowFocus: !pushed };
}
