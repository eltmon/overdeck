/**
 * sendMergeConflict (PAN-8472): a merge that failed on a conflict reaches the
 * issue's work agent through the feedback resolver, so a stopped agent is
 * resumed for it.
 *
 * One conflicting commit gets one message, whichever path sends it: this one
 * and the conflict patrol (conflict-repair.ts) use the same delivery key and
 * the same journal entries for the head.
 */
import { existsSync } from 'node:fs';

import type { MessageDeliveryOutcome } from '../agents/messaging.js';
import { getReviewWorkspacePath } from '../overdeck/issue-projects.js';
import { probeBranchConflictPaths } from './conflict-gate.js';
import { buildConflictRepairPrompt, conflictMessageWaits, deliverRepair } from './conflict-repair.js';
import { recordFeedbackWaiting } from './feedback-delivery-record.js';
import { resolveIssueFeedbackTarget, surfaceIssueFeedbackNeedsYou, type IssueFeedbackTarget } from './feedback-target.js';
import { appendPipelineEntry, readPipelineJournal } from './pipeline-journal.js';
import { getPrFacts } from './pr-facts.js';

const SOURCE = 'merge-conflict-feedback';

export interface MergeConflictDeps {
  workspacePathFor: (issueId: string) => string | null;
  /** The head of the issue's pull request, or null when it cannot be read. */
  readHead: (issueId: string) => Promise<string | null>;
  resolveTarget: (issueId: string) => Promise<IssueFeedbackTarget>;
  deliver: (agentId: string, message: string, dedupKey: string) => Promise<MessageDeliveryOutcome>;
  surfaceNeedsYou: (issueId: string, reason: string, details: Record<string, unknown>) => Promise<void>;
  probeConflictPaths: (issueId: string, workspacePath: string) => Promise<string[]>;
}

export type MergeConflictOutcome = 'sent' | 'already-sent' | 'waiting' | 'needs-you';

const defaultDeps: MergeConflictDeps = {
  workspacePathFor: getReviewWorkspacePath,
  readHead: async (issueId) => (await getPrFacts(issueId)).headSha,
  resolveTarget: (issueId) => resolveIssueFeedbackTarget(issueId),
  deliver: deliverRepair,
  surfaceNeedsYou: surfaceIssueFeedbackNeedsYou,
  probeConflictPaths: async (issueId, workspacePath) => (await probeBranchConflictPaths(issueId, workspacePath, 'main')).paths,
};

export async function sendMergeConflict(
  issueId: string,
  notes: string,
  overrides: Partial<MergeConflictDeps> = {},
): Promise<MergeConflictOutcome> {
  const deps = { ...defaultDeps, ...overrides };
  const issue = issueId.toUpperCase();
  const found = deps.workspacePathFor(issue);
  const workspacePath = found && existsSync(found) ? found : null;
  const head = (await deps.readHead(issue).catch(() => null))?.slice(0, 8) ?? 'unknown';

  if (workspacePath && head !== 'unknown') {
    const entries = readPipelineJournal(workspacePath);
    const sent = entries.some((entry) =>
      (entry.type === 'conflict.repair-requested' || entry.type === 'conflict.repair-escalated') && entry.data?.['head'] === head);
    if (sent || conflictMessageWaits(entries, head)) return 'already-sent';
  }

  const conflictPaths = workspacePath ? await deps.probeConflictPaths(issue, workspacePath).catch(() => []) : [];
  const message = `${buildConflictRepairPrompt({ issueId: issue, head, conflictPaths })}\n\nConflict details: ${notes}`;
  const dedupKey = `conflict-repair:${issue.toLowerCase()}:${head}`;
  const journal = (type: 'conflict.repair-requested' | 'conflict.repair-escalated', data: Record<string, unknown>): void => {
    if (workspacePath) appendPipelineEntry(workspacePath, { type, issueId: issue, source: SOURCE, data: { head, ...data } });
  };
  const needsYou = async (reason: string): Promise<MergeConflictOutcome> => {
    await deps.surfaceNeedsYou(issue, `The merge of ${issue} failed on a conflict and its work agent could not be reached: ${reason}`, { head })
      .catch((err: unknown) => console.warn(`[${SOURCE}] Could not raise Needs-you for ${issue}: ${err instanceof Error ? err.message : String(err)}`));
    journal('conflict.repair-escalated', { reason: 'unreachable' });
    return 'needs-you';
  };

  const target = await deps.resolveTarget(issue);
  if ('waitsForMemory' in target) {
    const recorded = recordFeedbackWaiting(workspacePath ?? undefined, {
      issueId: issue, kind: 'conflict', dedupKey, message, reason: target.reason, source: SOURCE, details: { head, conflictPaths },
    });
    // Without a journal nothing would send it later.
    return recorded ? 'waiting' : needsYou(target.reason);
  }
  if ('needsYou' in target) return needsYou(target.reason);

  try {
    const outcome = await deps.deliver(target.agentId, message, dedupKey);
    if (!outcome.delivered && !outcome.queuedToMail) return needsYou(outcome.reason ?? 'delivery was not accepted');
  } catch (err) {
    return needsYou(err instanceof Error ? err.message : String(err));
  }
  journal('conflict.repair-requested', { agentId: target.agentId, conflictPaths });
  return 'sent';
}
