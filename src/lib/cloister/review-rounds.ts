/**
 * Review rounds read from their own artifacts (PAN-3917, FR-7).
 *
 * Every review round leaves `.pan/review/<runId>/` with its report. A loop does
 * not converge when a blocker comes back that the author was told about in an
 * earlier round (PAN-7298): the same category at the same file. Different
 * blockers are progress, whatever their number, and so is a blocker whose
 * earlier verdict never reached the author. Whether it did is read from the
 * pipeline journal (`feedback.delivered` under the run's delivery key).
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { Effect } from 'effect';

import { saveAgentState, type AgentState } from '../agents/agent-state.js';
import { PAN_DIRNAME, WORKSPACE_RUNTIME_DIRNAME } from '../pan-dir/types.js';
import { isSameBlocker, type BlockingFinding } from '../review-findings.js';
import { feedbackAlreadyDelivered, reviewFeedbackKey } from './feedback-delivery-record.js';
import { blockingFindingsForRun } from './review-convergence.js';

export interface ReviewRound {
  runId: string;
  findings: BlockingFinding[];
}

function reviewRootFor(workspacePath: string): string | null {
  for (const root of [
    join(workspacePath, PAN_DIRNAME, 'review'),
    join(workspacePath, WORKSPACE_RUNTIME_DIRNAME, 'review'),
  ]) {
    if (existsSync(root)) return root;
  }
  return null;
}

/** Every review run directory in a workspace, oldest first. */
function listReviewRunDirs(workspacePath: string): string[] {
  const root = reviewRootFor(workspacePath);
  if (!root) return [];
  try {
    return readdirSync(root)
      .filter((name) => /^agent-.*-review-/.test(name))
      .map((name) => ({ path: join(root, name), mtime: statSync(join(root, name)).mtime.getTime() }))
      .sort((a, b) => a.mtime - b.mtime)
      .map((entry) => entry.path);
  } catch {
    return [];
  }
}

/**
 * The blockers of each completed review round, oldest first. Rounds with no readable report are skipped:
 * they carry no evidence either way.
 */
function reviewCycleSeries(workspacePath: string): ReviewRound[] {
  return listReviewRunDirs(workspacePath).flatMap((runDir) => {
    const findings = blockingFindingsForRun(runDir);
    return findings === null ? [] : [{ runId: basename(runDir), findings }];
  });
}

/** A blocker of the newest round that the author was told about before. */
export interface RepeatedBlocker {
  heading: string;
  /** The earlier round, newest first, whose verdict reached the author. */
  runId: string;
}

export interface ReviewConvergence {
  converging: boolean;
  /** Empty while the loop converges. */
  repeated: RepeatedBlocker[];
}

/**
 * Is the review loop making progress? Only the rounds after the last approval are judged (PAN-4993):
 * blockers found after one come from new code. `runId` names the round whose verdict is judged; without
 * it, or when it left no report, that is the newest one.
 */
export function assessReviewConvergence(workspacePath: string | undefined, issueId: string, runId?: string): ReviewConvergence {
  if (!workspacePath) return { converging: true, repeated: [] };
  const all = reviewCycleSeries(workspacePath);
  const named = runId ? all.findIndex((round) => round.runId === runId) : -1;
  const rounds = named === -1 ? all : all.slice(0, named + 1);
  const episode = rounds.slice(rounds.findLastIndex((round) => round.findings.length === 0) + 1);
  const newest = episode.at(-1);
  if (!newest || episode.length < 2) return { converging: true, repeated: [] };

  const told = episode.slice(0, -1).reverse()
    .filter((round) => feedbackAlreadyDelivered(workspacePath, reviewFeedbackKey(issueId, `run:${round.runId}`)));
  const repeated = newest.findings.flatMap((finding) => {
    const before = told.find((round) => round.findings.some((earlier) => isSameBlocker(earlier, finding)));
    return before ? [{ heading: finding.heading, runId: before.runId }] : [];
  });
  return { converging: repeated.length === 0, repeated };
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
