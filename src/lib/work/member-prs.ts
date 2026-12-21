/**
 * PAN-6944: the pull requests `pan done` opens for an issue that spans
 * registered projects (members layout), one per member, home first.
 *
 * Every member is required, so all members are checked before any PR opens: a
 * member with no diff against its target is an unfinished task and refuses, and
 * a git failure is an error, never "no changes". Each member's PR is found by
 * forge, repository, source branch and target before one is created, and its
 * link is recorded on the merge set the moment it exists, so a run that fails
 * on a later member is resumed by the next run, which creates only the PRs
 * still missing. The PR body links the issue by its canonical tracker URL and
 * carries no closing keyword: a member PR merging must never close the issue.
 */

import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { promisify } from 'util';

import { Effect } from 'effect';

import { getForgeAdapter, type CreateReviewArtifactResult, type ForgeAdapter } from '../forge.js';
import type { TrustedWorkspaceRepoRoot } from '../git/trusted-git-env.js';
import { getMergeSet, recordMemberArtifact } from '../merge-set.js';
import type { ResolvedProjectRepo } from '../project-repos.js';
import { resolveGitHubIssue, resolveTrackerType } from '../tracker-utils.js';
import { IncompleteMembershipError } from '../workspace-manager/issue-members.js';

const execFileAsync = promisify(execFile);

export interface MemberPullRequest {
  repoKey: string;
  url?: string;
  id?: string;
  created: boolean;
}

export interface OpenMemberPullRequestsInput {
  title: string;
  body: string;
  /** The issue's resolved repos (`resolveProjectReposForIssue`): each member's forge and recorded repository. */
  repos: readonly ResolvedProjectRepo[] | null;
  /** Runs after each PR is recorded: link it to conversations, mark it ready. */
  announce?: (root: TrustedWorkspaceRepoRoot, adapter: ForgeAdapter, artifact: CreateReviewArtifactResult) => Promise<void>;
}

function messageOf(error: unknown): string {
  const { stderr, message } = (error ?? {}) as { stderr?: unknown; message?: unknown };
  return String(stderr || message || error).trim();
}

/**
 * True when member `root` has a diff against `origin/<target>`. A missing
 * checkout, a failed fetch and a failed diff throw: only exit 1 of
 * `git diff --quiet` means "changed" and only exit 0 means "no diff".
 */
export async function memberHasChanges(root: TrustedWorkspaceRepoRoot): Promise<boolean> {
  if (!existsSync(join(root.dir, '.git'))) {
    throw new Error(`Member ${root.repoKey} has no checkout at ${root.dir}.`);
  }
  const options = { cwd: root.dir, env: root.gitEnv };
  try {
    await execFileAsync('git', ['fetch', 'origin', root.targetBranch], { ...options, timeout: 30_000 });
  } catch (error) {
    throw new Error(`git fetch origin ${root.targetBranch} failed in member ${root.repoKey}: ${messageOf(error)}`);
  }
  try {
    await execFileAsync('git', ['diff', '--quiet', `origin/${root.targetBranch}...HEAD`], { ...options, timeout: 15_000 });
    return false;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return true;
    throw new Error(`git diff origin/${root.targetBranch}...HEAD failed in member ${root.repoKey}: ${messageOf(error)}`);
  }
}

/**
 * The issue's canonical tracker URL: derived for a GitHub-tracked issue, read
 * from the tracker for any other. Null when the tracker cannot answer.
 */
export async function canonicalIssueUrl(issueId: string): Promise<string | null> {
  const trackerType = resolveTrackerType(issueId);
  if (trackerType === 'github') {
    const github = resolveGitHubIssue(issueId);
    return github.isGitHub ? `https://github.com/${github.owner}/${github.repo}/issues/${github.number}` : null;
  }
  try {
    const { createJiraTrackerForIssue, createTracker } = await import('../tracker/factory.js');
    const tracker = trackerType === 'jira' ? createJiraTrackerForIssue(issueId) : createTracker({ type: trackerType });
    const issue = await Effect.runPromise(tracker.getIssue(issueId).pipe(Effect.timeout('10 seconds')));
    return issue.url || null;
  } catch {
    return null;
  }
}

const CLOSING_KEYWORD = /\b(?:close[sd]?|closing|fix(?:e[sd])?|fixing|resolve[sd]?|resolving|implement(?:s|ed|ing)?)\b(?=\s*:?\s*(?:[\w.-]+\/[\w.-]+)?[#!]\d|\s*:?\s*https?:\/\/)/gi;

/** `text` with every forge closing keyword that names an issue replaced by "Refs". */
export function withoutClosingKeywords(text: string): string {
  return text.replace(CLOSING_KEYWORD, 'Refs');
}

/** The `owner/repo` path of a recorded identity such as `github:owner/repo`. */
function repositoryPath(identity: string): string {
  return identity.slice(identity.indexOf(':') + 1);
}

/**
 * Open or reuse one PR per member root, in root order. Refuses before any
 * forge call when a member has no diff; records each PR on the merge set
 * before the next member is touched.
 */
export async function openMemberPullRequests(
  issueId: string,
  roots: readonly TrustedWorkspaceRepoRoot[],
  input: OpenMemberPullRequestsInput,
): Promise<MemberPullRequest[]> {
  const stored = new Map((getMergeSet(issueId)?.repos ?? []).map((repo) => [repo.repoKey, repo]));
  // A member whose PR already merged (a partial merge) has no diff left and needs no new PR.
  const landed = (root: TrustedWorkspaceRepoRoot) => {
    const row = stored.get(root.repoKey);
    return row?.repoMerge === 'merged' && row.artifactUrl ? row : null;
  };
  const unchanged: string[] = [];
  for (const root of roots) {
    if (landed(root)) continue;
    if (!(await memberHasChanges(root))) unchanged.push(`${root.repoKey} (into ${root.targetBranch})`);
  }
  if (unchanged.length > 0) {
    throw new Error(
      `Refused: member project ${unchanged.join(', ')} of ${issueId} has no changes against its target. `
      + 'Every member project is required, so its task is incomplete: commit the work in that member worktree, '
      + 'or have an operator detach the member, then run pan done again.',
    );
  }

  const opened: MemberPullRequest[] = [];
  for (const root of roots) {
    const merged = landed(root);
    if (merged) {
      opened.push({ repoKey: root.repoKey, url: merged.artifactUrl!, id: merged.artifactId, created: false });
      continue;
    }
    const repo = input.repos?.find((candidate) => candidate.repoKey === root.repoKey);
    if (!repo?.repository) throw new IncompleteMembershipError(issueId, `member ${root.repoKey} has no recorded repository`);
    const repository = repositoryPath(repo.repository);
    const adapter = getForgeAdapter(repo.forge);
    const discovered = await adapter.discoverArtifact({ sourceBranch: root.sourceBranch, repository, cwd: root.dir, env: root.gitEnv });
    if (discovered?.baseRefName && discovered.baseRefName !== root.targetBranch) {
      throw new Error(`The open PR ${discovered.url} of member ${root.repoKey} targets ${discovered.baseRefName}, not ${root.targetBranch}. Retarget or close it, then run pan done again.`);
    }
    const linked = stored.get(root.repoKey)?.artifactUrl;
    if (discovered && linked && discovered.url !== linked) {
      throw new Error(`Member ${root.repoKey} links ${linked}, but the open PR for ${root.sourceBranch} in ${repository} is ${discovered.url}. Close the stray PR, then run pan done again.`);
    }
    const artifact = discovered ?? await adapter.createReviewArtifact({
      title: input.title,
      body: input.body,
      sourceBranch: root.sourceBranch,
      targetBranch: root.targetBranch,
      repository,
      cwd: root.dir,
      env: root.gitEnv,
    });
    await recordMemberArtifact(issueId, root, artifact);
    opened.push({ repoKey: root.repoKey, url: artifact.url, id: artifact.id, created: artifact.created });
    await input.announce?.(root, adapter, artifact);
  }
  return opened;
}
