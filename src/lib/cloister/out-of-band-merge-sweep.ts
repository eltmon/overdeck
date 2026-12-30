/**
 * PAN-5967: the out-of-band merge sweep's tick.
 *
 * A merge that does not go through Overdeck's own merge door reaches the
 * post-merge lifecycle only through the GitHub `pull_request` webhook
 * (`webhook-handlers.ts`). An issue tracked outside GitHub (a Linear `MIN-`
 * issue, say) whose member repos are merged by hand gets no webhook for its
 * GitLab merges, and boot recovery (`merged-agent-recovery.ts`) finds no PR to
 * read, so the issue stayed In Review with its agent running and no
 * `merge.completed` in the journal (MIN-1142, 2026-12-03).
 *
 * Each tick asks the merge oracle (`verifyMergedBeforeLifecycle`) about every
 * issue that could be in that state, and runs `postMergeLifecycle` for each
 * issue the oracle confirms merged. The lifecycle checks the merge again,
 * journals `merge.completed`, frees the agents and moves the tracker issue.
 *
 * An issue is a candidate only when all of these hold, cheapest first:
 * - it has an issue workspace, and its project does not rest (PAN-7684);
 * - its tracker is not GitHub (GitHub issues have the webhook), unless it
 *   spans registered projects (PAN-6944): a member merged last on GitLab, or
 *   in another repository, sends the issue no webhook, so the sweep asks the
 *   member proof for it too; a failed membership read is reported, never closed;
 * - it resolves to a registered project;
 * - its journal shows the work reached review in this workspace
 *   (`review.requested`), or (PAN-6983) that existing PRs were adopted as its
 *   members here (`members.adopted`), so a freshly recreated workspace of a
 *   reopened issue is never mistaken for the old merge;
 * - its journal has no `merge.completed`;
 * - this process has not already handed it to the lifecycle;
 * - no writable GitLab member repo lists an open MR on its branch (PAN-6908).
 *   The oracle says merged only when every one of them is, so asking costs a
 *   lookup per member for nothing. The shared MR listing answers this. The
 *   local GitHub state answers it for a GitHub member (PAN-7396); while that
 *   does not know a member's PRs, the issue waits.
 *
 * Nothing is stored. An unmerged issue is asked again when one of its members'
 * PRs changed, and otherwise after half an hour (PAN-7396). The host (`out-of-band-merge-patrol.ts`) runs in the
 * dashboard process, because `postMergeLifecycle`'s single-flight guards are
 * process-local and the merge door and the webhook run it there too.
 */
import { existsSync } from 'node:fs';

import { isNoAnswer } from '../github-quota/no-answer.js';
import { decisionRead } from '../github-state/decision-read.js';
import { gitHubLocalState, type LocalPullRequest } from '../github-state/local-state.js';
import { knowsBranch, openOrOwn } from '../github-state/own-part.js';
import { createLookAgain } from '../github-state/look-again.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { gitLabReposInOrder, resolveProjectReposForIssue } from '../project-repos.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { isIssueOurs } from '../projects/responsible.js';
import { isIssueResting } from '../projects/resting-issue.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { listWorkspaces } from '../workspaces/resolver.js';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';
import type { WorkspaceRow } from '../workspaces/types.js';
import type { MergeVerdict } from './merge-verification.js';
import { readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';
import { issueStaysLocal } from '../projects/stays-local.js';

export const OUT_OF_BAND_MERGE_INTERVAL_MS = 5 * 60_000;

export interface OutOfBandMergeDeps {
  listWorkspaces?: () => Pick<WorkspaceRow, 'issueId' | 'kind'>[];
  isGitHubTracked?: (issueId: string) => boolean;
  /** PAN-6944: true when the issue spans registered projects; throws when membership cannot be read. */
  spansProjects?: (issueId: string) => boolean;
  resolveProjectPath?: (issueId: string) => string | null;
  workspacePath?: (issueId: string) => string | null;
  readJournal?: (workspacePath: string) => PipelineJournalEntry[];
  /** True when a writable member repo still has an open PR for the issue, or may have one. */
  hasOpenMember?: (issueId: string) => Promise<boolean>;
  /** What is known of the members' PRs; the oracle is asked again when it changed. */
  memberPrs?: (issueId: string) => Promise<string>;
  verifyMerged?: (issueId: string, projectPath: string) => Promise<MergeVerdict>;
  runLifecycle?: (issueId: string, projectPath: string) => Promise<void>;
  log?: (message: string) => void;
}

/** Issues this process already handed to the lifecycle. The lifecycle owns them from then on. */
const handedToLifecycle = new Set<string>();

export function __resetOutOfBandMergeStateForTests(): void {
  handedToLifecycle.clear();
  unmerged.clear();
}

const unmerged = createLookAgain(30 * 60_000);

/** An issue's GitHub PRs as the local state holds them, one list per member. Null for a member it does not know, or whose branch nobody asked for in a repository with more than 1000 open ones (PAN-7902). */
async function localMemberPrs(issueId: string): Promise<Array<LocalPullRequest[] | null>> {
  const local = gitHubLocalState();
  if (!local) return [];
  const gitlab = new Set(gitLabReposInOrder(resolveProjectReposForIssue(issueId) ?? []).map((repo) => repo.repoPath));
  const lists: Array<LocalPullRequest[] | null> = [];
  for (const repo of resolveProjectReposForIssue(issueId) ?? []) {
    if (!repo.required || gitlab.has(repo.repoPath)) continue;
    const repository = await gitHubRepoForListing(repo.repoPath).catch(() => null);
    if (!repository) continue;
    const open = openOrOwn(local, repository);
    const finished = local.finishedPullRequests(repository);
    if (!open || !finished) void local.refresh({ repository });
    lists.push(open && finished && knowsBranch(local, repository, repo.sourceBranch) ? [...open.value, ...finished.value].filter((pr) => !pr.fromFork && pr.headBranch === repo.sourceBranch) : null);
  }
  return lists;
}

async function defaultMemberPrs(issueId: string): Promise<string> {
  const { readRepoMergeRequests } = await import('../overdeck/gitlab-mr-listing.js');
  const known: unknown[] = (await localMemberPrs(issueId)).map((prs) => prs?.map((pr) => [pr.key.number, pr.state, pr.headSha]) ?? null);
  for (const repo of gitLabReposInOrder(resolveProjectReposForIssue(issueId) ?? [])) {
    const rows = await readRepoMergeRequests(repo.repoPath);
    known.push(rows?.filter((row) => row.source_branch === repo.sourceBranch).map((row) => [row.iid, row.state, row.sha]) ?? null);
  }
  return JSON.stringify(known);
}

/** A GitLab listing that cannot be read is no proof of an open MR: the oracle then decides. */
async function defaultHasOpenMember(issueId: string): Promise<boolean> {
  const { readRepoMergeRequests } = await import('../overdeck/gitlab-mr-listing.js');
  for (const repo of gitLabReposInOrder(resolveProjectReposForIssue(issueId) ?? [])) {
    if (!repo.required) continue;
    const rows = await readRepoMergeRequests(repo.repoPath);
    if (rows?.some((row) => row.state === 'opened' && row.source_branch === repo.sourceBranch)) return true;
  }
  return (await localMemberPrs(issueId)).some((prs) => prs === null || prs.some((pr) => pr.state === 'open'));
}

async function defaultVerifyMerged(issueId: string, projectPath: string): Promise<MergeVerdict> {
  const { verifyMergedBeforeLifecycle } = await import('./merge-verification.js');
  return decisionRead({ kind: 'after-merge', subject: issueId.toUpperCase() }, () => verifyMergedBeforeLifecycle(issueId, projectPath));
}

async function defaultRunLifecycle(issueId: string, projectPath: string): Promise<void> {
  const { postMergeLifecycle } = await import('./merge-agent.js');
  await postMergeLifecycle(issueId, projectPath);
}

/** One tick. Never throws. Returns one line per issue it handed to the lifecycle or could not check. */
export async function tickOutOfBandMerges(deps: OutOfBandMergeDeps = {}): Promise<string[]> {
  const log = deps.log ?? ((message: string) => console.log(message));
  const isGitHubTracked = deps.isGitHubTracked ?? ((issueId: string) => resolveGitHubIssue(issueId).isGitHub);
  const spansProjects = deps.spansProjects ?? ((issueId: string) => hasRegisteredMembers(issueId));
  const resolveProjectPath = deps.resolveProjectPath
    ?? ((issueId: string) => resolveProjectFromIssueSync(issueId)?.projectPath ?? null);
  const workspacePath = deps.workspacePath ?? getIssueWorkspacePath;
  const readJournal = deps.readJournal ?? readPipelineJournal;
  const hasOpenMember = deps.hasOpenMember ?? defaultHasOpenMember;
  const memberPrs = deps.memberPrs ?? defaultMemberPrs;
  const verifyMerged = deps.verifyMerged ?? defaultVerifyMerged;
  const runLifecycle = deps.runLifecycle ?? defaultRunLifecycle;
  const actions: string[] = [];

  let rows: Pick<WorkspaceRow, 'issueId' | 'kind'>[];
  try {
    rows = (deps.listWorkspaces ?? listWorkspaces)();
  } catch (err) {
    log(`[out-of-band-merge] could not list workspaces: ${err instanceof Error ? err.message : String(err)}`);
    return actions;
  }

  const issueIds = new Set<string>();
  for (const row of rows) {
    if (row.kind === 'issue' && row.issueId) issueIds.add(row.issueId.toUpperCase());
  }

  for (const issueId of issueIds) {
    if (handedToLifecycle.has(issueId) || isIssueResting(issueId) || !isIssueOurs(issueId)) continue;
    try {
      if (isGitHubTracked(issueId) && !spansProjects(issueId)) continue;
      if (issueStaysLocal(issueId)) continue; // PAN-8021: Overdeck itself merges it, and nobody else can.
      const projectPath = resolveProjectPath(issueId);
      if (!projectPath) continue;
      const journalPath = workspacePath(issueId);
      if (!journalPath || !existsSync(journalPath)) continue;
      const entries = readJournal(journalPath);
      if (!entries.some((entry) => entry.type === 'review.requested' || entry.type === 'members.adopted')) continue;
      if (entries.some((entry) => entry.type === 'merge.completed')) continue;
      if (await hasOpenMember(issueId)) continue;
      const known = gitHubLocalState() ? await memberPrs(issueId) : '';
      if (!unmerged.due(issueId, known)) continue;

      // Sequential on purpose: each check fetches every member repo.
      const verdict = await verifyMerged(issueId, projectPath);
      if (!verdict.merged) {
        // An answer nobody could give is no answer: the next tick asks again.
        if (!verdict.unreadable) unmerged.looked(issueId, known);
        continue;
      }

      handedToLifecycle.add(issueId);
      actions.push(`${issueId}: merged outside Overdeck (${verdict.reason}) — running the post-merge lifecycle`);
      await runLifecycle(issueId, projectPath);
    } catch (err) {
      if (isNoAnswer(err)) continue; // GitHub is out of reach; nothing is known, and nothing is done.
      actions.push(`${issueId}: out-of-band merge check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return actions;
}
