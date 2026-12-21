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
 * - it has an issue workspace;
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
 *   lookup per member for nothing. The shared MR listing answers this.
 *
 * Nothing is stored and negatives are not cached: an unmerged issue is asked
 * again next tick. The host (`out-of-band-merge-patrol.ts`) runs in the
 * dashboard process, because `postMergeLifecycle`'s single-flight guards are
 * process-local and the merge door and the webhook run it there too.
 */
import { existsSync } from 'node:fs';

import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { gitLabReposInOrder, resolveProjectReposForIssue } from '../project-repos.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { listWorkspaces } from '../workspaces/resolver.js';
import { hasRegisteredMembers } from '../workspace-manager/issue-members.js';
import type { WorkspaceRow } from '../workspaces/types.js';
import type { MergeVerdict } from './merge-verification.js';
import { readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';

export const OUT_OF_BAND_MERGE_INTERVAL_MS = 5 * 60_000;

export interface OutOfBandMergeDeps {
  listWorkspaces?: () => Pick<WorkspaceRow, 'issueId' | 'kind'>[];
  isGitHubTracked?: (issueId: string) => boolean;
  /** PAN-6944: true when the issue spans registered projects; throws when membership cannot be read. */
  spansProjects?: (issueId: string) => boolean;
  resolveProjectPath?: (issueId: string) => string | null;
  workspacePath?: (issueId: string) => string | null;
  readJournal?: (workspacePath: string) => PipelineJournalEntry[];
  /** True when a writable GitLab member repo still has an open MR for the issue. */
  hasOpenMember?: (issueId: string) => Promise<boolean>;
  verifyMerged?: (issueId: string, projectPath: string) => Promise<MergeVerdict>;
  runLifecycle?: (issueId: string, projectPath: string) => Promise<void>;
  log?: (message: string) => void;
}

/** Issues this process already handed to the lifecycle. The lifecycle owns them from then on. */
const handedToLifecycle = new Set<string>();

export function __resetOutOfBandMergeStateForTests(): void {
  handedToLifecycle.clear();
}

/** A listing that cannot be read is no proof of an open MR: the oracle then decides. */
async function defaultHasOpenMember(issueId: string): Promise<boolean> {
  const { readRepoMergeRequests } = await import('../overdeck/gitlab-mr-listing.js');
  for (const repo of gitLabReposInOrder(resolveProjectReposForIssue(issueId) ?? [])) {
    if (!repo.required) continue;
    const rows = await readRepoMergeRequests(repo.repoPath);
    if (rows?.some((row) => row.state === 'opened' && row.source_branch === repo.sourceBranch)) return true;
  }
  return false;
}

async function defaultVerifyMerged(issueId: string, projectPath: string): Promise<MergeVerdict> {
  const { verifyMergedBeforeLifecycle } = await import('./merge-verification.js');
  return verifyMergedBeforeLifecycle(issueId, projectPath);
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
    if (handedToLifecycle.has(issueId)) continue;
    try {
      if (isGitHubTracked(issueId) && !spansProjects(issueId)) continue;
      const projectPath = resolveProjectPath(issueId);
      if (!projectPath) continue;
      const journalPath = workspacePath(issueId);
      if (!journalPath || !existsSync(journalPath)) continue;
      const entries = readJournal(journalPath);
      if (!entries.some((entry) => entry.type === 'review.requested' || entry.type === 'members.adopted')) continue;
      if (entries.some((entry) => entry.type === 'merge.completed')) continue;
      if (await hasOpenMember(issueId)) continue;

      // Sequential on purpose: each check fetches every member repo.
      const verdict = await verifyMerged(issueId, projectPath);
      if (!verdict.merged) continue;

      handedToLifecycle.add(issueId);
      actions.push(`${issueId}: merged outside Overdeck (${verdict.reason}) — running the post-merge lifecycle`);
      await runLifecycle(issueId, projectPath);
    } catch (err) {
      actions.push(`${issueId}: out-of-band merge check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return actions;
}
