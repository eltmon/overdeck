/**
 * PAN-6464: send held findings with a rejection or after the run ends.
 * A later delivery supersedes the hold. After merge the follow-up filer owns it.
 */
import { existsSync } from 'node:fs';

import { decisionRead } from '../github-state/decision-read.js';
import { createLookAgain } from '../github-state/look-again.js';
import { withGitHubEvent } from '../github-quota/event.js';
import type { WorkspaceRow } from '../workspaces/types.js';
import { advisoryCandidates, advisoryDeliveryData } from './advisory-followup-settlement.js';
import { approvalAtHead, deliverCodeRabbitThreads, runActive, type CodeRabbitFeedbackDeps } from './coderabbit-feedback.js';
import {
  lastPipelineStep, tryReadPipelineJournal, type PipelineJournalEntry,
} from './pipeline-journal.js';

export const HELD_RELEASE_SETTLE_MS = 2 * 60_000;
const unknownApprovals = createLookAgain(5 * 60_000);
type Workspace = Pick<WorkspaceRow, 'issueId' | 'path'>;
interface ReleaseDeps extends CodeRabbitFeedbackDeps {
  listWorkspaces?: () => Workspace[];
}

export function heldCodeRabbitReviews(entries: readonly PipelineJournalEntry[]): PipelineJournalEntry[] {
  return advisoryCandidates(entries).filter(entry => entry.type === 'feedback.held' && entry.data?.kind === 'coderabbit');
}

/** Release each review independently. An exception leaves its hold for the next pass. */
export const releaseHeldCodeRabbitReviews = (
  issueId: string, workspacePath: string, options: { stage?: 'rework'; now?: number }, deps: CodeRabbitFeedbackDeps = {},
): Promise<number> => withGitHubEvent('review-remarks', issueId.toUpperCase(), () => releaseHeld(issueId, workspacePath, options, deps));

async function releaseHeld(
  issueId: string, workspacePath: string,
  { stage, now }: { stage?: 'rework'; now?: number },
  deps: CodeRabbitFeedbackDeps,
): Promise<number> {
  const read = deps.readJournal ?? tryReadPipelineJournal;
  const entries = read(workspacePath);
  if (!entries || entries.some(entry => entry.type === 'merge.completed')) return 0;
  const held = heldCodeRabbitReviews(entries);
  if (!held.length || runActive(issueId, workspacePath, entries, deps)) return 0;

  // The patrol gives the verdict command time to finish its own deliveries.
  const last = lastPipelineStep(entries);
  if (now !== undefined && last && (last.type === 'review.verdict' || last.type.startsWith('feedback.'))
    && now - Date.parse(last.at) < HELD_RELEASE_SETTLE_MS) return 0;

  const before = entries.length;
  // PAN-7396: the patrol comes every minute, and an approval nobody can tell now is not asked for each time.
  const patrol = now !== undefined;
  if (patrol && !unknownApprovals.due(issueId)) return 0;
  const approved = patrol
    ? await decisionRead({ kind: 'review-remarks', subject: issueId.toUpperCase() }, () => approvalAtHead(issueId, deps)).catch(() => undefined)
    : await approvalAtHead(issueId, deps);
  if (patrol && approved === undefined) unknownApprovals.looked(issueId);
  if (approved === undefined || (stage === 'rework' && approved)) return 0;
  let released = 0;
  for (const entry of held) {
    // A new run, verdict or merge can arrive during the lookup or a previous delivery.
    const current = read(workspacePath);
    if (!current || current.length < before || current.slice(before).some(row => !row.type.startsWith('feedback.'))
      || runActive(issueId, workspacePath, current, deps)) break;
    if (!heldCodeRabbitReviews(current).some(row => row.data?.dedupKey === entry.data?.dedupKey)) continue;
    const data = advisoryDeliveryData(entry);
    if (!data) continue;
    const { repo, prNumber, reviewId, threads, dedupKey } = data;
    try {
      const event = { issueId, repo, prNumber, reviewId, headRef: `feature/${issueId.toLowerCase()}` };
      const outcome = await deliverCodeRabbitThreads(event, threads, approved ? 'approved' : 'rework', dedupKey, workspacePath, deps);
      if (outcome.kind !== 'held') released++;
    } catch (err) {
      (deps.log ?? console.warn)(`[coderabbit-held-release] ${issueId} review ${reviewId}: ${String(err)}`);
    }
  }
  return released;
}

/** One deacon-lite pass. Unknown approvals stay held until the forge answers or the PR merges. */
export async function releaseHeldCodeRabbitFeedback(now = Date.now(), deps: ReleaseDeps = {}): Promise<string[]> {
  const actions: string[] = [];
  const log = deps.log ?? console.warn;
  let workspaces: Workspace[];
  try {
    const list = deps.listWorkspaces ?? (await import('../workspaces/resolver.js')).listWorkspaces;
    workspaces = list();
  } catch (err) {
    log(`[coderabbit-held-release] Could not list workspaces: ${String(err)}`);
    return actions;
  }
  for (const workspace of workspaces) {
    const issueId = workspace.issueId?.toUpperCase();
    if (!issueId || !workspace.path || !existsSync(workspace.path)) continue;
    try {
      const count = await releaseHeldCodeRabbitReviews(issueId, workspace.path, { now }, deps);
      if (count) actions.push(`releaseHeldCodeRabbitFeedback: ${issueId}: released ${count} CodeRabbit review(s)`);
    } catch (err) {
      log(`[coderabbit-held-release] ${issueId}: ${String(err)}`);
    }
  }
  return actions;
}
