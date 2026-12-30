/**
 * GitHub webhook event handlers (PAN-905).
 *
 * PAN-3917: the handlers used to mirror GitHub's own merge blockers into a
 * `review_status` row. GitHub already owns that state and `cloister/pr-facts`
 * reads it on demand, so nothing is written back here any more. What is left is
 * the work a webhook can do that a read cannot: invalidate the PR-tab cache,
 * invalidate the PR listing (through the coalescer), record a default-branch
 * CI suite observation, relay a CI failure to the work agent, start the
 * review pipeline for a PR opened or readied outside `pan done`, and fire the
 * post-merge lifecycle for merges that bypassed Overdeck.
 * PAN-7850: an event on the project of another dashboard refreshes what this one
 * shows; it starts, relays and cleans up nothing.
 * PAN-6285: a PR counts for an issue only when its head branch is in the
 * event's own repository; a fork's PR starts nothing.
 * Shared advisory-check classification keeps CodeRabbit out of merge gates; a
 * CodeRabbit review's inline findings are routed to the work agent (PAN-4773).
 */

import { webhookRepositoryRole } from '../dashboard/server/services/tracker-config.js';
import { recordCiTestGatePass, relayCiFailureFeedback } from './cloister/ci-failure-feedback.js';
import { isCiTestCheckName, isCiTestRollupCheck } from './cloister/verification-tests-mode.js';
import { getPrFacts } from './cloister/pr-facts.js';
import { bumpIssuePrTabCacheGeneration } from '../dashboard/server/services/pr-tab-cache.js';
import { ADVISORY_CHECK_NAMES, isAdvisoryCheckName } from './advisory-checks.js';
import { appendDomainEventAsync } from './activity-logger.js';
import { mainRunsMoved } from './ci/main-runs.js';
import {
  observationFromCheckSuite,
  resolveProjectForRepo,
} from './ci/project-ci-observation.js';
import { knownHeadBranch } from './github-state/active.js';
import { polyrepoMemberPathsForRepo } from './overdeck/github-listing-repos.js';
import { withGitHubEvent } from './github-quota/event.js';
import { RALLY_ID } from './issue-id-pattern.js';
import { isIssueOurs, isProjectOurs } from './projects/responsible.js';
import { isOwnRepository, ownRepositoryRows, type RepositoryRef } from './pr-head-repository.js';
import { ciHeadForSuite, knownPullRequestAtHead, otherTestChecksRun } from './webhook-known-facts.js';

export { ADVISORY_CHECK_NAMES, isAdvisoryCheckName };

/** A PR's head as an event names it. `repo` is null once a fork is deleted. */
type PayloadHead = { ref: string; sha?: string; repo?: RepositoryRef | null };

export interface WebhookPayload {
  action?: string;
  pull_request?: {
    number: number;
    head: PayloadHead;
    html_url?: string;
    mergeable?: boolean | null;
    mergeable_state?: string;
    updated_at?: string;
    draft?: boolean;
    state?: string;
    merged?: boolean;
  };
  check_suite?: {
    id?: number;
    status?: string;
    conclusion?: string | null;
    head_branch?: string;
    head_sha?: string;
    created_at?: string;
    updated_at?: string;
    app?: { slug?: string };
    pull_requests?: PayloadPr[];
  };
  check_run?: {
    id?: number;
    name?: string;
    html_url?: string;
    details_url?: string;
    app?: { slug?: string };
    status?: string;
    conclusion?: string | null;
    head_sha?: string;
    started_at?: string | null;
    check_suite?: { id?: number; head_branch?: string | null; head_sha?: string; created_at?: string };
    pull_requests?: PayloadPr[];
  };
  repository?: { id?: number; full_name: string };
  issue?: {
    number?: number;
    pull_request?: unknown;
  };
  review?: { id?: number; state: string; user?: { login?: string } | null };
  thread?: { id?: number; resolved?: boolean };
  // status event payload
  sha?: string;
  state?: string;
  context?: string;
  target_url?: string | null;
  branches?: Array<{ name: string }>;
}

/** The canonical PR URL for a repo/number pair, for feedback copy. */
function prUrlFor(repo: string, prNumber: number): string {
  return `https://github.com/${repo}/pull/${prNumber}`;
}

/**
 * Resolve the issue a PR belongs to from its head branch, asking the forge
 * when the GitHub state store does not know the PR (PAN-6698).
 * PAN-3917: the branch name is the only issue binding Overdeck keeps.
 */
async function issueIdForPrNumber(repo: string, prNumber: number): Promise<string | null> {
  const known = knownHeadBranch(repo, prNumber);
  if (known) return known.fromFork ? null : issueIdFromBranch(known.branch);
  try {
    const { runGh } = await import('./github-quota/run-gh.js');
    const { stdout } = await runGh(
      ['pr', 'view', String(prNumber), '--repo', repo, '--json', 'headRefName,isCrossRepository'],
      { caller: 'review', timeout: 15000 },
    );
    const [parsed] = ownRepositoryRows([JSON.parse(stdout) as { headRefName?: string; isCrossRepository?: boolean }]);
    return parsed?.headRefName ? issueIdFromBranch(parsed.headRefName) : null;
  } catch {
    return null;
  }
}

export function issueIdFromBranch(ref: string): string | null {
  const match = ref.match(new RegExp(`(?:feature|strike|bypass)/(${RALLY_ID}|[a-z]+-\\d+)$`, 'i'));
  return match ? match[1].toUpperCase() : null;
}

/** The issue a payload's PR belongs to: named by its head branch, and only when that branch is in the event's repository. */
function issueIdForPayloadPr(payload: WebhookPayload, pr: PayloadPr): string | null {
  return isOwnRepository(pr.head.repo, payload.repository) ? issueIdFromBranch(pr.head.ref) : null;
}

// ─── Repository authorization (defense-in-depth) ─────────────────────────────

/** Whether a repository has the code of a project. One that has only its tickets (PAN-8020) sends no event that these handlers use. */
export function isTrackedRepository(fullName: string | undefined): boolean {
  return webhookRepositoryRole(fullName).code;
}

/**
 * PAN-6816: whether an untracked repository is a member of a registered
 * polyrepo project. Such a repository's webhooks only refresh its cached PR
 * listing (`notePullRequestWebhook`). They never start a review, relay CI
 * feedback or run the post-merge lifecycle: one member's merge does not mean
 * the issue merged. Never rejects.
 */
export async function isPolyrepoMemberRepository(fullName: string | undefined): Promise<boolean> {
  if (!fullName) return false;
  try {
    return (await polyrepoMemberPathsForRepo(fullName)).length > 0;
  } catch (err) {
    console.warn(`[webhook] Could not look up ${fullName} among polyrepo members: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** `gh` statusCheckRollup conclusions/states that count as a failing required check. */
const FAILING_CHECK_CONCLUSIONS = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);

type PayloadPr = { number: number; head: PayloadHead };

/**
 * PAN-4432: GitHub leaves `pull_requests` empty for some check events. Find
 * the PR from the head branch and accept it only when the forge says it is
 * open at exactly this head SHA.
 */
async function resolvePullRequestsForHead(
  listed: PayloadPr[] | undefined,
  headBranch: string | null | undefined,
  headSha: string | undefined,
  label: string,
  repository: RepositoryRef | undefined,
): Promise<PayloadPr[]> {
  if (listed && listed.length > 0) return listed;
  const issueId = headBranch ? issueIdFromBranch(headBranch) : null;
  if (!issueId || !headSha) {
    console.log(`[webhook] ${label}: no pull_requests and no issue branch (head_branch=${headBranch ?? 'null'}); skipping`);
    return [];
  }
  const known = repository?.full_name ? knownPullRequestAtHead(repository.full_name, headBranch!, headSha) : undefined;
  if (known === 'finished') return [];
  if (known) return [{ number: known.key.number, head: { ref: known.headBranch ?? headBranch!, sha: headSha, repo: repository } }];
  try {
    const { fetchIssuePullRequest } = await import('./overdeck/pull-requests.js');
    const facts = await getPrFacts(issueId, { fetchGitHubPr: fetchIssuePullRequest });
    if (!facts.open || facts.number == null || facts.headSha !== headSha) {
      console.log(`[webhook] ${label}: no open PR for ${issueId} at ${headSha.slice(0, 8)} (open=${facts.open}, head=${facts.headSha?.slice(0, 8) ?? 'none'}); skipping`);
      return [];
    }
    // The facts come from the repository's own PRs, so the head is the event's repository.
    return [{ number: facts.number, head: { ref: facts.headBranch ?? headBranch!, sha: headSha, repo: repository } }];
  } catch (err) {
    console.warn(`[webhook] ${label}: could not resolve the PR for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * PAN-6698 D-16: keep the suite on its own commit, so a wait on a commit that
 * is no longer the CI head still sees it finish. The read model cannot: it
 * drops every suite outside the head. Best effort, like every webhook step.
 */
async function recordDefaultBranchSuite(
  repository: string | undefined,
  suite: { id?: number; head_branch?: string | null; head_sha?: string; created_at?: string } | undefined,
  state: { status: string; conclusion: string | null; updatedAt?: string | null },
): Promise<void> {
  const project = resolveProjectForRepo(repository);
  if (!project || !suite?.head_sha || suite.id == null || suite.head_branch !== project.branch) return;
  mainRunsMoved(project.repo, project.branch, suite.head_sha, { id: String(suite.id), status: state.status, conclusion: state.conclusion });
  try {
    const { recordCommitSuite } = await import('../dashboard/server/services/github-wait/commit-ring.js');
    recordCommitSuite(project.repo, project.branch, suite.head_sha, {
      id: String(suite.id),
      status: state.status,
      conclusion: state.conclusion,
      ...(suite.created_at ? { createdAt: suite.created_at } : {}),
      ...(state.updatedAt ? { updatedAt: state.updatedAt } : {}),
    });
  } catch (err) {
    console.warn(`[webhook] Could not record a CI suite of ${repository}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Handle a `check_suite` GitHub webhook payload. */
export async function handleCheckSuite(payload: WebhookPayload): Promise<void> {
  // PAN-3537: a push to the default branch produces a check suite with an empty
  // pull_requests array. Record it for the Command Deck CI chip, then fall
  // through to the existing PR-scoped merge-gate logic. PAN-4618: a
  // default-branch suite is recorded only when it belongs to the CI head (the
  // newest push run of the CI workflow), so a bookkeeping head's guard suite
  // never replaces the CI head's suites.
  const project = resolveProjectForRepo(payload.repository?.full_name);
  const projectSuite = payload.check_suite;
  if (projectSuite?.app?.slug === 'github-actions') {
    await recordDefaultBranchSuite(payload.repository?.full_name, projectSuite, {
      status: projectSuite.status ?? 'queued', conclusion: projectSuite.conclusion ?? null, updatedAt: projectSuite.updated_at,
    });
  }
  if (
    project
    && projectSuite?.app?.slug === 'github-actions'
    && projectSuite.head_branch === project.branch
    && projectSuite.head_sha
    && projectSuite.id != null
  ) {
    try {
      const authoritativeHead = await ciHeadForSuite(project.repo, project.branch, {
        id: projectSuite.id, sha: projectSuite.head_sha, completed: projectSuite.status === 'completed',
      });
      const observation = observationFromCheckSuite(
        payload,
        new Date().toISOString(),
        undefined,
        authoritativeHead,
      );
      if (observation) {
        await appendDomainEventAsync({
          type: 'project.ci_suite_observed',
          timestamp: observation.observedAt,
          payload: observation,
        });
      }
    } catch (error) {
      console.warn('[webhook] Could not verify project CI branch head:', error);
    }
  }

  const tracked = isTrackedRepository(payload.repository?.full_name);
  if (!tracked && !(await isPolyrepoMemberRepository(payload.repository?.full_name))) return;
  const suite = payload.check_suite;
  if (!suite) return;

  const repo = payload.repository!.full_name;

  {
    const listedPrs = suite.pull_requests ?? [];
    const branchIssueId = suite.head_branch ? issueIdFromBranch(suite.head_branch) : null;
    if (listedPrs.length > 0 || branchIssueId) {
      const ids = listedPrs.length > 0
        ? [...new Set(listedPrs.map((listedPr) => issueIdForPayloadPr(payload, listedPr)).filter((id): id is string => Boolean(id)))]
        : [branchIssueId!];
      const { notePullRequestWebhook } = await import('../dashboard/server/services/pr-webhook-freshness.js');
      notePullRequestWebhook(repo, ids, `check_suite:${payload.action ?? 'unknown'}`, 'pr-status');
    }
  }

  if (!tracked) return;

  const failing = Boolean(suite.conclusion) && FAILING_CHECK_CONCLUSIONS.has(suite.conclusion!.toUpperCase());
  const listed = suite.pull_requests ?? [];
  const prs = listed.length > 0 || !failing
    ? listed
    : await resolvePullRequestsForHead(listed, suite.head_branch, suite.head_sha, 'check_suite', payload.repository);
  if (prs.length === 0) return;

  for (const pr of prs) {
    const issueId = issueIdForPayloadPr(payload, pr);
    if (!issueId) continue;

    bumpIssuePrTabCacheGeneration(issueId);

    if (ranOnAnotherCommit(suite.head_sha, pr) || !isIssueOurs(issueId)) continue;
    if (suite.conclusion && FAILING_CHECK_CONCLUSIONS.has(suite.conclusion.toUpperCase())) {
      if (pr.head.sha && pr.number != null) {
        await relayCiFailureFeedback({
          issueId,
          repo,
          prNumber: pr.number,
          headSha: pr.head.sha,
          headRef: pr.head.ref,
          prUrl: prUrlFor(repo, pr.number),
          source: 'check_suite',
          ...(suite.id != null ? { finishedSuiteId: suite.id } : {}),
        });
      }
    }
  }
}

/**
 * PAN-7509: a push cancels the checks of the commit before it, and each of their events names the pull request with its
 * new head. Such a check says nothing about that head, whose own checks send their own events.
 */
function ranOnAnotherCommit(headSha: string | undefined, pr: { head: { sha?: string } }): boolean {
  return Boolean(headSha && pr.head.sha && headSha !== pr.head.sha);
}

/** Handle a `check_run` GitHub webhook payload. */
export async function handleCheckRun(payload: WebhookPayload): Promise<void> {
  // GitHub sends this App no check_suite event when a suite starts, so a run
  // that has not finished is what says its suite is running.
  const startedRun = payload.check_run;
  if (startedRun?.app?.slug === 'github-actions' && startedRun.status !== undefined && startedRun.status !== 'completed') {
    await recordDefaultBranchSuite(payload.repository?.full_name, startedRun.check_suite, {
      status: 'in_progress', conclusion: null, updatedAt: startedRun.started_at,
    });
  }
  const tracked = isTrackedRepository(payload.repository?.full_name);
  if (!tracked && !(await isPolyrepoMemberRepository(payload.repository?.full_name))) return;
  const run = payload.check_run;
  if (!run) return;

  const repo = payload.repository!.full_name;
  const sourceKey = `check_run:${run.name ?? String(run.id ?? 'unknown')}`;
  const isAdvisory = isAdvisoryCheckName(run.name);

  {
    const runConclusion = run.conclusion?.toUpperCase();
    const coalescerTrigger = payload.action === 'created'
      || (payload.action === 'completed' && runConclusion != null && FAILING_CHECK_CONCLUSIONS.has(runConclusion));
    if (coalescerTrigger) {
      const listedRuns = run.pull_requests ?? [];
      const branchIssueId = run.check_suite?.head_branch ? issueIdFromBranch(run.check_suite.head_branch) : null;
      // PAN-5261: a check_run naming no PR and on no issue branch (e.g. main) can never change a PR row.
      if (listedRuns.length > 0 || branchIssueId !== null) {
        const ids = listedRuns.length > 0
          ? [...new Set(listedRuns.map((listedPr) => issueIdForPayloadPr(payload, listedPr)).filter((id): id is string => Boolean(id)))]
          : [branchIssueId!];
        const { notePullRequestWebhook } = await import('../dashboard/server/services/pr-webhook-freshness.js');
        notePullRequestWebhook(repo, ids, `check_run:${payload.action ?? 'unknown'}`, 'pr-status');
      }
    }
  }

  if (!tracked) return;

  const conclusion = run.conclusion?.toUpperCase();
  const actionable = Boolean(conclusion) && (
    FAILING_CHECK_CONCLUSIONS.has(conclusion!)
    || (conclusion === 'SUCCESS' && isCiTestCheckName(run.name))
  );
  const listed = run.pull_requests ?? [];
  // NFR-1: only an event the loop below acts on is worth a forge read.
  const prs = listed.length > 0 || !actionable || isAdvisory
    ? listed
    : await resolvePullRequestsForHead(listed, run.check_suite?.head_branch, run.head_sha, sourceKey, payload.repository);
  if (prs.length === 0) return;

  for (const pr of prs) {
    const issueId = issueIdForPayloadPr(payload, pr);
    if (!issueId) continue;

    bumpIssuePrTabCacheGeneration(issueId);
    if (isAdvisory || ranOnAnotherCommit(run.head_sha, pr) || !isIssueOurs(issueId)) continue;

    if (run.conclusion && FAILING_CHECK_CONCLUSIONS.has(run.conclusion.toUpperCase())) {
      if (pr.head.sha && pr.number != null) {
        await relayCiFailureFeedback({
          issueId,
          repo,
          prNumber: pr.number,
          headSha: pr.head.sha,
          headRef: pr.head.ref,
          prUrl: prUrlFor(repo, pr.number),
          source: sourceKey,
          ...(run.name ? {
            trigger: {
              name: run.name,
              conclusion: run.conclusion,
              ...(run.details_url || run.html_url ? { url: (run.details_url || run.html_url)! } : {}),
              ...(run.app?.slug === 'github-actions' && run.id !== undefined ? { jobId: run.id } : {}),
            },
          } : {}),
        });
      }
    } else if (run.conclusion?.toUpperCase() === 'SUCCESS' && isCiTestCheckName(run.name) && pr.head.sha) {
      // PAN-3965: a green CI test job resets the verification attempt count
      // for a `verification.tests: ci` project (a no-op for any other project,
      // and for a strike or bypass PR, whose head is not the feature branch).
      if (await otherTestChecksRun(repo, pr.number, pr.head.sha)) continue;
      await recordCiTestGatePass({ issueId, headSha: pr.head.sha, headRef: pr.head.ref, source: sourceKey });
    }
  }
}

type WebhookPr = NonNullable<WebhookPayload['pull_request']>;
const outsidePrOf = (pr: WebhookPr, repo: string) => ({ repo, number: pr.number!, branch: pr.head.ref, ...(pr.head.sha ? { headSha: pr.head.sha } : {}) });

/**
 * PAN-7222: a pull request that is not on `feature/<issue>` is a follow-up of
 * its issue, or it is told why nothing reviews it. Not awaited: the review
 * starter can take a while. Never throws.
 */
async function routeOutsidePr(payload: WebhookPayload, pr: WebhookPr, repo: string): Promise<void> {
  try {
    if (pr.number == null || pr.draft === true || !['opened', 'reopened', 'ready_for_review'].includes(payload.action ?? '')) return;
    // PAN-8020: nothing is reviewed there yet, so there is no advice to give in a comment either.
    const held = (await import('./projects.js')).getProjectSync(resolveProjectForRepo(repo)?.projectKey ?? '');
    if (held && (await import('./projects/issues-repo.js')).isSplitProject(held)) return;
    const { getRequestReviewStarter } = await import('./cloister/request-review-pipeline.js');
    const startReview = getRequestReviewStarter();
    if (startReview) await (await import('./cloister/follow-up-pr.js')).handleOutsidePr(outsidePrOf(pr, repo), { startReview });
  } catch (err: any) {
    console.warn(`[webhook] Could not route PR ${repo}#${pr.number}: ${err?.message ?? err}`);
  }
}

/**
 * PAN-7222: a pull request of an issue ended, so the next one of the issue is
 * reviewed. After a merge this waits for `settled`, the post-merge lifecycle,
 * which closes the issue's agents, a new reviewer included. Never throws.
 */
async function continueWithNextPr(pr: WebhookPr, repo: string, settled: Promise<unknown> | null): Promise<void> {
  try {
    const { followUpIssue, startNextFollowUp } = await import('./cloister/follow-up-pr.js');
    const issueId = /^feature\//i.test(pr.head.ref) ? issueIdFromBranch(pr.head.ref) ?? followUpIssue(pr.head.ref) : null;
    if (!issueId) return;
    await settled?.catch(() => undefined);
    const { getRequestReviewStarter } = await import('./cloister/request-review-pipeline.js');
    const startReview = getRequestReviewStarter();
    if (!startReview) return;
    await startNextFollowUp(repo, issueId, pr.head.ref, {
      startReview,
      startOwnPr: (own) => withGitHubEvent('review', issueId.toUpperCase(), () => startOwnPrReview(issueId, { number: own.number, headRef: own.branch, headSha: own.headSha }, repo, `follow-up on ${pr.head.ref} ended`)),
    });
  } catch (err: any) {
    console.warn(`[webhook] Could not continue after PR ${repo}#${pr.number}: ${err?.message ?? err}`);
  }
}

/** Start the pipeline for the pull request on `feature/<issue>`, and adopt its branch when it has no workspace. */
async function startOwnPrReview(issueId: string, pr: { number: number | undefined; headRef: string; headSha: string | undefined }, repo: string, why: string): Promise<void> {
  // PAN-8020: quietly. A refused adoption would be a comment on the pull request of a person.
  if ((await import('./projects/separate-tickets-hold.js')).separateTicketsHold(issueId)) {
    console.log(`[webhook] Review not started for ${issueId}: its tickets are kept apart from the code`);
    return;
  }
  const { getRequestReviewStarter } = await import('./cloister/request-review-pipeline.js');
  const startReview = getRequestReviewStarter();
  if (!startReview) {
    console.warn(`[webhook] No review starter registered — not starting review for ${issueId}`);
    return;
  }
  const outcome = await startReview(issueId, { note: `PR ${why} on ${repo}#${pr.number} — starting verification`, source: 'webhook' });
  if (!outcome.started && outcome.reason === 'no-workspace' && pr.number != null) {
    // PAN-4605: a PR opened outside a pipeline workspace (a handoff
    // worktree). Adopt its branch into a workspace, then start review;
    // a refusal is announced and shows under Needs you.
    const { adoptPrAndStartReview } = await import('./cloister/pr-adoption-review.js');
    const adopted = await adoptPrAndStartReview({ issueId, number: pr.number, headRef: pr.headRef, headSha: pr.headSha, repo }, { source: 'webhook', startReview });
    console.log(`[webhook] PR #${pr.number} for ${issueId} had no workspace: ${adopted.kind}`);
  } else if (!outcome.started) {
    console.log(`[webhook] Review not started for ${issueId}: ${outcome.reason}`);
  }
}

/** Handle a `pull_request` GitHub webhook payload. */
export async function handlePullRequest(payload: WebhookPayload): Promise<void> {
  const tracked = isTrackedRepository(payload.repository?.full_name);
  if (!tracked && !(await isPolyrepoMemberRepository(payload.repository?.full_name))) return;
  const pr = payload.pull_request;
  if (!pr) return;
  const repo = payload.repository!.full_name;
  const issueId = issueIdForPayloadPr(payload, pr);
  {
    const { notePullRequestWebhook } = await import('../dashboard/server/services/pr-webhook-freshness.js');
    notePullRequestWebhook(repo, issueId ? [issueId] : [], `pull_request:${payload.action ?? 'unknown'}`, 'pr-state');
  }
  if (tracked && !issueId && issueIdFromBranch(pr.head.ref)) {
    console.log(`[webhook] PR ${repo}#${pr.number} ${payload.action ?? 'event'} ignored: its branch ${pr.head.ref} is in ${pr.head.repo?.full_name ?? 'a deleted fork'}, not ${repo}`);
  }
  const project = resolveProjectForRepo(repo);
  if (tracked && !issueId && isOwnRepository(pr.head.repo, payload.repository) && (!project || isProjectOurs(project.projectKey))) {
    if (payload.action === 'closed') void continueWithNextPr(pr, repo, null);
    else void routeOutsidePr(payload, pr, repo);
  }
  if (!tracked || !issueId) return;
  bumpIssuePrTabCacheGeneration(issueId);

  if (['opened', 'closed', 'reopened', 'ready_for_review'].includes(payload.action ?? '')) {
    try {
      // PAN-5224: invalidate the membership open-PR snapshot before the
      // enqueue below starts a membership gather (1s debounce), so it never
      // reads a pre-event snapshot while the coalescer's own trailing fire
      // (up to 6s away) is still pending.
      const [owner, repoName] = repo.split('/');
      if (owner && repoName) {
        const { invalidateOpenPullRequestsSnapshot } = await import('./pipeline-membership-gather.js');
        invalidateOpenPullRequestsSnapshot(owner, repoName);
      }
      const { listProjectsSync, resolveProjectFromIssueSync } = await import('./projects.js');
      const resolved = resolveProjectFromIssueSync(issueId);
      const project = resolved
        ? listProjectsSync().find((entry) => entry.key === resolved.projectKey)?.config
        : undefined;
      if (project) {
        const { enqueueProjectResourceRefresh } = await import(
          '../dashboard/server/services/project-resource-refresh-queue.js'
        );
        enqueueProjectResourceRefresh(project, `pull_request:${payload.action}`);
      }
      // PAN-4605: drop the cached repo PR listing so a just-opened outside PR's
      // derived attention is not hidden by a 5-minute idle cache.
      const { refreshIssuePullRequestStateNow } = await import('../dashboard/server/services/issue-pr-refresh.js');
      refreshIssuePullRequestStateNow(issueId, pr.updated_at ? { repository: repo, number: pr.number, updatedAt: pr.updated_at } : undefined);
    } catch (err: any) {
      console.warn(`[webhook] Failed to enqueue membership refresh for ${issueId}: ${err?.message ?? err}`);
    }
  }

  if (!isIssueOurs(issueId)) return;

  // PAN-3917 (W12): a pull request that is open and not a draft IS the review
  // request. `pan done` asks the dashboard directly, but a PR opened or readied
  // by hand never called it, so the convoy never started. Start the same
  // pipeline here; `requestReviewPipeline.isInFlight` coalesces the two callers
  // and the whole path is best-effort — a webhook must never throw.
  // The pipeline verifies, pushes and reviews `feature/<issue>` — the branch the
  // workspace is on. A strike or bypass PR names the same issue but a different
  // branch, so starting here would review something the PR does not contain.
  if (
    (payload.action === 'opened' || payload.action === 'ready_for_review')
    && pr.draft !== true
    && pr.merged !== true
    && (pr.state ?? 'open') !== 'closed'
    && pr.head.ref.toLowerCase().startsWith('feature/')
  ) {
    try {
      const { getRequestReviewStarter } = await import('./cloister/request-review-pipeline.js');
      const startReview = getRequestReviewStarter();
      // PAN-7222: reviews of the issue read a follow-up's worktree now, so this one waits its turn.
      const waits = startReview && pr.number != null
        && await (await import('./cloister/follow-up-pr.js')).ownPrWaits(outsidePrOf(pr, repo), issueId, { startReview });
      if (!waits) await withGitHubEvent('review', issueId.toUpperCase(), () => startOwnPrReview(issueId, { number: pr.number, headRef: pr.head.ref, headSha: pr.head.sha }, repo, payload.action!));
    } catch (err: any) {
      console.warn(`[webhook] Failed to start the review pipeline for ${issueId}: ${err?.message ?? err}`);
    }
  }

  // PAN-1513: fire postMergeLifecycle when GitHub reports the PR closed+merged.
  // Without this, admin-merges (gh pr merge --admin) and any merge that doesn't
  // route through Overdeck's own merge flow leave work agents, strikes, tmux
  // sessions, and worktrees orphaned. postMergeLifecycle has its own
  // single-flight guard (specialists.ts L116) and _completedPostMerge marker,
  // so duplicate webhook deliveries are idempotent.
  let lifecycle: Promise<unknown> | null = null;
  if (payload.action === 'closed' && pr.merged === true) {
    try {
      const { postMergeLifecycle } = await import('./cloister/merge-agent.js');
      const { resolveProjectFromIssueSync } = await import('./projects.js');
      const project = resolveProjectFromIssueSync(issueId);
      if (project) {
        const branchName = pr.head.ref;
        lifecycle = postMergeLifecycle(issueId, project.projectPath, branchName).catch(err =>
          console.warn(`[webhook] postMergeLifecycle failed for ${issueId} (${branchName}): ${err?.message ?? err}`),
        );
        // PAN-3981: a merged strike cleans up after itself — stop the strike
        // agent through the terminal backend, remove its worktree, and delete
        // `strike/<id>` once its content is on main. The deacon strike reaper
        // is only the fallback for what this misses.
        if (branchName.toLowerCase().startsWith('strike/')) {
          const { finishStrike } = await import('./cloister/strike-completion.js');
          finishStrike(issueId, project.projectPath, {
            source: 'webhook',
            ...(pr.number != null ? { prRef: prUrlFor(repo, pr.number) } : {}),
          }).catch(err =>
            console.warn(`[webhook] finishStrike failed for ${issueId} (${branchName}): ${err?.message ?? err}`),
          );
        }
      } else {
        const { missingHomeForOutside } = await import('./issue-home.js');
        const noHome = missingHomeForOutside(issueId);
        if (noHome) console.warn(`[webhook] Nothing was cleaned up after the merge of ${repo}#${pr.number}: ${noHome.message}`);
      }
    } catch (err: any) {
      console.warn(`[webhook] Failed to dispatch postMergeLifecycle for ${issueId}: ${err?.message ?? err}`);
    }
  }
  if (payload.action === 'closed') void continueWithNextPr(pr, repo, lifecycle);

}

/** Handle a `pull_request_review` GitHub webhook payload. */
export async function handlePullRequestReview(payload: WebhookPayload): Promise<void> {
  const tracked = isTrackedRepository(payload.repository?.full_name);
  if (!tracked && !(await isPolyrepoMemberRepository(payload.repository?.full_name))) return;
  const pr = payload.pull_request;
  const review = payload.review;
  if (!pr || !review) return;
  const repo = payload.repository!.full_name;
  const issueId = issueIdForPayloadPr(payload, pr);
  {
    const { notePullRequestWebhook } = await import('../dashboard/server/services/pr-webhook-freshness.js');
    notePullRequestWebhook(repo, issueId ? [issueId] : [], `pull_request_review:${payload.action ?? 'unknown'}`, 'pr-status');
  }
  if (!tracked || !issueId) return;
  bumpIssuePrTabCacheGeneration(issueId);
  if (!isIssueOurs(issueId)) return;
  // PAN-4773: a CodeRabbit review's inline findings go to the work agent. Never awaited, never gating.
  const { maybeRelayCodeRabbitReview } = await import('./cloister/coderabbit-feedback.js');
  void maybeRelayCodeRabbitReview(payload, issueId)?.catch(() => {});
}

/** Handle a `pull_request_review_comment` GitHub webhook payload. */
export async function handlePullRequestReviewComment(payload: WebhookPayload): Promise<void> {
  if (!isTrackedRepository(payload.repository?.full_name)) return;
  const pr = payload.pull_request;
  if (!pr) return;
  const issueId = issueIdForPayloadPr(payload, pr);
  if (!issueId) return;
  bumpIssuePrTabCacheGeneration(issueId);
}

/** Handle an `issue_comment` GitHub webhook payload for PR tab cache invalidation. */
export async function handleIssueComment(payload: WebhookPayload): Promise<void> {
  if (!isTrackedRepository(payload.repository?.full_name)) return;
  const issue = payload.issue;
  if (!issue?.pull_request || issue.number == null) return;

  // PAN-3917: mapping a PR number back to an issue id used to be a scan of the
  // review_status rows. The branch name is the only issue binding Overdeck
  // keeps, and an issue_comment payload does not carry one, so ask the forge.
  const repo = payload.repository!.full_name;
  const issueId = await issueIdForPrNumber(repo, issue.number);
  if (issueId) bumpIssuePrTabCacheGeneration(issueId);
}

/** Handle a `pull_request_review_thread` GitHub webhook payload. */
export async function handlePullRequestReviewThread(payload: WebhookPayload): Promise<void> {
  if (!isTrackedRepository(payload.repository?.full_name)) return;
  const pr = payload.pull_request;
  if (!pr || !payload.thread) return;
  (await import('./cloister/unresolved-threads.js')).noteReviewThreadEvent(payload.repository!.full_name);
  const issueId = issueIdForPayloadPr(payload, pr);
  if (!issueId) return;
  bumpIssuePrTabCacheGeneration(issueId);
}

/** Handle a `status` GitHub webhook payload. */
export async function handleStatus(payload: WebhookPayload): Promise<void> {
  const tracked = isTrackedRepository(payload.repository?.full_name);
  if (!tracked && !(await isPolyrepoMemberRepository(payload.repository?.full_name))) return;
  const repo = payload.repository!.full_name;
  const branches = payload.branches;
  if (branches && branches.length > 0) {
    const ids = [...new Set(branches.map((branch) => issueIdFromBranch(branch.name)).filter((id): id is string => Boolean(id)))];
    // PAN-5261: a status on no issue branch (e.g. main) can never change a PR row.
    if (ids.length > 0) {
      const { notePullRequestWebhook } = await import('../dashboard/server/services/pr-webhook-freshness.js');
      notePullRequestWebhook(repo, ids, `status:${payload.state ?? 'unknown'}`, 'pr-status');
    }
  }

  if (!tracked) return;

  const state = payload.state;
  if (!state || !branches || branches.length === 0) return;

  const context = payload.context ?? 'default';
  const sourceKey = `status:${context}`;
  if (isAdvisoryCheckName(context)) {
    for (const branch of branches) {
      const issueId = issueIdFromBranch(branch.name);
      if (issueId) bumpIssuePrTabCacheGeneration(issueId);
    }
    return;
  }

  for (const branch of branches) {
    const issueId = issueIdFromBranch(branch.name);
    if (!issueId) continue;
    bumpIssuePrTabCacheGeneration(issueId);
    if (!isIssueOurs(issueId)) continue;
    if (state === 'success') {
      // PAN-4589: a green commit-status test check (Dagger Cloud) is the CI test
      // gate's pass, exactly as a green test check_run is.
      if (payload.sha && isCiTestRollupCheck({ context, targetUrl: payload.target_url ?? undefined })) {
        await recordCiTestGatePass({ issueId, headSha: payload.sha, headRef: branch.name, source: sourceKey });
      }
      continue;
    }
    if (state !== 'failure' && state !== 'error') continue;
    if (!payload.sha) continue;

    // A commit status carries no PR identity. The local state or the forge does.
    const known = knownPullRequestAtHead(repo, branch.name, payload.sha);
    if (known === 'finished') continue;
    if (known) {
      await relayCiFailureFeedback({
        issueId, repo, prNumber: known.key.number, headSha: payload.sha, headRef: branch.name, prUrl: prUrlFor(repo, known.key.number), source: sourceKey,
      });
      continue;
    }
    const facts = await getPrFacts(issueId);
    if (!facts.open || facts.number == null || !facts.url) continue;
    await relayCiFailureFeedback({
      issueId,
      repo,
      prNumber: facts.number,
      headSha: payload.sha,
      headRef: branch.name,
      prUrl: facts.url,
      source: sourceKey,
    });
  }
}
