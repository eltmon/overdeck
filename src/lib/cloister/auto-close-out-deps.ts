/**
 * PAN-4547: the production dependencies of the automatic close-out patrol
 * (`auto-close-out-patrol.ts`). Kept apart so the patrol's tests inject every
 * read and write, and so the lifecycle workflow is imported only when a
 * close-out actually runs.
 *
 * The tracker reads that only decide what to look at (the label listing and
 * the merged-PR read) spend the `close-out` GitHub quota caller, which a quota
 * pause skips. The close-out itself runs with the caller `pan close` uses, so
 * a pause that starts mid-ceremony cannot stop it after teardown.
 */
import { Effect } from 'effect';

import { getIssuePause } from '../agents/agent-state.js';
import { withGitHubCaller } from '../github-quota/caller-context.js';
import { runGh } from '../github-quota/run-gh.js';
import type { LifecycleContext } from '../lifecycle/types.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { fetchIssuePullRequest, fetchPullRequestByNumber, type IssuePullRequestData } from '../overdeck/pull-requests.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { parseGitHubRepos, resolveGitHubIssue } from '../tracker-utils.js';
import type { AutoCloseOutCandidate, AutoCloseOutDeps, AutoCloseOutMerge, AutoCloseOutWait } from './auto-close-out-patrol.js';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';
import { sendCloseOutMembershipRefresh } from './close-out-refresh.js';
import { readCloseOutSettings } from './close-out-settings.js';
import { emitOnceOutcome } from './deferred-verification-patrol.js';
import { verifyEveryMemberPr } from './merge-completeness.js';

const VERIFYING_ON_MAIN_LABEL = 'verifying-on-main';
const AUTO_CLOSE_OUT_ACTOR = 'deacon-lite:auto-close-out';

async function listVerifyingOnMainIssues(): Promise<AutoCloseOutCandidate[]> {
  const seen = new Set<string>();
  const candidates: AutoCloseOutCandidate[] = [];
  for (const { owner, repo, prefix } of parseGitHubRepos()) {
    const slug = `${owner}/${repo}`.toLowerCase();
    if (seen.has(slug)) continue;
    seen.add(slug);
    let issues: Array<{ number: number; labels?: Array<{ name?: string } | string> }>;
    try {
      const { stdout } = await runGh([
        'issue', 'list',
        '--repo', `${owner}/${repo}`,
        '--state', 'open',
        '--label', VERIFYING_ON_MAIN_LABEL,
        '--json', 'number,labels',
        '--limit', '100',
      ], { caller: 'close-out' });
      issues = JSON.parse(stdout);
    } catch (err) {
      // One renamed or unreachable repo must not hide every other project's issues.
      console.warn(`[deacon-lite] auto close-out could not list ${owner}/${repo}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    for (const issue of issues) {
      candidates.push({
        issueId: `${prefix}-${issue.number}`,
        labels: (issue.labels ?? [])
          .map((label) => (typeof label === 'string' ? label : label.name))
          .filter((label): label is string => typeof label === 'string'),
      });
    }
  }
  return candidates;
}

function resolveContext(issueId: string): LifecycleContext | null {
  const project = resolveProjectFromIssueSync(issueId);
  const github = resolveGitHubIssue(issueId);
  if (!project || !github.isGitHub) return null;
  return {
    issueId,
    projectPath: project.projectPath,
    projectName: project.projectName,
    github: { owner: github.owner, repo: github.repo, number: github.number },
  };
}

/**
 * PAN-7259: a pull request from another branch that closes the issue and merged after its own one, or at
 * any time when it has none (null). The delay and the deploy check then count from that merge, because it
 * is the one that finished the issue.
 */
async function laterClosingPullRequest(issueId: string, mergedAt: string | null): Promise<IssuePullRequestData | AutoCloseOutWait | null> {
  const github = resolveGitHubIssue(issueId);
  if (!github.isGitHub) return null;
  const slug = `${github.owner}/${github.repo}`;
  const { listClosingPullRequests } = await import('../lifecycle/dod-closing-pr.js');
  const later = (await listClosingPullRequests(github))
    .filter((ref) => ref.state === 'MERGED' && ref.repository.nameWithOwner.toLowerCase() === slug.toLowerCase())
    .filter((ref) => mergedAt === null || Date.parse(ref.mergedAt ?? '') > Date.parse(mergedAt))
    .sort((a, b) => Date.parse(b.mergedAt!) - Date.parse(a.mergedAt!))[0];
  if (!later) return null;
  const { pr, error } = await fetchPullRequestByNumber(issueId, slug, later.number);
  return pr?.mergedAt ? pr : { waitingOn: `PR #${later.number}, which closes the issue, could not be read${error ? `: ${error}` : ''}` };
}

/**
 * The merge the delay counts from. An issue that spans projects is merged when
 * every member's PR is (PAN-7123): the time is the last member's merge, the
 * commit is the home PR's. A member without a merge time gives no anchor.
 */
async function readMerge(issueId: string): Promise<AutoCloseOutMerge | AutoCloseOutWait> {
  let lastMergedAt: string | undefined;
  if (hasRegisteredMembers(issueId)) {
    const proof = await verifyEveryMemberPr(issueId);
    if (!proof.merged) return { waitingOn: proof.reason };
    const times = proof.repos.map((repo) => Date.parse(repo.mergedAt ?? ''));
    const unknown = proof.repos.filter((_, index) => !Number.isFinite(times[index])).map((repo) => repo.repoKey);
    if (unknown.length > 0) return { waitingOn: `the forge gave no merge time for ${unknown.join(', ')}` };
    lastMergedAt = new Date(Math.max(...times)).toISOString();
  }
  const { pr, error } = await fetchIssuePullRequest(issueId);
  if (error) return { waitingOn: `the pull request could not be read: ${error}` };
  if (pr && !pr.mergedAt) return { waitingOn: `PR #${pr.number} is not merged` };
  const finishing = lastMergedAt ? null : await laterClosingPullRequest(issueId, pr?.mergedAt ?? null);
  if (finishing && 'waitingOn' in finishing) return finishing;
  const last = finishing ?? pr;
  if (!last) return { waitingOn: 'no merged pull request found' };
  const commit = typeof last.mergeCommit === 'string' ? last.mergeCommit : last.mergeCommit?.oid;
  return { mergedAt: lastMergedAt ?? last.mergedAt!, ...(commit ? { mergeCommit: commit } : {}), ...(pr ? {} : { closedBy: last.number }) };
}

export function productionAutoCloseOutDeps(
  opts: { listWorkspaces?: () => ReadonlyArray<{ issueId?: string | null; path?: string | null }> } = {},
): AutoCloseOutDeps {
  return {
    async readSettings() {
      const view = await readCloseOutSettings();
      // The raw value: the patrol rejects anything that is not a number of
      // minutes, so `Number(false)` or `Number("")` cannot become a 0 wait.
      return { auto: view.auto.value === true, delayMinutes: view.auto_delay_minutes.value as unknown };
    },
    listCandidates: () => withGitHubCaller('close-out', async () => {
      const labelled = await listVerifyingOnMainIssues();
      const { listClosedByReferenceIssues } = await import('./closed-by-reference.js');
      return [...labelled, ...await listClosedByReferenceIssues(Date.now())];
    }),
    issuePause: (issueId) => getIssuePause(issueId).status,
    readMerge: (issueId) => withGitHubCaller('close-out', () => readMerge(issueId)),
    resolveContext,
    workspacePath(issueId) {
      const workspace = opts.listWorkspaces?.().find((ws) => ws.issueId?.toUpperCase() === issueId.toUpperCase());
      return workspace?.path ?? getIssueWorkspacePath(issueId);
    },
    async checkDeploy(ctx, merge) {
      const { checkDeployRow } = await import('../lifecycle/dod-gate.js');
      return checkDeployRow(ctx, { ...merge, mergedRowStatus: 'pass' });
    },
    async readHolds(ctx) {
      const { readCloseOutHolds } = await import('../lifecycle/close-out-holds.js');
      return withGitHubCaller('close-out', () => readCloseOutHolds(ctx));
    },
    async writeRefusal(issueId) {
      const { githubIssueWriteRefusal } = await import('../tracker/github-issue-write.js');
      return withGitHubCaller('close-out', () => githubIssueWriteRefusal(issueId));
    },
    async runCloseOut(ctx) {
      const { closeOut } = await import('../lifecycle/index.js');
      return Effect.runPromise(closeOut(ctx, { dodAcceptedBy: AUTO_CLOSE_OUT_ACTOR }));
    },
    async notifyClosed(issueId) {
      await sendCloseOutMembershipRefresh(issueId);
    },
    announce: emitOnceOutcome,
  };
}
