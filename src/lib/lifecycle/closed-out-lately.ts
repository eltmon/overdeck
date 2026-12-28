/**
 * PAN-7527: what a close-out knew when it closed its issue, for the clean-up that the same process runs a minute later: that
 * the issue is closed, and its merged pull request. In memory only: without a note the clean-up asks GitHub, as after a restart.
 *
 * It starts a clean-up and never allows a removal. Right before one the tracker is asked live (`confirmClosedForRemoval`),
 * and git compares the branches as they are then with the merged head.
 */
import type { IssuePrEndpointResponse } from '../overdeck/pull-requests.js';

export const CLOSED_OUT_LATELY_MS = 10 * 60_000;

const notes = new Map<string, { at: number; pullRequest: IssuePrEndpointResponse }>();

export function noteClosedOut(issueId: string, pullRequest: IssuePrEndpointResponse): void {
  notes.set(issueId.toUpperCase(), { at: Date.now(), pullRequest });
}

export function forgetClosedOut(issueId: string): void {
  notes.delete(issueId.toUpperCase());
}

/** The merged pull request of an issue that this process closed out in the last 10 minutes, or null. */
export function closedOutLately(issueId: string): IssuePrEndpointResponse | null {
  const note = notes.get(issueId.toUpperCase());
  if (!note) return null;
  const age = Date.now() - note.at;
  if (age >= 0 && age < CLOSED_OUT_LATELY_MS) return note.pullRequest;
  forgetClosedOut(issueId);
  return null;
}
