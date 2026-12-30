/**
 * PAN-7353: the start door's live look at every prerequisite its issue cache
 * calls open. The tracker is read first, so a cached label never opens the
 * door; the merge is read only for an ordinary issue the tracker still reports
 * open. A read that fails or gives no answer releases nothing.
 */
import { isListedAsParked } from '../backlog/parked-list.js';
import { orderIssueStateOf, readMergeLanding, type MergeLanding } from './merge-landing.js';
import type { OrderIssueState } from './types.js';

export interface PrerequisiteCheck {
  /** Fresh tracker rows, by upper-case id, for the issues read live. */
  states: ReadonlyMap<string, OrderIssueState>;
  /** `true` for each prerequisite whose merge releases its dependents. */
  landings: ReadonlyMap<string, boolean>;
  /** What each unreleased open prerequisite still waits for. */
  waits: ReadonlyMap<string, string>;
}

export interface PrerequisiteCheckDeps {
  readMerge?: typeof readMergeLanding;
  readIssue?: (issueId: string) => Promise<OrderIssueState | null>;
}

const WAIT_NO_TRACKER_ANSWER = 'could not be checked (its tracker did not answer) and is not parked';
const WAIT_EPIC = 'is an open epic, which lands when its issue is closed, and is not parked';
const WAIT_REOPENED = 'was reopened after its close-out and is not parked';

/** What an open ordinary prerequisite waits for, from its merge verdict; null is "keeps the tracker rule". */
function mergeWait(merge: Exclude<MergeLanding, { state: 'merged' }> | null): string {
  if (!merge) return 'is still open in its tracker, which must close it first, and is not parked';
  if (merge.state === 'not-merged') {
    return `is not merged yet (no merged pull request from ${merge.sourceBranch} into ${merge.defaultBranch}) and is not parked`;
  }
  if (merge.state === 'unreadable') return `could not be checked (${merge.reason}) and is not parked`;
  return merge.mergedNumber === undefined
    ? `is not merged yet (pull request #${merge.number} is open) and is not parked`
    : `is not finished (pull request #${merge.mergedNumber} is merged, but #${merge.number} is still open) and is not parked`;
}

async function readIssueFromTracker(issueId: string): Promise<OrderIssueState | null> {
  // Lazy, as resolver.ts loads the issue service: no static lib → dashboard server dependency.
  const { readIssueNow } = await import('../../dashboard/server/services/issue-title-fallback.js');
  const issue = await readIssueNow(issueId);
  return issue ? orderIssueStateOf({
    issue: issueId,
    open: issue.state !== 'closed',
    labels: issue.labels ?? [],
    parkedListed: isListedAsParked(issueId),
    title: issue.title ?? '',
  }) : null;
}

/** Read every prerequisite of `prereqs` that `cached` does not already call closed or parked. */
export async function checkOpenPrerequisites(
  prereqs: readonly string[],
  cached: ReadonlyMap<string, OrderIssueState>,
  deps: PrerequisiteCheckDeps = {},
): Promise<PrerequisiteCheck> {
  const states = new Map<string, OrderIssueState>();
  const landings = new Map<string, boolean>();
  const waits = new Map<string, string>();
  const readIssue = deps.readIssue ?? readIssueFromTracker;
  const readMerge = deps.readMerge ?? readMergeLanding;

  await Promise.all([...new Set(prereqs.map((prereq) => prereq.toUpperCase()))].map(async (id) => {
    const known = cached.get(id);
    if (known && (!known.open || known.parked)) return;

    const live = await readIssue(id).catch(() => null);
    if (!live) {
      waits.set(id, WAIT_NO_TRACKER_ANSWER);
      return;
    }
    states.set(id, live);
    if (!live.open || live.parked) return;
    if (live.epic || live.closedOut) {
      waits.set(id, live.epic ? WAIT_EPIC : WAIT_REOPENED);
      return;
    }

    const merge = await readMerge(id).catch((error): MergeLanding => ({
      state: 'unreadable',
      reason: (error instanceof Error ? error.message : String(error)).split('\n')[0]!.trim(),
    }));
    if (merge?.state === 'merged') landings.set(id, true);
    else waits.set(id, mergeWait(merge));
  }));

  return { states, landings, waits };
}
