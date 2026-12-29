/**
 * Review role entry point.
 *
 * PAN-1048 review feedback 007: every legacy convoy helper has been retired.
 * The bash/tmux coordinator path (dispatchParallelReview /
 * spawnReviewCoordinatorSession / runParallelReview) was deleted in R6, and
 * the round-7 cleanup additionally removed the supporting cast that the
 * coordinator used to drive — spawnSingleReviewer, waitForReviewer,
 * archiveReviewerRound, parseReviewSynthesis, parseAgentOutput,
 * selectCompletedReviewers, getReviewAgents, getFilesChangedFromPR,
 * buildReviewFeedbackBody, parseReviewerTemplate, resolvePromptTemplatePath
 * (and the resolveTemplatePath alias), resolveReviewerModel,
 * reviewResultToReviewStatus, reviewerRetryBackoffMs,
 * isRetryableReviewerFailure, the ReviewContext / ReviewResult /
 * ReviewerTemplate / ReviewerRoundArtifact / ReviewerOutcome /
 * ReviewerWaitResult / ReviewerFailureReason / ReviewHistoryEntry types,
 * and DEFAULT_REVIEW_AGENTS / REVIEW_TIMEOUT_MS / MAX_REVIEWER_TIMEOUT_RETRIES
 * / REVIEWER_TIMEOUT_RETRY_BACKOFF_MS / REVIEW_HISTORY_DIR / REVIEW_HISTORY_FILE
 * / SPECIALISTS_DIR constants. None of these had any production caller after R6;
 * their tests went with them.
 *
 * Every active review surface — POST /api/review/:issueId/trigger, the
 * reactive scheduler review branch, and the dashboard kanban "Review again"
 * button — flows through
 * spawnReviewRoleForIssue → spawnRun(issueId, 'review'). The review role
 * runs a combined quick review or receives four server-launched specialist
 * reports in full mode. Dispatch owns mode-specific workflow; roles/review.md
 * supplies shared evidence, coverage, and verdict standards.
 *
 * Surface area kept:
 *   - spawnReviewRoleForIssue       — the only review entry point
 *   - killAllReviewerSessions       — kill the canonical reviewer sessions
 *                                     for one issue (merge-agent +
 *                                     dashboard cancel/abort routes)
 *   - killAllReviewSessions         — kill ALL review sessions on shutdown
 *                                     (pan down), on tmux and Herdr
 */

import { existsSync } from 'fs';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { Effect } from 'effect';
import { listSessionNames } from '../tmux.js';
import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { emitActivityEntry } from '../activity-logger.js';
import { isDeftPipelineIssue } from '../deft/issue-pipeline.js';
import { removeAgent } from '../agents/removal.js';
import { listAgentIdsByPrefix } from '../overdeck/agents.js';
import { loadConfigSync as loadYamlConfig, type ReviewMode } from '../config-yaml.js';
import { buildReviewContext, formatTier1Summary, type ReviewContextManifest } from './review-context.js';
import { createPromiseCoalescer } from './in-flight-guard.js';
import { REVIEW_SUB_ROLES, type ReviewSubRole } from './review-monitor.js';
import { reviewRefusal, withReviewBudget, type ReviewBudget } from './review-budget.js';
import { reviewResumeDecision } from './review-resume-decision.js';
import { isReviewSessionForIssue } from './specialists-registry.js';
import {
  recoverMissingConvoyReviewers,
  launchConvoyReviewers,
} from './review-convoy.js';
import { shouldSkipDispatchAsMerged } from './merge-verification.js';
import { branchPullRequestsOnce } from '../github-pr-lookup.js';
import { conflictDeferral } from './review-conflict-check.js';
import { PAN_DIRNAME } from '../pan-dir/types.js';
import { AGENTS_DIR, packageRoot } from '../paths.js';
import { sessionFilePath } from '../runtimes/storage/claude-code.js';
import { getAgentState } from '../agents/agent-state.js';
import type { RuntimeName } from '../runtimes/types.js';
import { withReviewLifecycleGuard } from '../review-lifecycle-guard.js';
import { isKickoffRejection } from '../agents/kickoff-rejection.js';
import { recordReviewDispatchFailure } from './review-dispatch-failure.js';
import { deriveReviewRunHead8 } from './review-run-head.js';
import { recordReviewDispatch } from './reviewed-heads-record.js';
import { recordReviewRouteDecision } from './review-route-records.js';
import { recheckExternalReviewWorktree } from '../workspace-manager/external-review-worktree.js';

export { deriveReviewRunHead8 };

// PAN-1531: review-temp stash helpers removed.

// PAN-2584: liveness budget for the review PARENT (discovery + convoy + synthesis).
// Sub-reviewers get their own 20-minute deadlines in review-convoy.ts; the parent
// needs headroom for all three phases. Enforced by checkStalledReviewParents.
export const PARENT_REVIEW_TIMEOUT_MS = 45 * 60 * 1000;
// Review now runs against the committed diff only. The dirty-worktree gate
// at pan done time (and the same gate added to /api/review/:id/request)
// guarantees the worktree is clean before specialists see the diff.

const reviewSynthesisPath = (reviewDir: string): string => join(reviewDir, 'synthesis.md');
const selfReviewReportPath = (reviewDir: string): string => join(reviewDir, 'review.md');

// PAN-6464: both prompts must distinguish a held verdict from the signal to stop.
/** PAN-7335: the reviewer of PAN-7177 waited 50 minutes for a cancelled CI run. */
const VERDICT_NEVER_WAITS_PROMPT_LINE = 'Record the verdict as soon as the review is done. Never wait for CI or for the verification of this commit, not in the background either: the merge gate checks CI on the same commit, and Overdeck holds an early verdict until verification has passed.';
const VERDICT_HELD_PROMPT_LINE = 'If it answers `Verdict not recorded yet` (exit code 75), nothing was recorded: do what it says and run it again before you stop.';

export function buildReviewRolePrompt(opts: {
  issueId: string;
  workspace: string;
  branch: string;
  prUrl?: string;
  runId: string;
  reviewDir: string;
  contextManifestPath?: string;
  tier1Summary?: string;
}): string {
  const subRoleFiles = REVIEW_SUB_ROLES.map(r => `  ${join(opts.reviewDir, `${r}.md`)}`).join('\n');
  const expectedSignals = REVIEW_SUB_ROLES.map(r => `  REVIEWER_READY ${r} <outputPath> or REVIEWER_FAILED ${r} <reason> or REVIEWER_TIMEOUT ${r} <reason>`).join('\n');
  const synthesisPath = reviewSynthesisPath(opts.reviewDir);
  const runningDesc = 'the four convoy reviewers (security, correctness, performance, requirements)';
  const prompt = [
    `STANDBY — REVIEW SYNTHESIS for ${opts.issueId}`,
    '',
    `Do NOT do anything yet. The Overdeck server has already spawned ${runningDesc}`,
    'and they are running in parallel right now. Your work begins only once they finish.',
    '',
    `You will receive exactly one \`pan tell\` signal per RUNNING sub-role as each`,
    'reviewer finishes — these are delivered to you as user messages:',
    expectedSignals,
    '',
    `Until all ${REVIEW_SUB_ROLES.length} terminal signal(s) have arrived: do nothing. Do not read the`,
    'reviewer output files, do not run git, do not inspect tmux sessions, do not',
    'poll anything. Just wait — the reviewers notify you when they finish, and',
    'Deacon is the failsafe if one never starts or never completes. Acting early',
    'wastes tokens reviewing nothing.',
    'Operator-requested early reads may summarize one completed report, but do not',
    'lift the all-signals gate. Failed or timed-out lanes, or missing/empty/unreadable',
    'reports after READY, block approval. Keep waiting for the other terminal signals.',
    'Record each lane, signal, report path, and blocker count in the synthesis.',
    '',
    'STALE-SIGNAL GUARD (PAN-3549): terminal signals from a dead prior attempt of',
    'this same branch can replay into your session when you resume — every signal',
    'carries its deadline in its text. A signal is current only if its deadline is',
    "NEWER than this dispatch's context manifest. Before counting any",
    'REVIEWER_TIMEOUT or REVIEWER_FAILED signal, compare: run',
    '`stat -c %y <manifest path>` and discard any signal whose deadline is older.',
    'Stale signals describe lanes that no longer exist; the current lanes are',
    'still running and their signals arrive later.',
    '',
    `Once you have all ${REVIEW_SUB_ROLES.length} terminal signal(s), follow roles/review.md exactly to`,
    'read the reports, synthesize the verdict,',
    'write the synthesis report, and signal the status.',
    '',
    '── Review context ──',
    `Issue: ${opts.issueId}`,
    `Branch: ${opts.branch}`,
    `Workspace: ${opts.workspace}`,
    opts.prUrl ? `PR: ${opts.prUrl}` : `PR: (resolve via: gh pr view ${opts.branch} --json url)`,
    `Run ID: ${opts.runId}`,
    `Review directory: ${opts.reviewDir}`,
    `Synthesis output file: ${synthesisPath}`,
    '',
    opts.tier1Summary
      ? [
          'Shared review context:',
          '─────────────────────────────────────────────────────────────',
          opts.tier1Summary,
          '─────────────────────────────────────────────────────────────',
          '',
          opts.contextManifestPath ? `Full manifest: ${opts.contextManifestPath}` : '',
        ].join('\n')
      : opts.contextManifestPath
        ? `Context manifest: ${opts.contextManifestPath}`
        : 'Context manifest: (missing — block review per roles/review.md)',
    '',
    'Convoy reviewer output files (read each one ONLY after its REVIEWER_READY signal):',
    subRoleFiles,
    '',
    'After writing the synthesis report, signal the verdict with Overdeck CLI:',
    `  pan admin specialists done review ${opts.issueId} --status passed --notes "<one-line summary>" --run-id "${opts.runId}"`,
    `  pan admin specialists done review ${opts.issueId} --status blocked --notes "<one-line top blocker>" --run-id "${opts.runId}"`,
    VERDICT_NEVER_WAITS_PROMPT_LINE,
    VERDICT_HELD_PROMPT_LINE,
    '',
    `Your final chat message is exactly this shape: first line \`✓ Review verdict: APPROVED for ${opts.issueId}.\` or \`✗ Review verdict: CHANGES REQUESTED for ${opts.issueId}.\`, then one or two sentences saying why, then the report path.`,
    '',
    // PAN-2007: do NOT tell the agent to `exit`. The session is kept alive through
    // the pipeline (KEEP_SPECIALIST_SESSIONS_ALIVE) so it can be reused for the next
    // review cycle without a cold re-spawn. Exiting before the signal command is
    // what stranded reviews mid-convoy.
    'After the verdict is recorded, STOP and wait — do not exit, do not run',
    'any further commands. The session stays open for the next review cycle.',
    '',
    'Reactive Cloister dispatches the test role after review passes. Never queue tests yourself and never edit code.',
  ].filter(Boolean).join('\n');

  const sizeBytes = Buffer.byteLength(prompt, 'utf-8');
  console.log(`[review-agent] Synthesis prompt for ${opts.issueId}: ${sizeBytes} bytes`);
  return prompt;
}

// Quick review receives no convoy workflow; the shared role supplies all four checklists.
/** @internal exported for tests */
export function buildSelfReviewPrompt(opts: {
  issueId: string;
  workspace: string;
  branch: string;
  prUrl?: string;
  runId: string;
  reviewDir: string;
  contextManifestPath?: string;
  tier1Summary?: string;
  /** PAN-4753 WI-5: a strike PR has no xBRIEF; tell the reviewer not to block on it. */
  reviewKind?: 'feature' | 'strike';
}): string {
  const reviewReportPath = selfReviewReportPath(opts.reviewDir);
  const prompt = [
    `CODE REVIEW for ${opts.issueId} — you are the sole reviewer; review the change yourself.`,
    '',
    'Review the diff for this branch yourself, across ALL dimensions in one pass:',
    'correctness/logic, security, requirements/acceptance-criteria, and performance.',
    'Do NOT spawn or wait for any sub-reviewers — there is no convoy; you do the',
    'whole review yourself and emit the verdict.',
    '',
    '── Review context ──',
    `Issue: ${opts.issueId}`,
    `Branch: ${opts.branch}`,
    `Workspace: ${opts.workspace}`,
    opts.prUrl ? `PR: ${opts.prUrl}` : `PR: (resolve via: gh pr view ${opts.branch} --json url)`,
    `Run ID: ${opts.runId}`,
    `Review directory: ${opts.reviewDir}`,
    `Review output file: ${reviewReportPath}`,
    '',
    opts.reviewKind === 'strike' ? `This is a strike PR: a small precision fix that bypassed planning. There is no xBRIEF and no acceptance-criteria list; do not block for missing plan context. Review the diff against the issue body for correctness, security and regressions, then record your verdict with \`pan admin specialists done review ${opts.issueId} --status passed|blocked\` as usual.\n` : '',
    opts.tier1Summary
      ? [
          'Shared review context (risk-ranked changed files + acceptance criteria):',
          '─────────────────────────────────────────────────────────────',
          opts.tier1Summary,
          '─────────────────────────────────────────────────────────────',
          '',
          opts.contextManifestPath ? `Full manifest: ${opts.contextManifestPath}` : '',
        ].join('\n')
      : opts.contextManifestPath
        ? `Context manifest: ${opts.contextManifestPath}`
        : 'Context manifest: (missing — report the missing scope/requirements and block review)',
    '',
    'How to review:',
    '1. Review every changed file, starting with the manifest risk ranking; trace',
    '   actual callers, validators, defaults, and overrides as needed.',
    '2. Evaluate correctness, security, requirements/AC, and performance. Use the',
    '   complete checklists, evidence classification, and verdict rules in roles/review.md.',
    '   Finish all dimensions even after finding blockers; do a second coverage pass.',
    `3. Write your findings, changed-file ledger, AC evidence, and check results to ${reviewReportPath}.`,
    '',
    'Then signal the verdict with the Overdeck CLI (exactly one):',
    `  pan admin specialists done review ${opts.issueId} --status passed --notes "<one-line summary>" --run-id "${opts.runId}"`,
    `  pan admin specialists done review ${opts.issueId} --status blocked --notes "<one-line top blocker>" --run-id "${opts.runId}"`,
    VERDICT_NEVER_WAITS_PROMPT_LINE,
    VERDICT_HELD_PROMPT_LINE,
    '',
    `Your final chat message is exactly this shape: first line \`✓ Review verdict: APPROVED for ${opts.issueId}.\` or \`✗ Review verdict: CHANGES REQUESTED for ${opts.issueId}.\`, then one or two sentences saying why, then the report path.`,
    '',
    // PAN-2007: do NOT tell the agent to `exit`. The session is kept alive through
    // the pipeline (KEEP_SPECIALIST_SESSIONS_ALIVE) so it can be reused for the next
    // review cycle without a cold re-spawn. Exiting before the signal command is
    // what stranded reviews mid-convoy.
    'After the verdict is recorded, STOP and wait — do not exit, do not run',
    'any further commands. The session stays open for the next review cycle.',
    '',
    'Reactive Cloister dispatches the test role after review passes. Never queue tests yourself and never edit code.',
  ].filter(Boolean).join('\n');

  const sizeBytes = Buffer.byteLength(prompt, 'utf-8');
  console.log(`[review-agent] Self-review prompt for ${opts.issueId}: ${sizeBytes} bytes`);
  return prompt;
}
/**
 * What a review dispatch did. `skippedAsMerged` (PAN-5851) marks a dispatch the
 * merged-PR guard refused: nothing will review this head, so a caller that owes
 * the dispatch records the skip once instead of retrying it.
 */
export type ReviewDispatchResult = { success: boolean; message: string; error?: string; gated?: boolean; skippedAsMerged?: boolean };

/** Stops the issue's reviewers for a new review; the answer to return when one of them stays up. */
async function stopReviewersForReplacement(issueId: string): Promise<ReviewDispatchResult | null> {
  const { failed } = await killAllReviewerSessions(undefined, issueId);
  if (failed.length === 0) return null;
  return { success: false, message: `Review replacement aborted — could not stop ${failed.join(', ')}`, error: `Review sessions still live: ${failed.join(', ')}` };
}

async function spawnReviewRoleForIssueBody(
  budget: ReviewBudget,
  opts: { issueId: string; workspace: string; branch: string; prUrl?: string; model?: string; harness?: RuntimeName; force?: boolean; allowHost?: boolean; reviewMode?: ReviewMode; operatorRequested?: boolean; reviewKind?: 'feature' | 'strike' },
): Promise<ReviewDispatchResult> {
  const dispatchStartedAtMs = Date.now();
  const reviewSessionName = `agent-${opts.issueId.toLowerCase()}-review`;
  // A mode chosen for this request (the dashboard's Full/Quick/None menu) wins
  // over config for this run only. Nothing stores it: the next dispatch
  // resolves `roles.review.mode` again.
  const reviewMode = opts.reviewMode ?? resolveReviewMode(opts.issueId);
  const recordRoute = (mode: ReviewMode | 'deft', runId?: string) => recordReviewRouteDecision({ issueId: opts.issueId, workspace: opts.workspace, mode, runId, requestedMode: opts.reviewMode, reviewKind: opts.reviewKind });

  // PAN-2420: GitHub-authoritative guard. Do not waste time on conflict-gate
  // checks or context builds for a PR that GitHub already reports merged.
  // PAN-7497: the guard, the conflict gate and the review context ask for the same pull request within seconds.
  const listPullRequests = branchPullRequestsOnce();
  const mergedGuard = await shouldSkipDispatchAsMerged(opts.issueId, { listPullRequests });
  if (mergedGuard.skip) {
    const message = `[review-agent] Skipping review dispatch for ${opts.issueId} — ${mergedGuard.reason}`;
    console.log(message);
    emitActivityEntry({ source: 'cloister', level: 'info', audience: 'timeline', message, issueId: opts.issueId });
    return { success: false, message, skippedAsMerged: true };
  }

  // PAN-1862 (FR-14): review mode 'none' — skip the AI review entirely. This sits at
  // the single review entry point so the trigger route, host auto-dispatch, and every
  // Deacon re-dispatch site all honor it without per-call-site logic. The pre-review
  // verification gate (typecheck/lint/test floor) has already run by the time any
  // caller reaches here — 'none' skips only the AI review, never the quality floor.
  // PAN-3917: nothing is stamped. Skipping the AI review leaves the PR
  // unreviewed, which is exactly what the forge then reports.
  // PAN-4820 (AD-6): Deft runs its own review cycle for a Deft issue.
  if (await isDeftPipelineIssue(opts.issueId)) {
    const message = `Review not dispatched for ${opts.issueId}: it runs on Deft`;
    await recordRoute('deft');
    emitActivityEntry({ source: 'review', level: 'info', audience: 'timeline', message, issueId: opts.issueId });
    return { success: true, message };
  }
  if (reviewMode === 'none') {
    const message = opts.reviewMode === 'none'
      ? `Review skipped for ${opts.issueId} (mode=none) — AI review skipped for this run by request; the verification gate still applies`
      : `Review skipped for ${opts.issueId} (mode=none) — AI review disabled by configuration; the verification gate still applies`;
    await recordRoute('none');
    console.log(`[review-agent] ${message}`);
    emitActivityEntry({ source: 'review', level: 'info', audience: 'timeline', message, issueId: opts.issueId });
    return { success: true, message };
  }

  // Idempotency: if a review role agent for this issue already has a live
  // harness, treat the current dispatch as a no-op. spawnRun has its own
  // session-exists check but it throws — we want soft "already running"
  // semantics so callers can keep their existing success-path messaging.
  //
  // Force mode (human override from dashboard) kills the old session and
  // respawns so the review runs against current HEAD, not stale state.
  if (opts.force) {
    const notReplaced = await budget.reserve() ?? await stopReviewersForReplacement(opts.issueId);
    if (notReplaced) return notReplaced;
  }

  // PAN-3939: liveness comes from the backend-aware oracle, never from a tmux
  // session list. On tmux a bare shell left after the harness exited passed the
  // old session-exists check and blocked every later dispatch; on Herdr there is
  // no tmux session at all, so the guard never matched. A probe that cannot
  // answer holds the dispatch: spawning on top of a live reviewer duplicates it.
  const verdict: LivenessVerdict | null = opts.force
    ? null
    : await isAlive(reviewSessionName).catch((): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' }));
  if (verdict && !verdict.alive && !isConfirmedDead(verdict)) {
    const message = `Review dispatch held — could not determine whether ${reviewSessionName} is alive`;
    console.log(`[review-agent] ${message} (${verdict.reason})`);
    return { success: false, message };
  }

  try {
    if (verdict && (verdict.alive || verdict.reason !== 'no-session')) {
      const paneDead = !verdict.alive;

      // A synthesis agent that has finished its verdict does NOT terminate:
      // its role prompt tells it to "exit", but it runs `Bash(exit)` which
      // only exits a subshell — the Claude process stays idle-alive with a
      // live pane. So "pane alive" does NOT mean "actively reviewing", and the
      // old guard would skip re-dispatch forever, jamming the issue at
      // review=reviewing with no convoy actually running (PAN-1131).
      //
      // Disambiguate via the run id: every review run is keyed to a HEAD sha
      // (runId = agent-<issue>-review-<head8>). If the existing synthesis
      // session was started for a different HEAD than the one we are about to
      // review, it is a stale leftover — kill the convoy and respawn. Only a
      // session whose runId matches the *current* HEAD is genuinely the
      // review-in-progress we should defer to.
      let staleRunId = false;
      let currentRunId: string | undefined;
      if (!paneDead && !opts.force) {
        try {
          const head8 = await deriveReviewRunHead8(opts.issueId, opts.workspace);
          if (head8 === 'unknown') throw new Error('workspace HEAD unavailable');
          currentRunId = `agent-${opts.issueId.toLowerCase()}-review-${head8}`;
          const synthReviewRunId = getAgentState(reviewSessionName)?.reviewRunId;
          // A missing identity cannot prove that the live pane covers the
          // current obligation, so legacy/unknown sessions are stale too.
          if (!synthReviewRunId || synthReviewRunId !== currentRunId) {
            staleRunId = true;
            console.log(
              `[review-agent] ${reviewSessionName} is stale — runId ${synthReviewRunId ?? 'missing'} != current ${currentRunId}; killing convoy and respawning`,
            );
          }
        } catch (probeErr) {
          console.warn(
            `[review-agent] Could not probe ${reviewSessionName} runId, falling back to pane-alive idempotency:`,
            probeErr,
          );
        }
      }

      // PAN-1131 residual / PAN-2579, re-pointed by PAN-3917: a runId-matching
      // live pane is only "actively reviewing" until this run's report lands on
      // disk. The round artifacts are the verdict of record — once
      // `.pan/review/<runId>/` holds a report or a synthesis, the session is
      // warm-idle and a fresh dispatch must fall through to the respawn path,
      // which kills the convoy tmux and resumes the saved session with its
      // context intact. There is no stored review row to consult any more.
      let finishedIdle = false;
      if (!paneDead && !opts.force && !staleRunId && currentRunId) {
        try {
          const reviewDir = join(opts.workspace, PAN_DIRNAME, 'review', currentRunId);
          finishedIdle = existsSync(selfReviewReportPath(reviewDir))
            || existsSync(reviewSynthesisPath(reviewDir));
          if (finishedIdle) {
            console.log(
              `[review-agent] ${reviewSessionName} already wrote its report for run ${currentRunId} — warm-reusing for the new review cycle`,
            );
          }
        } catch (probeErr) {
          console.warn(`[review-agent] Could not probe review artifacts for ${opts.issueId}:`, probeErr);
        }
      }

      if (!paneDead && !opts.force && !staleRunId && !finishedIdle) {
        console.log(`[review-agent] Idempotency guard: ${reviewSessionName} already running for ${opts.issueId} — skipping spawn`);
        return { success: false, message: `Review dispatch skipped — already running: ${reviewSessionName}` };
      }
      // Session pane is dead, force mode, stale runId, or finished-idle — kill the
      // convoy tmux and respawn (the spawn path resumes the saved session, so a
      // warm reviewer keeps its context).
      const reason = opts.force ? 'force-killed for re-review'
        : !verdict.alive ? `harness is gone (${verdict.reason})`
        : staleRunId ? 'stale runId'
        : 'finished-idle (warm reuse for new cycle)';
      console.log(`[review-agent] ${reviewSessionName} ${reason} — respawning convoy`);
      const notReplaced = await budget.reserve() ?? await stopReviewersForReplacement(opts.issueId);
      if (notReplaced) return notReplaced;
    }
  } catch (err) {
    console.warn(`[review-agent] Idempotency check failed for ${opts.issueId}, proceeding:`, err);
  }

  // Fast synchronous cache check for the gated case. If the probe cache says
  // the branch has conflicts (or we cannot verify mergeability), fail fast
  // without shelling out to git on the awaited request path.
  const deferral = await conflictDeferral(opts.issueId, opts.workspace, listPullRequests);
  if (deferral) return { success: false, gated: true, message: `Review dispatch deferred: ${deferral}` };
  const refused = await budget.reserve(); // PAN-7866: a no-op when a replacement above reserved already
  if (refused) return refused;

  // Clear feedback from any previous review cycle so the work agent only
  // sees current-cycle feedback when it reads .pan/feedback/.
  try {
    const { clearFeedbackFiles } = await import('./feedback-writer.js');
    await clearFeedbackFiles(opts.workspace);
  } catch {
    // Non-fatal: archiving is best-effort
  }

  // PAN-1531: review-temp stash machinery removed. Reviewers see only the
  // committed diff because the dirty-worktree gate refuses pan done /
  // pan review request before reaching here. If callers somehow bypass the
  // gate, uncommitted scratch becomes visible in the review — that's the
  // correct fail-loud behavior, not a reason to silently stash.
  try {
    const { notifyPipeline } = await import('../pipeline-notifier.js');
    notifyPipeline({ type: 'task_queued', specialist: 'review-agent', issueId: opts.issueId });
  } catch {
    // Non-fatal
  }

  try {
    const { spawnRun, saveAgentState, getAgentState, getLatestSessionId, resumeAgent, stopAgent, wipeAgentStateDirs } = await import('../agents.js');
    const workAgentState = getAgentState(`agent-${opts.issueId.toLowerCase()}`);
    const allowHost = opts.allowHost === true || workAgentState?.hostOverride === true;

    // Build the shared context manifest before spawning so all reviewers
    // read one pre-built diff+AC object instead of each running git diff
    // independently (PAN-1059).
    //
    // Include the shared workspace-head digest in runId so re-reviews of the
    // same issue get separate directories. Monorepos retain their short HEAD;
    // polyrepos hash the full composite anchor so any sub-repo move changes it.
    const head8 = await deriveReviewRunHead8(opts.issueId, opts.workspace);
    const runId = head8 !== 'unknown'
      ? `agent-${opts.issueId.toLowerCase()}-review-${head8}`
      : `agent-${opts.issueId.toLowerCase()}-review`;
    const reviewDir = join(opts.workspace, PAN_DIRNAME, 'review', runId);
    let contextManifestPath: string | undefined;
    let tier1Summary: string | undefined;
    try {
      const manifest = await buildReviewContext({
        runId,
        issueId: opts.issueId,
        workspace: opts.workspace,
        branch: opts.branch,
        listPullRequests,
      });
      contextManifestPath = manifest.manifestPath;
      tier1Summary = formatTier1Summary(manifest);
      console.log(`[review-agent] Context manifest built: ${contextManifestPath} (${manifest.changedFiles.length} files)`);
    } catch (ctxErr) {
      console.warn(`[review-agent] Context manifest build failed for ${opts.issueId} — reviewers will block on missing shared context:`, ctxErr);
    }
    await recordRoute(reviewMode, runId);

    const fullReview = reviewMode === 'full';

    const prompt = fullReview
      ? buildReviewRolePrompt({ ...opts, runId, reviewDir, contextManifestPath, tier1Summary })
      : buildSelfReviewPrompt({ ...opts, runId, reviewDir, contextManifestPath, tier1Summary });

    const spawnConvoyReviewers = (synthesisAgentId: string) =>
      launchConvoyReviewers({
        issueId: opts.issueId,
        workspace: opts.workspace,
        runId,
        synthesisAgentId,
        contextManifestPath,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.harness ? { harness: opts.harness } : {}),
        allowHost,
      });

    // PAN-1862: RESUME the saved review session by default. The review agent keeps the prior
    // review's context (the files it read, the findings it raised), so a re-review checks the
    // fix instead of re-researching the entire diff from scratch — the token-cost problem this
    // was set out to fix. Fresh-spawn ONLY when the harness/model actually changed (it's a
    // different agent then) or there is no resumable saved session. The resume delivery is
    // resilient (supervisor → tmux fallback, PAN-1988).
    const reviewAgentId = `agent-${opts.issueId.toLowerCase()}-review`;
    const savedReview = getAgentState(reviewAgentId);
    const canResumeReview = reviewResumeDecision({
      requestedModel: opts.model,
      requestedHarness: opts.harness,
      savedModel: savedReview?.model,
      savedHarness: savedReview?.harness,
      hasSavedState: !!savedReview,
      hasSavedSession: !!getLatestSessionId(reviewAgentId),
    });
    if (canResumeReview) {
      console.log(`[review-agent] Resuming saved review session for ${opts.issueId} — model/harness unchanged, preserving context (PAN-1862)`);
      const resumeDispatchedAt = new Date().toISOString();
      // PAN-5786: the server's record of the run, which a polyrepo approval is
      // proven against. Written before the reviewer can post a verdict.
      await recordReviewDispatch({ issueId: opts.issueId, workspace: opts.workspace, runId, mode: reviewMode });
      const resumeResult = await resumeAgent(reviewAgentId, prompt);
      if (resumeResult.success && resumeResult.messageDelivered !== false) {
        try {
          // Keep the idempotency guard's HEAD-staleness detection honest for the resumed run.
          const resumed = getAgentState(reviewAgentId);
          if (resumed) {
            resumed.reviewRunId = runId;
            // PAN-2584: arm the parent's liveness deadline for this cycle.
            resumed.reviewDeadlineAt = new Date(Date.now() + PARENT_REVIEW_TIMEOUT_MS).toISOString();
            // PAN-4433: the silent-reviewer clock starts before the resume.
            resumed.reviewDispatchedAt = resumeDispatchedAt;
            // #3853: rewritten on every dispatch so a later automatic cycle
            // never inherits an operator's request.
            resumed.reviewOperatorRequested = opts.operatorRequested === true ? true : undefined;
            await Effect.runPromise(saveAgentState(resumed));
          }
        } catch { /* non-fatal */ }
        if (fullReview) {
          if (savedReview?.reviewRunId === runId) {
            // PAN-3368: this is recovery of the current run, not a new review cycle.
            // Re-dispatch only lanes with neither a live session nor a report; completed
            // siblings stay intact and the synthesis parent can proceed immediately.
            const recovery = await recoverMissingConvoyReviewers(opts.issueId, {
              source: 'same-run parent resume',
              reopenedByRequest: true,
              ...(opts.model ? { model: opts.model } : {}),
              ...(opts.harness ? { harness: opts.harness } : {}),
            });
            if (!recovery.success) {
              return {
                success: false,
                message: `Convoy review resumed, but missing reviewer recovery failed: ${recovery.message}`,
                error: recovery.message,
              };
            }
          } else {
            await spawnConvoyReviewers(reviewAgentId);
          }
          return { success: true, message: `Convoy review resumed (session preserved): ${reviewAgentId}` };
        }
        return { success: true, message: `Review resumed (session preserved): ${reviewAgentId}` };
      }
      const resumeError = resumeResult.messageDelivered === false
        ? 'continue prompt was not confirmed in the resumed session'
        : resumeResult.error;
      console.warn(`[review-agent] Review resume failed for ${reviewAgentId}; falling back to a fresh session: ${resumeError}`);
      // PAN-4433: a live parent whose kickoff never landed sits idle forever; stop it
      // before the fresh spawn, the same guard convoy lanes have (PAN-2743).
      if (resumeResult.messageDelivered === false || resumeResult.error?.includes('it appears healthy')) {
        await Effect.runPromise(stopAgent(reviewAgentId));
      }
    }
    const refusedFresh = await budget.reserve({ allLanes: true });
    if (refusedFresh) return refusedFresh;
    // Fresh review: wipe any stale review state (harness/model changed, or the resume above
    // failed) so the new session does not inherit a mismatched saved session id.
    if (savedReview || getLatestSessionId(reviewAgentId)) {
      try { await wipeAgentStateDirs(opts.issueId, { rolePrefix: 'review' }); }
      catch (wipeErr) { console.warn(`[review-agent] review state wipe before fresh spawn failed (non-fatal): ${wipeErr instanceof Error ? wipeErr.message : String(wipeErr)}`); }
    }
    const { resolveEffort } = await import('../agents/resolve-effort.js');
    const reviewEffort = resolveEffort({
      role: 'review',
      issueId: opts.issueId,
      model: opts.model,
      harness: opts.harness,
    });
    if (reviewEffort.warning) {
      console.warn(`[review-agent] ${reviewEffort.warning}`);
    }
    const dispatchedAt = new Date().toISOString();
    await recordReviewDispatch({ issueId: opts.issueId, workspace: opts.workspace, runId, mode: reviewMode });
    const run = await spawnRun(opts.issueId, 'review', {
      workspace: opts.workspace,
      prompt,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.harness ? { harness: opts.harness } : {}),
      ...(allowHost ? { allowHost: true } : {}),
      startedBy: 'review-agent',
      effort: reviewEffort.effort,
      effortSource: reviewEffort.source,
    });
    // Persist the runId on the synthesis agent's own state so the idempotency
    // guard above can tell a genuinely-running review (runId matches current
    // HEAD) from a finished-but-idle leftover (runId from an older HEAD) — see
    // PAN-1131. Sub-reviewers already persist this; the synthesis agent did not.
    run.reviewRunId = runId;
    // PAN-2584: arm the parent's liveness deadline for this cycle.
    run.reviewDeadlineAt = new Date(Date.now() + PARENT_REVIEW_TIMEOUT_MS).toISOString();
    // PAN-4433: the silent-reviewer clock starts before the spawn.
    run.reviewDispatchedAt = dispatchedAt;
    // #3853: the verdict guard lets an operator-requested run block an approved head.
    run.reviewOperatorRequested = opts.operatorRequested === true ? true : undefined;
    try {
      await Effect.runPromise(saveAgentState(run));
    } catch (saveErr) {
      console.warn(`[review-agent] Could not persist reviewRunId on ${run.id}:`, saveErr);
    }
    if (fullReview) {
      await spawnConvoyReviewers(run.id);
      console.log(`[review-agent] Review role (convoy synthesis) spawned for ${opts.issueId}: ${run.id}`);
      emitActivityEntry({ source: 'review', level: 'info', audience: 'timeline', message: `Convoy review spawned for ${opts.issueId}: ${run.id}`, issueId: opts.issueId });
      return {
        success: true,
        message: `Convoy review spawned: ${run.id}`,
      };
    }

    console.log(`[review-agent] Review role (self-review) spawned for ${opts.issueId}: ${run.id}`);
    emitActivityEntry({ source: 'review', level: 'info', audience: 'timeline', message: `Self-review spawned for ${opts.issueId}: ${run.id}`, issueId: opts.issueId });

    return {
      success: true,
      message: `Self-review spawned: ${run.id}`,
    };
  } catch (err) {
    const refusedLaunch = reviewRefusal(err);
    if (refusedLaunch) return refusedLaunch;
    console.error(`[review-agent] Failed to spawn review role for ${opts.issueId}:`, err);
    // PAN-3674: tear down the half-started runtime this dispatch created so a
    // later resume does not attach to a wedge — on 2026-08-13 the PAN-3668
    // orchestrator's app-server host sat alive-but-socketless in its pane for
    // 5h after a readiness timeout, invisible to every liveness reader (its
    // state row still said 'starting'). Only tear down what THIS dispatch
    // created: an older startedAt means a pre-existing session that must not
    // be killed here.
    const teardownError = await teardownFailedReviewSpawn(reviewSessionName, dispatchStartedAtMs);
    const spawnError = err instanceof Error ? err.message : String(err);
    if (isKickoffRejection(err)) {
      await recordReviewDispatchFailure({ issueId: opts.issueId, workspace: opts.workspace, reviewer: reviewSessionName, error: spawnError });
    }
    return {
      success: false,
      message: 'Failed to spawn review role',
      error: teardownError ? `${spawnError}; ${teardownError}` : spawnError,
    };
  }
}

/**
 * Tear down the reviewer a failed dispatch left behind (PAN-3674), through the
 * host's terminal backend: `closeAgentPaneDetailed` closes the tmux session or
 * the Herdr pane, then `stopAgent` writes the `stopped` row. The tmux-only kill
 * this replaced found nothing on Herdr, so the half-started reviewer's pane
 * stayed up behind a dead row.
 *
 * Only a reviewer THIS dispatch created is touched: an older `startedAt` is a
 * pre-existing session that must not be killed here. A close that fails leaves
 * the row alone (the reviewer may still be running) and comes back as the
 * reason; every other outcome returns null. Never throws.
 *
 * @internal exported for tests.
 */
export async function teardownFailedReviewSpawn(
  reviewSessionName: string,
  dispatchStartedAtMs: number,
): Promise<string | null> {
  try {
    const orphan = getAgentState(reviewSessionName);
    const orphanStartedMs = orphan?.startedAt ? Date.parse(orphan.startedAt) : Number.NaN;
    const createdByThisDispatch = orphan !== null && orphan !== undefined
      && Number.isFinite(orphanStartedMs) && orphanStartedMs >= dispatchStartedAtMs - 5_000;
    if (!createdByThisDispatch) return null;
    const { closeAgentPaneDetailed } = await import('../terminal-backends/launch.js');
    const result = await closeAgentPaneDetailed(reviewSessionName);
    if (result.outcome === 'failed') {
      const reason = `could not stop half-started reviewer ${reviewSessionName}: ${result.reason}`;
      console.warn(`[review-agent] ${reason}`);
      return reason;
    }
    const { stopAgent } = await import('../agents.js');
    await Effect.runPromise(stopAgent(reviewSessionName)).catch((stopErr: unknown) => {
      console.warn(`[review-agent] Could not write stopped state for ${reviewSessionName}: ${stopErr instanceof Error ? stopErr.message : String(stopErr)}`);
    });
    return null;
  } catch (teardownErr) {
    // Teardown is best-effort; the dispatch failure is still reported.
    console.warn(`[review-agent] Failed-spawn teardown for ${reviewSessionName} errored: ${teardownErr instanceof Error ? teardownErr.message : String(teardownErr)}`);
    return null;
  }
}

export { isReviewSessionForIssue };

/**
 * Kill all canonical reviewer sessions for one issue.
 *
 * PAN-915: this is no longer called per-round. Canonical reviewer sessions
 * persist across review rounds via PAN-830's `remain-on-exit on` so each
 * round resumes the same Claude process via `sendKeysAsync` — preserving
 * the reviewer's accumulated context (codebase patterns, prior findings,
 * decisions made during earlier rounds). This function is now invoked from
 * terminal lifecycle events: merge complete, reset, cancel, deep-wipe, and
 * explicit `pan review abort`.
 *
 * Matches the parent review role, convoy children, and legacy coordinator
 * sessions so callers do not need to know which review phase has started.
 *
 * PAN-3939: every close goes through the host's terminal backend
 * (`closeAgentPaneDetailed`), so on Herdr the reviewer panes close too — the
 * tmux-only kill found no sessions there and closed nothing. Candidates are the
 * issue's reviewer agent rows plus any matching tmux session (legacy names
 * carry no row). A reviewer whose close succeeded, or whose row still claims
 * it is live, gets a `stopped` row through `stopAgent`. A failed close lands
 * in `failed` and its row is left alone: the reviewer may still be running.
 * This never rejects.
 *
 * `mayStop` (PAN-7428) is asked directly before each close and before its row is
 * written; on `false` the rest is left alone: a newer review has started.
 */
export async function killAllReviewerSessions(
  projectKey: string | undefined,
  issueId: string,
  mayStop: () => boolean = () => true,
): Promise<{ killed: string[]; failed: string[] }> {
  const killed: string[] = [];
  const failed: string[] = [];

  // A failed tmux listing may hide a live legacy session: the backend closes
  // below still run, but the parent is reported as not stopped.
  let listFailed = false;
  const tmuxSessions = await Effect.runPromise(listSessionNames()).catch((err: unknown) => {
    console.warn('[review-agent] Failed to list tmux sessions during reviewer cleanup:', err instanceof Error ? err.message : String(err));
    listFailed = true;
    return [] as readonly string[];
  });
  const candidates = [...new Set([
    ...tmuxSessions,
    ...listAgentIdsByPrefix(`agent-${issueId.toLowerCase()}-review`),
  ])].filter(s => isReviewSessionForIssue(s, projectKey, issueId));

  const { closeAgentPaneDetailed } = await import('../terminal-backends/launch.js');
  const { stopAgent } = await import('../agents.js');
  // One reviewer at a time: each close is a handful of backend round trips,
  // and a convoy is at most five reviewers.
  for (const sessionName of candidates) {
    if (!mayStop()) return { killed, failed };
    const result = await closeAgentPaneDetailed(sessionName);
    if (result.outcome === 'failed') {
      console.warn(`[review-agent] Could not stop reviewer ${sessionName}: ${result.reason}`);
      failed.push(sessionName);
      continue;
    }
    if (result.outcome === 'closed') {
      console.log(`[review-agent] Killed reviewer session ${sessionName}`);
      killed.push(sessionName);
    }
    if (!mayStop()) return { killed, failed };
    const status = getAgentState(sessionName)?.status;
    if (result.outcome === 'closed' || status === 'running' || status === 'starting') {
      await Effect.runPromise(stopAgent(sessionName)).catch((err: unknown) => {
        console.warn(`[review-agent] Could not write stopped state for ${sessionName}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }
  const parent = `agent-${issueId.toLowerCase()}-review`;
  if (listFailed && !killed.includes(parent) && !failed.includes(parent)) failed.push(parent);
  return { killed, failed };
}

/** Canonical reviewer agent ids: the synthesis parent and its convoy lanes. */
const REVIEW_AGENT_ID_PATTERN = /^agent-[a-z0-9-]+-review(?:-(?:security|correctness|performance|requirements))?$/i;

/** Reviewer tmux session names, legacy ones included (they carry no agent row). */
const REVIEW_SESSION_PATTERNS = [
  REVIEW_AGENT_ID_PATTERN,
  /^review-coordinator-/,
  /^specialist-.+-review-/,
  /^review-[A-Z0-9]+-\d+-\d+/, // legacy: review-PAN-999-1713456789000-correctness
];

/**
 * Herdr panes a shutdown sweep closes: an `agentId` that names a reviewer and a
 * `review` role token. An untagged pane is left alone: nothing says it is a
 * reviewer. Empty on tmux, where the session list already covers every pane.
 */
async function liveHerdrReviewerIds(): Promise<string[]> {
  const { resolveLaunchBackend } = await import('../terminal-backends/launch.js');
  const { isUnsupported } = await import('../terminal-backends/types.js');
  const backend = await resolveLaunchBackend();
  if (backend.name !== 'herdr') return [];
  const result = await Effect.runPromise(backend.list());
  if (isUnsupported(result)) return [];
  return result.flatMap((pane) => {
    const agentId = pane.agentId;
    return agentId && pane.tokens.role === 'review' && REVIEW_AGENT_ID_PATTERN.test(agentId) ? [agentId] : [];
  });
}

/**
 * Kill every review session (any issue) during shutdown (`pan down`).
 *
 * Every close goes through the host's terminal backend
 * (`closeAgentPaneDetailed`), so on Herdr the reviewer panes close too: the
 * tmux-only sweep found no sessions there and closed nothing. Candidates, all
 * of them reviewers and never a work agent or a `conv-*` pane:
 *   - tmux sessions with a reviewer name (legacy names carry no row);
 *   - `agent-<issue>-review[-<lane>]` rows that still claim `running` or
 *     `starting` (a stopped row is not probed: a host keeps hundreds);
 *   - on Herdr, live panes stamped with a reviewer `agentId` and role `review`.
 * A candidate whose row names a role other than `review` is skipped. A
 * reviewer whose close succeeded, or whose row claims it is live, gets a
 * `stopped` row through `stopAgent`. A failed close lands in `failed` and its
 * row is left alone. This never rejects.
 */
export async function killAllReviewSessions(): Promise<{ killed: string[]; failed: string[] }> {
  const killed: string[] = [];
  const failed: string[] = [];

  const tmuxSessions = await Effect.runPromise(listSessionNames()).catch((err: unknown) => {
    console.warn('[review-agent] Failed to list tmux sessions during review cleanup:', err instanceof Error ? err.message : String(err));
    return [] as readonly string[];
  });
  const herdrReviewers = await liveHerdrReviewerIds().catch((err: unknown) => {
    console.warn('[review-agent] Failed to list Herdr panes during review cleanup:', err instanceof Error ? err.message : String(err));
    return [] as string[];
  });
  const liveRows = listAgentIdsByPrefix('agent-').filter((id) => {
    if (!REVIEW_AGENT_ID_PATTERN.test(id)) return false;
    const status = getAgentState(id)?.status;
    return status === 'running' || status === 'starting';
  });

  const candidates = [...new Set([
    ...tmuxSessions.filter((s) => REVIEW_SESSION_PATTERNS.some((p) => p.test(s))),
    ...herdrReviewers,
    ...liveRows,
  ])].filter((id) => {
    if (id.toLowerCase().startsWith('conv-')) return false;
    const role = getAgentState(id)?.role;
    return role === undefined || role === 'review';
  });
  if (candidates.length === 0) {
    return { killed, failed };
  }

  console.log(`[review-agent] Stopping ${candidates.length} review session(s) during shutdown`);

  const { closeAgentPaneDetailed } = await import('../terminal-backends/launch.js');
  const { stopAgent } = await import('../agents.js');
  // One reviewer at a time: each close is a handful of backend round trips.
  for (const sessionName of candidates) {
    const result = await closeAgentPaneDetailed(sessionName);
    if (result.outcome === 'failed') {
      console.warn(`[review-agent] Could not stop review session ${sessionName}: ${result.reason}`);
      failed.push(sessionName);
      continue;
    }
    if (result.outcome === 'closed') {
      console.log(`[review-agent] Killed review session ${sessionName}`);
      killed.push(sessionName);
    }
    const status = getAgentState(sessionName)?.status;
    if (result.outcome === 'closed' || status === 'running' || status === 'starting') {
      await Effect.runPromise(stopAgent(sessionName)).catch((err: unknown) => {
        console.warn(`[review-agent] Could not write stopped state for ${sessionName}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  return { killed, failed };
}

// ─── Effect API ──────────────────────────────────────────────────────────────

// PAN-2695: dispatch has multiple legitimate callers (request route, deacon
// reconcile, dispatch reconcile) that can fire near-simultaneously. An
// uncoalesced second invocation sees the first's milliseconds-old agent state,
// takes the PAN-1862 resume path against a parent that is still booting, and
// kills it with the synthesis kickoff undelivered. Coalesce per issue: a
// concurrent caller awaits the in-flight dispatch's result instead of re-entering.
const reviewDispatchCoalescer = createPromiseCoalescer<ReviewDispatchResult>();

/**
 * PAN-7003: what a review of an issue recorded on an external worktree runs in,
 * whatever workspace and branch the caller derived from the issue id: that
 * worktree, on the host, because no workspace stack belongs to it. The folder is
 * checked again here, the one place every dispatcher passes; one that is gone or
 * on another branch refuses the dispatch. Null for every other issue.
 */
async function externalReviewTarget(
  issueId: string,
  reviewKind: 'feature' | 'strike' | undefined,
): Promise<{ workspace: string; branch: string; allowHost: true } | { refused: ReviewDispatchResult } | null> {
  const check = reviewKind === 'strike' ? null : await recheckExternalReviewWorktree(issueId);
  if (!check) return null;
  if (!check.ok) return { refused: { success: false, message: `Review not dispatched for ${issueId}: ${check.error}. ${check.hint}`, error: check.error } };
  return { workspace: check.checkout.path, branch: check.checkout.branch, allowHost: true };
}

export const spawnReviewRoleForIssue = (
  opts: { issueId: string; workspace: string; branch: string; prUrl?: string; model?: string; harness?: RuntimeName; force?: boolean; allowHost?: boolean; reviewMode?: ReviewMode; operatorRequested?: boolean; reviewKind?: 'feature' | 'strike' },
): Effect.Effect<ReviewDispatchResult> =>
  Effect.promise(() => {
    const key = opts.issueId.toUpperCase();
    if (reviewDispatchCoalescer.isInFlight(key)) {
      console.log(`[review-agent] Review dispatch already in flight for ${key} — coalescing concurrent dispatch (PAN-2695)`);
    }
    return reviewDispatchCoalescer.run(
      key,
      () => withReviewLifecycleGuard(key, async () => {
        const target = await externalReviewTarget(key, opts.reviewKind);
        return target && 'refused' in target ? target.refused : withReviewBudget(
          { issueId: opts.issueId, workspace: target?.workspace ?? opts.workspace, mode: opts.reviewMode ?? resolveReviewMode(opts.issueId), model: opts.model, harness: opts.harness },
          (budget) => spawnReviewRoleForIssueBody(budget, { ...opts, ...target }),
        );
      }),
    );
  });

// PAN-1862 resume-vs-fresh decision lives in its own pure module (review-resume-decision.ts) so
// it is unit-testable without importing this heavy file. Re-exported for external callers.
export { reviewResumeDecision } from './review-resume-decision.js';
// PAN-1862: convoy machinery lives in review-convoy.ts; re-exported here so the
// deacon modules, tests, and the CLI keep one stable import surface.
export {
  buildConvoyPrompt,
  spawnReviewSubRoleForIssue,
  recoverMissingConvoyReviewers,
} from './review-convoy.js';

/**
 * PAN-3917: the per-issue record override is gone with the record. Review mode
 * is project/global configuration; a one-off run passes its own `reviewMode`
 * to `spawnReviewRoleForIssue`, which applies to that run only.
 */
export function resolveReviewMode(_issueId?: string): ReviewMode {
  const configMode = loadYamlConfig().config.roles?.review?.mode;
  return configMode === 'full' || configMode === 'none' ? configMode : 'quick';
}

/**
 * Is EXTENDED (convoy) review enabled for this issue?
 *
 * `resolveReviewMode` is the single source of truth: merged project/global
 * config, with quick as the default.
 */
export function isExtendedReviewEnabled(issueId?: string): boolean {
  return resolveReviewMode(issueId) === 'full';
}

/**
 * Tear down an issue's entire review fleet — the `agent-<id>-review` parent plus any
 * extended-mode sub-reviewers. Kills every review tmux session, then removes each agent
 * through the canonical transcript-preserving removal path. Does NOT reset review_status —
 * the caller composes that (see the
 * POST /api/review/:id/purge route). Returns what was killed and removed.
 */
export async function purgeReviewAgentsForIssue(
  projectKey: string | undefined,
  issueId: string,
): Promise<{ killed: string[]; removed: string[] }> {
  const killResult = await killAllReviewerSessions(projectKey, issueId);
  const removed: string[] = [];
  for (const agentId of listAgentIdsByPrefix(`agent-${issueId.toLowerCase()}-review`)) {
    await removeAgent(agentId);
    removed.push(agentId);
  }
  return { killed: killResult.killed, removed };
}
