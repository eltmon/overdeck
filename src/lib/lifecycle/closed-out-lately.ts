/**
 * PAN-7527: the merged pull request of an issue, as its close-out has just read it, for the clean-up that the same process
 * runs a minute later. A merge is final, so nobody has to look for it again. In memory only: without a note the clean-up
 * asks GitHub, as after a restart.
 *
 * The rule: a kept answer may start work, never end it. So the note says nothing about whether the issue is still closed: a
 * person can open it again, and the dashboard may hear of it minutes later. The clean-up asks the tracker live before it stops anything, and
 * once more before it removes anything, and git compares the branches as they are then with the merged head.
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
