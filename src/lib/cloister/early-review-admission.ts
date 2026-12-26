/**
 * PAN-7335: what the verdict command needs to know about an early review
 * (`early-review.ts`): its record on disk, and the answer of its verification.
 * Files and paths only, so `pan admin specialists done` loads nothing else.
 *
 * Both files lie under `<OVERDECK_HOME>/verification-workers/<issue>`, outside
 * every workspace: an agent cannot write them from its worktree.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { HeadAnchor } from '../git-utils.js';
import { getOverdeckHome } from '../paths.js';
import type { VerificationRunnerOutcome } from './verification-types.js';

export interface EarlyReview {
  issueId: string;
  workspacePath: string;
  /** The heads the reviewer reads; a composite anchor with several repositories. */
  head: HeadAnchor;
  runId: string;
  startedAt: string;
  /** When a retry of the verification took the reviewer over (`early-review.ts`). */
  keptAt?: string;
  /** The reviewer could not be started; the review starts after verification, as without an early start. */
  startFailed?: true;
}

export function verificationWorkerDir(issueId: string): string {
  return join(getOverdeckHome(), 'verification-workers', issueId.toLowerCase().replace(/[^a-z0-9-]/g, '-'));
}

const earlyReviewPath = (issueId: string): string => join(verificationWorkerDir(issueId), 'early-review.json');

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function readEarlyReview(issueId: string): EarlyReview | null {
  const early = readJson(earlyReviewPath(issueId));
  return early && ['runId', 'head', 'workspacePath', 'startedAt'].every((key) => typeof early[key] === 'string')
    ? early as unknown as EarlyReview
    : null;
}

export function writeEarlyReview(early: EarlyReview): void {
  const path = earlyReviewPath(early.issueId);
  mkdirSync(verificationWorkerDir(early.issueId), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(early, null, 2)}\n`);
  renameSync(temp, path);
}

/** The answer of the workspace's newest verification run; null while it runs. */
export function verificationResultFor(issueId: string, workspacePath: string): VerificationRunnerOutcome | null {
  const state = readJson(join(verificationWorkerDir(issueId), 'state.json'));
  return state?.['workspacePath'] === workspacePath && typeof state['resultPath'] === 'string'
    ? readJson(state['resultPath']) as VerificationRunnerOutcome | null
    : null;
}

/**
 * Whether a reviewer's verdict may be recorded now, or is held until the
 * verification of its commit passes. A review that started after verification has
 * no early start, so it is recorded.
 */
export function admitVerdict(issueId: string, runId: string | undefined): 'record' | 'hold' {
  const early = readEarlyReview(issueId);
  if (!early || early.runId !== runId) return 'record';
  const outcome = verificationResultFor(issueId, early.workspacePath)?.outcome;
  return outcome === 'passed' || outcome === 'skipped' ? 'record' : 'hold';
}

/** A claim whose owner died is free again after this long: twice what recording may take. */
const CLAIM_EXPIRES_MS = 10 * 60_000;

/**
 * Take a held verdict to record it. The reviewer that saw verification pass while
 * it saved the verdict, and the dashboard that saw the same pass, would both
 * post it; only one gets the claim.
 */
export function claimHeldVerdict(issueId: string, heldAt: string, now = Date.now()): boolean {
  const path = join(verificationWorkerDir(issueId), `verdict-${Date.parse(heldAt)}.claim`);
  const take = (): boolean => {
    try {
      writeFileSync(path, String(now), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  };
  if (take()) return true;
  try {
    if (now - Number(readFileSync(path, 'utf8')) < CLAIM_EXPIRES_MS) return false;
    rmSync(path, { force: true });
  } catch {
    return false;
  }
  return take();
}
