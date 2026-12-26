/**
 * PAN-6944: how the merge schedulers see an issue that spans registered
 * projects. A member project lists the issue's PR in its own repo, on the
 * member's source branch (`feature/<id>`, or PAN-6983 an adopted PR's own
 * branch), but it never owns the merge: the home project emits one candidate for
 * the issue, judged over every member's outstanding PR.
 *
 * Reads only the host membership record (`issue-members.ts`) and the resolved
 * member repos (`project-repos.ts`). An ordinary issue costs one stat. A
 * record that cannot be read throws, so the caller fails closed for that issue.
 */
import { readdir } from 'node:fs/promises';
import { resolveProjectReposForIssue } from '../project-repos.js';
import type { ForgeType } from '../forge.js';
import {
  hasRegisteredMembers,
  issueMembersDir,
  normalizeRepoPath,
  readIssueMembersSync,
  resolveIssueMembers,
} from '../workspace-manager/issue-members.js';

/** One member repo of a spanning issue, shaped as the ready set and the scheduler list it. */
export interface SpanningMemberRepo {
  readonly repoKey: string;
  readonly repoPath: string;
  readonly forge: ForgeType;
  readonly branchPrefix: string;
  /** PAN-6983: the member's exact source branch for this issue; the listings match it instead of the prefix. */
  readonly issueBranch: { readonly branch: string; readonly issueId: string };
  readonly ciNone?: boolean;
}

/** The home project key of a spanning issue, or null for an ordinary issue. Throws on a bad record. */
export function spanningHomeOf(issueId: string): string | null {
  if (!hasRegisteredMembers(issueId)) return null;
  return readIssueMembersSync(issueId)!.home;
}

/**
 * Every readable membership record that spans projects: the issue (upper case)
 * and its home key. A record that cannot be read is skipped here; the caller
 * meets its error when it evaluates an issue it lists.
 */
export async function spanningIssueHomes(): Promise<Array<{ issueId: string; home: string }>> {
  let names: string[];
  try {
    names = await readdir(issueMembersDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const homes: Array<{ issueId: string; home: string }> = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const issueId = name.slice(0, -'.json'.length).toUpperCase();
    try {
      const record = readIssueMembersSync(issueId);
      if (record && record.members.length > 1) homes.push({ issueId, home: record.home });
    } catch {
      // Unreadable: never scheduled from the record list; its own reads report the error.
    }
  }
  return homes;
}

/** Every member repo of a spanning issue, home first, with each member's forge, branch prefix and exact source branch. */
export function spanningMemberRepos(issueId: string): SpanningMemberRepo[] {
  const branch = issueId.toLowerCase();
  return (resolveProjectReposForIssue(issueId) ?? []).map((repo) => ({
    repoKey: repo.repoKey,
    repoPath: repo.repoPath,
    forge: repo.forge,
    branchPrefix: repo.sourceBranch.toLowerCase().endsWith(branch)
      ? repo.sourceBranch.slice(0, -branch.length)
      : 'feature/',
    issueBranch: { branch: repo.sourceBranch, issueId: issueId.toUpperCase() },
    ...(repo.ciNone ? { ciNone: true } : {}),
  }));
}

/** The registered checkouts of the spanning issue's members whose recorded repository is `repoFullName`. */
export function memberCheckoutsForRepo(issueId: string, repoFullName: string): string[] {
  const wanted = normalizeRepoPath(repoFullName);
  return (resolveIssueMembers(issueId) ?? [])
    .filter((member) => member.entry.repository.slice(member.entry.repository.indexOf(':') + 1) === wanted)
    .map((member) => member.checkout);
}
