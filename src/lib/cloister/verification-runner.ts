/**
 * Verification Runner — orchestrates the full verification gate lifecycle.
 *
 * Runs quality gates (typecheck → lint → test by default, or project-specific
 * gates from projects.yaml), updates review status, writes feedback files,
 * and notifies the work agent on failure. PAN-3965: when the project's tests
 * run on CI (`verification.tests`), the `test` gate is not run on the host —
 * the CI test job on the PR head is the test gate.
 *
 * Extracted from dashboard/server to be independently testable.
 */

import { basename } from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { Effect } from 'effect';
import { runQualityGates, type QualityGateResult } from './validation.js';
import { verificationPassDescription } from './verification-status-text.js';
import {
  markRunningVerificationArtifactSkipped,
  readVerificationArtifact,
  verificationArtifactPath,
  writeVerificationArtifact,
} from './verification-artifact.js';
import { evaluateTestSkipGate } from './test-skip-run.js';
import { evaluatePlanIntegrityGate } from './plan-integrity-run.js';
import { runSastGate } from './sast-run.js';
import { buildAcFailureInstructions, buildFinalFailureInstructions, incompleteItemsNextStep, staysLocalNote } from './verification-feedback.js';
import {
  deliverVerificationFeedback,
  escalateVerificationStuck,
  shouldEscalateVerificationFailure,
  skipMergedVerification,
  liftVerificationStuckPause,
  VERIFICATION_MAX_CYCLES,
} from './verification-escalation.js';
import {
  isVerificationWorkerActive,
  markVerificationWorkerAdmissionPhase,
  runSupervisedVerification,
} from './verification-worker-supervisor.js';
import type { VerificationRunnerOptions, VerificationRunnerOutcome, WorkspaceInfo } from './verification-types.js';
import { readLatestCiTestResult, readVerificationCycleState } from './verification-cycles.js';
import { postVerificationCheckRun } from './verification-check-run.js';
import { writeFeedbackFile } from './feedback-writer.js';
import { appendPipelineEntry } from './pipeline-journal.js';
import { MERGE_VERIFY_SOURCE, recordVerificationDeferral, VERIFICATION_DEFERRAL_CAP } from './deferred-verification.js';
import { rebuildStackAfterDeferral, stackRebuildDecision } from './deferred-stack-rebuild.js';
import { restoreReclaimedStack } from '../workspace/stack-restore.js';
import { resolveIssueFeedbackTarget } from './feedback-target.js';
import { isAdoptedWorkspaceWithoutPlan, withAdoptedPlanChecklistSkip } from './adopted-plan-checklist.js';
import { checkWorkspaceIsWorktree, refuseVerificationOutsideWorktree } from './workspace-worktree-check.js';
import { readPrHeadIdentity, syncWorkspaceRootsToPrHead } from './workspace-pr-head-sync.js';
import {
  buildVerificationPlaceholders, formatMemberFailures, installWorkspaceDependencies, selectVerificationGates, syncRootsToTargetBranch, verifyMembers,
  type MemberVerificationEvidence,
} from './verification-member.js';
import { layoutOfRoot } from '../workspace-root-layout.js';
import { buildSyncFailureFeedback, getSyncTargetBranch } from './verification-sync.js';
import { messageAgent } from '../agents.js';
import { findProjectByPath, resolveProjectFromIssueSync } from '../projects.js';
import { issueStaysLocal, targetRefOf } from '../projects/stays-local.js';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { resolveProjectForIssue } from '../overdeck/issue-projects.js';
import { isExternalReviewWorktree } from '../workspace-manager/issue-members.js';
import { workspacePathGitEnv, workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { getXBriefACStatus } from '../xbrief/acceptance-criteria.js';
import { XBriefMergeConflictError } from '../xbrief/io.js';
import { isXBriefFilename } from '../xbrief/lifecycle.js';
import { checkIncompletePlanItems } from '../work/done-preflight.js';
import { capturePipelineStageForIssue } from '../telemetry/pipeline.js';
import { loadWorkspaceEnvForProject } from '../workspace-env.js';
import { snapshotWorkspaceHeads, type HeadAnchor } from '../git-utils.js';
import { ciVerdictHead8, primaryShaFromAnchor } from './verified-head.js';
import { ciTestGateVerdict, createDecidedStopCheck, readVerifiedHead, readWorkspaceHeadShort } from './verification-decided-stop.js';
import { withGitHubEvent } from '../github-quota/event.js';

const execAsync = promisify(exec);

export {
  deliverVerificationFeedback,
  MERGED_VERIFICATION_REASON,
  VERIFICATION_MAX_CYCLES,
} from './verification-escalation.js';

export type { VerificationRunnerOptions, VerificationRunnerOutcome, WorkspaceInfo } from './verification-types.js';

/**
 * Tell the work agent that verification passed (PAN-3705).
 *
 * Without this the agent was told to "confirm the pipeline state change" and
 * had nothing to confirm it with, so it polled `pan show` for ten minutes. A
 * PASS owes no rework and is never an operator problem: no `owesRework`, no
 * needs-you, and a failed delivery is a log line, not an escalation.
 */
export async function deliverVerificationPass(
  issueId: string,
  head8: string | undefined,
  logPrefix: string,
): Promise<void> {
  const message = `VERIFICATION PASSED for ${issueId}${head8 ? ` (HEAD ${head8})` : ''}. Its review is running or starts now.\n`
    + 'Nothing for you to do: end your turn and wait. You will be messaged only if reviewers request changes.';
  try {
    const target = await resolveIssueFeedbackTarget(issueId);
    if (!('agentId' in target)) {
      console.log(`[${logPrefix}] No work agent to notify of the ${issueId} verification pass: ${target.reason}`);
      return;
    }
    const outcome = await messageAgent(target.agentId, message, 'internal');
    console.log(outcome.delivered
      ? `[${logPrefix}] Told ${target.agentId} that verification passed for ${issueId}`
      : `[${logPrefix}] Could not tell ${target.agentId} that verification passed for ${issueId}: ${outcome.reason ?? 'delivery was not accepted'}`);
  } catch (err) {
    console.log(`[${logPrefix}] Could not tell the work agent that verification passed for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * PAN-2179: detect a "plan-only" / zombie changeset — one whose only changes are
 * pipeline artifacts (.pan/, task state, xBRIEF) with no actual implementation. A work
 * agent that never received its kickoff produces exactly this. The verification
 * gate uses it to bounce the branch back instead of letting an empty "completion"
 * advance to review/merge. A legit non-code change (docs, rules under
 * sync-sources/, config) counts as content and is NOT flagged.
 */
export function changesetHasNoContent(changedFiles: readonly string[]): boolean {
  const content = changedFiles
    .map((f) => f.trim())
    .filter(Boolean)
    .filter((f) => !f.startsWith('.pan/') && !isXBriefFilename(f));
  return content.length === 0;
}

/**
 * Return whether any actual workspace repository contains implementation
 * changes. `undefined` means at least one repo diff failed and no positive
 * evidence was found, so callers must conservatively skip the empty guard.
 */
export async function workspaceChangesetHasContent(
  issueId: string,
  workspacePath: string,
): Promise<boolean | undefined> {
  const roots = resolveWorkspaceRepoRoots(issueId, workspacePath);
  let diffFailed = false;

  for (const root of roots) {
    try {
      // PAN-6772: through the registered git dir; a refused root counts as a failed diff.
      const env = await workspaceRootGitEnv(issueId, root);
      const { stdout } = await execAsync(
        `git diff --name-only ${targetRefOf(issueId, root.targetBranch)}...HEAD`,
        { cwd: root.dir, encoding: 'utf-8', timeout: 15_000, env },
      );
      if (!changesetHasNoContent(stdout.split('\n'))) return true;
    } catch {
      diffFailed = true;
    }
  }

  return diffFailed ? undefined : false;
}

/** PAN-5766: a failure summary on a journal entry is capped; the artifact holds the rest. */
export const JOURNAL_SUMMARY_MAX_CHARS = 2_000;

function capJournalSummary(summary: string): string {
  return summary.length <= JOURNAL_SUMMARY_MAX_CHARS ? summary : `${summary.slice(0, JOURNAL_SUMMARY_MAX_CHARS - 1)}…`;
}

/** The project whose gates verify the workspace. PAN-7003: an external worktree lies outside every project folder, so the issue names it. */
function projectOfWorkspace(issueId: string, workspacePath: string): ReturnType<typeof findProjectByPath> {
  return isExternalReviewWorktree(workspacePath) ? resolveProjectForIssue(issueId) : findProjectByPath(workspacePath);
}

/**
 * FR-8: report the run as an `overdeck/verification` check run where the GitHub
 * App is installed. Non-fatal — the workspace artifact is the primary record.
 */
async function reportVerificationCheckRun(
  workspacePath: string,
  issueId: string,
  headShort: string | undefined,
  conclusion: 'success' | 'failure',
  title: string,
  summary: string,
  logPrefix: string,
): Promise<void> {
  try {
    const project = projectOfWorkspace(issueId, workspacePath);
    const repo = issueStaysLocal(issueId) ? undefined : project?.github_repo;
    if (!repo || !repo.includes('/')) return;
    const [owner, name] = repo.split('/');
    // PAN-6772: the workspace's own git dir only when it is trusted (`workspacePathGitEnv`).
    const env = await workspacePathGitEnv(issueId, workspacePath);
    const { stdout } = await execAsync('git rev-parse HEAD', { cwd: workspacePath, encoding: 'utf-8', timeout: 10_000, ...(env ? { env } : {}) });
    const headSha = stdout.trim();
    if (!headSha) return;
    await postVerificationCheckRun({ owner: owner!, repo: name!, headSha, conclusion, title, summary });
  } catch (err: any) {
    console.warn(`[${logPrefix}] Could not post the verification check run for ${issueId}${headShort ? ` (${headShort})` : ''}: ${err?.message ?? err}`);
  }
}

/**
 * Run the verification gate in this process (the verification worker's entry).
 * Every failure mode collapses into the `{ outcome: 'error' }` result.
 */
export async function runVerificationForIssueInProcess(
  issueId: string,
  workspacePath: string,
  workspaceInfo: WorkspaceInfo,
  logPrefix: string,
  options: VerificationRunnerOptions = {},
): Promise<VerificationRunnerOutcome> {
  const mergedOutcome = await skipMergedVerification(issueId, logPrefix);
  if (mergedOutcome) return mergedOutcome;

  // PAN-4810: verify the PR head; a refused move fails the sync check below.
  const prHeadFailures = options.syncTargetBranch === false ? [] : await syncWorkspaceRootsToPrHead(issueId, workspacePath, logPrefix);

  // PAN-3917: how many failed runs are already recorded against this exact
  // HEAD. A new commit resets the breaker by construction.
  const headShort = await readWorkspaceHeadShort(workspacePath, issueId);
  const cycles = readVerificationCycleState(workspacePath, headShort);
  const currentCycles = cycles.cycleCount;

  if (currentCycles >= VERIFICATION_MAX_CYCLES) {
    const reason = `Circuit breaker: ${currentCycles}/${VERIFICATION_MAX_CYCLES} cycles exceeded on this commit — skipping verification`;
    console.log(`[${logPrefix}] ${reason} for ${issueId}`);
    return { outcome: 'skipped', reason };
  }

  // PAN-3847 (FR-11): the run timestamp is captured once here and names the
  // immutable per-run artifact written when the run terminates.
  const runStartedAt = new Date().toISOString();
  console.log(`[${logPrefix}] Running verification gate for ${issueId} (attempt ${currentCycles + 1}/${VERIFICATION_MAX_CYCLES})`);
  appendPipelineEntry(workspacePath, {
    type: 'verification.started',
    issueId,
    source: logPrefix,
    data: { head: headShort },
  });
  // PAN-5623: container gates `docker exec` into the stack; start a reclaimed stack first.
  await restoreReclaimedStack({ issueId, workspacePath, trigger: 'verification' });

  // PAN-5766: this worker has no activity store, so it announces nothing. The
  // failure's summary, the stuck pause reason and an undelivered-feedback
  // reason go on the `verification.failed` entry; deacon-lite announces them
  // (verification-failure-patrol.ts). A run fails at most once.
  let stuckReason: string | null = null;
  let undeliveredReason: string | undefined;
  const escalateStuck = async (failedCheck: string, cycleCount: number): Promise<void> => {
    stuckReason = await escalateVerificationStuck(issueId, failedCheck, cycleCount, logPrefix);
  };
  const deliverFeedback = (message: string, details: Record<string, unknown>) =>
    deliverVerificationFeedback(issueId, message, details, logPrefix, async (_issueId, reason) => {
      undeliveredReason = reason;
      console.warn(`[${logPrefix}] ${issueId} needs you: ${reason}`);
    }, workspacePath);

  // PAN-6944: per-member results of a spanning issue, journaled with the verdict.
  let memberEvidence: MemberVerificationEvidence[] | undefined;
  /** Journal the failure at the point of the failing return, then return it. */
  const failedOutcome = (failedCheck: string, cycleCount: number, summary: string): VerificationRunnerOutcome => {
    appendPipelineEntry(workspacePath, {
      type: 'verification.failed',
      issueId,
      source: logPrefix,
      data: {
        failedCheck,
        cycleCount,
        summary: capJournalSummary(summary),
        ...(stuckReason ? { stuck: stuckReason } : {}),
        ...(undeliveredReason ? { undelivered: undeliveredReason } : {}),
        ...(memberEvidence ? { members: memberEvidence } : {}),
      },
    });
    return { outcome: 'failed', failedCheck, cycleCount, maxCycles: VERIFICATION_MAX_CYCLES };
  };

  try {
    const projectConfig = projectOfWorkspace(issueId, workspacePath);
    const repoRoots = resolveWorkspaceRepoRoots(issueId, workspacePath);
    const isPolyrepo = repoRoots.some(root => root.isPolyrepo);
    // PAN-6944: a spanning issue verifies each member project with its own checks (verifyMembers).
    const isMembers = repoRoots[0] !== undefined && layoutOfRoot(repoRoots[0]) === 'members';
    const keyedRepos = isPolyrepo || isMembers;

    // PAN-3906: the head a test-skip waiver is pinned to. Snapshotted BEFORE the
    // sync below, which can merge `origin/<target>` in and move HEAD — that would
    // expire a waiver the operator just recorded. The gate diff is three-dot.
    // PAN-4527: it is also the launch head later heads are classified against.
    // PAN-6944: a members snapshot throws on a missing member; verifyMembers then fails that member by key.
    const launchHead = await snapshotWorkspaceHeads(issueId, workspacePath).catch((err: unknown) => {
      if (isMembers) return undefined;
      throw err;
    });

    // === Sync target branch ===
    // PAN-6113: set when the target was left unmerged; the gates then diff from here.
    let unmergedBase: string | undefined;
    let unmergedBases: ReadonlyMap<string, string> = new Map();
    if (options.syncTargetBranch !== false) {
      if (repoRoots.length === 0) {
        console.log(`[${logPrefix}] No git directories found in workspace ${workspacePath} — skipping sync`);
      } else {
        const synced = await syncRootsToTargetBranch(issueId, workspacePath, repoRoots, prHeadFailures, projectConfig, isPolyrepo, logPrefix);
        const syncResults = synced.syncResults;
        unmergedBase = synced.unmergedBase;
        unmergedBases = synced.unmergedBases;

        const postSyncMergedOutcome = await skipMergedVerification(issueId, logPrefix);
        if (postSyncMergedOutcome) return postSyncMergedOutcome;

        const failures = syncResults.filter(r => !r.success);

        if (failures.length > 0) {
          const newCycleCount = currentCycles + 1;
          const failedCheck = 'sync-target-branch';
          const { summary, feedbackBody } = buildSyncFailureFeedback(issueId, failures, keyedRepos, newCycleCount);

          if (shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)) {
            await escalateStuck(failedCheck, newCycleCount);
          }

          try {
            const fileResult = await writeFeedbackFile({
              issueId,
              workspacePath,
              specialist: 'verification-gate',
              outcome: 'failed',
              summary: `Sync FAILED${keyedRepos ? ` in ${failures.length} repo(s)` : ''} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES})`,
              markdownBody: feedbackBody + staysLocalNote(issueId),
            });
            if (fileResult.success) {
              const hasConflicts = failures.some(f => f.hasConflicts);
              const repoList = keyedRepos ? failures.map(f => f.repoName).join(', ') : basename(workspacePath);
              const msg = shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)
                ? `VERIFICATION STUCK for ${issueId}.\nFailed check: ${failedCheck}${hasConflicts ? ' — merge conflicts' : ''} in ${repoList} after repeated attempts.\n\nMUST READ: ${fileResult.filePath}\n\nFix every reported failure, commit and push the corrections, then run pan done ${issueId} -c "<summary>" to reset verification and return the latest commit to the normal pipeline.`
                : `VERIFICATION FAILED for ${issueId}.\nFailed check: ${failedCheck}${hasConflicts ? ' — merge conflicts' : ''} in ${repoList}.\n\nMUST READ: ${fileResult.filePath}\n\nUse your Read tool to open this file, read every line, fix the sync issues, commit and push every change, then request a new review with pan review request. Do NOT stop at the prompt — keep working until pan review request completes successfully.`;
              await deliverFeedback(msg, {
                failedCheck,
                feedbackPath: fileResult.filePath,
              });
            }
          } catch (feedbackErr: any) {
            console.error(`[${logPrefix}] Failed to write sync-target feedback for ${issueId}:`, feedbackErr);
          }

          return failedOutcome(failedCheck, newCycleCount, summary);
        }

        for (const result of syncResults) {
          const displayName = keyedRepos ? result.repoName : basename(workspacePath);
          if (result.alreadyUpToDate) {
            console.log(`[${logPrefix}] ${displayName}: Already up to date with ${result.targetBranch}`);
          } else if (result.commitsBehind) {
            console.log(`[${logPrefix}] ${displayName}: ${result.commitsBehind} commit(s) behind ${result.targetBranch}, merges cleanly — verifying the PR head; CI tests the merge`);
          } else {
            console.log(`[${logPrefix}] ${displayName}: Merged latest ${result.targetBranch}`);
          }
        }
      }
    } else {
      console.log(`[${logPrefix}] Skipping target-branch sync for ${issueId}; verifying current workspace state`);
    }

    const postSyncMergedOutcome = await skipMergedVerification(issueId, logPrefix);
    if (postSyncMergedOutcome) return postSyncMergedOutcome;

    let testsMode: ReturnType<typeof selectVerificationGates>['testsMode'];
    let artifactExtras: Partial<ReturnType<typeof selectVerificationGates>['artifactExtras']>;
    let rawGateResults: QualityGateResult[];
    let gateResults: QualityGateResult[];
    let notRun: string[] = [];
    let ciTestRed = false;
    let verifiedHeadShort: string | undefined;
    if (isMembers) {
      // PAN-1728: the spec lives in the home; its integrity is checked once for the issue.
      const planIntegrityStart = Date.now();
      const planIntegrity = await evaluatePlanIntegrityGate(issueId, workspacePath, repoRoots);
      if (!planIntegrity.failed) options.onQuickChecksPassed?.();
      const run = planIntegrity.failed
        ? { gateResults: [{ name: 'plan-integrity', passed: false, required: true, output: planIntegrity.evidence, durationMs: Date.now() - planIntegrityStart, error: planIntegrity.error ?? 'Diff changes the spec beyond lifecycle status fields' }], evidence: [], testsOnCi: false }
        : await verifyMembers(repoRoots, unmergedBases, launchHead, {
          issueId, workspacePath, workspaceInfo, logPrefix,
          ...(options.onGateLog ? { onGateLog: options.onGateLog } : {}),
          onAdmissionPhase: (state) => markVerificationWorkerAdmissionPhase(issueId, state),
        });
      memberEvidence = run.evidence;
      testsMode = run.testsOnCi ? 'ci' : 'local';
      artifactExtras = {};
      rawGateResults = gateResults = run.gateResults;
    } else {
      const selected = selectVerificationGates(projectConfig, workspacePath, logPrefix);
      const gates = selected.gates;
      testsMode = selected.testsMode;
      artifactExtras = selected.artifactExtras;

      // PAN-666: the ref a changed-file-scoped gate diffs against: `origin/<target>`
      // once it is merged in above, else the merge base (PAN-6113). Both are the
      // pre-PR baseline; `vitest run --changed {{CHANGED_BASE}}` then runs only the
      // tests affected by the PR and ignores pre-existing failures elsewhere.
      const changedBase = unmergedBase ?? targetRefOf(issueId, repoRoots[0]?.targetBranch ?? getSyncTargetBranch(workspacePath, projectConfig, undefined));
      const placeholders = buildVerificationPlaceholders(workspacePath, projectConfig, changedBase);

      // PAN-666 (AC#3): make changed-file scoping visible so humans know pre-existing
      // failures in unmodified files were not run and may be accumulating.
      if (Object.values(gates).some(g => g.command?.includes('CHANGED_BASE'))) {
        console.log(
          `[${logPrefix}] Test gate is scoped to files changed since ${changedBase} ` +
          `(PAN-666). Pre-existing failures in files this PR did not touch are NOT run — ` +
          `they may be accumulating as tech debt on the target branch.`,
        );
      }

      // PAN-4531: a decided run (merged, superseded, CI red) starts no further gate.
      // PAN-4624: CI verdicts are stored under the PR head, which in a polyrepo
      // is the primary member repo's sha, not the wrapper's HEAD.
      const launchCiHeadShort = ciVerdictHead8(repoRoots, launchHead, headShort);
      const decided = createDecidedStopCheck({
        issueId, workspacePath, logPrefix, repoRoots, launchHead, launchHeadShort: launchCiHeadShort, testsMode,
        checkSuperseded: options.syncTargetBranch !== false,
      });
      const decidedBeforeGates = await decided.isDecided();

      // Install dependencies for monorepo workspaces.
      // Polyrepo workspaces manage deps per-repo via quality gate commands or containers.
      let dependenciesInstalled = false;
      if (decidedBeforeGates) {
        console.log(`[${logPrefix}] Outcome for ${issueId} already decided (${decided.stop!.kind}) — running no local gate`);
      } else if (!isPolyrepo) {
        dependenciesInstalled = await installWorkspaceDependencies(workspacePath, projectConfig, logPrefix, { keepLockfile: isExternalReviewWorktree(workspacePath) });
      } else {
        console.log(`[${logPrefix}] Polyrepo workspace — per-repo dependencies managed by quality gates`);
      }

      // PAN-2665: write the artifact incrementally so the dashboard's Test/Lint
      // node shows gates completing live. Every write is best-effort — a failed
      // artifact write must never fail verification itself.
      const liveGateResults: import('./validation.js').QualityGateResult[] = [];
      let liveGateName: string | undefined;
      let liveGateTail = '';
      let lastTailWriteMs = 0;
      const writeLiveArtifact = () => {
        try {
          writeVerificationArtifact(workspacePath, issueId, liveGateResults, {
            currentGate: liveGateName,
            currentGateOutput: liveGateTail || undefined,
            ...artifactExtras,
          });
        } catch { /* best-effort */ }
      };
      writeLiveArtifact();

      // PAN-3847 (FR-12): the test-skip gate runs before the quality gates — a diff
      // that adds skipped/only tests, or removes more test calls across the whole
      // diff than it adds (PAN-3906), fails verification as a required `test-skip`
      // gate without burning a full suite run. PR #3872 finding 4: a diff that
      // cannot be computed fails the gate too. Finding 6: the gate runs once per
      // repository root and violations aggregate, so a skipped test in a secondary
      // repo cannot slip past it.
      const testSkipStart = Date.now();
      const testSkip = decidedBeforeGates ? null : await evaluateTestSkipGate(workspacePath, repoRoots, launchHead, (branch) => targetRefOf(issueId, branch));
      // PAN-1728: the spec is immutable after planning; a work-agent edit to it fails
      // a required `plan-integrity` check before the quality gates run.
      const planIntegrityStart = Date.now();
      const planIntegrity = !testSkip || testSkip.failed ? null : await evaluatePlanIntegrityGate(issueId, workspacePath, repoRoots);
      if (planIntegrity && !planIntegrity.failed && !await decided.isDecided()) options.onQuickChecksPassed?.();

      rawGateResults = !testSkip ? [] : !testSkip.failed && !planIntegrity?.failed
        ? await runQualityGates(gates, workspacePath, 'pre_push', {
        issueId,
        shouldStop: () => decided.isDecided(),
        dependenciesInstalled,
        isRemote: workspaceInfo.isRemote,
        vmName: workspaceInfo.vmName,
        placeholders,
        workspaceEnv: loadWorkspaceEnvForProject(projectConfig, workspacePath),
        ...(options.onGateLog ? { onLog: options.onGateLog } : {}),
        onAdmissionPhase: (state) => markVerificationWorkerAdmissionPhase(issueId, state),
        onGateStart: (name) => {
          liveGateName = name;
          liveGateTail = '';
          writeLiveArtifact();
        },
        onGateOutput: (_name, chunk) => {
          // Rolling ANSI-stripped tail, flushed at most once per second so the
          // Test/Lint panel streams the running gate without hammering the disk.
          // eslint-disable-next-line no-control-regex
          liveGateTail = (liveGateTail + chunk.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')).slice(-4000);
          const now = Date.now();
          if (now - lastTailWriteMs >= 1000) {
            lastTailWriteMs = now;
            writeLiveArtifact();
          }
        },
        onGateResult: (result) => {
          liveGateResults.push(result);
          liveGateName = undefined;
          liveGateTail = '';
          writeLiveArtifact();
        },
      })
        : planIntegrity?.failed
          ? [{ name: 'plan-integrity', passed: false, required: true, output: planIntegrity.evidence, durationMs: Date.now() - planIntegrityStart, error: planIntegrity.error ?? 'Diff changes the spec beyond lifecycle status fields' }]
          : [{ name: 'test-skip', passed: false, required: true, output: testSkip.evidence, durationMs: Date.now() - testSkipStart, error: testSkip.error ?? 'Diff adds skipped or only-tests or removes test cases' }];

      // PAN-4590: the Semgrep `sast` gate runs once every other local gate passed.
      // Null when off; advisory (never blocking) unless the mode is `blocking`.
      const sastGate = testSkip && !rawGateResults.some((r) => !r.passed && r.required !== false) && !await decided.isDecided()
        ? await runSastGate({
          issueId, workspacePath, repoRoots, projectOverride: projectConfig?.verification?.sast, logPrefix,
          onAdmissionPhase: (state) => markVerificationWorkerAdmissionPhase(issueId, state),
        })
        : null;
      // PAN-3906: an operator override stays visible in the verification artifact
      // even though it let the gate pass.
      const localGateResults = [
        ...(testSkip && !testSkip.failed && testSkip.waiverApplied
          ? [{ name: 'test-skip', passed: true, required: true, output: testSkip.evidence, durationMs: Date.now() - testSkipStart }]
          : []),
        ...rawGateResults,
        ...(sastGate ? [sastGate] : []),
      ];
      // PAN-4531: a commit that landed during the last gate is caught here, before
      // the verdict, rather than producing a verdict for a tree that moved. A
      // failed gate is checked too: a commit during it supersedes the failure.
      // Red CI only replaces a clean local run; a local failure keeps its verdict.
      const localFailed = localGateResults.some((r) => !r.passed && r.required !== false);
      await decided.isDecided();
      const decidedStop = decided.stop?.kind === 'ci-red' && localFailed ? undefined : decided.stop;
      if (decidedStop?.kind === 'merged') return decidedStop.outcome;
      if (decidedStop?.kind === 'superseded') {
        const reason = `HEAD moved from ${launchCiHeadShort ?? 'the launch head'} to ${decidedStop.head ?? 'a new commit'} during verification`;
        try { markRunningVerificationArtifactSkipped(workspacePath, reason); } catch { /* best-effort */ }
        console.log(`[${logPrefix}] Verification of ${issueId} superseded: ${reason}`);
        return { outcome: 'deferred', reason, superseded: { from: launchCiHeadShort, to: decidedStop.head } };
      }
      notRun = decidedStop?.kind === 'ci-red'
        ? Object.entries(gates)
          .filter(([name, gate]) => (gate.phase || 'pre_push') === 'pre_push' && !localGateResults.some((r) => r.name === name))
          .map(([name]) => name)
        : [];
      if (notRun.length > 0) {
        console.log(`[${logPrefix}] CI test job already red for ${issueId} — local gates not run: ${notRun.join(', ')}`);
      }

      // PAN-3965: in `ci` mode the test gate's verdict for this head is the CI
      // test job. When it is already known red, re-requesting review on the same
      // head fails `test` again instead of passing on typecheck+lint alone — so a
      // resubmit without a fix counts against the attempt budget as it always did.
      // PAN-4527: the verdict is for the head being verified now. The worker's own
      // sync merge keeps the launch head (CI never sees that local merge commit);
      // an agent commit since launch makes the new commit the verified head.
      verifiedHeadShort = testsMode === 'ci'
        ? (await readVerifiedHead(repoRoots, launchHead, launchCiHeadShort, issueId, workspacePath)).short
        : headShort;
      const ciGate = ciTestGateVerdict({
        stoppedCiRed: decidedStop?.kind === 'ci-red',
        newestCiTestFailed: testsMode === 'ci' && readLatestCiTestResult(workspacePath, verifiedHeadShort) === 'failed',
        notRunCount: notRun.length,
        localFailed: localGateResults.some((r) => !r.passed && r.required !== false),
      });
      if (ciGate === 'rerun') {
        // PAN-6178: the supervisor restarts a superseded run; the same head, now green.
        const reason = `the CI test job for ${verifiedHeadShort ?? 'the head'} re-ran green after this run skipped gates`;
        try { markRunningVerificationArtifactSkipped(workspacePath, reason); } catch { /* best-effort */ }
        console.log(`[${logPrefix}] Verification of ${issueId} superseded: ${reason}`);
        return { outcome: 'deferred', reason, superseded: { from: verifiedHeadShort, to: verifiedHeadShort } };
      }
      ciTestRed = ciGate === 'red';
      gateResults = ciTestRed
        ? [...localGateResults, {
          name: 'test',
          passed: false,
          required: true,
          durationMs: 0,
          output: `The CI test job already failed on this head (${verifiedHeadShort}). Fix it and push a new commit; see .pan/feedback/ for the CI failure details.`,
        }]
        : localGateResults;
    }

    const postGateMergedOutcome = await skipMergedVerification(issueId, logPrefix, workspacePath);
    if (postGateMergedOutcome) return postGateMergedOutcome;

    // PAN-6944: across members a code failure outranks another member's infra-unavailable gate.
    const failedGate = (memberEvidence && gateResults.find(r => !r.passed && r.required !== false && !r.infraUnavailable))
      || gateResults.find(r => !r.passed && r.required !== false);

    // PAN-2461: an infra-unavailable gate (container/docker missing) is NOT a code
    // failure — it must not consume a verification attempt or pause the agent.
    // PAN-5760: it is journaled `verification.deferred`, which deacon-lite
    // re-requests (bounded), instead of `verification.failed`, which it never does.
    if (failedGate?.infraUnavailable) {
      const deferReason = failedGate.error ?? `${failedGate.name} could not run`;
      // Finalize the live artifact so the Test/Lint node doesn't stay stuck at
      // "running" — the infra gate's error explains what could not run. It is
      // latest-only (no per-run file), so it never counts as a failed cycle.
      try {
        writeVerificationArtifact(workspacePath, issueId, gateResults, { skipReason: `Verification deferred: ${deferReason}` });
      } catch { /* best-effort */ }
      console.warn(`[${logPrefix}] Gate "${failedGate.name}" could not run for ${issueId}: ${deferReason} — attempt NOT counted (${currentCycles}/${VERIFICATION_MAX_CYCLES} used)`);
      const isMergeVerify = logPrefix === MERGE_VERIFY_SOURCE;
      // Key the deferral count on the PR head, which only the agent's pushes
      // move. The workspace head is useless here: this run's merge of the
      // target branch is never pushed after a deferral, so it would be a new
      // head every round and the cap would never trip.
      // PAN-5762: journal only. This worker has no activity store; deacon-lite
      // announces the deferral, and escalates the cap, from the journal.
      const deferHead = await readPrHeadIdentity(issueId, workspacePath);
      const deferrals = await recordVerificationDeferral({
        issueId, workspacePath, source: logPrefix, failedCheck: failedGate.name, reason: deferReason, head: deferHead,
        stackRebuild: stackRebuildDecision(failedGate),
      });
      console.warn(`[${logPrefix}] ${issueId}: deferral ${deferrals} at this PR head (deacon-lite retries up to ${VERIFICATION_DEFERRAL_CAP})`);
      // PAN-5950: rebuild only a broken stack; a stopped container was already started by the gate.
      await rebuildStackAfterDeferral(issueId, failedGate, logPrefix);
      // The merge door would requeue a `deferred` outcome every minute with no
      // budget, rebuilding the stack each time, so it keeps its failed result.
      if (isMergeVerify) return { outcome: 'failed', failedCheck: failedGate.name, cycleCount: currentCycles, maxCycles: VERIFICATION_MAX_CYCLES };
      return { outcome: 'deferred', reason: `Verification deferred: ${failedGate.name} could not run (${deferReason})` };
    }

    // Durable terminal record of this gate run, surfaced by the issue tree's
    // Test/Lint node (replaces the incremental 'running' writes above).
    // PAN-3847 (FR-11): also written to an immutable per-run file named by run
    // time and head, so feedback references a path later runs cannot overwrite.
    // PAN-6772: read through the workspace's trusted git dir (`readWorkspaceHeadShort`).
    const head8 = await readWorkspaceHeadShort(workspacePath, issueId);
    let runArtifactPath: string | undefined;
    try {
      const finalArtifact = writeVerificationArtifact(workspacePath, issueId, gateResults, {
        ranAt: runStartedAt,
        ...(head8 ? { head8 } : {}),
        ...artifactExtras,
        ...(notRun.length > 0 ? { notRun } : {}),
        ...(ciTestRed && verifiedHeadShort ? { ciTestHead: verifiedHeadShort } : {}),
      });
      runArtifactPath = finalArtifact.path;
    } catch (artifactErr: any) {
      console.warn(`[${logPrefix}] Could not write verification artifact for ${issueId}: ${artifactErr.message}`);
    }

    if (failedGate) {
      const newCycleCount = currentCycles + 1;
      const failedCheck = failedGate.name;
      const fullOutputPath = runArtifactPath ?? verificationArtifactPath(workspacePath);
      const summary = `Verification FAILED at ${failedCheck} (${failedGate.durationMs}ms).${memberEvidence ? `\n\nFailed member checks:\n${formatMemberFailures(gateResults)}` : ''}\n\nFull gate output: ${fullOutputPath}`;

      await reportVerificationCheckRun(workspacePath, issueId, headShort, 'failure', `verification failed at ${failedCheck}`, summary, logPrefix);

      const shouldEscalate = shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount);

      if (shouldEscalate) {
        await escalateStuck(failedCheck, newCycleCount);
      }

      const feedbackBody = shouldEscalate
        ? `VERIFICATION STUCK for ${issueId} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES}):\n\nFailed check: ${failedCheck}\n\n${summary}\n\n${buildFinalFailureInstructions(issueId)}`
        : `VERIFICATION FAILED for ${issueId} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES}):\n\nFailed check: ${failedCheck}\n\n${summary}\n\n## REQUIRED: Fix the failing check, push, and request a new review\n\n1. Read the complete gate output at \`${fullOutputPath}\` carefully\n2. Fix the code causing the failure\n3. Run the failing check locally to verify it passes\n4. Commit every change\n5. Invoke the /rebase-and-submit skill for ${issueId} — this is an atomic task. Because verification already ran once (a PR exists), the skill will push your branch and run \`pan review request ${issueId} -m "Fixed ${failedCheck}"\` for you. NEVER curl \`/api/review/...\` or any dashboard endpoint — \`pan review request\` is the only supported re-entry point.\n\n\`pan review request\` returns as soon as the request is accepted. When it exits 0 you are done: end your turn and wait. Do not poll \`pan show\`, files, or terminals — Overdeck will message you when verification passes or fails and when reviewers request changes. If it exits non-zero, reconcile the failure and try again.`;

      try {
        const fileResult = await writeFeedbackFile({
          issueId,
          workspacePath,
          specialist: 'verification-gate',
          outcome: 'failed',
          summary: `Verification FAILED at ${failedCheck} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES})`,
          markdownBody: feedbackBody + staysLocalNote(issueId),
        });
        if (fileResult.success) {
          const msg = shouldEscalate
            ? `VERIFICATION STUCK for ${issueId}.\nFailed check: ${failedCheck} after repeated attempts.\n\nMUST READ: ${fileResult.filePath}\n\nFix every reported failure, commit and push the corrections, then run pan done ${issueId} -c "<summary>" to reset verification and return the latest commit to the normal pipeline.`
            : `VERIFICATION FAILED for ${issueId}.\nFailed check: ${failedCheck}.\n\nMUST READ: ${fileResult.filePath}\n\nUse your Read tool to open this file, read every line, fix the failing check, commit every change, and invoke /rebase-and-submit. The skill will push and request a new review with pan review request, which returns as soon as the request is accepted. When it exits 0 you are done: end your turn and wait — do not poll pan show, files, or terminals. Overdeck will message you when verification passes or fails and when reviewers request changes.`;
          await deliverFeedback(msg, {
            failedCheck,
            feedbackPath: fileResult.filePath,
          });
        }
      } catch (feedbackErr: any) {
        console.error(`[${logPrefix}] Failed to write verification feedback for ${issueId}:`, feedbackErr);
      }

      return failedOutcome(failedCheck, newCycleCount, summary);
    }

    // xBRIEF AC gate: check all acceptance criteria are completed (runs after quality gates)
    // Wrap in try-catch to detect merge conflict markers in the xBRIEF document and send
    // actionable feedback rather than falling through to a generic infrastructure error.
    let acStatus: ReturnType<typeof getXBriefACStatus>;
    try {
      // PAN-7003: `pan task` ticks criteria in the pipeline workspace, so in an external worktree they
      // are open however complete the work is. The review judges the PR against them.
      acStatus = isExternalReviewWorktree(workspacePath) ? null : getXBriefACStatus(workspacePath);
    } catch (xbriefErr: any) {
      if (xbriefErr instanceof XBriefMergeConflictError) {
        const newCycleCount = currentCycles + 1;
        const failedCheck = 'vbrief-conflicts';
        const summary = `xBRIEF spec has unresolved git merge conflict markers. Resolve all conflict markers in the spec file and commit before resubmitting.`;
        if (shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)) {
          await escalateStuck(failedCheck, newCycleCount);
        }
        const feedbackBody = shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)
          ? `VERIFICATION STUCK for ${issueId} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES}):\n\nFailed check: ${failedCheck}\n\n${summary}\n\n${buildFinalFailureInstructions(issueId)}`
          : `VERIFICATION FAILED for ${issueId} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES}):\n\nFailed check: ${failedCheck}\n\n${summary}\n\n## REQUIRED: Fix merge conflicts in xBRIEF spec BEFORE resubmitting\n\n1. Open the xBRIEF spec (on main in .pan/specs/)\n2. Find and resolve all <<<<<<< HEAD / ======= / >>>>>>> conflict markers\n3. Ensure the file is valid JSON (only keep ONE version of each conflicted block)\n4. Commit the fixed file on main\n5. ONLY THEN resubmit: pan review request ${issueId} -m "Resolved spec merge conflict"\n\nDo NOT resubmit until the spec parses cleanly.`;
        try {
          const fileResult = await writeFeedbackFile({
            issueId,
            workspacePath,
            specialist: 'verification-gate',
            outcome: 'failed',
            summary: `xBRIEF plan has merge conflicts (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES})`,
            markdownBody: feedbackBody + staysLocalNote(issueId),
          });
          if (fileResult.success) {
            const msg = shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)
              ? `VERIFICATION STUCK for ${issueId}.\nFailed check: ${failedCheck} after repeated attempts.\n\nMUST READ: ${fileResult.filePath}\n\nFix every reported failure, commit and push the corrections, then run pan done ${issueId} -c "<summary>" to reset verification and return the latest commit to the normal pipeline.`
              : `VERIFICATION FAILED for ${issueId}.\nFailed check: ${failedCheck} — the xBRIEF document has merge conflict markers.\n\nMUST READ: ${fileResult.filePath}\n\nUse your Read tool to open this file, read every line, resolve the merge conflict markers, commit and push the fix, then request a new review with pan review request. Do NOT stop at the prompt — keep working until pan review request completes successfully.`;
            await deliverFeedback(msg, {
              failedCheck,
              feedbackPath: fileResult.filePath,
            });
          }
        } catch (feedbackErr: any) {
          console.error(`[${logPrefix}] Failed to write xBRIEF conflict feedback for ${issueId}:`, feedbackErr);
        }
        return failedOutcome(failedCheck, newCycleCount, summary);
      }
      throw xbriefErr;
    }
    if (acStatus && !acStatus.allCompleted) {
      const newCycleCount = currentCycles + 1;
      const failedCheck = 'vbrief-ac';
      const incompleteList = acStatus.items
        .filter(i => i.pending > 0)
        .map(i => {
          const pendingAC = i.criteria
            .filter(ac => ac.status !== 'completed' && ac.status !== 'cancelled')
            .map(ac => `  - [ ] ${ac.title}`)
            .join('\n');
          return `### ${i.itemTitle} (${i.pending}/${i.total} incomplete)\n${pendingAC}`;
        })
        .join('\n\n');
      const summary = `Acceptance criteria check FAILED — ${acStatus.totalPending}/${acStatus.totalCount} AC incomplete:\n\n${incompleteList}`;

      if (shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)) {
        await escalateStuck(failedCheck, newCycleCount);
      }

      const feedbackBody = shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)
        ? `VERIFICATION STUCK for ${issueId} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES}):\n\nFailed check: ${failedCheck}\n\n${summary}\n\n${buildFinalFailureInstructions(issueId)}`
        : `VERIFICATION FAILED for ${issueId} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES}):\n\nFailed check: ${failedCheck}\n\n${summary}\n\n${buildAcFailureInstructions(issueId)}`;

      try {
        const fileResult = await writeFeedbackFile({
          issueId,
          workspacePath,
          specialist: 'verification-gate',
          outcome: 'failed',
          summary: `AC check FAILED — ${acStatus.totalPending}/${acStatus.totalCount} incomplete (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES})`,
          markdownBody: feedbackBody + staysLocalNote(issueId),
        });
        if (fileResult.success) {
          const msg = shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)
            ? `VERIFICATION STUCK for ${issueId}.\nFailed check: ${failedCheck} after repeated attempts.\n\nMUST READ: ${fileResult.filePath}\n\nFix every reported failure, commit and push the corrections, then run pan done ${issueId} -c "<summary>" to reset verification and return the latest commit to the normal pipeline.`
            : `VERIFICATION FAILED for ${issueId}.\nFailed check: ${failedCheck} — ${acStatus.totalPending} AC incomplete.\n\nMUST READ: ${fileResult.filePath}\n\nUse your Read tool to open this file, read every line, complete all pending acceptance criteria, commit and push every change, then request a new review with pan review request. Do NOT stop at the prompt — keep working until pan review request completes successfully.`;
          await deliverFeedback(msg, {
            failedCheck,
            feedbackPath: fileResult.filePath,
          });
        }
      } catch (feedbackErr: any) {
        console.error(`[${logPrefix}] Failed to write AC verification feedback for ${issueId}:`, feedbackErr);
      }

      return failedOutcome(failedCheck, newCycleCount, summary);
    }

    // PAN-4810: decided again here; adoption may journal its entry after this run was dispatched.
    const taskBlockers = options.skipPlanChecklist || await isAdoptedWorkspaceWithoutPlan(workspacePath)
      ? []
      : await checkIncompletePlanItems(workspacePath, issueId);
    const postChecklistMergedOutcome = await skipMergedVerification(issueId, logPrefix);
    if (postChecklistMergedOutcome) return postChecklistMergedOutcome;

    if (taskBlockers.length > 0) {
      const newCycleCount = currentCycles + 1;
      const failedCheck = 'incomplete-plan-items';
      const itemIds = taskBlockers
        .map((line) => line.match(/^\s+-\s+(\S+)/)?.[1])
        .filter((id): id is string => Boolean(id));
      const summary = `Checklist completion check FAILED — ${itemIds.length} incomplete item(s) remain:\n\n${taskBlockers.join('\n')}`;

      if (shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)) {
        await escalateStuck(failedCheck, newCycleCount);
      }

      const feedbackBody = shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)
        ? `VERIFICATION STUCK for ${issueId} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES}):\n\nFailed check: ${failedCheck}\n\n${summary}\n\n${buildFinalFailureInstructions(issueId)}`
        : `VERIFICATION FAILED for ${issueId} (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES}):\n\nFailed check: ${failedCheck}\n\n${summary}\n\n${incompleteItemsNextStep(issueId, itemIds)}`;

      try {
        const fileResult = await writeFeedbackFile({
          issueId,
          workspacePath,
          specialist: 'verification-gate',
          outcome: 'failed',
          summary: `Checklist completion check FAILED — ${itemIds.length} incomplete item(s) remain (attempt ${newCycleCount}/${VERIFICATION_MAX_CYCLES})`,
          markdownBody: feedbackBody + staysLocalNote(issueId),
        });
        if (fileResult.success) {
          const msg = shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)
            ? `VERIFICATION STUCK for ${issueId}.\nFailed check: ${failedCheck} after repeated attempts.\n\nMUST READ: ${fileResult.filePath}\n\nFix every reported failure, commit and push the corrections, then run pan done ${issueId} -c "<summary>" to reset verification and return the latest commit to the normal pipeline.`
            : `VERIFICATION FAILED for ${issueId}.\nFailed check: ${failedCheck} — ${itemIds.length} incomplete item(s) remain.\n\nMUST READ: ${fileResult.filePath}\n\nRead the file, complete every listed item with pan task after committing and pushing, then request a new review with pan review request.`;
          await deliverFeedback(msg, {
            failedCheck,
            feedbackPath: fileResult.filePath,
          });
        }
      } catch (feedbackErr: any) {
        console.error(`[${logPrefix}] Failed to write open-task verification feedback for ${issueId}:`, feedbackErr);
      }

      return failedOutcome(failedCheck, newCycleCount, summary);
    }

    // PAN-2179: reject a plan-only / zombie changeset before it can reach
    // review/merge. A work agent that never got its kickoff (or did nothing)
    // leaves a branch whose only changes are pipeline artifacts (.pan/xBRIEF task state);
    // lint/test/build and the AC gate all pass trivially on no code, so without
    // this guard the empty "completion" silently advances. Bounce it back.
    const changesetHasContent = await workspaceChangesetHasContent(issueId, workspacePath);
    const postDiffMergedOutcome = await skipMergedVerification(issueId, logPrefix);
    if (postDiffMergedOutcome) return postDiffMergedOutcome;

    if (changesetHasContent === false) {
      const newCycleCount = currentCycles + 1;
      const failedCheck = 'empty-changeset';
      const comparedTargets = repoRoots.map(root => `${root.repoKey}:${targetRefOf(issueId, root.targetBranch)}`).join(', ');
      const summary = `Branch has no implementation — only pipeline artifacts (.pan/xBRIEF task state) changed across workspace repos vs ${comparedTargets}. The work agent produced no code (likely a kickoff-delivery zombie — PAN-2179).`;
      if (shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)) {
        await escalateStuck(failedCheck, newCycleCount);
      }
      try {
        const msg = shouldEscalateVerificationFailure(cycles, failedCheck, newCycleCount)
          ? `VERIFICATION STUCK for ${issueId}.\nFailed check: ${failedCheck} after ${newCycleCount}/${VERIFICATION_MAX_CYCLES} attempts — branch still has no implementation.\n\n${buildFinalFailureInstructions(issueId)}`
          : `VERIFICATION FAILED for ${issueId}.\nFailed check: ${failedCheck} — your branch contains NO code (only .pan/xBRIEF task state changed across ${comparedTargets}).\n\nYou must actually implement the issue: read the plan (.pan/spec.vbrief.json + the issue body), write and commit the code, push, then run pan review request. Do NOT stop at the prompt — keep working until pan review request completes.`;
        await deliverFeedback(msg, {
          failedCheck,
          changedBase: comparedTargets,
        });
        console.error(`[${logPrefix}] VERIFICATION FAILED for ${issueId}: empty-changeset (no content files across ${comparedTargets})`);
      } catch (feedbackErr: any) {
        console.error(`[${logPrefix}] Failed to send empty-changeset feedback for ${issueId}:`, feedbackErr);
      }
      return failedOutcome(failedCheck, newCycleCount, summary);
    }
    if (changesetHasContent === undefined) {
      console.warn(`[${logPrefix}] empty-changeset guard skipped (one or more repo diffs failed)`);
    }

    // Snapshot HEAD at verification pass time — compared with reviewedAtCommit
    // after review to skip redundant test-agent when no code changed.
    // PAN-2948: polyrepo-aware — the wrapper repo's HEAD never changes, so
    // snapshotting it would make this comparison report "no drift" forever.
    let lastVerifiedCommit: HeadAnchor | undefined;
    try {
      lastVerifiedCommit = await snapshotWorkspaceHeads(issueId, workspacePath);
    } catch { /* non-fatal — skip optimization if we can't get HEAD */ }

    const prePassMergedOutcome = await skipMergedVerification(issueId, logPrefix);
    if (prePassMergedOutcome) return prePassMergedOutcome;

    const testsOnCi = testsMode === 'ci';
    await reportVerificationCheckRun(
      workspacePath,
      issueId,
      headShort,
      'success',
      'verification gate passed',
      testsOnCi
        ? 'Every required local gate passed; the test gate is the CI test job on this head (PAN-3965).'
        : 'Every required gate passed (changed-file scope).',
      logPrefix,
    );
    // PAN-3847 (FR-10): a verification pass lifts the stuck pause.
    await liftVerificationStuckPause(issueId, logPrefix);
    void capturePipelineStageForIssue(issueId, 'verification_passed');
    console.log(`[${logPrefix}] Verification passed for ${issueId}${lastVerifiedCommit ? ` (HEAD=${lastVerifiedCommit.slice(0, 8)})` : ''} — proceeding to review-agent`);

    // The verified sha. A polyrepo anchor is a COMPOSITE snapshot string, so
    // slicing it yields garbage — resolve the primary repo's sha out of it,
    // the same way the `overdeck/tests` stamp below does.
    const verifiedSha = primaryShaFromAnchor(lastVerifiedCommit, repoRoots[0]?.repoKey);
    const passedHead8 = verifiedSha?.slice(0, 8) ?? headShort;
    appendPipelineEntry(workspacePath, {
      type: 'verification.passed',
      issueId,
      source: logPrefix,
      data: { head: passedHead8, ...(memberEvidence ? { members: memberEvidence } : {}) },
    });
    await deliverVerificationPass(issueId, passedHead8, logPrefix);

    // Post overdeck/test=success for branch protection's required context
    // (Decision 7). PAN-3847: the stamp binds to the anchor snapshotted at pass
    // time (the primary repo's sha for a composite polyrepo anchor). PAN-6447:
    // the description names the gates that actually ran, so nobody reads it as
    // a full-suite proof. Non-fatal on failure.
    void (async () => {
      try {
        const project = projectOfWorkspace(issueId, workspacePath);
        const repo = issueStaysLocal(issueId) ? undefined : project?.github_repo;
        if (!repo || !repo.includes('/')) return;
        const [owner, name] = repo.split('/');
        const { postOverdeckTestsStatus } = await import('../github-app.js');
        const description = verificationPassDescription(
          rawGateResults.filter((r) => r.passed && !r.skipped).map((r) => r.name),
          testsOnCi,
        );
        await postOverdeckTestsStatus(workspacePath, owner!, name!, 'success', description, verifiedSha);
      } catch (err: any) {
        console.warn(`[${logPrefix}] Failed to post overdeck/tests status: ${err.message}`);
      }
    })();
    return { outcome: 'passed' };

  } catch (verifyErr: any) {
    const errorMergedOutcome = await skipMergedVerification(issueId, logPrefix);
    if (errorMergedOutcome) return errorMergedOutcome;

    // PAN-5766: the supervisor announces an `error` outcome in the dashboard.
    console.error(`[${logPrefix}] Verification infrastructure error for ${issueId}:`, verifyErr);
    return { outcome: 'error', message: verifyErr.message };
  }
}

// ─── PAN-1249: additive Effect variant ────────────────────────────────────────

/**
 * Effect-typed variant of {@link runVerificationForIssue}.
 *
 * Always succeeds — the legacy Promise already collapses every failure mode
 * into a discriminated `VerificationRunnerOutcome` union (`{ outcome: 'error' }`),
 * so the Effect error channel stays empty.
 */
export function runVerificationForIssue(
  issueId: string,
  workspacePath: string,
  workspaceInfo: WorkspaceInfo,
  logPrefix: string,
  options: VerificationRunnerOptions = {},
): Effect.Effect<VerificationRunnerOutcome> {
  return Effect.promise(async () => {
    // PAN-5932: before any sync, gate or head read — git in a metadata-only dir reads the primary checkout.
    const notWorktree = workspaceInfo.isRemote ? null : await checkWorkspaceIsWorktree(issueId, workspacePath);
    if (notWorktree) return refuseVerificationOutsideWorktree(issueId, workspacePath, logPrefix, notWorktree);
    // PAN-7003: verify a worktree Overdeck does not own exactly as it stands. The target-branch and
    // PR-head syncs merge into or reset the tree, and `pan task` cannot tick a checklist there.
    const resolved = !workspaceInfo.isRemote && isExternalReviewWorktree(workspacePath)
      ? { ...options, syncTargetBranch: false, skipPlanChecklist: true }
      : await withAdoptedPlanChecklistSkip(workspacePath, options);
    return process.env.OVERDECK_VERIFICATION_WORKER === '1'
      ? withGitHubEvent('verification', issueId.toUpperCase(), () => runVerificationForIssueInProcess(issueId, workspacePath, workspaceInfo, logPrefix, resolved))
      : runSupervisedVerification(issueId, workspacePath, workspaceInfo, logPrefix, resolved);
  });
}
