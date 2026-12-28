/** Which pull requests of a conversation are finished, and since when (PAN-7712). */
import type { PullRequestLink } from '@overdeck/contracts';

export interface FinishedPullRequest {
  link: PullRequestLink;
  /** Merged, else closed, else last updated. In whole seconds, as GitHub gives it. */
  finishedAtMs: number;
}

const wholeSecond = (iso: string): number => Math.floor(Date.parse(iso) / 1000) * 1000;

/**
 * The finished pull requests, newest first. Null while one that is linked is
 * open, was never read, or has no date. One that was linked after its finish is
 * a reference, not work of this conversation: it neither counts nor holds.
 */
export function finishedPullRequests(links: readonly PullRequestLink[]): FinishedPullRequest[] | null {
  const finished: FinishedPullRequest[] = [];
  for (const link of links) {
    if (link.dismissedAt !== null) continue;
    if (!link.snapshot || link.snapshot.state === 'open') return null;
    const { mergedAt, closedAt, updatedAt } = link.snapshot;
    const finishedAtMs = wholeSecond(mergedAt ?? closedAt ?? updatedAt ?? '');
    if (Number.isNaN(finishedAtMs)) return null;
    if (wholeSecond(link.linkedAt) <= finishedAtMs) finished.push({ link, finishedAtMs });
  }
  return finished.sort((a, b) => b.finishedAtMs - a.finishedAtMs);
}
