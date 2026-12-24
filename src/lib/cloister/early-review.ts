/**
 * PAN-7335: the review that runs beside verification.
 *
 * The verification worker signals once the PR-head and target-branch syncs, the
 * test-skip gate and the plan-integrity gate have passed
 * (`onQuickChecksPassed`). The review door then pushes and starts the reviewer,
 * instead of after the type-check and the queue for it.
 *
 * A verdict still counts only for a commit whose verification passed. The merge
 * gate checks approval, CI and mergeability, not verification, so the verdict
 * itself has to wait: `pan admin specialists done review` asks
 * {@link admitVerdict}, and a verdict that is early is saved
 * (`held-review-verdict.ts`) and recorded when verification passes. The answer
 * comes from the worker's result under `<OVERDECK_HOME>/verification-workers`,
 * never from the workspace journal, which the work agent can write.
 *
 * `early-review.json` beside the worker state names the run and the head. It is
 * the durable "already started for this head": a restarted dashboard or a
 * retried verification does not start a second reviewer over a running one.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { snapshotWorkspaceHeads, type HeadAnchor } from '../git-utils.js';
import { pendingHeldVerdict, recordHeldVerdict } from './held-review-verdict.js';
import { appendPipelineEntry, readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import { deriveReviewRunHead8 } from './review-run-head.js';
import { clearVerificationDispatchOwed, verificationResultFor, verificationWorkerDir } from './verification-worker-supervisor.js';

export interface EarlyReview {
  issueId: string;
  workspacePath: string;
  /** The heads the reviewer reads; a composite anchor with several repositories. */
  head: HeadAnchor;
  runId: string;
  startedAt: string;
  /** The reviewer could not be started; the review starts after verification, as without an early start. */
  startFailed?: true;
}

export interface EarlyReviewDeps {
  isAlive: (agentId: string) => Promise<LivenessVerdict>;
  readHead: (issueId: string, workspacePath: string) => Promise<HeadAnchor | undefined>;
  readRunHead8: (issueId: string, workspacePath: string) => Promise<string>;
  recordHeld: typeof recordHeldVerdict;
  stopReviewers: (issueId: string) => Promise<{ killed: string[]; failed: string[] }>;
}

const defaultDeps: EarlyReviewDeps = {
  isAlive: (agentId) => isAlive(agentId),
  readHead: (issueId, workspacePath) => snapshotWorkspaceHeads(issueId, workspacePath).catch(() => undefined),
  readRunHead8: deriveReviewRunHead8,
  recordHeld: recordHeldVerdict,
  stopReviewers: async (issueId) => (await import('./review-agent.js')).killAllReviewerSessions(undefined, issueId),
};

const earlyReviewPath = (issueId: string): string => join(verificationWorkerDir(issueId), 'early-review.json');

export function readEarlyReview(issueId: string): EarlyReview | null {
  try {
    const parsed = JSON.parse(readFileSync(earlyReviewPath(issueId), 'utf8')) as Partial<EarlyReview>;
    return typeof parsed.runId === 'string' && typeof parsed.head === 'string' && typeof parsed.workspacePath === 'string' && typeof parsed.startedAt === 'string'
      ? parsed as EarlyReview
      : null;
  } catch {
    return null;
  }
}

function writeEarlyReview(early: EarlyReview): void {
  const path = earlyReviewPath(early.issueId);
  mkdirSync(verificationWorkerDir(early.issueId), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(early, null, 2)}\n`);
  renameSync(temp, path);
}

/** The early review of the workspace's current head, or null. */
export async function earlyReviewAtHead(issueId: string, workspacePath: string, overrides: Partial<EarlyReviewDeps> = {}): Promise<EarlyReview | null> {
  const early = readEarlyReview(issueId);
  if (!early || early.startFailed || early.workspacePath !== workspacePath) return null;
  return await ({ ...defaultDeps, ...overrides }).readHead(issueId, workspacePath) === early.head ? early : null;
}

/** `answered-before`: its verdict or the operator's abort is older than the verification that runs now, so a new review was asked for. */
type EarlyReviewState = 'running' | 'held' | 'recorded' | 'stopped-by-operator' | 'answered-before' | 'dead';

function journalState(entries: readonly PipelineJournalEntry[], early: EarlyReview): Exclude<EarlyReviewState, 'running' | 'dead'> | null {
  if (pendingHeldVerdict(entries, early)) return 'held';
  const startedAt = Date.parse(early.startedAt);
  const answer = entries.findLastIndex((entry) => Date.parse(entry.at) >= startedAt
    && ((entry.type === 'review.verdict' && entry.data?.['runId'] === early.runId) || entry.type === 'review.aborted' || entry.type === 'review.halted'));
  if (answer === -1) return null;
  if (entries.slice(answer + 1).some((entry) => entry.type === 'verification.started')) return 'answered-before';
  return entries[answer]!.type === 'review.verdict' ? 'recorded' : 'stopped-by-operator';
}

async function stateOf(early: EarlyReview, deps: EarlyReviewDeps): Promise<EarlyReviewState> {
  const journaled = journalState(readPipelineJournal(early.workspacePath), early);
  if (journaled) return journaled;
  // Unknown is never death: a second reviewer over a live one is worse than a late one.
  const liveness = await deps.isAlive(`agent-${early.issueId.toLowerCase()}-review`).catch(() => null);
  return liveness && !liveness.alive && isConfirmedDead(liveness) ? 'dead' : 'running';
}

/**
 * Push the head and start its reviewer. Does nothing while the reviewer of this
 * head still runs or its verdict waits, so a retried verification keeps it.
 * Never throws: whatever fails here, the review starts after verification.
 */
export async function startEarlyReview(
  input: { issueId: string; workspacePath: string; mayStart: () => Promise<boolean>; push: () => Promise<void>; dispatch: () => Promise<boolean> },
  overrides: Partial<EarlyReviewDeps> = {},
): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  const { issueId, workspacePath } = input;
  try {
    const existing = await earlyReviewAtHead(issueId, workspacePath, deps);
    if (existing && ['running', 'held', 'stopped-by-operator'].includes(await stateOf(existing, deps))) return;
    if (!await input.mayStart()) return;

    await input.push();
    const [head, head8] = await Promise.all([deps.readHead(issueId, workspacePath), deps.readRunHead8(issueId, workspacePath)]);
    if (!head || head8 === 'unknown') return;
    const early: EarlyReview = { issueId, workspacePath, head, runId: `agent-${issueId.toLowerCase()}-review-${head8}`, startedAt: new Date().toISOString() };
    // Before the reviewer exists, so it can never give a verdict that is not held.
    writeEarlyReview(early);
    appendPipelineEntry(workspacePath, { type: 'review.started', issueId, source: 'request-review', data: { runId: early.runId, before: 'verification' } });
    const started = await input.dispatch().catch((error: unknown) => {
      console.warn(`[early-review] ${issueId}: the reviewer could not be started beside verification: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    });
    if (!started) writeEarlyReview({ ...early, startFailed: true });
  } catch (error) {
    console.warn(`[early-review] ${issueId}: the review starts after verification: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Verification passed: whether its head already has its review, so none is
 * dispatched. A verdict that waited is recorded now.
 */
export async function settleEarlyReview(issueId: string, workspacePath: string, overrides: Partial<EarlyReviewDeps> = {}): Promise<boolean> {
  const deps = { ...defaultDeps, ...overrides };
  const early = await earlyReviewAtHead(issueId, workspacePath, deps);
  if (!early) return false;
  const state = await stateOf(early, deps);
  if (state === 'dead' || state === 'answered-before') return false;
  clearVerificationDispatchOwed(issueId);
  if (state === 'held') await deps.recordHeld(early);
  return true;
}

/** Verification failed: its head gets no verdict, so its reviewer stops at once. */
export async function stopEarlyReview(issueId: string, workspacePath: string, overrides: Partial<EarlyReviewDeps> = {}): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  const early = await earlyReviewAtHead(issueId, workspacePath, deps);
  if (!early || await stateOf(early, deps) !== 'running') return;
  const { killed, failed } = await deps.stopReviewers(issueId);
  if (killed.length > 0) console.log(`[early-review] ${issueId}: verification failed, stopped ${killed.join(', ')}`);
  if (failed.length > 0) console.warn(`[early-review] ${issueId}: verification failed, but ${failed.join(', ')} could not be stopped; its verdict is refused`);
}

/**
 * Whether a reviewer's verdict may be recorded: `hold` until its commit's
 * verification is decided, `refuse` when that failed. A review that started
 * after verification has no early start, so it is recorded.
 */
export function admitVerdict(issueId: string, runId: string | undefined): 'record' | 'hold' | 'refuse' {
  const early = readEarlyReview(issueId);
  if (!early || early.runId !== runId) return 'record';
  switch (verificationResultFor(issueId, early.workspacePath)?.outcome) {
    case 'passed':
    case 'skipped': return 'record';
    case 'failed': return 'refuse';
    default: return 'hold';
  }
}
