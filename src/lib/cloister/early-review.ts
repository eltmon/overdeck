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
 * `admitVerdict` (`early-review-admission.ts`), and a verdict that is early is saved
 * (`held-review-verdict.ts`) and recorded when verification passes. The answer
 * comes from the worker's result under `<OVERDECK_HOME>/verification-workers`,
 * never from the workspace journal, which the work agent can write.
 *
 * `early-review.json` beside the worker state names the run and the head. An early
 * review belongs to one verification, the one it was started in. A restarted
 * dashboard finds it there. Only Overdeck's own retry of a verification that
 * decided nothing takes it over ({@link keepable}). Whoever asks for a review again
 * gets a new one: a reviewer's pane stays open after its turn (PAN-1131), so a
 * live pane never says that a review is still going on.
 *
 * When the verification fails, the reviewer is stopped, also when it only waited
 * for this retry, and also when the retry moved the commit (PAN-7428). A review
 * that somebody else has started since is never stopped.
 */
import { getAgentState } from '../agents/agent-state-read.js';
import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { snapshotWorkspaceHeads, type HeadAnchor } from '../git-utils.js';
import { withReviewLifecycleGuard } from '../review-lifecycle-guard.js';
import { readEarlyReview, writeEarlyReview, type EarlyReview } from './early-review-admission.js';
import { pendingHeldVerdict, recordHeldVerdict } from './held-review-verdict.js';
import { appendPipelineEntry, readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import { deriveReviewRunHead8 } from './review-run-head.js';
import { listReviewRunRecords, newestDispatch } from './review-run-records.js';
import { clearVerificationDispatchOwed } from './verification-worker-supervisor.js';

export interface EarlyReviewDeps {
  isAlive: (agentId: string) => Promise<LivenessVerdict>;
  readHead: (issueId: string, workspacePath: string) => Promise<HeadAnchor | undefined>;
  readRunHead8: (issueId: string, workspacePath: string) => Promise<string>;
  recordHeld: typeof recordHeldVerdict;
  /** The run the issue's reviewer works on, by the server's record and by its own state; undefined where one does not say. */
  reviewedRuns: (issueId: string) => Array<string | undefined>;
  /** `mayStop` is asked again directly before each reviewer is closed. */
  stopReviewers: (issueId: string, mayStop: () => boolean) => Promise<{ killed: string[]; failed: string[] }>;
}

function known<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}

const defaultDeps: EarlyReviewDeps = {
  isAlive: (agentId) => isAlive(agentId),
  readHead: (issueId, workspacePath) => snapshotWorkspaceHeads(issueId, workspacePath).catch(() => undefined),
  readRunHead8: deriveReviewRunHead8,
  recordHeld: recordHeldVerdict,
  reviewedRuns: (issueId) => [
    known(() => newestDispatch(listReviewRunRecords(issueId))?.record.runId),
    known(() => getAgentState(`agent-${issueId.toLowerCase()}-review`)?.reviewRunId),
  ],
  stopReviewers: async (issueId, mayStop) => (await import('./review-agent.js')).killAllReviewerSessions(undefined, issueId, mayStop),
};

function startedEarlyReview(issueId: string, workspacePath: string): EarlyReview | null {
  const early = readEarlyReview(issueId);
  return early && !early.startFailed && early.workspacePath === workspacePath ? early : null;
}

async function earlyReviewAtHead(issueId: string, workspacePath: string, deps: Pick<EarlyReviewDeps, 'readHead'>): Promise<EarlyReview | null> {
  const early = startedEarlyReview(issueId, workspacePath);
  return early && await deps.readHead(issueId, workspacePath) === early.head ? early : null;
}

const isStart = (entry: PipelineJournalEntry): boolean => entry.type === 'verification.started' && entry.source === 'request-review';

/** Whether the review was started in, or taken over by, the newest verification. */
function belongsToNewest(entries: readonly PipelineJournalEntry[], early: EarlyReview): boolean {
  const newest = entries.findLast(isStart);
  return !newest || Date.parse(early.keptAt ?? early.startedAt) >= Date.parse(newest.at);
}

/** The early review of this head and of its newest verification, or null. */
export async function currentEarlyReview(issueId: string, workspacePath: string, overrides: Partial<EarlyReviewDeps> = {}): Promise<EarlyReview | null> {
  const early = await earlyReviewAtHead(issueId, workspacePath, { ...defaultDeps, ...overrides });
  return early && belongsToNewest(readPipelineJournal(workspacePath), early) ? early : null;
}

/** What a review run does or suffers, as the readers of the journal's last step know it. */
const REVIEW_STEPS: ReadonlySet<string> = new Set([
  'review.dispatched', 'review.redispatched', 'review.verdict', 'review.verdict-deferred', 'review.verdict-refused',
  'review.verdict-replay-gave-up', 'review.synthesis-gave-up', 'review.aborted', 'review.halted',
]);

/**
 * The last step of this head's early review, when the `verification.passed` after
 * it is the journal's tail. The recoveries judge an issue by its last step, and
 * after an early start the pass hides it: an operator's abort, dead convoy lanes,
 * a verdict the forge did not take. They read this one instead, as if the pass
 * had come first. Null when the early run has no step of its own.
 */
export async function reviewStepBehindPass(issueId: string, workspacePath: string, tail: PipelineJournalEntry): Promise<PipelineJournalEntry | null> {
  if (tail.type !== 'verification.passed' || tail.source !== 'request-review') return null;
  const early = await currentEarlyReview(issueId, workspacePath);
  if (!early) return null;
  const startedAt = Date.parse(early.startedAt);
  return readPipelineJournal(workspacePath).findLast((entry) => REVIEW_STEPS.has(entry.type) && Date.parse(entry.at) >= startedAt) ?? null;
}

/** `ended`: it gave no verdict that can still count, so the commit needs a new review. */
type EarlyReviewState = 'running' | 'held' | 'recorded' | 'stopped-by-operator' | 'ended';

async function stateOf(early: EarlyReview, deps: EarlyReviewDeps): Promise<EarlyReviewState> {
  const entries = readPipelineJournal(early.workspacePath);
  if (pendingHeldVerdict(entries, early)) return 'held';
  const startedAt = Date.parse(early.startedAt);
  const answer = entries.findLast((entry) => Date.parse(entry.at) >= startedAt && (
    (['review.verdict', 'review.verdict-replay-gave-up'].includes(entry.type) && entry.data?.['runId'] === early.runId)
    || entry.type === 'review.aborted' || entry.type === 'review.halted'
  ));
  if (answer) return answer.type === 'review.verdict' ? 'recorded' : answer.type === 'review.verdict-replay-gave-up' ? 'ended' : 'stopped-by-operator';
  // Unknown is never death: a second reviewer over a live one is worse than a late one.
  const liveness = await deps.isAlive(`agent-${early.issueId.toLowerCase()}-review`).catch(() => null);
  return liveness && !liveness.alive && isConfirmedDead(liveness) ? 'ended' : 'running';
}

/** Whether a verification was decided since the review started. A red CI run alone decides nothing. */
function decidedSince(entries: readonly PipelineJournalEntry[], early: EarlyReview): boolean {
  const startedAt = Date.parse(early.startedAt);
  return entries.some((entry) => Date.parse(entry.at) >= startedAt
    && (entry.type === 'verification.passed' || (entry.type === 'verification.failed' && entry.data?.['via'] !== 'ci')));
}

/** Whether a retried verification may take the review over: it has no answer, and no verification of its commit was decided since it started. */
async function keepable(early: EarlyReview, deps: EarlyReviewDeps): Promise<boolean> {
  const state = await stateOf(early, deps);
  return state === 'held' || (state === 'running' && !decidedSince(readPipelineJournal(early.workspacePath), early));
}

/**
 * Push the head and start its reviewer. `retry`: Overdeck verifies again what it
 * could not decide, so a reviewer that still works on this commit is kept. A
 * verdict that waits is kept in any case. Never throws: whatever fails here, the
 * review starts after verification.
 */
export async function startEarlyReview(
  input: { issueId: string; workspacePath: string; retry: boolean; mayStart: () => Promise<boolean>; push: () => Promise<void>; dispatch: () => Promise<boolean> },
  overrides: Partial<EarlyReviewDeps> = {},
): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  const { issueId, workspacePath } = input;
  try {
    if (await currentEarlyReview(issueId, workspacePath, deps)) return;
    const earlier = await earlyReviewAtHead(issueId, workspacePath, deps);
    if (earlier && await keepable(earlier, deps) && (input.retry || await stateOf(earlier, deps) === 'held')) {
      writeEarlyReview({ ...earlier, keptAt: new Date().toISOString() });
      return;
    }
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
  const early = await currentEarlyReview(issueId, workspacePath, deps);
  if (!early) return false;
  const state = await stateOf(early, deps);
  if (state === 'ended') return false;
  clearVerificationDispatchOwed(issueId);
  // Not awaited: the door takes no new request for the issue while this runs, and the author may push a fix at once.
  if (state === 'held') void deps.recordHeld(early);
  return true;
}

/**
 * Verification failed: the commit it was for gets no verdict, so its reviewer stops at once.
 *
 * Every start of a review in this process holds the guard, so none can begin between the question whose review runs and
 * the stop. The deacon process has its own guard; for it, `mayStop` is asked again directly before each close.
 */
export async function stopEarlyReview(issueId: string, workspacePath: string, overrides: Partial<EarlyReviewDeps> = {}): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  await withReviewLifecycleGuard(issueId, async () => {
    const early = startedEarlyReview(issueId, workspacePath);
    if (!early || await stateOf(early, deps) !== 'running') return;
    const entries = readPipelineJournal(workspacePath);
    // The newest verification has journaled its own failure by now; only what was decided before it says that the review was over.
    if (!belongsToNewest(entries, early) && decidedSince(entries.slice(0, entries.findLastIndex(isStart)), early)) return;
    // The verification merges the target branch before its checks, so its commit may be another one than the review's.
    const sameCommit = await deps.readHead(issueId, workspacePath) === early.head;
    const mayStop = (): boolean => deps.reviewedRuns(issueId).every((run) => run === early.runId || (sameCommit && run === undefined));
    if (!mayStop()) return;
    const { killed, failed } = await deps.stopReviewers(issueId, mayStop);
    if (killed.length > 0) console.log(`[early-review] ${issueId}: verification failed, stopped ${killed.join(', ')}`);
    if (failed.length > 0) console.warn(`[early-review] ${issueId}: verification failed, but ${failed.join(', ')} could not be stopped; its verdict is not recorded`);
  });
}
