/**
 * `pan done` — the work agent's one submit step (PAN-3917 FR-10).
 *
 * It opens or updates the pull request for the issue's branches, marks it
 * ready for review, moves the tracker to In Review, asks the dashboard to
 * start verification and the review convoy (the same request `pan review
 * request` makes), and writes nothing else. There is no pipeline record and no
 * review-request row: "this issue is in review" is derived from the PR — open,
 * not a draft — and "this item is done" lives in `.pan/continues/`, written by
 * `pan task`. A dashboard that cannot be reached prints a hint and exits 0;
 * the GitHub webhook starts the same pipeline when it sees the PR.
 *
 * The order (PAN-7390): look for a conflict with the target, run the checks git
 * and the plan can answer (a clean working tree, a complete xBRIEF checklist,
 * tests where the issue asks for them), commit the pending plan files, merge the
 * target in, run the contract checks on that tree, and push exactly that commit.
 */

import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { promisify } from 'util';

import chalk from 'chalk';
import { Effect } from 'effect';
import ora from 'ora';

import { exitCli } from '../exit.js';
import { emitActivityEntry, emitActivityTts } from '../../lib/activity-logger.js';
import { cleanupWorkflowLabels } from '../../core/state-mapping.js';
import { getForgeAdapter, type CreateReviewArtifactResult, type ForgeAdapter } from '../../lib/forge.js';
import { runGh } from '../../lib/github-quota/run-gh.js';
import { extractNumber, resolveIssueId } from '../../lib/issue-id.js';
import { issueReferenceLine } from '../../lib/issue-pr-reference.js';
import { findWorkspacePath } from '../../lib/lifecycle/archive-planning.js';
import { buildMergeSetForIssue } from '../../lib/merge-set.js';
import type { RebaseResult, TargetConflict } from '../../lib/rebase-helper.js';
import { resolvePlanHome } from '../../lib/pan-dir/paths.js';
import { gitEnvForWorkspaceDir, resolveTrustedWorkspaceRepoRoots, type TrustedWorkspaceRepoRoot } from '../../lib/git/trusted-git-env.js';
import { resolveProjectReposForIssue } from '../../lib/project-repos.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../lib/projects.js';
import { readOverdeckEnvText } from '../../lib/env-loader.js';
import { getLinearApiKey } from '../../lib/shadow-utils.js';
import { hasRegisteredMembers, requireMemberConfig } from '../../lib/workspace-manager/issue-members.js';
import { CONTRACT_GATES_FILE, runContractGateCheck } from '../../lib/work/contract-gates.js';
import { runPreflightChecks } from '../../lib/work/done-preflight.js';
import { updateContinueState } from '../../lib/xbrief/continue-state.js';
import { commitPendingIssueArtifacts, commitPlanArtifacts, planArtifactCommitMessage } from '../../lib/overdeck/plan-artifact-commit.js';
export { commitPendingIssueArtifacts };
import { linkCreatedPullRequestToIssueConversations } from '../../lib/overdeck/conversation-pull-requests.js';
import { formatReviewArtifactTitle, readPlanIssueTitle } from '../../lib/review-artifact-title.js';
import { refuseIfJiraIssueClosed, updateJiraToInReview } from './done-jira.js';
import { finishForOperatorPush } from './done-operator-push.js';
import { finishForStaysLocal } from './done-stays-local.js';
import { prepareLocalPlan } from '../../lib/overdeck/local-plan-prepare.js';
import { issuePushPolicy } from '../../lib/projects/push-policy.js';
import { separateTicketsHold } from '../../lib/projects/separate-tickets-hold.js';
import { ticketTextRefusal } from '../../lib/work/ticket-text-check.js';
import { isAdoptedMember } from '../../lib/workspace-manager/issue-members.js';
import { issueStaysLocal, staysLocalUnsupported } from '../../lib/projects/stays-local.js';
import { hasLocalPlan } from '../../lib/xbrief/local-plan-store.js';
import { trackerOwnsStatus } from '../../lib/tracker/status-owner.js';
import { RALLY_ID } from '../../lib/issue-id-pattern.js';

const execFileAsync = promisify(execFile);

interface DoneOptions {
  comment?: string;
  force?: boolean;
  testWaived?: string;
  /**
   * Strike shape: the strike already merged to main, so there is no PR to open
   * and no review to request. `pan done --strike` only proves the strike branch
   * is contained in `origin/main`.
   */
  strike?: boolean;
}

// ─── Tracker ─────────────────────────────────────────────────────────────────

/** PAN-7108 (done-gate.ac3): the Step 3 tracker-status line, factored out so it's testable without running doneCommand end to end. */
export function trackerStatusLine(issueId: string, trackerUpdated: boolean, kept: boolean): string {
  return trackerUpdated ? `Updated ${issueId} to In Review` : kept ? 'Ticket status left to the tracker' : 'Tracker not updated';
}

/** PAN-7108 (done-gate.ac3): the Summary "Tracker:" line's text, factored out for the same reason. */
export function trackerSummaryLine(trackerUpdated: boolean, kept: boolean): string {
  return trackerUpdated ? 'In Review' : kept ? 'Left to the tracker' : 'Not updated';
}

export async function updateLinearToInReview(apiKey: string, issueIdentifier: string, comment?: string): Promise<boolean> {
  try {
    const { createLinearClient } = await import('../../lib/tracker/linear-client.js');
    const client = createLinearClient(apiKey);
    const searchResults = await client.searchIssues(issueIdentifier, { first: 1 });
    const searchHit = searchResults.nodes.find(
      (i) => i.identifier.toUpperCase() === issueIdentifier.toUpperCase(),
    );
    if (!searchHit) return false;

    const issue = await client.issue(searchHit.id);

    // PAN-7108: status_owner: tracker — skip the state lookup and the write,
    // but still post the comment the agent asked for.
    if (trackerOwnsStatus(issueIdentifier)) {
      if (comment) await client.createComment({ issueId: issue.id, body: `🤖 **Agent completed work:**\n\n${comment}` });
      return false;
    }

    const { findLinearStateByName, getLinearStateName } = await import('../../core/state-mapping.js');
    const team = await issue.team;
    if (!team) return false;
    const states = await team.states();
    const target = findLinearStateByName(states.nodes, getLinearStateName('in_review'));
    if (!target) return false;

    await issue.update({ stateId: target.id });
    if (comment) await client.createComment({ issueId: issue.id, body: `🤖 **Agent completed work:**\n\n${comment}` });
    return true;
  } catch (error) {
    console.error('Linear API error:', error);
    return false;
  }
}

function gitHubToken(): string | null {
  return readOverdeckEnvText()?.match(/GITHUB_TOKEN=(.+)/)?.[1]?.trim() || null;
}

/**
 * True when Octokit threw because GitHub answered with an error status. A
 * network failure or a timeout carries no `response` (PAN-6698).
 */
function isGitHubErrorStatus(error: unknown): boolean {
  const { status, response } = (error ?? {}) as { status?: unknown; response?: unknown };
  return typeof status === 'number' && response !== undefined;
}

/** Run one Octokit write and ignore an error status, as `fetch` did; a network failure or timeout still throws. */
async function ignoringGitHubErrorStatus(request: () => Promise<unknown>): Promise<void> {
  try {
    await request();
  } catch (error) {
    if (!isGitHubErrorStatus(error)) throw error;
  }
}

/** PAN-8020: the ticket's own repository, for every prefix. False for an issue that is not on GitHub. */
export async function updateGitHubToInReview(issueId: string, comment?: string): Promise<boolean> {
  try {
    const token = gitHubToken();
    if (!token) return false;
    const { resolveGitHubIssue } = await import('../../lib/tracker-utils.js');
    const ticket = resolveGitHubIssue(issueId);
    if (!ticket.isGitHub) return false;
    const { owner, repo, number } = ticket;
    // PAN-6698: the metered Octokit door, loaded on demand so `@octokit/rest` stays out of CLI startup.
    const { createMeteredOctokit } = await import('../../lib/github-quota/octokit-meter.js');
    const octokit = createMeteredOctokit({ auth: token }, 'cli');
    const issue = { owner, repo, issue_number: number };

    // Null when GitHub answers the read with an error status: the write replaces all labels, so without them it would delete some.
    let currentLabels: string[] | null = null;
    try {
      const { data } = await octokit.issues.listLabelsOnIssue({ ...issue, request: { signal: AbortSignal.timeout(15_000) } });
      currentLabels = data.map((l) => l.name);
    } catch (error) {
      if (!isGitHubErrorStatus(error)) throw error;
    }
    if (currentLabels?.some((l) => l.toLowerCase() === 'closed-out')) {
      console.error(chalk.red(`\n✖ ${issueId} has already been closed out. Cannot mark work as done.\n`));
      return false;
    }

    const labels = currentLabels && cleanupWorkflowLabels(currentLabels, 'in_review');
    if (labels) {
      await ignoringGitHubErrorStatus(() => octokit.issues.setLabels({ ...issue, request: { signal: AbortSignal.timeout(15_000) }, labels }));
    }
    if (comment) {
      await ignoringGitHubErrorStatus(() => octokit.issues.createComment({
        ...issue, request: { signal: AbortSignal.timeout(15_000) },
        body: `🤖 **Agent completed work:**\n\n${comment}`,
      }));
    }
    return labels !== null;
  } catch (error) {
    console.error('GitHub API error:', error);
    return false;
  }
}

/** Refuse a done on an issue the tracker already closed. */
async function refuseIfIssueClosed(issueId: string): Promise<string | null> {
  const { resolveGitHubIssue, resolveTrackerType } = await import('../../lib/tracker-utils.js');
  if (resolveTrackerType(issueId) === 'jira') return refuseIfJiraIssueClosed(issueId);
  if (resolveTrackerType(issueId) === 'rally') return null; // PAN-6605: never ask Linear about a Rally ticket.
  const ghInfo = resolveGitHubIssue(issueId);
  if (ghInfo.isGitHub) {
    try {
      const { stdout } = await runGh(
        ['issue', 'view', String(ghInfo.number), '--repo', `${ghInfo.owner}/${ghInfo.repo}`, '--json', 'state,labels', '--jq', '[.state, (.labels | map(.name) | join(","))] | @tsv'],
        { caller: 'cli', timeout: 0 },
      );
      const [state, labelsStr] = stdout.trim().split('\t');
      if ((state || '').toLowerCase() === 'closed') return `${issueId} is already closed.`;
      if ((labelsStr || '').split(',').some((l) => l.toLowerCase() === 'closed-out')) {
        return `${issueId} has already been closed out.`;
      }
      return null;
    } catch (error) {
      return `Could not verify issue state for ${issueId} (${(error as Error).message}). Use --force to override.`;
    }
  }

  const apiKey = await Effect.runPromise(getLinearApiKey());
  if (!apiKey) return null;
  try {
    const { createLinearClient } = await import('../../lib/tracker/linear-client.js');
    const client = createLinearClient(apiKey);
    const { extractPrefix } = await import('../../lib/issue-id.js');
    const issueNum = extractNumber(issueId);
    const teamKey = extractPrefix(issueId);
    if (issueNum === null || teamKey === null) return null;
    const results = await client.issues({ filter: { number: { eq: issueNum }, team: { key: { eq: teamKey } } }, first: 1 });
    const state = results.nodes.length > 0 ? await results.nodes[0].state : null;
    return state?.type === 'completed' || state?.type === 'canceled' ? `${issueId} is already closed.` : null;
  } catch (error) {
    return `Could not verify Linear issue state for ${issueId} (${(error as Error).message}). Use --force to override.`;
  }
}

// ─── The PR ──────────────────────────────────────────────────────────────────

/**
 * Acceptance criteria from the plan, so the PR body carries the checklist.
 * `issueRef` replaces the repo-relative `#<n>` (PAN-6944: a member PR links the canonical tracker URL).
 */
async function buildPrBody(issueId: string, workspacePath: string, issueRef?: string): Promise<string> {
  const lines = [issueRef ? `**Issue:** ${issueRef}` : issueReferenceLine(issueId), ''];
  try {
    const { readWorkspacePlanSync } = await import('../../lib/xbrief/io.js');
    const items = readWorkspacePlanSync(workspacePath)?.plan.items ?? [];
    if (items.length > 0) {
      lines.push('## Acceptance Criteria', '');
      for (const item of items) lines.push(`- [${item.status === 'completed' ? 'x' : ' '}] ${item.title}`);
      lines.push('');
    }
  } catch { /* body enrichment only */ }
  return lines.join('\n').trim() || `Automated review artifact for ${issueId}`;
}

export interface OpenedPr {
  repoKey: string;
  url?: string;
  id?: string;
  created: boolean;
}

/** True when the repo checkout has commits the target branch does not. */
async function repoHasChanges(dir: string, targetBranch: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!existsSync(join(dir, '.git'))) return false;
  await execFileAsync('git', ['fetch', 'origin', targetBranch], { cwd: dir, timeout: 30_000, env }).catch(() => {});
  try {
    await execFileAsync('git', ['diff', '--quiet', `origin/${targetBranch}...HEAD`], { cwd: dir, timeout: 15_000, env });
    return false;
  } catch {
    return true;
  }
}

/**
 * Open the PR for every repo with changes, or return the one already open.
 * The forge adapter is the GitHub (`gh`) and GitLab (`glab`) door; nothing
 * about the result is stored. Git, `gh` and `glab` run with each repository's
 * trusted git environment (PAN-6702), resolved here when the caller has none.
 */
export async function openOrUpdatePullRequests(
  issueId: string,
  workspacePath: string,
  gitRoots?: readonly TrustedWorkspaceRepoRoot[],
): Promise<OpenedPr[]> {
  const repos = resolveProjectReposForIssue(issueId);
  const roots = gitRoots ?? await resolveTrustedWorkspaceRepoRoots(issueId, workspacePath);
  const forgeByKey = new Map((repos ?? []).map((repo) => [repo.repoKey, repo.forge]));
  const title = formatReviewArtifactTitle(issueId, await readPlanIssueTitle(workspacePath));
  const announce = async (root: TrustedWorkspaceRepoRoot, adapter: ForgeAdapter, artifact: CreateReviewArtifactResult) => {
    // PAN-3822/PAN-4457: the issue's agent conversations and operator conversations in its workspace show this PR at once.
    linkCreatedPullRequestToIssueConversations(issueId, artifact.url, workspacePath);
    // "Review requested" is derived from the PR being open and not a draft —
    // there is no reviewer row to write. `gh pr ready` is a no-op on a PR that
    // is already ready.
    if (adapter.forge === 'github' && artifact.url) {
      await runGh(['pr', 'ready', artifact.url], { caller: 'cli', cwd: root.dir, timeout: 0, env: root.gitEnv }).catch(() => {});
    }
  };

  // PAN-6944: a spanning issue opens or reuses one PR per member, all members required.
  if (hasRegisteredMembers(issueId)) {
    const { canonicalIssueUrl, openMemberPullRequests, withoutClosingKeywords } = await import('../../lib/work/member-prs.js');
    const issueRef = (await canonicalIssueUrl(issueId)) ?? issueId;
    const body = withoutClosingKeywords(await buildPrBody(issueId, workspacePath, issueRef));
    return openMemberPullRequests(issueId, roots, { title, body, repos, announce });
  }

  const body = await buildPrBody(issueId, workspacePath);
  const opened: OpenedPr[] = [];
  for (const root of roots) {
    if (!(await repoHasChanges(root.dir, root.targetBranch, root.gitEnv))) continue;
    const adapter = getForgeAdapter(forgeByKey.get(root.repoKey) ?? 'github');
    const artifact = await adapter.createReviewArtifact({
      title,
      body,
      sourceBranch: root.sourceBranch,
      targetBranch: root.targetBranch,
      cwd: root.dir,
      env: root.gitEnv,
    });
    opened.push({ repoKey: root.repoKey, url: artifact.url, id: artifact.id, created: artifact.created });
    await announce(root, adapter, artifact);
  }
  return opened;
}

/** The test-gate waiver is a decision on the issue's continue file, not a record. Repeating the same one changes nothing. */
export async function recordTestWaiver(
  workspacePath: string,
  reason: string,
  gitRoots: readonly TrustedWorkspaceRepoRoot[],
): Promise<void> {
  const issueId = workspacePath.match(new RegExp(`feature-(${RALLY_ID}|[a-z]+-\\d+)$`, 'i'))?.[1]?.toUpperCase();
  if (!issueId) return;
  const planHome = resolvePlanHome(workspacePath);
  const summary = `Test gate waived: ${reason}`;
  updateContinueState(planHome, issueId, (state) => (
    state.decisions.some((decision) => decision.id === 'D-test-waived' && decision.summary === summary)
      ? state
      : { ...state, decisions: [...state.decisions, { id: 'D-test-waived', summary, recordedAt: new Date().toISOString() }] }
  ));
  // PAN-7128: an operator-push issue keeps the decision in its local plan store; nothing is committed.
  if (hasLocalPlan(issueId)) return;
  // PAN-6702: a polyrepo wrapper plan home keeps the decision uncommitted; no git runs there.
  const git = await gitEnvForWorkspaceDir(planHome, workspacePath, gitRoots);
  if (!git.run) return;
  await commitPlanArtifacts({
    cwd: planHome,
    paths: [join('.pan', 'continues')],
    message: planArtifactCommitMessage(issueId),
    ...(git.env ? { env: git.env } : {}),
  });
}

/**
 * Ask the dashboard to start verification → review for the issue (PAN-3917
 * W12). Reuses the `pan review request` door; the result is advisory, so the
 * caller prints the line and carries on.
 */
export async function startReviewPipeline(
  issueId: string,
  message?: string,
): Promise<{ started: boolean; line: string }> {
  const { requestReviewViaDashboard } = await import('./request-review.js');
  const response = await requestReviewViaDashboard(issueId, message, undefined, 'pan-done');

  if (response.kind === 'unreachable') {
    return {
      started: false,
      line: chalk.yellow(`  ⚠ Review not started (dashboard unreachable): run pan review request ${issueId}`),
    };
  }
  if (response.kind === 'rejected') {
    const reason = response.result.error || `HTTP ${response.status}`;
    return {
      started: false,
      line: chalk.yellow(`  ⚠ Review not started (${reason}): run pan review request ${issueId}`),
    };
  }
  if (response.result.success === false) {
    return { started: false, line: chalk.yellow(`  ⚠ Review not started: ${response.result.message ?? response.result.error}`) };
  }
  return {
    started: true,
    line: chalk.green(`  ✓ ${response.result.message ?? `Review pipeline started for ${issueId}`}`),
  };
}

export function augmentCommentWithWaiver(comment: string | undefined, waiverReason: string): string {
  const waiverText = `Test gate waived: ${waiverReason}`;
  return comment ? `${comment}\n\n${waiverText}` : waiverText;
}

/** Name the files that conflict with the target and how to resolve them. `keyed`: the workspace has several repositories. */
function printConflict(issueId: string, { repoKey, dir, targetBranch, files }: TargetConflict, keyed: boolean, note: string): void {
  const target = issueStaysLocal(issueId) ? targetBranch : `origin/${targetBranch}`;
  console.error(chalk.red(`\n✖ ${issueId} conflicts with ${target}. ${note}`));
  for (const file of files) console.error(chalk.red(`  - ${keyed ? `${repoKey}/` : ''}${file}`));
  console.error(`  Run git merge ${target} in ${dir}, resolve the files, commit, then run pan done ${issueId} again.\n`);
}

function printContractFailures(issueId: string, failures: readonly string[], next: string): void {
  console.error(chalk.red(`\n✖ Contract checks failed for ${issueId}:\n`));
  for (const line of failures) console.error(line);
  console.error(`\n  ${next}\n`);
}

/**
 * PAN-7390: a tree with a changed lockfile can need packages the workspace lacks, which would look like red
 * tests. A failed install only warns.
 */
async function installForContractChecks(
  updates: readonly RebaseResult[],
  roots: readonly TrustedWorkspaceRepoRoot[],
  projectKey: string,
): Promise<void> {
  for (const root of roots) {
    const changed = updates.some((update) => update.repoKey === root.repoKey && update.lockfileChanged);
    if (!changed || !existsSync(join(root.dir, CONTRACT_GATES_FILE))) continue;
    const { installWorkspaceDependencies } = await import('../../lib/cloister/verification-member.js');
    const config = root.layout === 'members' ? requireMemberConfig(root.repoKey) : getProjectSync(projectKey);
    await installWorkspaceDependencies(root.dir, config, 'pan done', { keepLockfile: true });
  }
}

/**
 * PAN-8090: why commits of a private ticket may not be published, one text per repository. Asked before the target branch
 * is merged in, because with a merge on top the agent could not write a refused commit again. --force does not skip it.
 */
export async function checkBeforeUpdate(issueId: string, roots: readonly TrustedWorkspaceRepoRoot[]): Promise<string[]> {
  const refusals: string[] = [];
  for (const { repoKey, dir, layout, gitEnv } of roots) {
    if (layout === 'members' && isAdoptedMember(issueId, repoKey)) continue; // Overdeck never pushes it.
    const refusal = await ticketTextRefusal(issueId, dir, gitEnv);
    if (refusal) refusals.push(roots.length > 1 ? `[${repoKey}] ${refusal}` : refusal);
  }
  return refusals;
}

// ─── The verb ────────────────────────────────────────────────────────────────

export async function doneCommand(id: string, options: DoneOptions = {}): Promise<void> {
  const issueId = resolveIssueId(id);

  if (options.strike) {
    const resolved = resolveProjectFromIssueSync(issueId);
    if (!resolved?.projectPath) {
      console.error(chalk.red(`Could not resolve project for ${issueId}.`));
      return exitCli(1);
    }
    const { verifyStrikeBranchMergedIntoMain } = await import('./strike-merge-verification.js');
    try {
      const reason = await verifyStrikeBranchMergedIntoMain(issueId, resolved.projectPath);
      console.log(chalk.green(`✓ Verified strike merge: ${reason}`));
    } catch (error) {
      console.error(chalk.red(`Strike ${issueId} is not contained in origin/main: ${(error as Error).message}`));
      return exitCli(1);
    }
    emitActivityEntry({
      source: 'strike',
      level: 'info',
      audience: 'timeline',
      issueId,
      message: `Strike ${issueId} merged to main${options.comment ? `: ${options.comment}` : ''}`,
    });
    return;
  }

  // PAN-8020: before anything is asked, committed or pushed. --force does not skip this.
  const held = separateTicketsHold(issueId);
  if (held) {
    console.error(chalk.red(`\n✖ ${held}\n`));
    return exitCli(1);
  }

  if (!options.force) {
    const refusal = await refuseIfIssueClosed(issueId);
    if (refusal) {
      console.error(chalk.red(`\n✖ ${refusal}\n`));
      return exitCli(1);
    }
  }

  const resolved = resolveProjectFromIssueSync(issueId);
  const workspacePath = resolved ? findWorkspacePath(resolved.projectPath, issueId.toLowerCase()) : null;
  if (!workspacePath || !existsSync(workspacePath)) {
    console.error(chalk.red(`Workspace not found for ${issueId}; there is nothing to open a pull request from.`));
    return exitCli(1);
  }

  // PAN-6944: no submit while an item waits on a release, directly or through its blockers. --force does not skip this.
  const { doneReleaseRefusal } = await import('../../lib/orders/release-task-evidence.js');
  const releaseRefusal = await doneReleaseRefusal(issueId, workspacePath);
  if (releaseRefusal) {
    console.error(chalk.red(`\n✖ ${releaseRefusal}\n`));
    return exitCli(1);
  }

  // PAN-6702: every git step below runs through the git dir the registered checkout records for
  // each repository, never the workspace's `.git` file. --force does not skip this.
  let gitRoots: TrustedWorkspaceRepoRoot[];
  try {
    gitRoots = await resolveTrustedWorkspaceRepoRoots(issueId, workspacePath);
  } catch (error) {
    console.error(chalk.red(`\n✖ ${(error as Error).message}\n`));
    return exitCli(1);
  }

  // PAN-7128: the preflight reads item status, which an operator-push issue keeps in its local plan store.
  try {
    await prepareLocalPlan({ issueId, workspacePath });
  } catch (error) {
    console.error(chalk.red(`\n✖ ${(error as Error).message}\n`));
    return exitCli(1);
  }

  const operatorPushes = issuePushPolicy(issueId) === 'operator';
  const unsupported = operatorPushes ? staysLocalUnsupported(issueId) : null; // PAN-8021
  if (unsupported) {
    console.error(chalk.red(`\n✖ ${unsupported}\n`));
    return exitCli(1);
  }
  const staysLocal = operatorPushes && issueStaysLocal(issueId);
  if (!options.force) {
    // PAN-7390: a conflict voids every check, so look for one first. Only the operator updates an operator-push branch.
    if (!operatorPushes || staysLocal) {
      const { probeTargetConflicts } = await import('../../lib/rebase-helper.js');
      const conflicts = await probeTargetConflicts(issueId, gitRoots);
      for (const conflict of conflicts) {
        printConflict(issueId, conflict, gitRoots.length > 1, 'No contract check ran, and the workspace is unchanged.');
      }
      if (conflicts.length > 0) return exitCli(1);
    }

    const failures = await runPreflightChecks(workspacePath, issueId, options.testWaived, gitRoots);
    if (failures.length > 0) {
      console.error(chalk.red(`\n✖ Work completion checks failed for ${issueId}:\n`));
      for (const line of failures) console.error(line);
      console.error('');
      console.error(chalk.dim('  Resolve uncommitted changes by picking ONE:'));
      console.error(chalk.dim('    1. Commit:  git add -A && git commit -m "<message>" (in the repo that owns the file)'));
      console.error(chalk.dim('    2. Discard: git restore --staged --worktree . (tracked files only; destructive)'));
      console.error(chalk.dim(`    3. Surface: pan tell ${issueId} "Uncommitted changes need operator decision"`));
      console.error('');
      console.error(chalk.dim(`  After resolving, run 'pan done ${issueId}' again.`));
      console.error(chalk.dim('  Use --force to skip checks (NOT recommended — leaves uncommitted work behind).'));
      console.error('');
      return exitCli(1);
    }

    if (options.testWaived) {
      await recordTestWaiver(workspacePath, options.testWaived, gitRoots);
      options.comment = augmentCommentWithWaiver(options.comment, options.testWaived);
    }
  }

  // PAN-7128: only the operator pushes this branch; record what waits for the push and stop.
  // PAN-8021: nobody pushes the branch of a project that stays on this computer; its review starts here.
  if (operatorPushes) {
    const failures = options.force ? [] : await runContractGateCheck(gitRoots, issueId);
    if (failures.length > 0) {
      printContractFailures(issueId, failures, `Commit the fix, then run pan done ${issueId} again.`);
      return exitCli(1);
    }
    const [root] = gitRoots;
    if (staysLocal && root) return exitCli(await finishForStaysLocal(issueId, workspacePath, root, options.comment, { startReview: startReviewPipeline }));
    return exitCli(await finishForOperatorPush(issueId, workspacePath, gitRoots, options.comment, { startReview: startReviewPipeline }));
  }

  const ticketText = await checkBeforeUpdate(issueId, gitRoots);
  if (ticketText.length > 0) {
    for (const refusal of ticketText) console.error(chalk.red(`\n✖ ${refusal}\n`));
    return exitCli(1);
  }

  const spinner = ora('Marking work as done...').start();

  try {
    await commitPendingIssueArtifacts(workspacePath, issueId, gitRoots);

    // Step 1: merge the target branch into the feature branch, check that tree, and push it.
    // The commit made above is in it: nothing `pan done` commits comes after the checks.
    const mergeSet = buildMergeSetForIssue(issueId);
    const { pushBranches, updateBranches } = await import('../../lib/rebase-helper.js');
    let updates: RebaseResult[] = [];
    if (mergeSet) {
      spinner.text = 'Updating the branch from its target...';
      const update = await updateBranches(workspacePath, mergeSet);
      updates = update.results;
      const failure = update.firstFailure;
      if (failure) {
        spinner.fail(`Updating the branch failed in ${failure.repoKey}`);
        const root = gitRoots.find(({ repoKey }) => repoKey === failure.repoKey);
        // The probe can miss a conflict: the target moved since, or git could not tell.
        if (root && failure.conflictFiles) {
          printConflict(issueId, { ...root, files: failure.conflictFiles }, gitRoots.length > 1, 'No contract check ran.');
        } else console.error(chalk.red(`\n${failure.message ?? 'Unknown update error'}\n`));
        return exitCli(1);
      }
    }

    if (!options.force) {
      // The install and the checks print their own lines.
      spinner.stop();
      await installForContractChecks(updates, gitRoots, resolved!.projectKey);
      const failures = await runContractGateCheck(gitRoots, issueId);
      if (failures.length > 0) {
        printContractFailures(issueId, failures, `The branch was updated in the workspace and nothing was pushed. Commit the fix, then run pan done ${issueId} again.`);
        return exitCli(1);
      }
      spinner.start();
    }

    if (mergeSet) {
      spinner.text = 'Pushing...';
      const { firstFailure } = await pushBranches(workspacePath, mergeSet, updates);
      if (firstFailure) {
        spinner.fail(`Push failed in ${firstFailure.repoKey}`);
        console.error(chalk.red(`\n${firstFailure.message}\n`));
        return exitCli(1);
      }
      const updated = updates.filter(({ outcome }) => outcome === 'updated').length;
      console.log(updated > 0
        ? chalk.green(`  ✓ Updated ${updated} repo(s) with the target branch and pushed`)
        : chalk.dim('  Branch already current with target, pushed any local commits'));
    }

    // Step 2: open or update the PR, and mark it ready for review.
    spinner.text = 'Opening the pull request...';
    const opened = await openOrUpdatePullRequests(issueId, workspacePath, gitRoots);
    if (opened.length === 0) {
      spinner.fail(`No repo under ${issueId}'s workspace has commits the target branch does not.`);
      console.error(chalk.dim(`  Commit the work, push it with pan task push ${issueId}, then run pan done again.`));
      return exitCli(1);
    }
    for (const pr of opened) {
      console.log(chalk.green(`  ✓ ${pr.created ? 'Opened' : 'Updated'} ${pr.repoKey}: ${pr.url ?? '(no url)'}`));
    }

    // Step 3: move the tracker to In Review.
    // PAN-6979: a ticket gathered from existing PRs keeps its tracker's own workflow —
    // Overdeck writes nothing for it at all, not even a PR link or comment. A project's
    // own status_owner: tracker setting (PAN-7108) is milder: updateJiraToInReview and
    // updateLinearToInReview still run and still link the PR / post the comment, because
    // their own trackerOwnsStatus check (the same one, see status-owner.ts) only skips
    // the state write itself (done-gate.ac3).
    spinner.text = 'Updating the tracker...';
    const { resolveTrackerType } = await import('../../lib/tracker-utils.js');
    const { prefixFactsForIssue, trackerConflict } = await import('../../lib/project-tracker-type.js');
    const { trackerOwnsTicketStatus, trackerOwnsStatusMessage } = await import('../../lib/tracker/ticket-status-owner.js');
    const gathered = trackerOwnsTicketStatus(issueId);
    const trackerUpdated = gathered || resolveTrackerType(issueId) === 'rally'
      ? false
      : resolveTrackerType(issueId) === 'jira'
      ? await updateJiraToInReview(issueId, opened.flatMap((pr) => (pr.url ? [pr.url] : [])), options.comment)
      // A project that names Linear or Rally but is read from GitHub keeps asking Linear, as before.
      : resolveTrackerType(issueId) === 'github' && !trackerConflict(prefixFactsForIssue(issueId)?.project ?? { name: '', path: '' })
      ? await updateGitHubToInReview(issueId, options.comment)
      : await (async () => {
        const apiKey = await Effect.runPromise(getLinearApiKey());
        return apiKey ? updateLinearToInReview(apiKey, issueId, options.comment) : false;
      })();
    const kept = trackerOwnsStatus(issueId);
    console.log(gathered
      ? chalk.dim(`  ${trackerOwnsStatusMessage(issueId)}`)
      : (trackerUpdated || kept ? chalk.green : chalk.yellow)(
          `  ${trackerUpdated || kept ? '✓' : '⚠'} ${trackerStatusLine(issueId, trackerUpdated, kept)}`,
        ));

    // Step 4: ask the dashboard to start verification and the review convoy —
    // the same request `pan review request` makes. Without it `pan done` left
    // an open PR that nothing was watching. The PR and the tracker are already
    // updated, so a dashboard that cannot be reached is a hint, never a
    // failure: the agent must not re-run `pan done` over it.
    spinner.text = 'Starting the review pipeline...';
    const reviewStarted = await startReviewPipeline(issueId, options.comment).catch((error) => ({
      started: false,
      line: chalk.yellow(
        `  ⚠ Review not started (${(error as Error).message}): run pan review request ${issueId}`,
      ),
    }));
    console.log(reviewStarted.line);

    spinner.succeed(`Work complete: ${issueId}`);
    emitActivityEntry({
      source: 'work-agent',
      level: 'info',
      audience: 'timeline',
      message: `${issueId} work complete — pull request open for review`,
      issueId,
    });
    emitActivityTts({
      utterance: `Work agent finished ${issueId}, entering review`,
      priority: 2,
      issueId,
      source: 'work-agent',
      eventType: 'workAgent.finished',
    });

    console.log('');
    console.log(chalk.bold('Summary:'));
    console.log(`  Issue:   ${chalk.cyan(issueId)}`);
    console.log(`  PR:      ${chalk.cyan(opened.map((pr) => pr.url).filter(Boolean).join(', ') || 'unknown')}`);
    console.log(`  Tracker: ${trackerUpdated ? chalk.green(trackerSummaryLine(trackerUpdated, kept)) : chalk.dim(trackerSummaryLine(trackerUpdated, kept))}`);
    console.log(`  Review:  ${reviewStarted.started
      ? chalk.green('verification started')
      : chalk.yellow(`not started — run pan review request ${issueId}`)}`);
    if (options.comment) {
      console.log(`  Comment: ${chalk.dim(options.comment.slice(0, 50))}${options.comment.length > 50 ? '...' : ''}`);
    }
    console.log('');
    console.log(chalk.dim('Ready for review. Review state is read from the PR.'));
    if (!reviewStarted.started) {
      console.log(chalk.dim(`Start the review convoy with: pan review request ${issueId}`));
    }
    console.log('');
  } catch (error) {
    spinner.fail((error as Error).message);
    return exitCli(1);
  }
}
