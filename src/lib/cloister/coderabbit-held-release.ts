/**
 * PAN-6464: send held findings with a rejection or after the run ends.
 * A later delivery supersedes the hold. After merge the follow-up filer owns it.
 */
import { existsSync } from 'node:fs';

import type { WorkspaceRow } from '../workspaces/types.js';
import { advisoryCandidates, advisoryDeliveryData } from './advisory-followup-settlement.js';
import { approvalAtHead, deliverCodeRabbitThreads, type CodeRabbitFeedbackDeps } from './coderabbit-feedback.js';
import {
  lastPipelineStep, pipelineRunInFlight, readPipelineJournal, RUN_IN_FLIGHT_MAX_MS, type PipelineJournalEntry,
} from './pipeline-journal.js';

export const HELD_RELEASE_SETTLE_MS = 2 * 60_000;
type Workspace = Pick<WorkspaceRow, 'issueId' | 'path'>;
interface ReleaseDeps extends CodeRabbitFeedbackDeps {
  listWorkspaces?: () => Workspace[];
}

export function heldCodeRabbitReviews(entries: readonly PipelineJournalEntry[]): PipelineJournalEntry[] {
  return advisoryCandidates(entries).filter(entry => entry.type === 'feedback.held' && entry.data?.kind === 'coderabbit');
}

/** Release each review independently. An exception leaves its hold for the next pass. */
export async function releaseHeldCodeRabbitReviews(
  issueId: string, workspacePath: string,
  { stage, heldBefore }: { stage: 'approved' | 'rework'; heldBefore?: number },
  deps: CodeRabbitFeedbackDeps = {},
): Promise<number> {
  const entries = (deps.readJournal ?? readPipelineJournal)(workspacePath);
  if (entries.some(entry => entry.type === 'merge.completed')) return 0;
  let released = 0;
  for (const entry of heldCodeRabbitReviews(entries)) {
    if (heldBefore !== undefined && !(Date.parse(entry.at) <= heldBefore)) continue;
    const data = advisoryDeliveryData(entry);
    if (!data) continue;
    const { repo, prNumber, reviewId, threads, dedupKey } = data;
    try {
      const event = { issueId, repo, prNumber, reviewId, headRef: `feature/${issueId.toLowerCase()}` };
      await deliverCodeRabbitThreads(event, threads, stage, dedupKey, workspacePath, deps);
      released++;
    } catch (err) {
      (deps.log ?? console.warn)(`[coderabbit-held-release] ${issueId} review ${reviewId}: ${String(err)}`);
    }
  }
  return released;
}

function canRelease(entries: readonly PipelineJournalEntry[], now: number): boolean {
  if (entries.some(entry => entry.type === 'merge.completed') || pipelineRunInFlight(entries, now)) return false;
  // Give the verdict command in the other process time to finish its own deliveries.
  const last = lastPipelineStep(entries);
  if (last && (last.type === 'review.verdict' || last.type.startsWith('feedback.'))
    && now - Date.parse(last.at) < HELD_RELEASE_SETTLE_MS) return false;
  return heldCodeRabbitReviews(entries).length > 0;
}

/** One deacon-lite pass. An unreadable approval delays only holds younger than 45 minutes. */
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
  const read = deps.readJournal ?? readPipelineJournal;
  for (const workspace of workspaces) {
    const issueId = workspace.issueId?.toUpperCase();
    if (!issueId || !workspace.path || !existsSync(workspace.path)) continue;
    try {
      const entries = read(workspace.path);
      if (!canRelease(entries, now)) continue;
      const approved = await approvalAtHead(issueId, entries, undefined, deps);
      // A new run or verdict may have arrived while GitHub answered.
      if (!canRelease(read(workspace.path), now)) continue;
      const count = await releaseHeldCodeRabbitReviews(issueId, workspace.path, {
        stage: approved ? 'approved' : 'rework',
        heldBefore: approved === undefined ? now - RUN_IN_FLIGHT_MAX_MS : undefined,
      }, deps);
      if (count) actions.push(`releaseHeldCodeRabbitFeedback: ${issueId}: released ${count} CodeRabbit review(s)`);
    } catch (err) {
      log(`[coderabbit-held-release] ${issueId}: ${String(err)}`);
    }
  }
  return actions;
}
