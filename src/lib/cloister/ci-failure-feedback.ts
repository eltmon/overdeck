/**
 * CI failure feedback relay (PAN-1801)
 *
 * When a PR's GitHub checks fail, this module writes a feedback file to the
 * work agent's workspace and messages the agent so it can address the failure
 * instead of waiting for a human to notice a red merge gate.
 *
 * - Debounces per head SHA so retries do not spam the agent. PAN-4625: the
 *   failed check names delivered for the head are recorded, so a check that
 *   fails later on the same head (a test shard after lint) is delivered in a
 *   new feedback file naming only it; a relay with nothing new stays quiet.
 * - Fetches failed log excerpts with `gh run view --log-failed`.
 * - Diff's the PR's failing check names against main's current failing set so
 *   inherited main-red failures are labelled as such.
 * - PAN-3965: for a project whose tests run on CI (`verification.tests: ci`),
 *   a red CI test job on the PR head IS the verification gate's test failure.
 *   It is recorded as a per-run verification artifact (`via: 'ci'`), counted
 *   against the same attempt budget as the local gate (verification-cycles),
 *   journaled as `verification.failed { failedCheck: 'test', cycleCount }`,
 *   escalated with the local gate's stuck pause, and delivered through the
 *   local gate's feedback door. A green CI test job records the reset.
 * - Review of #3993: only a `feature/` head is the work agent's test gate
 *   (strike and bypass PRs are not counted); cancelled, timed-out and other
 *   infrastructure conclusions are not counted, nor is a test check that is
 *   failing on the default branch too; relays for one issue run one at a time,
 *   so concurrent webhooks for one red head count it once; and a replayed
 *   report for a head already recorded is never re-delivered.
 * - PAN-4589: a failing test check reported as a commit status (Dagger Cloud)
 *   is named with its own link, and a `dagger check dag://<name>` rerun
 *   command when that link is a Dagger Cloud page.
 * - PAN-7556: a head on which only setups failed at the network is held and run again once (ci-setup-failure.ts).
 * - PAN-4592: a failing Semgrep check (isSemgrepCheckName) gets the findings excerpt and fix/suppression instructions.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentState, messageAgent } from '../agents.js';
import { COUNTED_CHECK_CONCLUSIONS, failsOnlyOnUncountedChildren } from '../ci/checks-rule.js';
import { findProjectByPath, resolveProjectFromIssueSync } from '../projects.js';
import { writeFeedbackFile } from './feedback-writer.js';
import { appendPipelineEntry } from './pipeline-journal.js';
import type { FailedCheck, PrFacts } from './pr-facts.js';
import { ReadsAfterEvents } from './reads-after-events.js';
import { readVerificationArtifact, writeVerificationArtifact } from './verification-artifact.js';
import { ciTestFailureHead, isCiTestHead, reverifyAfterCiTestGreen, type ReverifyDeps } from './ci-test-reverify.js';
import {
  isFinalVerificationAttempt,
  readCiTestFailureStreak,
  readLatestCiTestResult,
  readVerificationCycleState,
  shouldEscalateVerificationFailure,
  VERIFICATION_MAX_CYCLES,
} from './verification-cycles.js';
import { buildFinalFailureInstructions } from './verification-feedback.js';
import { readDefaultBranchFailingTestChecks } from './ci-default-branch-tests.js';
import { collectCheckRunFailures, FAILED_CHECK_RUN_CONCLUSIONS, isSemgrepCheckName, listFailingCheckRunNames } from './ci-check-run-failures.js';
import { decideSetupFailure, forgetRerunsForTests, isSetupFailure, isSetupFailureReported, rerunSetupFailures, setupFailureAction, setupFailureMessage, wasRunAgain, type SetupVerdict } from './ci-setup-failure.js';
import { isDaggerCloudUrl, resolveVerificationTestsMode, TEST_GATE_NAME } from './verification-tests-mode.js';
import { runGh } from '../github-quota/run-gh.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import { withGitHubEvent } from '../github-quota/event.js';

export interface CiFailureFeedbackOptions {
  issueId: string;
  repo: string;
  prNumber: number;
  headSha: string;
  headRef: string;
  prUrl?: string;
  source: string;
  /**
   * PAN-4534: the failed check that fired this relay, from the webhook. When
   * neither lookup finds a failure (the check-run read failed, the workflow run
   * is still in progress), the feedback still names and links it. Only a
   * failed or timed-out check is reported this way: a cancelled one (a
   * superseded run) is not a failure of this head.
   */
  trigger?: { name: string; conclusion: string; url?: string; jobId?: number };
  /** PAN-7556: the check suite whose end fired this relay. Only its jobs can run again. */
  finishedSuiteId?: number;
}

export interface CiFailure {
  name: string;
  workflowName?: string;
  /** A failed workflow run (the fallback lookup). */
  runId?: number;
  /** PAN-4534: a failing check run's Actions job. */
  jobId?: number;
  /** PAN-4534: the failing check's details page. */
  url?: string;
  excerpt: string;
  inheritedFromMain: boolean;
  setup?: SetupVerdict;
}

export interface CiFailureFeedbackResult {
  feedbackPath?: string;
  agentMessageSent: boolean;
  /** PAN-3965: the CI test job — the verification test gate — failed on this head. */
  testGateFailed?: boolean;
  /** PAN-3965: attempts counted against the verification budget, this failure included. */
  cycleCount?: number;
  /** PAN-3965: this failure exhausted the budget and paused the work agent. */
  escalated?: boolean;
  /** PAN-7556: only setups failed at the network, and nobody was told. */
  setup?: 'held' | 'rerun';
}

/** PAN-3965: a CI test-gate failure as counted against the verification budget. */
interface CiTestGateFailure {
  cycleCount: number;
  escalate: boolean;
  /** The workspace the record goes to; absent when it no longer exists. */
  workspacePath?: string;
  /** PAN-4589: the failing test checks the PR reported (name, conclusion, link). */
  failures?: readonly FailedCheck[];
  /** PAN-6338: the counted failing test checks, recorded so the next head can tell a repeat from progress. */
  failedChecks?: readonly string[];
}

export interface CiFailureFeedbackDeps extends ReverifyDeps {
  /** Fresh forge read of the PR; defaults to an uncached `getPrFacts`. */
  readPrFacts?: (issueId: string) => Promise<PrFacts>;
  /**
   * Names of the test checks failing on the newest default-branch commit whose
   * test checks finished (`owner/repo`); null when unknown. Defaults to
   * `ci-default-branch-tests.ts`.
   */
  readDefaultBranchFailingTestChecks?: (repo: string) => Promise<ReadonlySet<string> | null>;
  /** Report a failure that reached no agent; defaults to `undelivered-feedback.ts` (PAN-7274). */
  reportUndelivered?: (issueId: string, reason: string, details: Record<string, unknown>) => Promise<void>;
}

/**
 * Per-issue head SHA we last sent CI failure feedback for, with the failed
 * check names already delivered for it (PAN-4625).
 */
const lastNotified = new Map<string, { headSha: string; delivered: Set<string> }>();
/** Per-issue head SHA we last journaled a CI test-gate failure for. */
const lastJournaledTestFailureSha = new Map<string, string>();
/**
 * Review of #3993: the tail of each issue's relay queue. Webhook dispatch is
 * forked, so the shards of one red test job arrive together; every check-then-
 * record step below spans awaits, and only running one relay per issue at a
 * time makes "count this head once" hold.
 */
const issueQueues = new Map<string, Promise<unknown>>();
/** `complete` is false when GitHub did not answer one of the lookups, so a failure can be missing. */
interface FailuresRead { failures: CiFailure[]; complete: boolean }
/** PAN-7509: what the relays of an issue read while they wait for each other. */
const factReads = new ReadsAfterEvents<PrFacts>((facts) => !facts.error);
const failureReads = new ReadsAfterEvents<FailuresRead>((read) => read.complete);

/** Run `fn` after every earlier relay for `issueId` has settled. */
async function withIssueQueue<T>(issueId: string, fn: () => Promise<T>): Promise<T> {
  const previous = issueQueues.get(issueId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => undefined);
  issueQueues.set(issueId, tail);
  try {
    return await run;
  } finally {
    if (issueQueues.get(issueId) === tail) {
      issueQueues.delete(issueId);
      factReads.forget(issueId);
      failureReads.forget(issueId);
    }
  }
}

/** Reset internal debounce state — for tests only. */
export function resetCiFailureFeedbackStateForTests(): void {
  lastNotified.clear();
  lastJournaledTestFailureSha.clear();
  issueQueues.clear();
  factReads.clear();
  failureReads.clear();
  forgetRerunsForTests();
}

/** Review of #3993: only `feature/<issue>` is the work agent's branch; strike and bypass PRs are not its gate. */
function isFeatureHead(headRef: string | undefined): boolean {
  return (headRef ?? '').toLowerCase().startsWith('feature/');
}

/** The failing test checks that are a verdict on the code (review of #3993, PAN-6178). */
function countedTestFailures(failures: readonly FailedCheck[]): FailedCheck[] {
  return failures.filter((check) => COUNTED_CHECK_CONCLUSIONS.has(check.conclusion.toUpperCase())
    && !failsOnlyOnUncountedChildren(check, failures));
}

/**
 * PAN-6338: the names of the counted failing test checks, sorted, that say
 * which failure this is. An aggregate check (`test`) fails whenever a job it
 * needs fails, so it is left out when a counted same-prefix check failed with
 * it; otherwise every red head would look like the same failure. Empty when
 * the PR reported no per-check detail.
 */
function ciTestFailureSignature(failures: readonly FailedCheck[] | undefined): string[] {
  const counted = countedTestFailures(failures ?? []);
  const names = counted
    .filter((check) => {
      const prefixes = [`${check.name}-`, `${check.name} (`, `${check.name} / `];
      return !counted.some((other) => other !== check && prefixes.some((prefix) => other.name.startsWith(prefix)));
    })
    .map((check) => check.name);
  return [...new Set(names)].sort();
}

/**
 * Why a red test job on this head does not use an attempt, or null when it
 * does. `testCheckFailures` absent (no per-check detail) counts, as before.
 */
async function uncountedTestFailureReason(
  failures: readonly FailedCheck[] | undefined,
  repo: string,
  deps: CiFailureFeedbackDeps,
): Promise<string | null> {
  if (!failures || failures.length === 0) return null;
  const counted = countedTestFailures(failures);
  if (counted.length === 0) {
    return `only infrastructure conclusions (${failures.map((c) => `${c.name}: ${c.conclusion}`).join(', ')})`;
  }
  const onDefaultBranch = await (deps.readDefaultBranchFailingTestChecks ?? readDefaultBranchFailingTestChecks)(repo);
  // Review of #4017: while the default branch's tests are still running (or
  // unreadable) nobody can say the failure is this PR's; spend no attempt.
  if (onDefaultBranch === null) return 'the default branch\'s test verdict is unknown (no finished test run)';
  if (counted.every((check) => onDefaultBranch.has(check.name))) {
    return `inherited from the default branch (${counted.map((c) => c.name).join(', ')} failing there too)`;
  }
  return null;
}

/**
 * Webhooks bump the PR-tab cache generation before relaying, so passing the
 * PR reader explicitly skips pr-facts' 60s memo without re-reading stale data.
 */
async function readFreshPrFacts(issueId: string): Promise<PrFacts> {
  // Lazy: the forge readers pull in the GitHub App client, which only this
  // CI-mode branch needs.
  const [{ getPrFacts }, { fetchIssuePullRequest }] = await Promise.all([
    import('./pr-facts.js'),
    import('../overdeck/pull-requests.js'),
  ]);
  return getPrFacts(issueId, { fetchGitHubPr: fetchIssuePullRequest });
}

function workspaceFor(issueId: string): { projectPath?: string; workspacePath?: string } {
  const resolved = resolveProjectFromIssueSync(issueId);
  return resolved
    ? {
      projectPath: resolved.projectPath,
      workspacePath: join(resolved.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`),
    }
    : {};
}

function isCiTestsProject(projectPath: string | undefined): boolean {
  return Boolean(projectPath) && resolveVerificationTestsMode(findProjectByPath(projectPath!)) === 'ci';
}

/**
 * PAN-3965: when the project's tests run on CI and the PR head's test job is
 * red, assess the verification test-gate failure: the attempt count and
 * whether it exhausts the budget. Nothing is written here; the relay records
 * it ({@link recordCiTestGateFailure}) once its feedback file exists, so a
 * failure to write the feedback leaves the head unrecorded and a later report
 * retries it (review of #4017).
 *
 * The count is the larger of the local per-head count (verification-cycles:
 * failed runs at this head, local or CI) and the run of consecutive red CI
 * heads that failed on a check this head also fails on (PAN-6338: a head that
 * fails on other checks is progress and starts the run again). Escalation uses the local gate's rule on the per-head count and the
 * same `VERIFICATION_MAX_CYCLES` budget on the consecutive-heads count.
 *
 * Returns null when this is not a counted test-gate failure (not a feature
 * head, not red, an infrastructure conclusion, inherited from the default
 * branch), `repeat` when this head's failure was already recorded (duplicate
 * webhooks, a restart). Callers hold the issue's relay queue.
 */
async function assessCiTestGateFailure(
  issueId: string,
  opts: CiFailureFeedbackOptions,
  projectPath: string | undefined,
  workspacePath: string | undefined,
  deps: CiFailureFeedbackDeps,
  event: number,
): Promise<CiTestGateFailure | 'repeat' | null> {
  const head8 = opts.headSha.slice(0, 8);
  if (!isFeatureHead(opts.headRef)) {
    console.log(`[ci-failure-feedback] Not a test-gate failure for ${issueId} @ ${head8}: head ${opts.headRef} is not a feature branch`);
    return null;
  }
  if (!isCiTestsProject(projectPath)) {
    console.log(`[ci-failure-feedback] Not a test-gate failure for ${issueId} @ ${head8}: tests are not in CI mode for ${projectPath ?? 'an unresolved project'}`);
    return null;
  }
  const hasWorkspace = Boolean(workspacePath) && existsSync(workspacePath!);
  if (lastJournaledTestFailureSha.get(issueId) === opts.headSha) return 'repeat';
  if (hasWorkspace && readLatestCiTestResult(workspacePath!, head8) === 'failed') return 'repeat';

  let facts: PrFacts;
  try {
    facts = await factReads.read(issueId, opts.headSha, event, () => (deps.readPrFacts ?? readFreshPrFacts)(issueId));
  } catch (err) {
    console.warn(
      `[ci-failure-feedback] Could not read PR checks for ${issueId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  if (facts.testChecks !== 'red') {
    console.log(`[ci-failure-feedback] Not a test-gate failure for ${issueId} @ ${head8}: PR test checks are ${facts.testChecks}`);
    return null;
  }
  // A late webhook for an older head is not a verdict on the current one.
  if (facts.headSha && facts.headSha !== opts.headSha) {
    console.log(`[ci-failure-feedback] Not a test-gate failure for ${issueId} @ ${head8}: the PR head is now ${facts.headSha.slice(0, 8)}`);
    return null;
  }
  const uncounted = await uncountedTestFailureReason(facts.testCheckFailures, opts.repo, deps);
  if (uncounted) {
    console.log(`[ci-failure-feedback] Not counting the red CI test job for ${issueId} @ ${head8}: ${uncounted}`);
    return null;
  }

  // The journal and the attempt record die with the workspace; never recreate it.
  if (!hasWorkspace) return { cycleCount: 1, escalate: false, failures: facts.testCheckFailures ?? [] };

  const failedChecks = ciTestFailureSignature(facts.testCheckFailures);
  const perHead = readVerificationCycleState(workspacePath!, head8);
  const streak = readCiTestFailureStreak(workspacePath!, failedChecks);
  const perHeadCount = perHead.cycleCount + 1;
  const streakCount = streak.cycleCount + 1;
  const cycleCount = Math.max(perHeadCount, streakCount);
  const escalate = isFinalVerificationAttempt(streakCount)
    || shouldEscalateVerificationFailure(perHead, TEST_GATE_NAME, perHeadCount);
  return { cycleCount, escalate, workspacePath: workspacePath!, failures: facts.testCheckFailures ?? [], failedChecks };
}

/**
 * Record an assessed CI test-gate failure: the in-process memo, a per-run
 * artifact (`via: 'ci'`) and the `verification.failed` journal entry. From
 * here on, this head is a `repeat`.
 */
function recordCiTestGateFailure(
  issueId: string,
  opts: CiFailureFeedbackOptions,
  counted: CiTestGateFailure,
): void {
  lastJournaledTestFailureSha.set(issueId, opts.headSha);
  const { workspacePath, cycleCount, failedChecks } = counted;
  if (!workspacePath) return;
  const head8 = opts.headSha.slice(0, 8);
  // Review of #3993: like the pass below, a CI result is a per-run record
  // only; verification-latest.json stays the local gate run's record.
  try {
    writeVerificationArtifact(workspacePath, issueId, [{
      name: TEST_GATE_NAME,
      passed: false,
      required: true,
      durationMs: 0,
      output: `CI test job failed on PR head ${opts.headSha} (${opts.source})${opts.prUrl ? `: ${opts.prUrl}` : ''}`,
    }], { ranAt: new Date().toISOString(), head8, via: 'ci', updateLatest: false, ciFailedChecks: failedChecks });
  } catch (err) {
    console.warn(
      `[ci-failure-feedback] Could not record the CI test failure for ${issueId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // `via: 'ci'`: this process announces the failure itself, so deacon-lite's
  // failure patrol skips the entry (PAN-5766).
  appendPipelineEntry(workspacePath, {
    type: 'verification.failed',
    issueId,
    source: `ci:${opts.source}`,
    data: {
      failedCheck: TEST_GATE_NAME,
      cycleCount,
      head: head8,
      via: 'ci',
      prNumber: opts.prNumber,
    },
  });
}

async function reportUndelivered(
  issueId: string,
  opts: Pick<CiFailureFeedbackOptions, 'headSha' | 'prNumber'>,
  reason: string,
  details: Record<string, unknown>,
  deps: CiFailureFeedbackDeps,
): Promise<void> {
  try {
    if (deps.reportUndelivered) {
      await deps.reportUndelivered(issueId, reason, details);
      return;
    }
    const { reportUndeliveredFeedback } = await import('./undelivered-feedback.js');
    await reportUndeliveredFeedback(workspaceFor(issueId).workspacePath, {
      issueId, kind: 'ci', reason, source: 'ci-failure-feedback',
      details: { ...details, head: opts.headSha.slice(0, 8), prNumber: opts.prNumber },
    });
  } catch (err) {
    console.warn(
      `[ci-failure-feedback] Could not report the undelivered CI failure for ${issueId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * PAN-3965: a green CI test job on the PR head resets the consecutive-red-heads
 * count. Recorded as a passed per-run artifact (`via: 'ci'`); the dashboard's
 * latest verification record is left as the local gate wrote it.
 * PAN-6178: when that record is a verdict an earlier red run of the CI test
 * job failed on this head (a failed job re-run green), verification is
 * re-requested so the runner reaches a verdict on the newest result.
 */
async function recordCiTestGatePassInQueue(
  opts: CiTestGatePassOptions,
  deps: CiFailureFeedbackDeps,
  event: number,
): Promise<boolean> {
  const issueId = opts.issueId.toUpperCase();
  // A strike or bypass PR's green test job says nothing about the feature branch.
  if (!isFeatureHead(opts.headRef)) return false;
  const { projectPath, workspacePath } = workspaceFor(issueId);
  if (!isCiTestsProject(projectPath) || !workspacePath || !existsSync(workspacePath)) return false;
  const head8 = opts.headSha.slice(0, 8);
  const alreadyPassed = readLatestCiTestResult(workspacePath, head8) === 'passed';
  // PAN-6178: a verdict that failed on this head's red CI test job. Checked
  // even when the pass is already recorded, so a re-verify the door refused
  // (a run in flight) is asked again by the next green test-check webhook.
  const ciTestHead = ciTestFailureHead(readVerificationArtifact(workspacePath));
  const blockedVerdict = ciTestHead !== undefined && isCiTestHead(ciTestHead, head8);
  if (alreadyPassed && !blockedVerdict) return false;

  let facts: PrFacts;
  try {
    facts = await factReads.read(issueId, opts.headSha, event, () => (deps.readPrFacts ?? readFreshPrFacts)(issueId));
  } catch {
    return false;
  }
  // Every leg of the test job must be green on this exact head.
  if (facts.testChecks !== 'green' || (facts.headSha && facts.headSha !== opts.headSha)) return false;

  if (!alreadyPassed) {
    if (!recordCiTestPass(issueId, workspacePath, head8)) return false;
    // A green test gate is a verification pass: it lifts the stuck pause the
    // same way a local gate pass does (#4019 review). Lazy: the escalation
    // module pulls in the agent graph. Lifted before the re-verify below, so
    // that run does not start under the pause the red run set.
    try {
      const { liftVerificationStuckPause } = await import('./verification-escalation.js');
      await liftVerificationStuckPause(issueId, 'ci-failure-feedback');
    } catch (err) {
      console.warn(
        `[ci-failure-feedback] Could not lift the verification-stuck pause for ${issueId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // PAN-6178: the newest run per check wins, as in GitHub's rollup. A verdict
  // the earlier red run failed is re-evaluated through the guarded door,
  // which returns once the run is accepted, not at its verdict. An approved
  // PR is not re-verified: the door would re-dispatch the test role instead.
  if (blockedVerdict && facts.open && !facts.approved) await reverifyAfterCiTestGreen(issueId, head8, deps);
  return !alreadyPassed;
}

/**
 * Write the passed per-run CI record for `head8`. PAN-6178: it is now the
 * newest result for the head, so the in-process memo of a failure recorded
 * for it is dropped; a later red run on the same head is recorded again.
 */
function recordCiTestPass(issueId: string, workspacePath: string, head8: string): boolean {
  try {
    writeVerificationArtifact(workspacePath, issueId, [{
      name: TEST_GATE_NAME,
      passed: true,
      required: true,
      durationMs: 0,
      output: '',
    }], { ranAt: new Date().toISOString(), head8, via: 'ci', updateLatest: false });
  } catch (err) {
    console.warn(
      `[ci-failure-feedback] Could not record the CI test pass for ${issueId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
  if (lastJournaledTestFailureSha.get(issueId)?.startsWith(head8)) lastJournaledTestFailureSha.delete(issueId);
  return true;
}

export interface CiTestGatePassOptions {
  issueId: string;
  headSha: string;
  /** The PR's head branch; only `feature/<issue>` records a pass. */
  headRef: string;
  source: string;
}

/** Record a green CI test job on the PR head; one CI record per issue at a time. */
export function recordCiTestGatePass(
  opts: CiTestGatePassOptions,
  deps: CiFailureFeedbackDeps = {},
): Promise<boolean> {
  const event = factReads.event();
  return withIssueQueue(opts.issueId.toUpperCase(), () => withGitHubEvent('test-result', opts.issueId.toUpperCase(), () => recordCiTestGatePassInQueue(opts, deps, event)));
}

function agentIdForIssue(issueId: string): string {
  return `agent-${issueId.toLowerCase()}`;
}

function parseRepo(repo: string): { owner: string; repo: string } {
  const [owner, ...rest] = repo.split('/');
  return { owner, repo: rest.join('/') };
}

interface GhRunListItem {
  databaseId: number;
  name: string;
  workflowName: string;
  headSha?: string;
  conclusion: string;
}

const listFailingRuns = async (owner: string, repo: string, branch: string): Promise<GhRunListItem[]> => (
  (await readFailingRuns(owner, repo, branch)) ?? []);

/** Null when GitHub did not answer. */
async function readFailingRuns(
  owner: string,
  repo: string,
  branch: string,
  headSha?: string,
): Promise<GhRunListItem[] | null> {
  try {
    const { stdout } = await runGh(
      [
        'run', 'list',
        '--repo', `${owner}/${repo}`,
        '--branch', branch,
        '--status', 'failure',
        '--json', 'databaseId,name,workflowName,headSha,conclusion',
        '--limit', '100',
      ],
      { caller: 'ci-feedback', timeout: 30000 },
    );
    const runs = JSON.parse(stdout) as GhRunListItem[];
    if (headSha) {
      return runs.filter((r) => r.headSha === headSha);
    }
    return runs;
  } catch (err) {
    console.warn(
      `[ci-failure-feedback] Failed to list failing runs for ${branch}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

const MAIN_NAMES_TTL_MS = 5 * 60_000;
const mainNames = new Map<string, { of: string; at: number; names: Promise<Set<string>> }>();

/** PAN-7396: read once for the failing checks of a head that arrive together, while main is where it was. */
async function failingNamesOnMain(owner: string, repo: string): Promise<Set<string>> {
  const read = async () => {
    const mainRuns = await listFailingRuns(owner, repo, 'main');
    // PAN-4534: check-run failures carry job names, workflow runs carry workflow
    // names, so main's failing jobs are listed too.
    return new Set([
      ...mainRuns.map((r) => r.name || r.workflowName || `run-${r.databaseId}`),
      ...await listFailingCheckRunNames(owner, repo, 'main'),
    ]);
  };
  const branch = gitHubLocalState()?.defaultBranch(`${owner}/${repo}`)?.value;
  if (!branch) return read();
  const key = `${owner}/${repo}`.toLowerCase();
  const of = `${branch.sha}:${branch.checks}`;
  const last = mainNames.get(key);
  if (last?.of === of && Date.now() - last.at < MAIN_NAMES_TTL_MS) return last.names;
  const names = read();
  mainNames.set(key, { of, at: Date.now(), names });
  return names;
}

async function fetchRunFailedLogExcerpt(owner: string, repo: string, runId: number, maxChars = 2000): Promise<string> {
  try {
    const { stdout } = await runGh(
      ['run', 'view', String(runId), '--repo', `${owner}/${repo}`, '--log-failed'],
      { caller: 'ci-feedback', timeout: 30000, maxBuffer: 2 * 1024 * 1024 },
    );
    return stdout.slice(0, maxChars).trim();
  } catch (err) {
    console.warn(
      `[ci-failure-feedback] Failed to fetch log for run ${runId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return '';
  }
}

async function collectFailures(
  owner: string,
  repo: string,
  branch: string,
  headSha: string,
  mainFailingNames: Set<string>,
): Promise<FailuresRead> {
  // PAN-4534: the head's check runs conclude per job, so a failing shard is
  // visible while its workflow run is still in progress. The workflow-run
  // lookup below stays as the fallback when no check run reports a failure.
  const checkRunFailures = await collectCheckRunFailures(owner, repo, headSha);
  if (checkRunFailures && checkRunFailures.length > 0) {
    return { complete: true, failures: checkRunFailures.map((failure) => ({ ...failure, inheritedFromMain: mainFailingNames.has(failure.name) })) };
  }
  const listed = await readFailingRuns(owner, repo, branch, headSha);
  const runs = listed ?? [];
  const failures: CiFailure[] = [];
  for (const run of runs) {
    const excerpt = await fetchRunFailedLogExcerpt(owner, repo, run.databaseId);
    const name = run.name || run.workflowName || `run-${run.databaseId}`;
    failures.push({
      name,
      workflowName: run.workflowName,
      runId: run.databaseId,
      excerpt,
      inheritedFromMain: mainFailingNames.has(name),
    });
  }
  return { failures, complete: checkRunFailures !== null && listed !== null };
}

/** PAN-4592: what a red Semgrep check asks of the work agent. */
const SEMGREP_FAILURE_GUIDANCE =
  'This is the Semgrep check from `.github/workflows/semgrep.yml`. On a pull request it reports only findings ' +
  'on code this PR adds (`--baseline-commit` at the merge base). For each finding in the excerpt: fix the code, ' +
  'then rescan the changed files with the managed Semgrep CLI as the `semgrep` skill shows, using the `--config` ' +
  'values from the workflow. Suppress only a confirmed false positive, on that line only, with ' +
  '`nosemgrep: <rule-id> -- <reason>`; the security review lane sees every new suppression. ' +
  'If the excerpt shows no `Code Finding` block, the scan itself failed rather than finding anything (for example a ' +
  'missing rule file, an unreachable registry, or a base branch git could not resolve): fix that cause or push again; ' +
  'there is nothing to suppress.\n\n';

function buildFeedbackBody(opts: {
  issueId: string;
  repo: string;
  prNumber: number;
  headSha: string;
  prUrl?: string;
  failures: CiFailure[];
  source: string;
  testGateFailed?: boolean;
  /** PAN-4589: failing test checks reported as commit statuses (Dagger Cloud). */
  statusFailures?: readonly FailedCheck[];
  /** PAN-4625: failed checks on this head already named in an earlier feedback file. */
  earlierDelivered?: readonly string[];
  /** PAN-7556: replaces the instruction to fix the checks. */
  action?: string;
}): string {
  const shortSha = opts.headSha.slice(0, 8);
  const prLine = opts.prUrl
    ? `Pull request: ${opts.prUrl} (head \`${shortSha}\`)`
    : `Pull request #${opts.prNumber} in ${opts.repo} (head \`${shortSha}\`)`;

  let body = `# CI Failure Feedback for ${opts.issueId}\n\n${prLine}\n\nSource: ${opts.source}\n\n`;
  if (opts.earlierDelivered && opts.earlierDelivered.length > 0) {
    body += `This file names only checks that failed after earlier feedback for this head. ` +
      `Still failing from that earlier feedback: ${opts.earlierDelivered.join(', ')}.\n\n`;
  }
  if (opts.testGateFailed) {
    body +=
      'Failed check: test — this project runs its tests on CI (`verification.tests: ci`), so the CI test job ' +
      'is the verification test gate. Reproduce with the project\'s test runner scoped to the failing test files; ' +
      'do not run the full suite locally.\n\n';
  }

  const statusFailures = opts.statusFailures ?? [];
  if (statusFailures.length > 0) {
    body += `## Failing test checks reported as commit statuses (${statusFailures.length})\n\n`;
    for (const f of statusFailures) {
      body += `### ${f.name}\n\nConclusion: ${f.conclusion}  \nDetails: ${f.targetUrl}  \n`;
      if (isDaggerCloudUrl(f.targetUrl)) body += `Rerun just this check: \`dagger check dag://${f.name}\`\n`;
      body += '\n';
    }
  }

  if (opts.failures.length === 0 && statusFailures.length === 0) {
    body +=
      'GitHub reported a failing CI status, but no failing workflow runs were found for this commit. Check the PR checks page directly.\n\n';
  } else if (opts.failures.length > 0) {
    body += `## Failing checks (${opts.failures.length})\n\n`;
    for (const f of opts.failures) {
      const inheritedTag = f.inheritedFromMain ? ' [INHERITED FROM MAIN — also failing on main]' : '';
      body += `### ${f.name}${inheritedTag}\n\n`;
      if (f.workflowName && f.workflowName !== f.name) {
        body += `Workflow: ${f.workflowName}  \n`;
      }
      if (f.runId !== undefined) body += `Run: \`gh run view ${f.runId} --repo ${opts.repo}\`  \n`;
      if (f.jobId !== undefined) body += `Job log: \`gh api repos/${opts.repo}/actions/jobs/${f.jobId}/logs\`  \n`;
      if (f.url) body += `Check: ${f.url}  \n`;
      if (f.excerpt) {
        body += '```\n' + f.excerpt + '\n```\n\n';
      } else {
        body += '*(No log excerpt available.)*\n\n';
      }
      if (isSemgrepCheckName(f.name)) body += SEMGREP_FAILURE_GUIDANCE;
    }
  }

  body += `## Required action\n\n`;
  body += opts.action ??
    'Fix the failing checks, commit the fixes, and push an update. If a failure is marked [INHERITED FROM MAIN], it is not caused by your PR and does not need to be fixed in this branch.\n';

  return body;
}

/**
 * PAN-3965: escalate and deliver a CI test-gate failure exactly as the local
 * verification gate does — the stuck pause at the budget, then the
 * verification feedback door (owes rework, slot resolution, resurrection,
 * needs-you when nothing can be reached).
 */
async function deliverCiTestGateFeedback(
  issueId: string,
  opts: CiFailureFeedbackOptions,
  feedbackPath: string,
  counted: CiTestGateFailure,
  deps: CiFailureFeedbackDeps,
): Promise<boolean> {
  // Lazy: the delivery door pulls in the terminal backend and agent liveness.
  const {
    announceVerificationFailure,
    deliverVerificationFeedback,
    escalateVerificationStuck,
  } = await import('./verification-escalation.js');
  const head8 = opts.headSha.slice(0, 8);
  const { cycleCount } = counted;
  const summary = `CI test job failed on PR head ${head8} (attempt ${cycleCount}/${VERIFICATION_MAX_CYCLES}).\n\nFeedback: ${feedbackPath}`;
  // PAN-5766: one announcement per failure, with the stuck reason when it
  // escalated. A stuck failure's notice is held for the operator, so a
  // delivery that fails goes into that announcement, not a second needs-you.
  const stuck = counted.escalate
    ? await escalateVerificationStuck(issueId, TEST_GATE_NAME, cycleCount, 'ci-failure-feedback')
    : null;
  let undelivered: string | undefined;
  const announce = (): void => {
    announceVerificationFailure(issueId, TEST_GATE_NAME, [stuck, undelivered, summary].filter(Boolean).join('\n\n'));
  };
  const message = counted.escalate
    ? `VERIFICATION STUCK for ${issueId}.\nFailed check: ${TEST_GATE_NAME} — the CI test job failed on ${cycleCount} attempts.\n\n` +
      `MUST READ: ${feedbackPath}\n\n${buildFinalFailureInstructions(issueId)}`
    : `VERIFICATION FAILED for ${issueId} (attempt ${cycleCount}/${VERIFICATION_MAX_CYCLES}).\n` +
      `Failed check: ${TEST_GATE_NAME} — the CI test job failed on PR head ${head8}.\n\n` +
      `MUST READ: ${feedbackPath}\n\n` +
      'Use your Read tool to open this file, read every line, reproduce each failure with the project\'s test runner ' +
      'scoped to the failing test files, fix it, commit, and invoke /rebase-and-submit. Do NOT stop at the prompt.';
  const details = { failedCheck: TEST_GATE_NAME, feedbackPath, via: 'ci' };
  try {
    // Review of #3993: sent only when the door says the message was delivered,
    // not when it surfaced needs-you or skipped a merged PR.
    const delivered = stuck
      ? await deliverVerificationFeedback(issueId, message, details, 'ci-failure-feedback', async (_issueId, reason) => {
        undelivered = reason;
      })
      : await deliverVerificationFeedback(issueId, message, details, 'ci-failure-feedback', (_issueId, reason) =>
        reportUndelivered(issueId, opts, reason, { specialist: 'verification-gate', ...details }, deps));
    announce();
    return delivered;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.warn(`[ci-failure-feedback] Could not deliver the CI test failure for ${issueId}: ${error}`);
    // The head is recorded, so no later report re-delivers it: say so now.
    const reason = `CI test failure feedback for ${head8} was not delivered: ${error}`;
    if (stuck) undelivered = reason;
    else await reportUndelivered(issueId, opts, reason, { specialist: 'verification-gate', ...details }, deps);
    announce();
    return false;
  }
}

async function relayCiFailureFeedbackInQueue(
  opts: CiFailureFeedbackOptions,
  deps: CiFailureFeedbackDeps,
  events: { facts: number; failures: number },
): Promise<CiFailureFeedbackResult> {
  const issueId = opts.issueId.toUpperCase();

  const { projectPath, workspacePath } = workspaceFor(issueId);

  // PAN-3965: record a CI test-gate failure whether or not an agent is live —
  // the journal and the attempt count record what happened to the PR, not who
  // was told.
  const gate = await assessCiTestGateFailure(issueId, opts, projectPath, workspacePath, deps, events.facts);
  if (gate === 'repeat') {
    // Review of #3993: the per-run record says this head was counted and its
    // feedback sent. A replay (duplicate webhook, a restart) delivers nothing:
    // re-sending would re-open rework past the budget and lift a stuck pause.
    console.log(`[ci-failure-feedback] CI test failure for ${issueId} @ ${opts.headSha.slice(0, 8)} already recorded; not re-delivering`);
    return { agentMessageSent: false, testGateFailed: true };
  }
  let counted = gate ?? undefined;
  let testGateFailed = counted !== undefined;
  let testGateFlag: Partial<CiFailureFeedbackResult> = counted
    ? { testGateFailed: true, cycleCount: counted.cycleCount, escalated: counted.escalate }
    : {};

  // Only relay for work agents. The feedback file/message would not be useful
  // for plan/review/test/ship/strike roles. A test-gate failure is verification
  // feedback: it goes through the local gate's delivery door, which finds the
  // work agent (or slot) and resurrects it, so no role check applies.
  const agentId = agentIdForIssue(issueId);
  const agentState = getAgentState(agentId);
  if (!testGateFailed && (!agentState || agentState.role !== 'work')) {
    console.log(`[ci-failure-feedback] No CI feedback for ${issueId} @ ${opts.headSha.slice(0, 8)}: ${agentState ? `agent role is ${agentState.role}` : 'no work agent'}`);
    return { agentMessageSent: false, ...testGateFlag };
  }

  // Debounce per head SHA so duplicate webhook deliveries / retries do not spam.
  // A newly counted test-gate failure is the exception: an earlier generic
  // "CI FAILED" (a faster non-test check) must not swallow the rework message.
  // PAN-4625: a check that fails later on the same head is delivered too, so
  // a same-head relay only stops here when its trigger was already delivered.
  const previous = lastNotified.get(issueId);
  const delivered = previous?.headSha === opts.headSha ? previous.delivered : undefined;
  if (delivered && !testGateFailed && opts.trigger && delivered.has(opts.trigger.name)) {
    console.log(`[ci-failure-feedback] Skipping duplicate feedback for ${issueId} @ ${opts.headSha.slice(0, 8)}: ${opts.trigger.name} already delivered`);
    return { agentMessageSent: false, ...testGateFlag };
  }

  const { owner, repo } = parseRepo(opts.repo);

  // Diff against main's current failing checks so agents do not chase inherited failures.
  const mainFailingNames = await failingNamesOnMain(owner, repo);

  // Collect the concrete failures for this PR head.
  const read = await failureReads.read(issueId, opts.headSha, events.failures, () => collectFailures(owner, repo, opts.headRef, opts.headSha, mainFailingNames));
  // PAN-7556: a job that Overdeck ran again is no failure of this head any more.
  const failures = read.failures.filter(({ jobId }) => !wasRunAgain(jobId));
  if (failures.length === 0 && (opts.trigger ? wasRunAgain(opts.trigger.jobId) : read.failures.length > 0)) return { agentMessageSent: false };
  if (failures.length === 0 && opts.trigger && FAILED_CHECK_RUN_CONCLUSIONS.has(opts.trigger.conclusion.toLowerCase())) {
    const { name, url, jobId } = opts.trigger;
    failures.push({ name, ...(url ? { url } : {}), ...(jobId !== undefined ? { jobId } : {}), excerpt: '', inheritedFromMain: mainFailingNames.has(name) });
  }

  // PAN-7556: nothing is recorded yet, so a held failure uses no attempt.
  let setupAction: string | undefined;
  if (isSetupFailure(failures)) {
    const decision = decideSetupFailure(failures, opts.finishedSuiteId);
    const refused = decision === 'rerun' ? await rerunSetupFailures(opts.repo, failures, opts.finishedSuiteId!) : null;
    if (decision !== 'report' && !refused) {
      console.log(`[ci-failure-feedback] Only setups failed at the network for ${issueId} @ ${opts.headSha.slice(0, 8)}: ${decision === 'rerun' ? 'their jobs run again' : 'waiting for the end of the check suite'}`);
      return { agentMessageSent: false, setup: decision === 'rerun' ? 'rerun' : 'held' };
    }
    // Not a verdict on the code, so not a failure of the test gate.
    [counted, testGateFailed, testGateFlag] = [undefined, false, {}];
    if (agentState?.role !== 'work') return { agentMessageSent: false };
    if (delivered && isSetupFailureReported(failures, delivered)) {
      for (const { name } of failures) delivered.add(name);
      return { agentMessageSent: false };
    }
    setupAction = setupFailureAction(opts.repo, failures, refused ?? undefined);
  }

  // PAN-4625: on a head already delivered, name only the checks not yet
  // delivered; nothing new stays debounced. A counted test-gate failure keeps
  // every failure: it is the verification feedback for this head.
  if (delivered && !testGateFailed) {
    const fresh = failures.filter((f) => !delivered.has(f.name));
    if (fresh.length === 0) {
      console.log(`[ci-failure-feedback] Skipping duplicate feedback for ${issueId} @ ${opts.headSha.slice(0, 8)}: no failed check not already delivered`);
      return { agentMessageSent: false, ...testGateFlag };
    }
    failures.splice(0, failures.length, ...fresh);
  }

  // If we cannot find any failing workflow run for this SHA, still write a short
  // feedback file for explicit status events and authoritative polling so the
  // agent is not left in the dark.
  // PAN-3965: a test-gate failure is known from the PR checks, so it is always
  // delivered (and escalated) even when no run log could be found.
  if (
    failures.length === 0
    && !testGateFailed
    && !opts.source.startsWith('status:')
    && opts.source !== 'polling_reconciliation'
  ) {
    console.log(
      `[ci-failure-feedback] No failing runs found for ${issueId} @ ${opts.headSha.slice(0, 8)}; skipping feedback`,
    );
    return { agentMessageSent: false, ...testGateFlag };
  }

  // PAN-4589: a commit-status test check (Dagger Cloud) carries its own link.
  const statusFailures = (counted?.failures ?? []).filter((f) => f.targetUrl);

  const markdownBody = buildFeedbackBody({
    issueId,
    repo: opts.repo,
    prNumber: opts.prNumber,
    headSha: opts.headSha,
    prUrl: opts.prUrl,
    failures,
    source: opts.source,
    testGateFailed,
    statusFailures,
    ...(delivered && !testGateFailed ? { earlierDelivered: [...delivered] } : {}),
    ...(setupAction ? { action: setupAction } : {}),
  });

  const fileResult = await writeFeedbackFile({
      issueId,
      workspacePath,
      specialist: 'ci-monitor',
      outcome: 'failed',
      summary: `CI failure: ${[...failures.map((f) => f.name), ...statusFailures.map((f) => f.name)].join(', ') || opts.source}`.slice(0, 120),
      markdownBody,
    });

  if (!fileResult.success || !fileResult.filePath) {
    console.error(`[ci-failure-feedback] Failed to write feedback for ${issueId}: ${fileResult.error}`);
    if (counted) {
      // Review of #4017: nothing is recorded yet, so the next report for this
      // head retries the count and the delivery. Until then, a person knows.
      await reportUndelivered(issueId, opts, `CI test failure on ${opts.headSha.slice(0, 8)}: could not write the feedback file (${fileResult.error ?? 'unknown error'})`, {
        specialist: 'verification-gate', failedCheck: TEST_GATE_NAME, via: 'ci',
      }, deps);
      return { agentMessageSent: false };
    }
    return { agentMessageSent: false, ...testGateFlag };
  }

  // PAN-4625: from here on, these checks are delivered for this head.
  const deliveredNow = delivered ?? new Set<string>();
  for (const f of failures) deliveredNow.add(f.name);
  for (const f of statusFailures) deliveredNow.add(f.name);
  lastNotified.set(issueId, { headSha: opts.headSha, delivered: deliveredNow });

  if (counted) {
    recordCiTestGateFailure(issueId, opts, counted);
    const agentMessageSent = await deliverCiTestGateFeedback(issueId, opts, fileResult.filePath, counted, deps);
    return { feedbackPath: fileResult.filePath, agentMessageSent, ...testGateFlag };
  }

  let agentMessageSent = false;
  const message = setupAction ? setupFailureMessage(issueId, failures, fileResult.filePath) :
    `SPECIALIST FEEDBACK: ci-monitor reported CI FAILED for ${issueId}.\n\n` +
      `MUST READ: ${fileResult.filePath}\n\n` +
      'Use your Read tool to open this file, read every line, then fix ALL failing checks. Do NOT stop at the prompt.';
  try {
    const outcome = await messageAgent(agentId, message, 'internal', {});
    // messageAgent reports a failed delivery as `delivered: false` rather than
    // throwing (PR #3874), so success is the outcome, not the absence of a throw.
    agentMessageSent = outcome?.delivered === true;
    if (!agentMessageSent) {
      const reason = outcome?.reason ?? 'no delivery outcome';
      console.warn(
        `[ci-failure-feedback] Message to ${agentId} was not delivered (${reason}); feedback file remains at ${fileResult.filePath}`,
      );
      await reportUndelivered(
        issueId,
        opts,
        `CI failure feedback for ${opts.headSha.slice(0, 8)} was not delivered to ${agentId}: ${reason}`,
        { specialist: 'ci-monitor', feedbackPath: fileResult.filePath, via: 'ci' },
        deps,
      );
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `[ci-failure-feedback] Could not message ${agentId}; feedback file remains available: ${reason}`,
    );
    await reportUndelivered(
      issueId,
      opts,
      `CI failure feedback for ${opts.headSha.slice(0, 8)} was not delivered to ${agentId}: ${reason}`,
      { specialist: 'ci-monitor', feedbackPath: fileResult.filePath, via: 'ci' },
      deps,
    );
  }

  return { feedbackPath: fileResult.filePath, agentMessageSent, ...testGateFlag };
}

/** Relay failing CI checks to the work agent; one relay per issue at a time. */
export function relayCiFailureFeedback(
  opts: CiFailureFeedbackOptions,
  deps: CiFailureFeedbackDeps = {},
): Promise<CiFailureFeedbackResult> {
  const events = { facts: factReads.event(), failures: failureReads.event() };
  return withIssueQueue(opts.issueId.toUpperCase(), () => withGitHubEvent('red-check', opts.issueId.toUpperCase(), () => relayCiFailureFeedbackInQueue(opts, deps, events)));
}
