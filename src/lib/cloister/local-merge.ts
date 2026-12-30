/**
 * PAN-8021: the merge of an issue whose project stays on this computer
 * (`push_policy: never`). The Merge button, `pan merge` and the automatic merge
 * all come here through `runMerge`.
 *
 * - What is merged is the commit R that the server has on record as reviewed
 *   and verified, never "the branch". The branch must still be at R.
 * - The merge commit M is made in a private tree (`private-worktree.ts`) on the
 *   local target's commit T, with the parents T and R, so ancestry proves the
 *   landing. No git runs with a workspace's own settings.
 * - Then the target moves from T to M: its ref alone, or, when a folder has it
 *   checked out, that folder with its files. A person may work in that folder,
 *   so changed or staged tracked files, or an unfinished operation, refuse.
 * - A refusal changes no ref and no file.
 *
 * One merge per repository at a time in this process, the dashboard server.
 */
import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { mergeInPrivateWorktree, moveWorkspace, withPrivateWorktree } from '../git/private-worktree.js';
import { commitIsIn, localRepositoryOf, readLocalHeads, type LocalRepository } from '../overdeck/derived-local-review.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { formatReviewArtifactTitle, readPlanIssueTitle } from '../review-artifact-title.js';
import { unfinishedOperation } from '../workspaces/unheld-commits.js';
import { appendLocalPipelineRecord, listLocalPipelineRecords, newestLocalMerge } from './local-pipeline-records.js';
import { reviewedHeadsForMerge } from './reviewed-heads-record.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
/** How many files a refusal names. */
const SHOWN_FILES = 5;

export type LocalMergeResult =
  /** `mergeCommit` is null when the target holds `head` without a merge commit of its own. */
  | { readonly kind: 'merged'; readonly head: string; readonly mergeCommit: string | null; readonly targetBranch: string }
  /** `head`: the commit the refusal is about, for the reader; null when none is known. */
  | { readonly kind: 'refused'; readonly reason: string; readonly head: string | null };

class Refusal extends Error {}

const short = (sha: string): string => sha.slice(0, 8);

async function git(dir: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await execFileAsync('git', args, { cwd: dir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, ...(env ? { env } : {}) })).stdout;
}

/** What git itself said, in one line. */
function gitSaid(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
  return text.trim().split(/\s*\n\s*/).join(' ').slice(0, 500);
}

function named(files: readonly string[]): string {
  const more = files.length - SHOWN_FILES;
  return `${files.slice(0, SHOWN_FILES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

interface TargetFolder {
  readonly path: string;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly gitDir: string;
}

/** The branch a rebase in the checkout with this git dir puts back at its end; such a checkout is on no branch meanwhile. */
async function rebasedBranch(gitDir: string): Promise<string | null> {
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const name = await readFile(join(gitDir, state, 'head-name'), 'utf-8').catch(() => null);
    if (name) return name.trim();
  }
  return null;
}

/** Every folder that has the target checked out, or rebases it. */
async function foldersOfTarget(repo: LocalRepository): Promise<TargetFolder[]> {
  const targetRef = `refs/heads/${repo.targetBranch}`;
  const blocks = (await git(repo.dir, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0').map((block) => block.split('\0'));
  const folders: TargetFolder[] = [];
  for (const lines of blocks) {
    const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
    const onTarget = lines.includes(`branch ${targetRef}`);
    if (!path || lines.includes('bare') || lines.some((line) => /^prunable\b/.test(line)) || !(onTarget || lines.includes('detached'))) continue;
    const env = await hostGitEnv(path);
    const gitDir = (await git(path, ['rev-parse', '--absolute-git-dir'], env)).trim();
    if (onTarget || await rebasedBranch(gitDir) === targetRef) folders.push({ path, env, gitDir });
  }
  return folders;
}

/** Refuse while somebody has unsaved work in the folder. Untracked files are none: the project's own `workspaces/` can be one. */
async function requireNothingUnsaved({ path, env, gitDir }: TargetFolder, targetBranch: string): Promise<void> {
  const unfinished = unfinishedOperation(gitDir);
  if (unfinished) {
    throw new Refusal(`${path}, which has ${targetBranch} checked out, is in the middle of ${unfinished.operation}. Finish or abort it there, then merge again.`);
  }
  const status = await git(path, ['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=dirty'], env);
  const files = status.split('\0').filter(Boolean).map((line) => line.slice(3));
  if (files.length > 0) {
    throw new Refusal(`${path}, which has ${targetBranch} checked out, has unsaved changes in ${named(files)}. Commit or undo them there, then merge again.`);
  }
}

/**
 * What decides whether the target can move, as one text to compare: the folders
 * that have it checked out, what is unfinished there, and which files are
 * unsaved. The automatic merge asks again when it changed. Empty when git cannot say.
 */
export async function targetFoldersState(repo: LocalRepository): Promise<string> {
  try {
    const states = (await foldersOfTarget(repo)).map(async ({ path, env, gitDir }) =>
      [path, unfinishedOperation(gitDir)?.marker ?? '', await git(path, ['--no-optional-locks', 'status', '--porcelain', '-z', '--ignore-submodules=dirty'], env)].join('\0'));
    return (await Promise.all(states)).join('\n');
  } catch {
    return '';
  }
}

/** Move the target from `from` to `to`, with the files of the folder that has it checked out. */
async function moveTarget(repo: LocalRepository, from: string, to: string): Promise<void> {
  const folders = await foldersOfTarget(repo);
  for (const folder of folders) await requireNothingUnsaved(folder, repo.targetBranch);
  const [folder, other] = folders;
  if (other) {
    throw new Refusal(`${repo.targetBranch} is checked out in ${folder!.path} and in ${other.path}, and git can move only one of them. Check out another branch in one, then merge again.`);
  }
  try {
    if (folder) await moveWorkspace({ dir: folder.path, ...(folder.env ? { env: folder.env } : {}) }, from, to);
    else await git(repo.dir, ['update-ref', '-m', `overdeck: merge ${short(to)}`, `refs/heads/${repo.targetBranch}`, to, from]);
  } catch (error) {
    throw new Refusal(`Git did not move ${repo.targetBranch}${folder ? ` in ${folder.path}` : ''}: ${gitSaid(error)}`);
  }
}

/** The merge commit through which the target got `head`, or null. */
async function mergeCommitOf(repo: LocalRepository, head: string, target: string): Promise<string | null> {
  const merges = (await git(repo.dir, ['rev-list', '--merges', '--parents', `${head}..${target}`])).split('\n').map((line) => line.split(' '));
  return merges.find((commits) => commits.slice(2).includes(head))?.[0] ?? null;
}

async function mergeReviewedCommit(issueId: string, repo: LocalRepository, expectedHead: string | undefined, seen: (head: string) => void): Promise<LocalMergeResult> {
  const { branch, targetBranch } = repo;
  const again = `Run pan done ${issueId} to have the branch reviewed again.`;
  const { head, target } = await readLocalHeads(repo);
  if (head) seen(head);

  const reviewed = await reviewedHeadsForMerge(issueId);
  if ('refusal' in reviewed) throw new Refusal(`No review has approved ${issueId}: ${reviewed.refusal}`);
  const commit = reviewed.heads[''];
  if (!commit) throw new Refusal(`The approval of ${issueId} names several repositories, and a project that stays on this computer has one. ${again}`);
  if (expectedHead && expectedHead.toLowerCase() !== commit) {
    throw new Refusal(`The merge was asked for commit ${short(expectedHead)}, but the review approved ${short(commit)}.`);
  }
  if (head === null) throw new Refusal(`The branch ${branch} is gone, so nothing is merged.`);
  if (head !== commit) throw new Refusal(`The branch moved: the review approved commit ${short(commit)}, and ${branch} is at ${short(head)}. ${again}`);
  const records = listLocalPipelineRecords(issueId);
  if (!records.some((record) => record.kind === 'verified' && record.head === commit)) {
    throw new Refusal(`The checks have not passed for commit ${short(commit)}. ${again}`);
  }
  if (target === null) throw new Refusal(`There is no local branch ${targetBranch} to merge into.`);

  // Also the way out of a crash between moving the branch and writing the record.
  if (await commitIsIn(repo.dir, commit, target)) {
    const known = newestLocalMerge(records);
    if (known?.head === commit) return { kind: 'merged', head: commit, mergeCommit: known.mergeCommit, targetBranch };
    const mergeCommit = await mergeCommitOf(repo, commit, target);
    appendLocalPipelineRecord({ issueId, kind: 'merged', head: commit, targetBranch, mergeCommit });
    return { kind: 'merged', head: commit, mergeCommit, targetBranch };
  }

  const workspacePath = getIssueWorkspacePath(issueId);
  const message = `Merge ${formatReviewArtifactTitle(issueId, workspacePath ? await readPlanIssueTitle(workspacePath) : null)}`;
  const mergeCommit = await withPrivateWorktree({ dir: repo.dir }, target, async (tree) => {
    const merge = await mergeInPrivateWorktree(tree, commit, { message, noFastForward: true });
    if (merge.kind === 'merged') return merge.head;
    if (merge.kind === 'failed' && merge.files.length > 0) {
      throw new Refusal(`${branch} conflicts with ${targetBranch} in ${named(merge.files)}. Run pan sync-main ${issueId}, resolve the conflict, commit, then run pan done ${issueId}.`);
    }
    throw new Refusal(`Git did not merge ${short(commit)} into ${targetBranch}: ${merge.kind === 'failed' ? gitSaid({ stderr: merge.stderr || merge.stdout }) : 'it says that nothing is to be merged'}`);
  });
  await moveTarget(repo, target, mergeCommit);
  appendLocalPipelineRecord({ issueId, kind: 'merged', head: commit, targetBranch, mergeCommit });
  return { kind: 'merged', head: commit, mergeCommit, targetBranch };
}

const running = new Map<string, Promise<unknown>>();

/** Merge the reviewed commit of a stays-local issue into its local target. Never throws. */
export async function mergeStaysLocal(issue: string, options: { expectedHead?: string } = {}): Promise<LocalMergeResult> {
  const issueId = issue.toUpperCase();
  let head: string | null = null;
  try {
    const repo = localRepositoryOf(issueId);
    if (!repo) throw new Refusal(`No project is configured for ${issueId}.`);
    const key = await realpath(repo.dir);
    const turn = (running.get(key) ?? Promise.resolve()).catch(() => undefined)
      .then(() => mergeReviewedCommit(issueId, repo, options.expectedHead, (commit) => { head = commit; }));
    running.set(key, turn);
    try {
      return await turn;
    } finally {
      if (running.get(key) === turn) running.delete(key);
    }
  } catch (error) {
    return { kind: 'refused', head, reason: error instanceof Refusal ? error.message : `Git could not merge ${issueId}: ${gitSaid(error)}` };
  }
}
