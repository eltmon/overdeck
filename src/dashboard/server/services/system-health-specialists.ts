/** PAN-3917/PAN-6151: which live specialist panes outlived their issue's work. */
import type { BackendPane, SpecialistLifecycle } from '@overdeck/contracts';
import { loadIssueStatesForIssues } from './derived-issue-state.js';

const SPECIALIST_ROLES = new Set(['review', 'test', 'uat']);
let finishedSpecialistIssueIds: ReadonlySet<string> = new Set();
let finishedSpecialistRefresh: Promise<void> | null = null;

type IssueStatesLoader = typeof loadIssueStatesForIssues;

/** At most one background read at a time; a failed read keeps the previous set. */
function refreshFinishedSpecialistIssues(issueIds: readonly string[], load: IssueStatesLoader): void {
  if (finishedSpecialistRefresh) return;
  if (issueIds.length === 0) {
    finishedSpecialistIssueIds = new Set();
    return;
  }
  finishedSpecialistRefresh = load(issueIds, {
    readBranch: async () => null, // merged/closed never depend on the branch
    readPrOutsidePipeline: async () => undefined, // no `git worktree list`
  })
    .then((states) => {
      const finished = new Set<string>();
      for (const [issueId, state] of states) {
        if (state.state === 'merged' || state.state === 'closed') finished.add(issueId.toUpperCase());
      }
      finishedSpecialistIssueIds = finished;
    })
    .catch((error: unknown) => {
      console.warn('[system-health] specialist lifecycle read failed:', error instanceof Error ? error.message : error);
    })
    .finally(() => { finishedSpecialistRefresh = null; });
}

/**
 * PAN-3917 FR-11: a specialist session is leaked when it is still live after
 * its issue's work is over. That used to be read off the review-status row's
 * verdict; it is now derived — the issue's state is `merged` or `closed` while
 * the pane is still running.
 *
 * PAN-6151: read in the background through the git-free batch door; a
 * collection never awaits it, so admission evidence is never held behind
 * forge or git reads. Until the first read completes, specialist panes count
 * as warm.
 */
export function specialistLifecycles(
  panes: readonly BackendPane[],
  load: IssueStatesLoader = loadIssueStatesForIssues,
): ReadonlyMap<string, SpecialistLifecycle> {
  const liveIssueIds = [...new Set(panes
    .filter((pane) => pane.role !== undefined && SPECIALIST_ROLES.has(pane.role) && pane.issue && pane.state !== 'exited')
    .map((pane) => (pane.issue as string).toUpperCase()))];
  refreshFinishedSpecialistIssues(liveIssueIds, load);
  const lifecycles = new Map<string, SpecialistLifecycle>();
  for (const pane of panes) {
    if (pane.role === undefined || !SPECIALIST_ROLES.has(pane.role) || !pane.issue) {
      lifecycles.set(pane.id, 'unknown');
      continue;
    }
    lifecycles.set(pane.id, finishedSpecialistIssueIds.has(pane.issue.toUpperCase()) ? 'orphaned' : 'warm');
  }
  return lifecycles;
}

/** Test seam: forget the finished set and any in-flight refresh. */
export function _resetSpecialistLifecycleCacheForTests(): void {
  finishedSpecialistIssueIds = new Set();
  finishedSpecialistRefresh = null;
}
