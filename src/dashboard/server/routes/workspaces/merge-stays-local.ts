/**
 * PAN-8021: the Merge door for an issue whose project stays on this computer.
 * `runMerge` answers with it before anything asks a forge. It turns the result
 * of `mergeStaysLocal` into the answer, the merge run and the journal entry
 * every other merge has, and starts the work after the merge.
 */
import { mergeStaysLocal } from '../../../../lib/cloister/local-merge.js';
import { openMergeRefusal, refusalData, shortHead } from '../../../../lib/cloister/merge-refusal.js';
import { appendPipelineEntry, readPipelineJournal } from '../../../../lib/cloister/pipeline-journal.js';
import { getIssueWorkspacePath } from '../../../../lib/overdeck/issue-projects.js';
import { issueStaysLocal } from '../../../../lib/projects/stays-local.js';
import { setMergeRun } from '../../services/merge-queue-service.js';
import { automaticMergeHead, type TriggerMergeRequest, type TriggerMergeResult } from './merge-strike.js';

/** How the issue's page shows that a merge runs; `workspaces.ts` owns it. */
export interface PendingMerge {
  start: () => void;
  end: (error: string | null) => void;
}

/** Null for every issue that does not stay on this computer. */
export async function answerLocalMerge(issue: string, request: TriggerMergeRequest, projectPath: string, pending: PendingMerge): Promise<TriggerMergeResult | null> {
  if (!issueStaysLocal(issue)) return null;
  const issueId = issue.toUpperCase();
  if (request.kind === 'strike') {
    return { success: false, statusCode: 409, refused: true, error: `${issueId} is in a project with push_policy: never, and a strike is merged through its pull request. Start ordinary work on it.` };
  }

  setMergeRun(issueId, { phase: 'merging', step: 'merging', notes: null });
  pending.start();
  const expectedHead = automaticMergeHead(request);
  const result = await mergeStaysLocal(issueId, expectedHead ? { expectedHead } : {});
  if (result.kind === 'refused') {
    setMergeRun(issueId, { phase: 'failed', notes: result.reason });
    pending.end(result.reason);
    journalRefusal(issueId, result.reason, result.head);
    return { success: false, statusCode: 409, refused: true, error: result.reason, outcome: 'failed' };
  }

  setMergeRun(issueId, { phase: 'merged', notes: null });
  pending.end(null);
  const message = `Merged ${issueId} into the local branch ${result.targetBranch}`;
  try {
    const { postMergeLifecycle } = await import('../../../../lib/cloister/merge-agent.js');
    await postMergeLifecycle(issueId, projectPath);
    return { success: true, statusCode: 200, message, outcome: 'merged' };
  } catch (error) {
    // The merge is on record. Merging again finds it there and runs this work once more.
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[merge] ${issueId} is merged, but the work after it failed: ${reason}`);
    return { success: true, statusCode: 200, message, outcome: 'merged', note: `The work after the merge failed: ${reason}` };
  }
}

/** The automatic merge asks again and again; the same answer is journaled once. */
function journalRefusal(issueId: string, reason: string, head: string | null): void {
  const workspacePath = getIssueWorkspacePath(issueId);
  if (!workspacePath) return;
  const open = openMergeRefusal(readPipelineJournal(workspacePath));
  if (open?.reason === reason && open.head === shortHead(head)) return;
  appendPipelineEntry(workspacePath, { type: 'merge.failed', issueId, source: 'merge-button', data: refusalData(reason, { head }) });
}
