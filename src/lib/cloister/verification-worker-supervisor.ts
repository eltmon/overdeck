import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { access, readdir, readFile } from 'node:fs/promises';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';
import { basename, join } from 'node:path';

import { withConcurrencyLimit } from '../concurrency.js';
import { loadConfigSync } from '../config-yaml/load.js';
import { getOverdeckHome, packageRoot } from '../paths.js';
import { snapshotWorkspaceHeads, type HeadAnchor } from '../git-utils.js';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { verificationWorkerDir } from './early-review-admission.js';
import { lastPipelineEntry } from './pipeline-journal.js';
import { primaryShaFromAnchor } from './verified-head.js';
import { classifyWorkspaceVerificationHead, isSameVerificationHead } from './verification-head.js';
import type { VerificationRunnerOptions, VerificationRunnerOutcome, WorkspaceInfo } from './verification-types.js';
import { buildVerificationWorkerLaunch, launchVerificationWorker } from './verification-worker-launcher.js';
import { syncWorkspaceRootsToPrHead } from './workspace-pr-head-sync.js';

type SupervisedOptions = Pick<VerificationRunnerOptions, 'syncTargetBranch' | 'skipPlanChecklist'>;
type QuickChecksPassed = VerificationRunnerOptions['onQuickChecksPassed'];

export type WorkerState = {
  runId: string;
  issueId: string;
  workspacePath: string;
  pid: number;
  startedAt: string;
  resultPath: string;
  phase: 'queued' | 'running';
  admittedAt: string | null;
  headAnchor?: HeadAnchor;
  systemdUnit?: string;
  currentGate?: string;
  currentAttempt?: number;
  /** PAN-4532: the door that launched the worker (`request-review`, `review`, `merge-verify`). */
  logPrefix?: string;
  /** PAN-4532: the options the worker runs with; a result is adopted only for the same options. */
  options?: SupervisedOptions;
  /** PAN-4532: when a waiter took this run's result. A result is consumed at most once. */
  resultConsumedAt?: string;
  /**
   * PAN-4622: a `request-review` pass was taken but review is not dispatched
   * yet. `head` is the workspace head when the pass was taken, the head the
   * door pushes. Written with `resultConsumedAt`, cleared once review spawns.
   */
  dispatchOwed?: { head: HeadAnchor; takenAt: string };
  /** PAN-7335: only the slow gates are left, so the review may start (`early-review.ts`). */
  reviewableAt?: string;
};

const POLL_MS = 250;
const STATE_READ_CONCURRENCY = 16;
const MAX_RUN_MS = 65 * 60 * 1000;
const WORKER_EXIT_POLL_MS = 50;
const WORKER_EXIT_GRACE_MS = 1_000;

function statePath(issueId: string): string {
  return join(verificationWorkerDir(issueId), 'state.json');
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Kill an expired worker and its gate children. The worker is spawned
 * detached, so it leads its own process group — signal the group first so a
 * mid-gate `npm`/`bun` child dies with it, falling back to the bare pid.
 * Wait for the worker to exit before returning so timeout recovery cannot
 * overlap a fresh verification run with the expired worker.
 */
async function killWorkerProcessGroup(pid: number): Promise<boolean> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      process.kill(-pid, signal);
    } catch {
      try { process.kill(pid, signal); } catch { /* already gone */ }
    }
    const deadline = Date.now() + WORKER_EXIT_GRACE_MS;
    while (isProcessAlive(pid) && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, WORKER_EXIT_POLL_MS));
    }
    if (!isProcessAlive(pid)) return true;
  }
  return false;
}

export function readVerificationWorkerState(issueId: string): WorkerState | null {
  try {
    return parseWorkerState(readFileSync(statePath(issueId), 'utf8'), issueId);
  } catch {
    return null;
  }
}

function parseWorkerState(content: string, issueId: string): WorkerState | null {
  try {
    const parsed = JSON.parse(content) as Partial<WorkerState>;
    if (
      typeof parsed.issueId !== 'string' || parsed.issueId.toUpperCase() !== issueId.toUpperCase()
      || !Number.isInteger(parsed.pid)
      || typeof parsed.runId !== 'string'
      || typeof parsed.workspacePath !== 'string'
      || typeof parsed.startedAt !== 'string'
      || typeof parsed.resultPath !== 'string'
    ) return null;
    return {
      ...parsed,
      runId: parsed.runId,
      issueId,
      workspacePath: parsed.workspacePath,
      pid: parsed.pid!,
      startedAt: parsed.startedAt,
      resultPath: parsed.resultPath,
      phase: parsed.phase === 'queued' ? 'queued' : 'running',
      admittedAt: parsed.admittedAt === undefined ? parsed.startedAt : parsed.admittedAt,
    };
  } catch {
    return null;
  }
}

export function isVerificationWorkerActive(issueId: string): boolean {
  const state = readVerificationWorkerState(issueId);
  return !!state && isProcessAlive(state.pid) && !existsSync(state.resultPath);
}

/**
 * PAN-4532: workers launched by `logPrefix` that a restarted dashboard should
 * re-attach to — still running with no result, or finished with a result no
 * waiter consumed. An `error` result is never adopted. PAN-4622: a consumed
 * pass whose review dispatch is still owed is listed too.
 */
export async function listAdoptableVerificationWorkers(logPrefix: string): Promise<WorkerState[]> {
  const root = join(getOverdeckHome(), 'verification-workers');
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return [];
  }
  // PAN-7176: over a thousand folders at a start, so nothing on this path reads synchronously.
  const found = await withConcurrencyLimit(entries.map((entry) => async (): Promise<WorkerState | null> => {
    let state: WorkerState | null;
    try {
      const content = await readFile(join(root, entry, 'state.json'), 'utf8');
      const { issueId } = JSON.parse(content) as { issueId?: unknown };
      if (typeof issueId !== 'string' || basename(verificationWorkerDir(issueId)) !== entry) return null;
      state = parseWorkerState(content, issueId);
    } catch {
      return null;
    }
    if (!state || state.logPrefix !== logPrefix) return null;
    const finished = await access(state.resultPath).then(() => true, () => false);
    if (!finished) return isProcessAlive(state.pid) ? state : null;
    if (state.resultConsumedAt && !state.dispatchOwed) return null;
    const result = await readFile(state.resultPath, 'utf8').then((content) => JSON.parse(content) as VerificationRunnerOutcome).catch(() => null);
    if (!state.resultConsumedAt) return result && result.outcome !== 'error' ? state : null;
    return result?.outcome === 'passed' ? state : null;
  }), STATE_READ_CONCURRENCY);
  return found.filter((state): state is WorkerState => state !== null);
}

/**
 * PAN-5342 (WI-5): verification workers still running with no result — the
 * server-side writers a shutdown drain waits for. Same directory walk as
 * {@link listAdoptableVerificationWorkers}, any launching door.
 */
export function listActiveVerificationWorkers(): WorkerState[] {
  const root = join(getOverdeckHome(), 'verification-workers');
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  const active: WorkerState[] = [];
  for (const entry of entries) {
    let issueId: unknown;
    try {
      issueId = (JSON.parse(readFileSync(join(root, entry, 'state.json'), 'utf8')) as { issueId?: unknown }).issueId;
    } catch {
      continue;
    }
    if (typeof issueId !== 'string' || basename(verificationWorkerDir(issueId)) !== entry) continue;
    if (!isVerificationWorkerActive(issueId)) continue;
    const state = readVerificationWorkerState(issueId);
    if (state) active.push(state);
  }
  return active;
}

function writeJsonAtomic(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, path);
}

function verificationWorkerDeadline(state: WorkerState): number | null {
  if (state.phase !== 'running' || !state.admittedAt) return null;
  const admittedAt = Date.parse(state.admittedAt);
  return Number.isFinite(admittedAt) ? admittedAt + MAX_RUN_MS : null;
}

export function markVerificationWorkerAdmissionPhase(
  issueId: string,
  update: {
    phase: 'queued' | 'running';
    gateName: string;
    attempt: number;
    admittedAt?: string;
  },
): void {
  const state = readVerificationWorkerState(issueId);
  if (!state || state.pid !== process.pid) return;
  writeJsonAtomic(statePath(issueId), {
    ...state,
    phase: update.phase,
    admittedAt: update.phase === 'running' ? update.admittedAt ?? null : null,
    currentGate: update.gateName,
    currentAttempt: update.attempt,
  });
}

/** PAN-7335: the worker's signal to {@link waitForResult}. Never throws: without it the review starts after the pass. */
export function markVerificationWorkerReviewable(issueId: string, runId: string): void {
  const state = readVerificationWorkerState(issueId);
  if (!state || state.runId !== runId) return;
  try {
    writeJsonAtomic(statePath(issueId), { ...state, reviewableAt: new Date().toISOString() });
  } catch (err) {
    console.warn(`[verification-supervisor] ${issueId}: could not signal that the review may start:`, err);
  }
}

/**
 * Record that `runId`'s result has a consumer, unless a newer run replaced the
 * state. Returns whether the consumption is on disk: adoption uses the result
 * only then, so a failed write can never let one result dispatch twice.
 * PAN-4622: a `request-review` pass also records `dispatchOwed` in the same
 * write, so no restart can land between the two. The marker is written only
 * for a head the worker verified (`verifiedOwedHead`).
 */
async function markResultConsumed(
  state: Pick<WorkerState, 'issueId' | 'runId' | 'workspacePath' | 'logPrefix'>,
  result: VerificationRunnerOutcome,
): Promise<boolean> {
  const owesDispatch = result.outcome === 'passed' && state.logPrefix === 'request-review';
  const head = owesDispatch ? await verifiedOwedHead(state.issueId, state.workspacePath) : undefined;
  const current = readVerificationWorkerState(state.issueId);
  if (!current || current.runId !== state.runId) return false;
  const now = new Date().toISOString();
  try {
    writeJsonAtomic(statePath(state.issueId), {
      ...current,
      resultConsumedAt: now,
      ...(head ? { dispatchOwed: { head, takenAt: now } } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * PAN-4622: the workspace head, if it is the head the worker journalled in its
 * `verification.passed` (primary head8). An agent commit that landed between
 * the pass and the take is unverified, so it gets no marker, and neither does
 * a head that cannot be read or a journal whose last verification entry is
 * not a pass.
 */
async function verifiedOwedHead(issueId: string, workspacePath: string): Promise<HeadAnchor | undefined> {
  const head = await snapshotWorkspaceHeads(issueId, workspacePath).catch(() => undefined);
  const pass = lastPipelineEntry(workspacePath, 'verification.');
  if (!head || pass?.type !== 'verification.passed') return undefined;
  const sha = primaryShaFromAnchor(head, resolveWorkspaceRepoRoots(issueId, workspacePath)[0]?.repoKey);
  return sha?.slice(0, 8) === pass.data?.['head'] ? head : undefined;
}

/**
 * PAN-4622: review for the owed pass has spawned, so a restart owes nothing.
 * Called first thing after a successful spawn: a marker left behind would make
 * the next boot dispatch the same head again.
 */
export function clearVerificationDispatchOwed(issueId: string): void {
  const state = readVerificationWorkerState(issueId);
  if (!state?.dispatchOwed) return;
  const { dispatchOwed: _cleared, ...rest } = state;
  try {
    writeJsonAtomic(statePath(issueId), rest);
  } catch (err) {
    console.warn(`[verification-supervisor] ${issueId}: could not clear the owed review dispatch:`, err);
  }
}

/** PAN-4622: the head of a pass whose review dispatch is still owed, if any. */
export function readVerificationDispatchOwed(issueId: string): WorkerState['dispatchOwed'] | null {
  return readVerificationWorkerState(issueId)?.dispatchOwed ?? null;
}

function readResult(path: string): VerificationRunnerOutcome | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as VerificationRunnerOutcome;
  } catch {
    return null;
  }
}

async function waitForResult(state: WorkerState, onQuickChecksPassed?: QuickChecksPassed): Promise<VerificationRunnerOutcome> {
  let signalled = false;
  for (;;) {
    if (existsSync(state.resultPath)) {
      const result = JSON.parse(readFileSync(state.resultPath, 'utf8')) as VerificationRunnerOutcome;
      // Fail closed: a result whose consumption is not on disk could be
      // adopted again after a restart, so this waiter does not use it. The
      // next request adopts it once the write succeeds. A newer run that
      // replaced the state owns the issue now, and this result is not adoptable.
      if (!await markResultConsumed(state, result) && readVerificationWorkerState(state.issueId)?.runId === state.runId) {
        return { outcome: 'error', message: `Verification worker ${state.pid} finished, but its result could not be recorded as consumed; re-request review to use it` };
      }
      return result;
    }
    if (!isProcessAlive(state.pid)) {
      return { outcome: 'error', message: `Verification worker ${state.pid} exited before writing a result` };
    }
    const current = readVerificationWorkerState(state.issueId) ?? state;
    if (!signalled && current.runId === state.runId && current.reviewableAt) {
      signalled = true;
      onQuickChecksPassed?.();
    }
    const deadline = verificationWorkerDeadline(current);
    if (deadline !== null && Date.now() >= deadline) {
      // PAN-3674 follow-up: kill the expired worker — it outlived its budget.
      // Leaving it alive stranded PAN-3668 on 2026-08-13: every later attempt
      // re-joined the zombie registration and instantly re-failed on the same
      // deadline, and no fresh worker ever started.
      await killWorkerProcessGroup(state.pid);
      return { outcome: 'error', message: `Verification worker ${state.pid} exceeded ${MAX_RUN_MS}ms after CPU admission` };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
  }
}

const activeSupervisorRuns = new Map<string, Promise<VerificationRunnerOutcome>>();

/**
 * PAN-4527: is `existing` still verifying `headAnchor`? Review verification
 * moves HEAD with its own target-branch sync merge, and that still counts as
 * the launch head; an agent commit since launch does not. Merge verification
 * never syncs, so only its exact anchor counts.
 */
async function workerVerifiesHead(
  existing: WorkerState,
  issueId: string,
  workspacePath: string,
  headAnchor: HeadAnchor | undefined,
  options: SupervisedOptions,
): Promise<boolean> {
  const relation = await classifyWorkspaceVerificationHead(issueId, workspacePath, existing.headAnchor, headAnchor);
  return options.syncTargetBranch === false ? relation === 'same' : isSameVerificationHead(relation);
}

function sameOptions(a: SupervisedOptions | undefined, b: SupervisedOptions): boolean {
  return (a?.syncTargetBranch !== false) === (b.syncTargetBranch !== false)
    && !!a?.skipPlanChecklist === !!b.skipPlanChecklist;
}

/**
 * PAN-4532: a finished result nobody consumed — its waiter died with the
 * previous dashboard process — is the answer for the same head, so it is
 * adopted instead of re-running every gate. An `error` result is not adopted.
 */
async function adoptUnconsumedResult(
  existing: WorkerState,
  issueId: string,
  workspacePath: string,
  headAnchor: HeadAnchor | undefined,
  options: SupervisedOptions,
): Promise<VerificationRunnerOutcome | null> {
  if (existing.resultConsumedAt || existing.workspacePath !== workspacePath || !existsSync(existing.resultPath)) return null;
  if (!existing.options || !sameOptions(existing.options, options)) return null;
  const result = readResult(existing.resultPath);
  if (!result || result.outcome === 'error') return null;
  if (!await workerVerifiesHead(existing, issueId, workspacePath, headAnchor, options)) return null;
  // An unrecorded consumption falls back to a fresh run, never a second use.
  return await markResultConsumed(existing, result) ? result : null;
}

/**
 * PAN-4622: a pass was taken but its review never dispatched (the dashboard
 * died in between, or the spawn did not happen). On the same head with the
 * same options, the pass is still the answer, so no gate runs again. A head
 * that moved is a new request: the marker is cleared and the normal path runs.
 */
async function resumeOwedDispatch(
  existing: WorkerState,
  workspacePath: string,
  headAnchor: HeadAnchor | undefined,
  options: SupervisedOptions,
): Promise<VerificationRunnerOutcome | null> {
  const owed = existing.dispatchOwed;
  if (!owed || existing.workspacePath !== workspacePath || !sameOptions(existing.options, options)) return null;
  const result = readResult(existing.resultPath);
  if (result?.outcome !== 'passed') return null;
  if (headAnchor === owed.head) return result;
  clearVerificationDispatchOwed(existing.issueId);
  return null;
}

/**
 * PAN-5619 (FR-4): an earlier result is the answer only for the PR head. The
 * runner moves the workspace to the PR head (PAN-4810), but the reuse paths
 * above answer before any runner starts, so a workspace left behind by commits
 * pushed from elsewhere (a handoff worktree) matched its own stale head,
 * "passed", and the push was refused as a non-fast-forward. Move it first with
 * the same rule. Never while a worker runs: that would move HEAD under its
 * gates. Returns true when the workspace could not be moved (diverged, dirty,
 * fetch failed); then no earlier result is reused, and a fresh run reports
 * the refusal as its `sync-target-branch` failure.
 */
async function syncBeforeReusingResult(
  existing: WorkerState | null,
  issueId: string,
  workspacePath: string,
  logPrefix: string,
  options: SupervisedOptions,
): Promise<boolean> {
  // Both reuse paths need the worker's result on disk, and a worker writes it
  // only after its gates finish: no result means nothing to reuse, or a
  // worker still running.
  if (!existing || options.syncTargetBranch === false) return false;
  if (existing.workspacePath !== workspacePath || !existsSync(existing.resultPath)) return false;
  const refused = await syncWorkspaceRootsToPrHead(issueId, workspacePath, logPrefix);
  if (refused.length === 0) return false;
  console.log(`[${logPrefix}] ${issueId}: the workspace is not at the PR head — not reusing an earlier verification result`);
  return true;
}

/** PAN-4531: fresh workers started for a head that moved under verification, before giving up. */
const MAX_SUPERSEDED_RESTARTS = 3;

/**
 * PAN-4531: a run the agent's commit superseded restarts on the new head, so
 * the waiting door gets the verdict for the head it will push. Past the bound
 * the door gets a plain `deferred`.
 */
async function runSupervisedVerificationInternal(
  issueId: string,
  workspacePath: string,
  workspaceInfo: WorkspaceInfo,
  logPrefix: string,
  options: SupervisedOptions,
  onQuickChecksPassed: QuickChecksPassed,
): Promise<VerificationRunnerOutcome> {
  let outcome = await runSupervisedVerificationOnce(issueId, workspacePath, workspaceInfo, logPrefix, options, onQuickChecksPassed);
  for (let restarts = 0; outcome.outcome === 'deferred' && outcome.superseded; restarts++) {
    if (restarts >= MAX_SUPERSEDED_RESTARTS) {
      return {
        outcome: 'deferred',
        reason: `${outcome.reason}; the head moved again after ${MAX_SUPERSEDED_RESTARTS} restarts, so verification waits for the next review request`,
      };
    }
    console.log(`[${logPrefix}] ${issueId}: ${outcome.reason} — restarting verification on the new head`);
    outcome = await runSupervisedVerificationOnce(issueId, workspacePath, workspaceInfo, logPrefix, options, onQuickChecksPassed);
  }
  return outcome;
}

async function runSupervisedVerificationOnce(
  issueId: string,
  workspacePath: string,
  workspaceInfo: WorkspaceInfo,
  logPrefix: string,
  options: SupervisedOptions,
  onQuickChecksPassed: QuickChecksPassed,
): Promise<VerificationRunnerOutcome> {
  const existing = readVerificationWorkerState(issueId);
  const notAtPrHead = await syncBeforeReusingResult(existing, issueId, workspacePath, logPrefix, options);
  // PAN-6944: a members snapshot throws on a missing member; the runner then fails that member by key.
  const headAnchor = await snapshotWorkspaceHeads(issueId, workspacePath).catch((err: unknown) => {
    if (hasRegisteredMembers(issueId)) return undefined;
    throw err;
  });
  const adopted = existing && !notAtPrHead ? await adoptUnconsumedResult(existing, issueId, workspacePath, headAnchor, options) : null;
  if (adopted) {
    console.log(`[${logPrefix}] Adopting the unconsumed ${adopted.outcome} result of verification worker ${existing!.pid} for ${issueId}`);
    return adopted;
  }
  const owed = existing && !notAtPrHead && logPrefix === 'request-review'
    ? await resumeOwedDispatch(existing, workspacePath, headAnchor, options)
    : null;
  if (owed) {
    console.log(`[${logPrefix}] ${issueId}: verification already passed on this head and review is still owed — dispatching without re-running the gates`);
    return owed;
  }
  // Never join a worker past its deadline: its result (if it ever lands) is
  // for a stale gate run, and waitForResult would re-fail on the same deadline
  // forever. Kill it and fall through to a fresh worker.
  if (existing && existing.workspacePath === workspacePath && isProcessAlive(existing.pid) && !existsSync(existing.resultPath)) {
    const existingDeadline = verificationWorkerDeadline(existing);
    // PAN-4527: join only a worker that is still verifying the requested head.
    const sameHead = await workerVerifiesHead(existing, issueId, workspacePath, headAnchor, options);
    const sameRun = sameHead && sameOptions(existing.options, options);
    if (sameRun && (existingDeadline === null || Date.now() < existingDeadline)) {
      console.log(`[${logPrefix}] Joining live verification worker ${existing.pid} for ${issueId}`);
      return waitForResult(existing, onQuickChecksPassed);
    }
    const reason = !sameHead ? 'for a different workspace HEAD' : !sameRun ? 'running with other options' : 'past its deadline';
    console.warn(`[${logPrefix}] Verification worker ${existing.pid} for ${issueId} is ${reason} — killing it and starting fresh`);
    if (!await killWorkerProcessGroup(existing.pid)) {
      return {
        outcome: 'error',
        message: `Verification worker ${existing.pid} is ${reason} but still alive; refusing to start an overlapping worker`,
      };
    }
  }

  const dir = verificationWorkerDir(issueId);
  mkdirSync(dir, { recursive: true });
  const runId = `${Date.now()}-${process.pid}`;
  const resultPath = join(dir, `result-${runId}.json`);
  const logPath = join(dir, `worker-${runId}.log`);
  const workerPath = process.env.OVERDECK_VERIFICATION_WORKER_PATH
    || join(packageRoot, 'dist', 'verification-worker.js');
  if (!existsSync(workerPath)) {
    return { outcome: 'error', message: `Verification worker bundle missing at ${workerPath}; run npm run build` };
  }

  const request = JSON.stringify({ issueId, workspacePath, workspaceInfo, logPrefix, options, runId, resultPath });
  const launch = buildVerificationWorkerLaunch(
    issueId,
    runId,
    workerPath,
    request,
    process.env,
    process.platform,
    loadConfigSync().config.resources.verificationCpuWeight,
  );
  const logFd = openSync(logPath, 'a');
  const child = launchVerificationWorker(
    launch,
    logFd,
    { ...process.env, OVERDECK_VERIFICATION_WORKER: '1' },
  );
  closeSync(logFd);
  if (!child.pid) return { outcome: 'error', message: 'Failed to spawn verification worker' };

  const state: WorkerState = {
    runId,
    issueId,
    workspacePath,
    pid: child.pid,
    startedAt: new Date().toISOString(),
    resultPath,
    phase: 'queued',
    admittedAt: null,
    logPrefix,
    options,
    ...(headAnchor ? { headAnchor } : {}),
    ...(launch.systemdUnit ? { systemdUnit: launch.systemdUnit } : {}),
  };
  writeJsonAtomic(statePath(issueId), state);
  child.unref();
  console.log(`[${logPrefix}] Verification worker ${child.pid} supervising ${issueId}`);
  return waitForResult(state, onQuickChecksPassed);
}

/**
 * PAN-5766: an `error` outcome is announced here, in the supervising process,
 * once per run however many doors share it. It has no journal entry, and the
 * worker that may have produced it has no activity store.
 */
function announceSupervisedError(issueId: string) {
  return async (outcome: VerificationRunnerOutcome): Promise<VerificationRunnerOutcome> => {
    if (outcome.outcome === 'error') {
      try {
        const { announceVerificationFailure } = await import('./verification-escalation.js');
        announceVerificationFailure(issueId, 'infrastructure', `Verification infrastructure error: ${outcome.message}`);
      } catch (err) {
        console.warn(`[verification-supervisor] Could not announce the ${issueId} verification error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return outcome;
  };
}

export function runSupervisedVerification(
  issueId: string,
  workspacePath: string,
  workspaceInfo: WorkspaceInfo,
  logPrefix: string,
  { onQuickChecksPassed, ...options }: SupervisedOptions & Pick<VerificationRunnerOptions, 'onQuickChecksPassed'> = {},
): Promise<VerificationRunnerOutcome> {
  const key = issueId.toUpperCase();
  const active = activeSupervisorRuns.get(key);
  if (active) return active;

  const run = runSupervisedVerificationInternal(issueId, workspacePath, workspaceInfo, logPrefix, options, onQuickChecksPassed)
    .then(announceSupervisedError(issueId))
    .finally(() => activeSupervisorRuns.delete(key));
  activeSupervisorRuns.set(key, run);
  return run;
}
