/** What the journal says about an entry that left the merge queue without a merge. */
import { type PassingReason, refusalData } from '../../../../lib/cloister/merge-refusal.js';
import { appendPipelineEntry } from '../../../../lib/cloister/pipeline-journal.js';
import { getIssueWorkspacePath } from '../../../../lib/overdeck/issue-projects.js';

/** PAN-7580: which pull request a dropped entry was about, and for what it had waited since when. */
export interface QueueDropFacts { head?: string | null; prUrl?: string | null; passing?: PassingReason; since?: number }

/**
 * PAN-5876: a dropped queue entry ends that merge request, so the journal says
 * so; a run the dashboard restart killed is closed here too. An issue already
 * merged gets nothing: its `merge.completed` is the post-merge lifecycle's.
 */
export function journalQueueDrop(
  issueId: string,
  reason: string,
  merged: boolean,
  workspacePathFor: (issueId: string) => string | null | undefined = getIssueWorkspacePath,
  wait: QueueDropFacts = {},
): void {
  if (merged) return;
  const workspacePath = workspacePathFor(issueId);
  if (!workspacePath) return;
  appendPipelineEntry(workspacePath, {
    type: 'merge.failed',
    issueId: issueId.toUpperCase(),
    source: 'merge-queue',
    data: {
      ...refusalData(reason, wait),
      ...(wait.passing ? { passing: wait.passing, since: new Date(wait.since ?? Date.now()).toISOString() } : {}),
    },
  });
}
