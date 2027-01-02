/**
 * `pan admin specialists done <role> <issue> --status <passed|failed|blocked>`
 *
 * PAN-3917: a specialist verdict is posted where the forge owns it — an
 * approval or a review comment on the pull/merge request — and nowhere else.
 * There is no review-status row and no stored verdict field: the ready set is
 * derived from approvals, checks and forge mergeability (FR-7, FR-9).
 *
 * Roles: `review`, `test`, `uat`. The `inspect` role went with the per-item
 * inspection gate (FR-14); `merge` and `ship` went with the stored merge
 * verdict — a merged PR is the fact those two used to record.
 */

import { exitCli } from '../../exit.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import chalk from 'chalk';
import { Effect } from 'effect';

import {
  commentOnArtifact,
  discoverArtifact,
  type CreateReviewArtifactResult,
  type ForgeType,
} from '../../../lib/forge.js';
import { isTransientForgeError } from '../../../lib/forge-transient.js';
import { waitForGitLab, withoutGitLabWait } from '../../../lib/gitlab-quota/gate.js';
import { deferReviewVerdict } from '../../../lib/cloister/deferred-verdict.js';
import { forgeApprovalAtHead, getPrFacts, resetPrFactsCache, type PrFacts } from '../../../lib/cloister/pr-facts.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { formatUatMarker } from '../../../lib/cloister/uat-verdict-marker.js';
import { bumpIssuePrTabCacheGeneration } from '../../../dashboard/server/services/pr-tab-cache.js';
import { postReviewVerdict } from '../../../lib/cloister/pr-review-verdict.js';
import { readAncestorAgentIds, reviewedHeadFromRunId, reviewVerdictRefusal, verdictCallerFromEnv } from '../../../lib/cloister/verdict-caller.js';
import { getReviewWorkspacePath } from '../../../lib/overdeck/issue-projects.js';
import { resolveReviewTarget } from '../../../lib/cloister/review-target.js';
import { appendPipelineEntry } from '../../../lib/cloister/pipeline-journal.js';
import { recordFeedbackUndelivered } from '../../../lib/cloister/feedback-delivery-record.js';
import { formatReviewedHeads, recordVerdictThroughRoute } from '../../../lib/cloister/review-verdict-record-client.js';
import { emitActivityEntry, emitActivityEntryOncePortable } from '../../../lib/activity-logger.js';
import { publicNotes } from '../../../lib/cloister/public-review-text.js';
import { splitProjectOf } from '../../../lib/projects/issues-repo.js';
import { issueStaysLocal } from '../../../lib/projects/stays-local.js';
import {
  readMemberMrFacts,
  resolveReviewArtifactTargets,
  type ReviewArtifactTarget,
  type ReviewArtifactTargets,
} from '../../../lib/cloister/review-artifact-targets.js';

export type SpecialistRole = 'review' | 'test' | 'uat';

interface DoneOptions {
  status: 'passed' | 'failed' | 'blocked';
  /** Review cycle identity used to deduplicate blocked feedback delivery. */
  runId?: string;
  notes?: string;
  uatStatus?: 'passed' | 'failed';
  uatNotes?: string;
  /** The commit the test/UAT run exercised, recorded before the gates ran. */
  testedSha?: string;
}

// PAN-3642: this advisory deadline covers the PR comment, a stopped Claude
// agent's summary-resume path, and all four same-key supervisor attempts plus
// their retry sleeps.
export const FEEDBACK_DELIVERY_TIMEOUT_MS = 120_000;

/** PAN-6464: an approval is held for CodeRabbit. `EX_TEMPFAIL`: try again. */
export const VERDICT_HELD_EXIT_CODE = 75;

class FeedbackDeliveryTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`feedback delivery timed out after ${timeoutMs}ms`);
    this.name = 'FeedbackDeliveryTimeoutError';
  }
}

/**
 * Bound the UAT verdict's PR-head lookup. The GitHub App path's `fetch` has
 * no timeout of its own, and a stalled lookup would hang the verdict before it
 * is posted; an unreadable head already means an unanchored verdict.
 */
export const UAT_ANCHOR_LOOKUP_TIMEOUT_MS = 30_000;

/** Bound an advisory feedback delivery by {@link FEEDBACK_DELIVERY_TIMEOUT_MS}. */
async function withFeedbackDeadline<T>(
  delivery: Promise<T>,
  timeoutMs: number = FEEDBACK_DELIVERY_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new FeedbackDeliveryTimeoutError(timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([delivery, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The verdict body posted to the PR — the durable record of a specialist run. */
export function formatVerdictBody(
  role: SpecialistRole,
  status: DoneOptions['status'],
  notes?: string,
  uat?: { status?: string; notes?: string },
  uatMarker?: { status: 'passed' | 'failed'; sha?: string | null },
): string {
  const heading = `**${role} verdict: ${status}**`;
  const lines = [heading];
  if (notes) lines.push('', notes);
  if (uat?.status) lines.push('', `**browser UAT: ${uat.status}**`);
  if (uat?.notes) lines.push('', uat.notes);
  // #4036: merge readiness reads the UAT outcome and the commit it exercised
  // back from this marker, so a failure blocks only the head it was run on.
  if (uatMarker) lines.push('', formatUatMarker(uatMarker.status, uatMarker.sha));
  return lines.join('\n');
}

type PolyrepoPostOutcome =
  | { ok: true; result: Awaited<ReturnType<typeof postReviewVerdict>> }
  | { ok: false; url: string; reason: string };

/**
 * PAN-5614, PAN-5638: post a review verdict on every member PR/MR of a
 * polyrepo issue. Every member's facts are read first, so nothing is posted
 * unless all of them could be read. A member that is already approved is
 * skipped on a pass, so a re-run or a deferred replay never approves twice.
 * On a GitHub member PR the operator opened, GitHub refuses a self-review
 * and `postReviewVerdict` posts an `overdeck-verdict` marker comment
 * instead; polyrepo markers carry no `sha=` because a polyrepo run id is a
 * composite anchor, not a commit.
 */
async function postPolyrepoReviewVerdict(
  issueId: string,
  found: ReadonlyArray<{ target: ReviewArtifactTarget; artifact: { url: string } }>,
  input: { verdict: 'approve' | 'request-changes'; body: string; reviewedHead: string | null | undefined },
): Promise<PolyrepoPostOutcome> {
  const members: Array<{ url: string; facts: PrFacts }> = [];
  for (const { target, artifact } of found) {
    const facts = await readMemberMrFacts(issueId, target.sourceBranch, artifact.url);
    // PAN-6710: an unknown earlier verdict leaves `approved` false, so this posts again rather than refusing.
    if (facts.error && !facts.verdictUnknown) return { ok: false, url: artifact.url, reason: facts.error };
    members.push({ url: artifact.url, facts });
  }
  let last: Awaited<ReturnType<typeof postReviewVerdict>> | null = null;
  for (const { url, facts } of members) {
    if (input.verdict === 'approve' && facts.approved) {
      console.log(chalk.dim(`${url} is already approved; leaving it as it is.`));
      last ??= { posted: true, forge: facts.forge === 'github' ? 'github' : 'gitlab', url, verdict: 'approve' };
      continue;
    }
    const result = await postReviewVerdict({
      issueId,
      verdict: input.verdict,
      body: input.body,
      facts,
      ...(input.reviewedHead ? { reviewedHead: input.reviewedHead } : {}),
    });
    if (!result.posted) return { ok: false, url, reason: result.reason };
    last = result;
  }
  return { ok: true, result: last! };
}

/** The forge reports a review rejection: changes requested, or an open GitLab MR left unapproved. */
function rejectionVisibleIn(facts: PrFacts): boolean {
  return facts.changesRequested || (facts.forge === 'gitlab' && facts.open && !facts.approved);
}

/** What a fresh forge read says about a rejection just posted; `unread` is why no read could tell. */
interface RejectionReadBack {
  visible: boolean;
  unread?: string;
}

function rejectionReadBack(facts: PrFacts): RejectionReadBack {
  return facts.error ? { visible: rejectionVisibleIn(facts), unread: facts.error } : { visible: rejectionVisibleIn(facts) };
}

/** PAN-5638: a polyrepo rejection is visible once any member PR/MR, read again now, reports it. */
async function polyrepoRejectionReadBack(
  issueId: string,
  found: ReadonlyArray<{ target: ReviewArtifactTarget; artifact: { url: string } }>,
): Promise<RejectionReadBack> {
  let unread: string | undefined;
  for (const { target, artifact } of found) {
    const facts = await readMemberMrFacts(issueId, target.sourceBranch, artifact.url);
    if (!facts.error && rejectionVisibleIn(facts)) return { visible: true };
    unread ??= facts.error;
  }
  return { visible: false, ...(unread ? { unread } : {}) };
}

/**
 * Record a verdict. PAN-5824: every GitLab call of the command, on either repo
 * shape and for every role, waits out a rate limit inside this one scope, so
 * the command waits three minutes at most in all. A deferred verdict's replay
 * is killed after five (`deferred-verdict-replay.ts`).
 */
export function doneCommand(specialist: string, issueId: string, options: DoneOptions): Promise<void> {
  return waitForGitLab(() => recordVerdict(specialist, issueId, options));
}

async function recordVerdict(
  specialist: string,
  issueId: string,
  options: DoneOptions,
): Promise<void> {
  const validSpecialists: SpecialistRole[] = ['review', 'test', 'uat'];

  if (!validSpecialists.includes(specialist as SpecialistRole)) {
    console.error(chalk.red(`Invalid specialist: ${specialist}`));
    console.error(chalk.dim(`Valid options: ${validSpecialists.join(', ')}`));
    return exitCli(1);
  }
  const role = specialist as SpecialistRole;

  if (!options.status) {
    console.error(chalk.red('--status is required'));
    return exitCli(1);
  }

  const normalizedIssueId = issueId.toUpperCase();
  const validStatuses = role === 'review' ? ['passed', 'failed', 'blocked'] : ['passed', 'failed'];

  if (!validStatuses.includes(options.status)) {
    console.error(chalk.red(`Invalid status: ${options.status}`));
    console.error(chalk.dim(`Valid options for ${role}: ${validStatuses.join(', ')}`));
    return exitCli(1);
  }

  if (options.testedSha !== undefined && (role === 'review' || !/^[0-9a-f]{7,40}$/i.test(options.testedSha))) {
    console.error(chalk.red('--tested-sha applies only to test and uat verdicts and must be a commit SHA'));
    return exitCli(1);
  }

  if (options.uatStatus && (role !== 'test' || !['passed', 'failed'].includes(options.uatStatus))) {
    console.error(chalk.red('--uat-status applies only to test verdicts and must be passed or failed'));
    return exitCli(1);
  }

  // PAN-4753 WI-5: a review reads the feature workspace, else the strike
  // workspace (`feature-<id>-strike` on `strike/<id>`). PAN-7003: a worktree recorded with
  // `pan review request --workspace` stands in for the feature workspace.
  const featureWorkspace = getReviewWorkspacePath(normalizedIssueId);
  const reviewTarget = role === 'review' && !(featureWorkspace && existsSync(featureWorkspace))
    ? resolveReviewTarget(normalizedIssueId)
    : null;
  const strike = reviewTarget?.kind === 'strike';
  const workspacePath = strike ? reviewTarget.workspacePath : featureWorkspace;
  if (!workspacePath || !existsSync(workspacePath)) {
    console.error(chalk.red(`No workspace for ${normalizedIssueId}; cannot reach its review artifact.`));
    return exitCli(1);
  }

  // #4066 review: an agent's harness ancestors name it even when its own
  // environment dropped or faked OVERDECK_AGENT_ID. PAN-4263: identity is
  // checked before any forge call, so only a caller that may record this
  // verdict can leave a deferred one behind.
  const caller = role === 'review' ? verdictCallerFromEnv(process.env, readAncestorAgentIds) : null;
  const refuseReviewVerdict = (refusal: string, prUrl?: string): Promise<never> => {
    // A refusal is a pipeline fact the operator must be able to find later:
    // journal it (append-only, fires `pipeline.entry`) and raise it in the
    // activity feed. Never steer the agent to record `passed` instead — when
    // the refusal is wrong, that turns a real blocker into an approval.
    appendPipelineEntry(workspacePath, {
      type: 'review.verdict-refused',
      issueId: normalizedIssueId,
      source: 'pan-specialists-done',
      data: {
        status: options.status,
        reason: refusal,
        caller: caller?.id ?? null,
        ...(options.runId ? { runId: options.runId } : {}),
        ...(options.notes ? { notes: options.notes } : {}),
      },
    });
    emitActivityEntry({
      source: 'review',
      level: 'warn',
      audience: 'timeline',
      issueId: normalizedIssueId,
      message: `${normalizedIssueId} review verdict (${options.status}) refused: ${refusal}`,
    });
    console.error(chalk.red(`Refusing the review verdict: ${refusal}`));
    console.error(chalk.dim(splitProjectOf(normalizedIssueId)
      // PAN-8090: the report of a private ticket is no text for the pull request.
      ? 'Stop here and record no verdict. Leave your report in the workspace for the operator, then exit.'
      : `Stop here and record no verdict. Post your findings as a plain PR comment for the operator `
        + `(\`gh pr comment ${prUrl ?? '<PR>'} --body-file <your report>\`), then exit.`,
    ));
    return exitCli(1);
  };
  const callerRefusal = caller
    ? reviewVerdictRefusal({ caller, issueId: normalizedIssueId, status: options.status, facts: null })
    : null;
  if (callerRefusal && !issueStaysLocal(normalizedIssueId)) return refuseReviewVerdict(callerRefusal);

  // #3853: the marker's `sha=` must name the commit this run reviewed, not
  // whatever the head is when the verdict is posted. The run id carries the
  // reviewed head; without `--run-id`, the review parent's current run.
  let runId = options.runId;
  if (role === 'review' && !runId) {
    try {
      runId = getAgentState(`agent-${normalizedIssueId.toLowerCase()}-review`)?.reviewRunId;
    } catch {
      // No readable run: the reviewed commit is unknown and the marker
      // carries no sha, so it proves nothing.
    }
  }

  // PAN-8021: no pull request exists for it, so the dashboard's own record is the verdict.
  if (issueStaysLocal(normalizedIssueId)) {
    const { finishStaysLocalVerdict } = await import('./done-stays-local.js');
    const code = await finishStaysLocalVerdict({
      issueId: normalizedIssueId, role, status: options.status, workspacePath, caller, runId, notes: options.notes, withDeadline: withFeedbackDeadline,
    });
    return code === 0 ? undefined : exitCli(1);
  }

  // PAN-5614: the forge comes from the project configuration. A polyrepo
  // workspace root has no remote; its artifacts live in the member repos.
  let resolved: ReviewArtifactTargets;
  try {
    resolved = await resolveReviewArtifactTargets(normalizedIssueId, workspacePath);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(chalk.red(`Can't tell which forge holds ${normalizedIssueId}'s review artifact: ${reason}`));
    return exitCli(1);
  }
  if (resolved.targets.length === 0) {
    console.error(chalk.red(`${normalizedIssueId}'s project configures no writable repo to hold a review artifact.`));
    return exitCli(1);
  }
  const targets: ReviewArtifactTarget[] = strike
    ? [{ ...resolved.targets[0]!, sourceBranch: reviewTarget.branch }]
    : resolved.targets;
  const forge: ForgeType = targets[0]!.forge;
  const sourceBranch = targets[0]!.sourceBranch;
  // A strike PR is read on its own branch, so a stray feature PR never stands in for it.
  const prRead = strike ? { preferBranch: sourceBranch } : {};
  // PAN-4263: a transient forge failure on a review verdict is saved for
  // deacon-lite to replay under the same caller (`deferred-verdict-replay.ts`).
  const deferIfTransient = (reason: string): boolean => {
    if (!caller || !isTransientForgeError(reason)) return false;
    deferReviewVerdict(workspacePath, normalizedIssueId, {
      status: options.status,
      runId,
      notes: options.notes,
      callerId: caller.kind === 'agent' ? caller.id : null,
      reason,
    });
    console.error(chalk.yellow(
      `Couldn't reach ${forge}: ${reason}. The verdict is saved and deacon-lite will retry recording it.`,
    ));
    return true;
  };
  // A polyrepo issue has an artifact in each member repo it changed.
  const found: Array<{ target: ReviewArtifactTarget; artifact: CreateReviewArtifactResult & { url: string } }> = [];
  for (const target of targets) {
    let discovered: CreateReviewArtifactResult | null;
    try {
      discovered = await Effect.runPromise(
        discoverArtifact(target.forge, { sourceBranch: target.sourceBranch, cwd: target.cwd, ...(target.env ? { env: target.env } : {}) }),
      );
    } catch (err) {
      // A failed lookup is not an absent PR: say which, so nobody opens a second PR.
      const reason = err instanceof Error ? err.message : String(err);
      const where = resolved.polyrepo ? ` in ${target.repoKey}` : '';
      console.error(chalk.red(
        `Couldn't reach ${target.forge} to find the review artifact for ${target.sourceBranch}${where}: ${reason}`,
      ));
      if (!deferIfTransient(reason)) console.error(chalk.dim('Retry this command once the forge is reachable.'));
      return exitCli(1);
    }
    if (discovered?.url) found.push({ target, artifact: { ...discovered, url: discovered.url } });
  }
  if (found.length === 0) {
    console.error(chalk.red(
      `No open review artifact for ${sourceBranch}; run \`pan done ${normalizedIssueId}\` to open one before recording a verdict.`,
    ));
    return exitCli(1);
  }
  const { artifact, target: artifactTarget } = found[0]!;

  // PAN-4030 / #4036: a browser UAT result is observed here and nowhere else —
  // the test role's `--uat-status`, or the uat role's own status. It is
  // anchored on the commit UAT actually exercised (pre-Cut: reviewedAtCommit):
  // the test agent records it before running the gates and passes it as
  // --tested-sha. Its workspace HEAD at verdict time is no better than the PR
  // head — the work agent shares that worktree and may have moved it — so when
  // the SHA was not reported, fall back to the PR head: a push during the run
  // then mis-anchors the verdict onto the newer commit. An unreadable PR head
  // leaves the verdict unanchored (merge readiness then dates it instead); so
  // does a lookup that stalls past UAT_ANCHOR_LOOKUP_TIMEOUT_MS, which is
  // shorter than a GitLab rate-limit wait, so this read never waits for one.
  const uatOutcome = role === 'test' ? options.uatStatus : role === 'uat' ? options.status : undefined;
  const uatAnchor = uatOutcome === 'passed' || uatOutcome === 'failed'
    ? options.testedSha?.toLowerCase() ?? await withFeedbackDeadline(withoutGitLabWait(() => getPrFacts(normalizedIssueId)), UAT_ANCHOR_LOOKUP_TIMEOUT_MS)
      .then((facts) => facts.headSha?.toLowerCase() ?? undefined, (err: unknown) => {
        if (err instanceof FeedbackDeliveryTimeoutError) {
          console.warn(chalk.yellow(
            `Reading the PR head for ${normalizedIssueId} exceeded ${err.timeoutMs}ms; recording the UAT verdict unanchored.`,
          ));
        }
        return undefined;
      })
    : undefined;

  const body = formatVerdictBody(
    role,
    options.status,
    // PAN-8090: what a private ticket says stays out of the pull request.
    await publicNotes(normalizedIssueId, options.notes, workspacePath),
    { status: options.uatStatus, notes: await publicNotes(normalizedIssueId, options.uatNotes, workspacePath) },
    uatOutcome === 'passed' || uatOutcome === 'failed' ? { status: uatOutcome, sha: uatAnchor ?? null } : undefined,
  );

  // FR-7: the reviewer's verdict IS the forge's review decision. A pass is an
  // approval; a blocked or failed verdict is `REQUEST_CHANGES`, not a comment —
  // a comment leaves `reviewDecision` untouched, so the merge-ready set would
  // keep reading the branch as merely unapproved and every reader that keys off
  // `CHANGES_REQUESTED` (rework delivery, the review-stale gate) sees nothing.
  // Completion fails when the post fails: an unrecorded verdict is not done.
  if (role === 'review' && caller) {
    // #3853: the operator's override shares this door with the review agent's
    // verdict. An agent session may not use the override half: it records a
    // verdict only as the issue's review session, and never reverses an
    // approval proven to stand on the exact head, unless the operator asked
    // for this run. Unproven means the verdict goes through.
    const facts = caller.kind === 'agent' ? await getPrFacts(normalizedIssueId, {}, prRead) : undefined;
    let guardFacts: Pick<PrFacts, 'approved' | 'approvedAtHead' | 'headSha'> | null = facts ?? null;
    let operatorRequested = false;
    if (caller.kind === 'agent' && options.status !== 'passed' && facts?.approved === true) {
      try {
        operatorRequested = getAgentState(`agent-${normalizedIssueId.toLowerCase()}-review`)
          ?.reviewOperatorRequested === true;
      } catch {
        // An unreadable state file is no operator request; the approval must
        // still be proven at head before anything is refused.
      }
      // Only this path reads the reviews' commit shas, so the shared PR read
      // every other caller runs carries no review payload.
      if (!operatorRequested && facts.approvedAtHead !== true) {
        const approvedAtHead = await forgeApprovalAtHead(facts);
        guardFacts = { ...facts, ...(approvedAtHead !== undefined ? { approvedAtHead } : {}) };
      }
    }
    const refusal = reviewVerdictRefusal({
      caller,
      issueId: normalizedIssueId,
      status: options.status,
      facts: guardFacts,
      operatorRequested,
    });
    if (refusal) return refuseReviewVerdict(refusal, artifact.url);
    const reviewedHead = reviewedHeadFromRunId(runId, normalizedIssueId);
    const verdictFacts = facts ?? (strike ? await getPrFacts(normalizedIssueId, {}, prRead) : undefined);
    // A strike approval is what lets the strike auto-merge, so it must land on
    // the commit this run reviewed. A push since then gets its own review.
    let pinHead: string | undefined;
    if (strike) {
      const live = verdictFacts?.headSha?.toLowerCase();
      if (!reviewedHead || !live?.startsWith(reviewedHead)) {
        return refuseReviewVerdict(
          `the strike PR is at ${live?.slice(0, 12) ?? 'an unknown head'}, not the commit this review read (${reviewedHead ?? 'no run head'}); the new head gets its own review`,
          artifact.url,
        );
      }
      pinHead = live;
    }
    // PAN-6464: an approval waits, for a bounded time, for a CodeRabbit review already running on this head,
    // so its findings reach the reviewer before the verdict and not the work agent after it.
    const prRepo = facts?.url?.match(/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/)?.[1];
    if (
      options.status === 'passed' && caller.kind === 'agent' && !strike && !resolved.polyrepo
      && process.env.OVERDECK_VERDICT_REPLAY !== '1'
      && facts?.forge === 'github' && prRepo && facts.number && facts.headSha
    ) {
      const { holdApprovalForCodeRabbit } = await import('../../../lib/cloister/coderabbit-verdict-hold.js');
      const held = await holdApprovalForCodeRabbit({ workspacePath, runId, repo: prRepo, prNumber: facts.number, headSha: facts.headSha });
      if (held.hold) {
        console.error(chalk.yellow(held.message));
        return exitCli(VERDICT_HELD_EXIT_CODE);
      }
    }
    // PAN-7335: the reviewer may have finished before the verification of its commit was decided.
    // The verdict waits, not the reviewer. Asked again after it is saved: a pass in between had nothing to record yet.
    if (caller.kind === 'agent' && !strike) {
      const { admitVerdict, claimHeldVerdict } = await import('../../../lib/cloister/early-review-admission.js');
      if (admitVerdict(normalizedIssueId, runId) === 'hold') {
        const { holdReviewVerdict } = await import('../../../lib/cloister/held-review-verdict.js');
        const held = holdReviewVerdict(workspacePath, normalizedIssueId, { status: options.status, runId, notes: options.notes, callerId: caller.id });
        if (admitVerdict(normalizedIssueId, runId) === 'hold' || !claimHeldVerdict(normalizedIssueId, held.at)) {
          console.log(chalk.green(`Verdict saved (${options.status}). Overdeck records it when verification of this commit passes; a commit that fails gets no verdict. You are done: do not wait and do not run this again.`));
          return;
        }
      }
    }
    const verdict = options.status === 'passed' ? 'approve' : 'request-changes';
    let result: Awaited<ReturnType<typeof postReviewVerdict>>;
    let reviewedHeads: string | undefined;
    let reviewedHeadsUnproven: string | undefined;
    if (resolved.polyrepo && !strike) {
      // PAN-5782, PAN-5786: the dashboard records the verdict and, for an
      // approval, the head of every repo, which it reads itself and proves
      // against the run it dispatched. The merge reads only that record, so
      // an unproven or unrecorded approval refuses there until a new review.
      const recorded = await recordVerdictThroughRoute(normalizedIssueId, runId, options.status === 'passed' ? 'APPROVED' : 'CHANGES_REQUESTED');
      if (options.status === 'passed') {
        if ('anchor' in recorded) {
          reviewedHeads = recorded.anchor;
        } else {
          reviewedHeadsUnproven = 'unproven' in recorded ? recorded.unproven : 'the dashboard recorded no heads';
          console.warn(chalk.yellow(`Recording no reviewed heads: ${reviewedHeadsUnproven}. The merge refuses until a new review records them.`));
        }
      } else if ('unproven' in recorded) {
        // An earlier approval of this run may still be the dashboard's newest verdict.
        console.warn(chalk.yellow(`The dashboard did not record this rejection: ${recorded.unproven}. Re-run this command, or re-request review (\`pan review request ${normalizedIssueId}\`), so an earlier approval does not stand.`));
      }
      // PAN-5614: the polyrepo ready set wants every open MR approved, so the
      // verdict goes on each member's MR, read on its own.
      const polyBody = reviewedHeads
        ? `${body}\n\nReviewed heads: ${formatReviewedHeads(reviewedHeads)}`
        : body;
      const posted = await postPolyrepoReviewVerdict(normalizedIssueId, found, { verdict, body: polyBody, reviewedHead });
      if (!posted.ok) {
        console.error(chalk.red(`Could not post the review verdict on ${posted.url}: ${posted.reason}`));
        deferIfTransient(posted.reason);
        return exitCli(1);
      }
      result = posted.result;
    } else {
      result = await postReviewVerdict({
        issueId: normalizedIssueId,
        verdict,
        body,
        ...(verdictFacts ? { facts: verdictFacts } : {}),
        ...(pinHead ? { pinHead } : {}),
        ...(reviewedHead ? { reviewedHead } : {}),
      });
    }
    if (!result.posted) {
      console.error(chalk.red(
        `Could not post the review verdict on ${artifact.url}: ${result.reason}`,
      ));
      deferIfTransient(result.reason);
      return exitCli(1);
    }
    // The verdict is on the forge; record that Overdeck posted it. This runs
    // in the reviewer's CLI process, so the notifier forwards over HTTP.
    appendPipelineEntry(workspacePath, {
      type: 'review.verdict',
      issueId: normalizedIssueId,
      source: 'pan-specialists-done',
      data: {
        verdict: options.status === 'passed' ? 'APPROVED' : 'CHANGES_REQUESTED',
        subRole: role,
        ...(result.via ? { via: result.via } : {}),
        ...(options.runId ? { runId: options.runId } : {}),
        // PAN-4753: the strike lane shows `summary` when flagged; a car shows `uatNotes`.
        ...(reviewedHead ? { headSha: reviewedHead } : {}),
        // PAN-5786: the heads themselves are the dashboard's record, not the journal's.
        ...(reviewedHeadsUnproven ? { reviewedHeadsUnproven } : {}),
        ...(reviewedHeads || reviewedHeadsUnproven ? { reviewedRunId: runId ?? null } : {}),
        ...(options.notes ? { summary: options.notes.slice(0, 500) } : {}),
        ...(options.uatNotes ? { uatNotes: options.uatNotes.slice(0, 1000) } : {}),
      },
    });
    const tint = options.status === 'passed' ? chalk.green : chalk.yellow;
    const how = result.via === 'comment'
      ? 'verdict comment posted (self-review refused by forge)'
      : 'review posted';
    console.log(tint(
      `${options.status === 'passed' ? '✓' : '✗'} review ${options.status} — ${result.verdict}: ${how} on ${found.map((f) => f.artifact.url).join(', ')}`,
    ));
  } else {
    await Effect.runPromise(
      commentOnArtifact(artifactTarget.forge, {
        forge: artifactTarget.forge, url: artifact.url, body, cwd: artifactTarget.cwd,
        ...(artifactTarget.env ? { env: artifactTarget.env } : {}),
      }),
    );
    if (uatOutcome) {
      // #4036: merge readiness reads this comment. The anchor lookup above
      // filled this process's read caches with the pre-verdict PR, so drop
      // them. A dashboard server's caches are its own: the PR webhook bumps
      // them, and without one both expire within 60s (pr-facts, pr-tab-cache).
      resetPrFactsCache();
      bumpIssuePrTabCacheGeneration(normalizedIssueId);
    }
    const tint = options.status === 'passed' ? chalk.green : chalk.yellow;
    console.log(tint(`${options.status === 'passed' ? '✓' : '✗'} ${role} ${options.status} — recorded on ${artifact.url}`));
  }

  if (strike && options.status !== 'passed') {
    // PAN-4753 D1: a flagged strike stops; nothing reworks it automatically.
    console.log(chalk.yellow(`${normalizedIssueId} is a strike: it stops here until the operator acts on the review.`));
  } else if (role === 'review' && (options.status === 'blocked' || options.status === 'failed')) {
    // Drive the work agent only once the FORGE reports the rejection — a fresh
    // read, not the caller's own claim about what it just posted. GitHub says
    // so with `CHANGES_REQUESTED`; GitLab has no request-changes primitive at
    // all (pr-facts maps a rejected MR to REVIEW_REQUIRED), so there the fact
    // is an open MR that is unapproved: `postReviewVerdict` revoked an
    // earlier-round approval along with the note (PAN-5819).
    // `postReviewVerdict` read the forge a moment ago and both read caches
    // (pr-facts' own 60s TTL and the generation-keyed PR-tab cache) now hold
    // the PRE-verdict answer. Without dropping them this "fresh read" is a
    // cache hit that can never see the verdict that was just posted. A
    // polyrepo issue re-reads each member, because `getPrFacts` cannot see a
    // GitHub member of a GitLab project.
    resetPrFactsCache();
    bumpIssuePrTabCacheGeneration(normalizedIssueId);
    const readBack = resolved.polyrepo && !strike
      ? await polyrepoRejectionReadBack(normalizedIssueId, found)
      : rejectionReadBack(await getPrFacts(normalizedIssueId));
    if (!readBack.visible) {
      // PAN-5819: nothing re-runs this verdict, so the operator is told. On
      // GitLab this is an approval the reviewer could not revoke (another
      // approver's), which also still counts toward merge readiness.
      const onGitLab = found.some((f) => f.target.forge === 'gitlab');
      // PAN-5824: a failed read says nothing about the rejection, so it is reported as what it is.
      const reason = readBack.unread
        ? `the ${options.status} review verdict is on ${artifact.url}, but the forge could not be read back (${readBack.unread}), so the work agent was not told. Forward the review to the work agent.`
        : `the ${options.status} review verdict is on ${artifact.url}, but the forge does not report the rejection, so the work agent was not told. `
          + (onGitLab
            ? 'An approval the reviewer could not revoke still stands: revoke it, then forward the review to the work agent.'
            : 'Forward the review to the work agent.');
      console.warn(chalk.yellow(`${artifact.url} ${readBack.unread ? 'could not be read back' : 'does not report the rejection'} — not driving the work agent. Needs you: ${reason}`));
      // PAN-6190: the agent was not told; say so where the board reads it.
      recordFeedbackUndelivered(workspacePath, {
        issueId: normalizedIssueId,
        kind: 'review',
        reason,
        source: 'pan-specialists-done',
        // PAN-7274: the row below asks for something else, so the undelivered-feedback patrol leaves this entry alone.
        details: { ownRow: true },
      });
      // This runs in the reviewer's CLI process, which has no activity store,
      // so the needs-you entry goes to the dashboard over HTTP.
      try {
        const outcome = await withFeedbackDeadline(emitActivityEntryOncePortable({
          id: `review-rejection-not-visible:${normalizedIssueId}:${options.runId ?? artifact.url}`,
          source: 'cloister',
          level: 'warn',
          audience: 'feed',
          needsYou: true,
          message: `${normalizedIssueId} needs you: ${reason}`,
          issueId: normalizedIssueId,
          details: JSON.stringify({ specialist: 'review-agent', source: 'specialists-done-rejection-not-visible', ...(options.runId ? { runId: options.runId } : {}) }),
        }));
        if (outcome === 'failed') console.warn(chalk.yellow('Could not tell the dashboard; the undelivered review is in the pipeline journal.'));
      } catch (err) {
        console.warn(chalk.yellow(`Could not tell the dashboard: ${err instanceof Error ? err.message : String(err)}`));
      }
      return;
    }
    // PAN-2518: the verdict is already on the PR. Feedback delivery (agent
    // messaging, needs-you surfacing) is advisory and shells out to network +
    // tmux, either of which can STALL — and this runs inside the reviewer's own
    // session, so a hung delivery leaves that agent waiting forever. Bound it.
    try {
      const { deliverReviewVerdictFeedback } = await import('../../../lib/cloister/review-verdict-feedback.js');
      const delivery = await withFeedbackDeadline(deliverReviewVerdictFeedback({
        issueId: normalizedIssueId,
        verdict: options.status,
        // PAN-7003: the report, the feedback file and the journal are in the reviewed folder.
        workspacePath,
        notes: options.notes,
        prUrl: artifact.url,
        ...(options.runId ? { runId: options.runId } : {}),
      }));
      if (delivery?.waitingReason) console.log(chalk.yellow(`The review feedback waits and is delivered later: ${delivery.waitingReason}`));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // PAN-7274: the entry is what raises Needs-you, once nobody has reacted.
      const { reportUndeliveredFeedback } = await import('../../../lib/cloister/undelivered-feedback.js');
      await reportUndeliveredFeedback(workspacePath, {
        issueId: normalizedIssueId,
        kind: 'review',
        reason: `Review feedback delivery did not finish: ${message}. The verdict is on ${artifact.url}`,
        source: 'pan-specialists-done',
        ...(options.runId ? { details: { runId: options.runId } } : {}),
      });
      console.warn(chalk.yellow(`Could not deliver review feedback: ${message}`));
    }
    // PAN-6464: send held findings with the rejection so the agent can fix both in one push.
    try {
      const { releaseHeldCodeRabbitReviews } = await import('../../../lib/cloister/coderabbit-held-release.js');
      await withFeedbackDeadline(releaseHeldCodeRabbitReviews(normalizedIssueId, workspacePath, { stage: 'rework' }));
    } catch (err) {
      console.warn(chalk.yellow(`Could not release held CodeRabbit findings (deacon-lite retries): ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  // PAN-4030: the UAT verdict is already on the PR; a failure owes rework, so
  // relay the UAT notes to the work agent (or a needs-you when none can be
  // reached), once per failing head per verdict episode, keyed on the same
  // anchor the verdict marker carries. The UAT verdict is journaled here, where
  // it is observed (#4035): a passing verdict starts a new episode, so a later
  // failure on the same head is told again. An unreadable PR head still
  // relays; it only loses cross-run dedup.
  if (uatOutcome) {
    appendPipelineEntry(workspacePath, {
      type: 'uat.verdict',
      issueId: normalizedIssueId,
      source: 'pan-specialists-done',
      data: {
        status: uatOutcome,
        subRole: role,
        ...(options.testedSha ? { anchor: options.testedSha.toLowerCase() } : {}),
      },
    });
  }
  if (uatOutcome === 'failed') {
    const uatNotes = role === 'test' ? options.uatNotes : options.notes;
    try {
      const { relayUatFailureFeedback } = await import('../../../lib/cloister/uat-failure-feedback.js');
      const delivery = await withFeedbackDeadline(relayUatFailureFeedback({
        issueId: normalizedIssueId,
        uatNotes,
        workspacePath,
        ...(uatAnchor ? { anchor: uatAnchor } : {}),
      }));
      if (delivery?.waitingReason) console.log(chalk.yellow(`The UAT feedback waits and is delivered later: ${delivery.waitingReason}`));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const { reportUndeliveredFeedback } = await import('../../../lib/cloister/undelivered-feedback.js');
      await reportUndeliveredFeedback(workspacePath, {
        issueId: normalizedIssueId,
        kind: 'uat',
        reason: `UAT feedback delivery did not finish: ${message}. The verdict is on ${artifact.url}`,
        source: 'pan-specialists-done',
      });
      console.warn(chalk.yellow(`Could not deliver UAT failure feedback: ${message}`));
    }
  }

  // PAN-2579 (warm-by-default lifecycle): the session stays alive so the next
  // cycle resumes it with its context intact. Eviction is the memory
  // governor's job, never a side effect of recording a verdict.
}

/** CLI boundary: the verdict is durable on the forge before the process exits. */
export async function doneAndExitCommand(
  specialist: string,
  issueId: string,
  options: DoneOptions,
): Promise<never> {
  await doneCommand(specialist, issueId, options);
  return exitCli(0);
}
