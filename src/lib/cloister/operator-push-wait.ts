/**
 * PAN-7128: the operator-push wait.
 *
 * In an issue whose project sets `push_policy: operator`, `pan done` does not
 * push or open a pull request. It appends `operator.push-requested` to the
 * issue's pipeline journal, naming each repository whose branch has work the
 * target branch lacks, and the operator pushes. When Overdeck sees a pushed
 * repository it appends `operator.push-observed`. Everything that shows "ready,
 * waiting for your push" derives the open wait from the journal on read;
 * nothing stores "open".
 *
 * Rules: `push-requested` opens a wait (`nothing-to-push` when it names no
 * repository) and replaces an older one. `push-observed` removes the
 * repositories it names; when none is left the status is `pull-request`. A
 * later `review.requested` closes a `pull-request` wait but never a `push`
 * wait. A `merge.completed` closes any wait.
 *
 * Like `operator-decision.ts`, a failed read returns null and never throws.
 */
import { readPipelineJournal, type PipelineJournalEntry } from './pipeline-journal.js';

export interface OperatorPushRepo {
  repoKey: string;
  dir: string;
  branch: string;
  targetBranch: string;
  /** Local HEAD when `pan done` opened the wait (the recorded head). */
  head: string;
  /** The commit origin had for the branch then, or null when it had none. */
  remoteTip: string | null;
  commitCount: number;
  /** The newest commits, newest first. */
  commits: { sha: string; subject: string }[];
  /** Tracked `.pan/` or `.overdeck/` files the operator's commit must leave out. */
  planFiles: string[];
}

export interface OperatorPushWait {
  status: 'push' | 'pull-request' | 'nothing-to-push';
  /** When `pan done` opened the wait. */
  at: string;
  /** The repositories still to push; empty for `pull-request` and `nothing-to-push`. */
  repos: OperatorPushRepo[];
}

const isString = (value: unknown): value is string => typeof value === 'string';

function repoFrom(value: unknown): OperatorPushRepo | null {
  if (!value || typeof value !== 'object') return null;
  const repo = value as Record<string, unknown>;
  if (!isString(repo.repoKey) || !isString(repo.dir) || !isString(repo.branch) || !isString(repo.head)) return null;
  const commits = Array.isArray(repo.commits)
    ? repo.commits.flatMap((commit) => {
      const c = commit as Record<string, unknown> | null;
      return c && isString(c.sha) && isString(c.subject) ? [{ sha: c.sha, subject: c.subject }] : [];
    })
    : [];
  return {
    repoKey: repo.repoKey,
    dir: repo.dir,
    branch: repo.branch,
    targetBranch: isString(repo.targetBranch) ? repo.targetBranch : 'main',
    head: repo.head,
    remoteTip: isString(repo.remoteTip) ? repo.remoteTip : null,
    commitCount: typeof repo.commitCount === 'number' ? repo.commitCount : commits.length,
    commits,
    planFiles: Array.isArray(repo.planFiles) ? repo.planFiles.filter(isString) : [],
  };
}

function reposOf(entry: PipelineJournalEntry): unknown[] {
  const repos = entry.data?.repos;
  return Array.isArray(repos) ? repos : [];
}

/** The open push wait in `entries` (oldest first), or null. Pure. */
export function deriveOperatorPushWait(entries: readonly PipelineJournalEntry[]): OperatorPushWait | null {
  let wait: OperatorPushWait | null = null;
  for (const entry of entries) {
    switch (entry.type) {
      case 'operator.push-requested': {
        const repos = reposOf(entry).flatMap((repo) => repoFrom(repo) ?? []);
        wait = { status: repos.length > 0 ? 'push' : 'nothing-to-push', at: entry.at, repos };
        break;
      }
      case 'operator.push-observed': {
        if (wait?.status !== 'push') break;
        const observed = new Set(reposOf(entry).flatMap((repo) => {
          const key = (repo as Record<string, unknown> | null)?.repoKey;
          return isString(key) ? [key] : [];
        }));
        const current: OperatorPushWait = wait;
        const left: OperatorPushRepo[] = current.repos.filter((repo) => !observed.has(repo.repoKey));
        wait = left.length > 0 ? { ...current, repos: left } : { status: 'pull-request', at: current.at, repos: [] };
        break;
      }
      case 'review.requested':
        if (wait?.status === 'pull-request') wait = null;
        break;
      case 'merge.completed':
        wait = null;
        break;
      default:
        break;
    }
  }
  return wait;
}

/** The open push wait for the workspace, or null. Never throws. */
export function readOperatorPushWait(workspacePath: string): OperatorPushWait | null {
  try {
    return deriveOperatorPushWait(readPipelineJournal(workspacePath));
  } catch (error) {
    console.warn(`[operator-push-wait] could not read the push wait in ${workspacePath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** The operator-facing paragraph for an open wait. */
export function operatorPushFix(issueId: string, wait: OperatorPushWait): string {
  const branch = `feature/${issueId.toLowerCase()}`;
  if (wait.status === 'pull-request') {
    return `Your push of ${branch} arrived. Open the pull request; Overdeck links it and starts the review.`;
  }
  if (wait.status === 'nothing-to-push') {
    return 'Every item is closed with evidence and there is nothing to push. Read the results in pan task show, then close the issue.';
  }
  const lines = wait.repos.map((repo) => `Ready, waiting for your push: ${repo.commitCount} commit(s) on ${repo.branch} in ${repo.dir}. `
    + `Squash them if you want, then run git -C ${repo.dir} push --force origin HEAD:${repo.branch} and open the pull request. Overdeck links it and starts the review.`);
  const planFiles = [...new Set(wait.repos.flatMap((repo) => repo.planFiles))];
  if (planFiles.length > 0) lines.push(`Leave these Overdeck files out of your commit: ${planFiles.join(', ')}.`);
  return lines.join('\n');
}
