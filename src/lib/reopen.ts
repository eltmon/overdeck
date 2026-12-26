/**
 * Shared workspace state reset logic for issue reopen.
 *
 * Called by both the CLI `pan reopen` command and the dashboard
 * `POST /api/issues/:id/reopen` endpoint to ensure consistent behavior.
 *
 * PAN-3917: reopening used to rewrite a `review_status` row back to `pending`
 * across a dozen mirrored fields. Every one of those fields is now derived from
 * the tracker and the PR, and reopening the tracker issue (plus closing the old
 * PR) is what changes them. What is left here is the state Overdeck does own:
 * the issue-closed cache and the scope xBRIEF's continue-file breadcrumb.
 * PAN-6519: it also records a `reopened` delivery fact (`cloister/delivery-facts.ts`)
 * for the seven-day reopen count in Work → Analytics.
 *
 * All filesystem I/O uses fs/promises so this is safe on the dashboard event loop.
 */

import { appendContinueSessionEntryForIssue } from './xbrief/lifecycle-io.js';
import { resolveProjectFromIssueSync } from './projects.js';
import { clearIssueClosedCache } from './cloister/issue-closed.js';
import { recordDeliveryFact } from './cloister/delivery-facts.js';
import { appendPipelineEntry } from './cloister/pipeline-journal.js';

export interface ReopenResult {
  /** True when a `reason: 'resume'` entry was appended to the continue file. */
  continueFileUpdated: boolean;
  reason?: string;
}

export interface ReopenOptions {
  reason?: string;
  trackerContext?: string;
}

/** Reset a workspace's pipeline state so a closed issue can re-enter the pipeline. */
export async function reopenWorkspaceState(
  issueId: string,
  workspacePath: string | null,
  options: ReopenOptions = {}
): Promise<ReopenResult> {
  const result: ReopenResult = {
    continueFileUpdated: false,
    reason: options.reason,
  };

  clearIssueClosedCache(issueId);
  // PAN-6519: measurement history for Work → Analytics; never throws.
  recordDeliveryFact({ issueId, kind: 'reopened', actor: null, at: Date.now() });
  // PAN-7108 (CodeRabbit thread 5039870494): a kept ticket's prior close-out
  // completion must not survive a reopen, or overdeckClosedOut stays true and
  // another close-out takes the idempotent path. Only possible when the
  // workspace (and so its journal) still exists — close_out.remove_workspace:
  // false is the one case overdeckClosedOut needs this for at all.
  if (workspacePath) {
    appendPipelineEntry(workspacePath, { type: 'reopen.reset', issueId, source: 'reopen' });
  }

  const resolved = resolveProjectFromIssueSync(issueId);
  if (resolved) {
    try {
      const noteParts: string[] = [`Reopened on ${new Date().toISOString().slice(0, 10)}`];
      if (options.reason) noteParts.push(`reason: ${options.reason}`);
      if (options.trackerContext) noteParts.push('tracker context attached');

      result.continueFileUpdated = appendContinueSessionEntryForIssue(resolved.projectPath, issueId, {
        reason: 'resume',
        note: noteParts.join('; '),
      });
    } catch {
      // Non-fatal — the issue-closed cache was still cleared above.
    }
  }

  return result;
}
