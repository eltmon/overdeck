/** Which pull requests of a conversation are finished, and since when (PAN-7712). */
import type { PullRequestLink } from '@overdeck/contracts';

export interface FinishedPullRequest {
  link: PullRequestLink;
  /** Merged, else closed, else last updated. In whole seconds, as GitHub gives it. */
  finishedAtMs: number;
}

const wholeSecond = (iso: string): number => Math.floor(Date.parse(iso) / 1000) * 1000;

/** NaN while it is open, was never read, or has no date. */
function finishTime({ snapshot }: PullRequestLink): number {
  return !snapshot || snapshot.state === 'open' ? NaN : wholeSecond(snapshot.mergedAt ?? snapshot.closedAt ?? snapshot.updatedAt ?? '');
}

/**
 * The finished pull requests that count, newest first. One that was linked
 * after its finish is a reference, not work of this conversation.
 */
export function countedPullRequests(links: readonly PullRequestLink[]): FinishedPullRequest[] {
  return links
    .filter((link) => link.dismissedAt === null)
    .map((link) => ({ link, finishedAtMs: finishTime(link) }))
    .filter(({ link, finishedAtMs }) => wholeSecond(link.linkedAt) <= finishedAtMs)
    .sort((a, b) => b.finishedAtMs - a.finishedAtMs);
}

/** `countedPullRequests`, or null while any linked one is not known to be finished. */
export function finishedPullRequests(links: readonly PullRequestLink[]): FinishedPullRequest[] | null {
  return links.some((link) => link.dismissedAt === null && Number.isNaN(finishTime(link))) ? null : countedPullRequests(links);
}
