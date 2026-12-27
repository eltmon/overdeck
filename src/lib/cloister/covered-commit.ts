/**
 * PAN-7593: whether the present commit of an issue needs no new review, because
 * one is at work on it or has answered. Asked for pull request events only: a
 * pull request that is opened, or leaves draft, brings no new commit. Whoever
 * asks for a review gets one (`early-review.ts`).
 *
 * When in doubt the commit is not covered and is reviewed. A review that ended
 * without a recorded verdict does not cover it, or its pull request would wait
 * for a verdict that nobody gives.
 */
import { statSync } from 'node:fs';

import type { PrReviewState } from '@overdeck/contracts';
import { getAgentState } from '../agents/agent-state-read.js';
import { isAlive } from '../agents/liveness.js';
import { admitVerdict } from './early-review-admission.js';
import { readPipelineJournal } from './pipeline-journal.js';
import { deriveReviewRunHead8 } from './review-run-head.js';
import { listReviewRunRecords, newestDispatch } from './review-run-records.js';
import { reviewerReportPaths } from './silent-reviewer-detect.js';

export type CoveredBy = 'verdict' | 'reviewer';

export interface CoveredCommitDeps {
  readRunHead8: typeof deriveReviewRunHead8;
  isAlive: (agentId: string) => Promise<{ alive: boolean }>;
}

const defaultDeps: CoveredCommitDeps = { readRunHead8: deriveReviewRunHead8, isAlive };

function writtenSince(path: string, sinceMs: number): boolean {
  try {
    return statSync(path).mtimeMs >= sinceMs;
  } catch {
    return false;
  }
}

/** The reviewer of `runId` is at work: verification passed, it is alive, and it has written no report since it was sent. */
async function reviewerAtWork(issueId: string, workspacePath: string, runId: string, deps: CoveredCommitDeps): Promise<boolean> {
  if (newestDispatch(listReviewRunRecords(issueId))?.record.runId !== runId || admitVerdict(issueId, runId) !== 'record') return false;
  const reviewer = `agent-${issueId.toLowerCase()}-review`;
  const state = getAgentState(reviewer);
  const sentAt = Date.parse(state?.reviewDispatchedAt ?? '');
  if (state?.reviewRunId !== runId || !Number.isFinite(sentAt)) return false;
  if (reviewerReportPaths({ workspace: workspacePath, runId }).some((path) => writtenSince(path, sentAt))) return false;
  return (await deps.isAlive(reviewer)).alive;
}

/**
 * What covers the present commit, or null. A verdict counts only when the journal
 * has it for this commit and the pull request carries it: a new pull request for
 * an old commit has none. Never throws.
 */
export async function commitCoveredBy(
  issueId: string,
  workspacePath: string,
  reviewState: PrReviewState | undefined,
  overrides: Partial<CoveredCommitDeps> = {},
): Promise<CoveredBy | null> {
  const deps = { ...defaultDeps, ...overrides };
  try {
    const head8 = await deps.readRunHead8(issueId, workspacePath);
    if (head8 === 'unknown') return null;
    const runId = `agent-${issueId.toLowerCase()}-review-${head8}`;
    if ((reviewState === 'approved' || reviewState === 'changes-requested')
      && readPipelineJournal(workspacePath).some((entry) => entry.type === 'review.verdict' && entry.data?.['runId'] === runId)) return 'verdict';
    return await reviewerAtWork(issueId, workspacePath, runId, deps) ? 'reviewer' : null;
  } catch (error) {
    console.warn(`[covered-commit] ${issueId}: not known, so it is reviewed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
