/**
 * Is a review loop making progress? (PAN-3151, PAN-7298)
 *
 * It is not when a blocker comes back that the author was told about before:
 * the same category at the same file. Different blockers are progress, whatever
 * their number, and so is a blocker whose earlier verdict never reached the
 * author. The blockers of the newest round come from its report in
 * `.pan/review/<runId>/`; the ones the author was told about from the pipeline
 * journal, where each `feedback.delivered` of a review names them.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { Effect } from 'effect';

import { saveAgentState, type AgentState } from '../agents/agent-state.js';
import { PAN_DIRNAME } from '../pan-dir/types.js';
import { isSameBlocker, parseBlockingFinding } from '../review-findings.js';
import { readPipelineJournal } from './pipeline-journal.js';
import { blockingFindingsForRun, findLatestReviewRunDir } from './review-convergence.js';

/** A blocker of the newest round that the author was told about before. */
export interface RepeatedBlocker {
  heading: string;
  /** When the author was told. */
  toldAt: string;
}

export interface ReviewRoundJudgement {
  /** The headings of the round's blockers, for the journal entry of its delivery. */
  blockers: string[];
  /** Empty while the loop converges. */
  repeated: RepeatedBlocker[];
}

/**
 * Judges the round `runId`, or the newest one without it. Only deliveries after the last approval count
 * (PAN-4993): blockers found after one come from new code. `deliveryKey` is the key of this round's own
 * verdict, which can be journaled already.
 */
export function judgeReviewRound(workspacePath: string | undefined, runId?: string, deliveryKey?: string): ReviewRoundJudgement {
  if (!workspacePath) return { blockers: [], repeated: [] };
  const named = runId ? join(workspacePath, PAN_DIRNAME, 'review', runId) : null;
  const runDir = named && existsSync(named) ? named : findLatestReviewRunDir(workspacePath);
  const findings = (runDir && blockingFindingsForRun(runDir)) || [];

  const entries = readPipelineJournal(workspacePath);
  const approvedAt = entries.findLastIndex((entry) => entry.type === 'review.verdict' && entry.data?.['verdict'] === 'APPROVED');
  const told = entries.slice(approvedAt + 1).reverse()
    .filter((entry) => entry.type === 'feedback.delivered' && entry.data?.['kind'] === 'review' && (!deliveryKey || entry.data['dedupKey'] !== deliveryKey))
    .flatMap((entry) => (Array.isArray(entry.data?.['blockers']) ? entry.data['blockers'] : [])
      .filter((heading): heading is string => typeof heading === 'string')
      .map((heading) => ({ finding: parseBlockingFinding(heading), at: entry.at })));
  return {
    blockers: findings.map(({ heading }) => heading),
    repeated: findings.flatMap((finding) => {
      const before = told.find((earlier) => isSameBlocker(earlier.finding, finding));
      return before ? [{ heading: finding.heading, toldAt: before.at }] : [];
    }),
  };
}

/**
 * Restore a review parent's active run metadata from its round artifacts
 * (PAN-3917: inlined from the deleted `review-run-recovery.ts`, which sat in
 * Appendix A but only ever read the directories this module already owns).
 *
 * Recovery is deliberately fail-closed: it restores a run id only when exactly
 * one round directory belongs to this parent and postdates its start, so an
 * ambiguous workspace never gets the convoy pointed at the wrong round.
 */
export async function resolveReviewParentRunState(
  parent: AgentState,
  options: { persistCurrent?: boolean } = {},
): Promise<AgentState | null> {
  if (!parent.workspace) return null;

  const runId = parent.reviewRunId ?? findRecoverableRunId(parent);
  if (!runId) return null;

  const contextManifestPath = parent.reviewContextManifestPath
    ?? join(parent.workspace, PAN_DIRNAME, 'review', runId, 'context.json');
  const resolved = {
    ...parent,
    reviewRunId: runId,
    ...(existsSync(contextManifestPath) ? { reviewContextManifestPath: contextManifestPath } : {}),
  };
  const changed = resolved.reviewRunId !== parent.reviewRunId
    || resolved.reviewContextManifestPath !== parent.reviewContextManifestPath;

  if (changed || options.persistCurrent) {
    await Effect.runPromise(saveAgentState(resolved));
  }

  return resolved;
}

function findRecoverableRunId(parent: AgentState): string | null {
  const startedAt = Date.parse(parent.startedAt);
  if (!Number.isFinite(startedAt)) return null;

  const reviewRoot = join(parent.workspace, PAN_DIRNAME, 'review');
  if (!existsSync(reviewRoot)) return null;
  let entries: string[];
  try {
    entries = readdirSync(reviewRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith(`${parent.id}-`))
      .map(entry => entry.name);
  } catch {
    return null;
  }

  const matching = entries.filter((name) => {
    try {
      return statSync(join(reviewRoot, name)).mtimeMs >= startedAt;
    } catch {
      return false;
    }
  });

  return matching.length === 1 ? matching[0]! : null;
}
