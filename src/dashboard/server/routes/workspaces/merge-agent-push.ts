/**
 * PAN-5780: what the work agent may push when a manual merge hands it the
 * rebase.
 *
 * When the server's pinned rebase of the reviewed PR head fails (a conflict,
 * usually), the work agent rebases in the workspace and pushes, and the merge
 * then verifies, stamps and lands that push. A polyrepo merge always hands
 * each repo's rebase to the agent. Anything the agent adds on the way (a new
 * commit, a file the review never saw) would merge unreviewed, so the push is
 * checked against the reviewed head before anything is verified:
 *
 * 1. Commits. The non-merge commits on the push that are not on the target
 *    branch must match the reviewed head's, one for one and in order, with the
 *    same subjects. A commit whose `git patch-id --stable` changed (resolving
 *    a conflict, or new context lines from main, changes it) may touch only
 *    files its reviewed counterpart touched. An extra, missing, squashed,
 *    reworded or emptied commit refuses. Paths are compared exactly, NUL
 *    separated and untrimmed.
 * 2. Files. Every file the push changes against the target branch must be one
 *    the reviewed change touched. This covers merge commits, which step 1
 *    does not see (`pan sync-main` merges the target instead of rebasing).
 * 3. Content. A file may differ between the reviewed head and the push only
 *    if the target branch changed it between the two merge bases. A rebase
 *    cannot change a file the target branch left alone.
 *
 * What still passes: a different edit inside a file both the review and the
 * target branch changed, in a commit that keeps its subject. That is where a
 * conflict resolution lives.
 */

import { sameKnownCommit, type GitRun } from './merge-target.js';

interface PushedCommit { sha: string; subject: string; files: string[]; patchId: string | null }

function short(sha: string): string {
  return sha.trim().slice(0, 12);
}

/**
 * Paths exactly as git stores them: NUL-separated (`-z`) and never trimmed,
 * so ` a.ts` is not `a.ts` and a quoted name is not a different one.
 */
function paths(stdout: string): string[] {
  return stdout.split('\0').filter(Boolean);
}

/** The paths that differ between two commits; `--no-renames`, so a rename names its old and its new path. */
async function changedFiles(git: GitRun, from: string, to: string): Promise<Set<string>> {
  return new Set(paths((await git(`diff -z --no-ext-diff --no-renames --name-only ${from} ${to}`)).stdout));
}

/**
 * The non-merge commits in `range`, oldest first in topological order (the
 * order a rebase replays them; date order would interleave the commits of
 * branches a foreman merged), with their subjects, files and stable patch-ids.
 */
async function commitsIn(git: GitRun, range: string): Promise<PushedCommit[]> {
  const { stdout: log } = await git(`log --no-merges --topo-order --reverse --format=%H%x00%s ${range}`);
  const commits: PushedCommit[] = [];
  for (const line of log.split('\n').filter(Boolean)) {
    const [sha, subject = ''] = line.split('\0');
    const files = paths((await git(`diff-tree -r -z --root --no-commit-id --name-only --no-renames ${sha}`)).stdout);
    commits.push({ sha, subject: subject.trim(), files, patchId: null });
  }
  // `patch-id` prints `<patch-id> <commit>` per commit with a non-empty diff.
  const { stdout: ids } = await git(`log -p --no-merges --topo-order --reverse --no-renames --no-color --no-ext-diff --format='commit %H' ${range} | git patch-id --stable`);
  const byCommit = new Map(ids.split('\n').map(line => line.trim().split(/\s+/)).filter(parts => parts.length === 2).map(([id, sha]) => [sha, id]));
  for (const commit of commits) commit.patchId = byCommit.get(commit.sha) ?? null;
  return commits;
}

async function mergeBase(git: GitRun, a: string, b: string): Promise<string> {
  const base = (await git(`merge-base ${a} ${b}`)).stdout.trim();
  if (!base) throw new Error(`no merge base of ${a} and ${b}`);
  return base;
}

function listed(items: string[]): string {
  return items.slice(0, 5).join(', ') + (items.length > 5 ? `, and ${items.length - 5} more` : '');
}

/** Step 1: the reason the pushed commits are not the reviewed ones rebased, or null. */
function commitMismatch(reviewed: PushedCommit[], pushed: PushedCommit[]): string | null {
  if (pushed.length !== reviewed.length) {
    const reviewedSubjects = new Set(reviewed.map(commit => commit.subject));
    const pushedSubjects = new Set(pushed.map(commit => commit.subject));
    const extra = pushed.filter(commit => !reviewedSubjects.has(commit.subject)).map(commit => `"${commit.subject}"`);
    const missing = reviewed.filter(commit => !pushedSubjects.has(commit.subject)).map(commit => `"${commit.subject}"`);
    return `it has ${pushed.length} commit(s) where the review had ${reviewed.length}`
      + (extra.length ? `; not reviewed: ${listed(extra)}` : '')
      + (missing.length ? `; missing: ${listed(missing)}` : '');
  }
  for (let i = 0; i < pushed.length; i += 1) {
    const [was, now] = [reviewed[i], pushed[i]];
    if (now.subject !== was.subject) return `commit ${i + 1} is "${now.subject}" where the review had "${was.subject}"`;
    // A missing patch-id (an empty diff, or a failed `git log -p` in the pipe) never counts as a match.
    if (now.patchId !== null && now.patchId === was.patchId) continue;
    if (was.files.length && !now.files.length) return `commit ${short(now.sha)} "${now.subject}" is empty, so the reviewed change it held is missing`;
    const allowed = new Set(was.files);
    const outside = now.files.filter(file => !allowed.has(file));
    if (outside.length) return `commit ${short(now.sha)} "${now.subject}" changes ${listed(outside)}, which its reviewed commit did not`;
  }
  return null;
}

/**
 * The refusal when `newHead`, which the work agent pushed, is not just
 * `reviewedHead` rebased onto (or merged with) `origin/<targetBranch>`; null
 * when it is. `git` runs in a checkout that has both heads (the agent's push
 * was just fetched there) and goes through a shell: the patch-ids are read by
 * a `git log -p | git patch-id` pipe. A git step that fails refuses.
 */
export async function agentPushRefusal(
  git: GitRun,
  push: { reviewedHead: string; newHead: string; targetBranch: string; repo?: string },
): Promise<string | null> {
  const compared = await comparePush(git, push);
  return compared && ('mismatch' in compared ? compared.mismatch : compared.error);
}

/**
 * {@link agentPushRefusal}, telling a proven mismatch (`mismatch`) from a
 * comparison git could not run (`error`). Both refuse, and a polyrepo merge
 * resets both; the refusal says which it was.
 */
async function comparePush(
  git: GitRun,
  push: { reviewedHead: string; newHead: string; targetBranch: string; repo?: string },
): Promise<{ mismatch: string } | { error: string } | null> {
  const { reviewedHead, newHead, targetBranch } = push;
  const subject = `${push.repo ? `${push.repo}: ` : ''}the work agent's push ${short(newHead)}`;
  const refuse = (detail: string) => ({ mismatch: `Cannot merge: ${subject} is not only the reviewed PR head ${short(reviewedHead)} `
    + `rebased onto ${targetBranch}: ${detail}. Its changes need a new review: a push alone does not make them mergeable, so re-request review once they are pushed, then merge again` });
  if (sameKnownCommit(newHead, reviewedHead)) return null;
  const target = `origin/${targetBranch}`;
  try {
    await git(`fetch origin ${targetBranch}`);
    const [reviewedBase, pushedBase] = [await mergeBase(git, target, reviewedHead), await mergeBase(git, target, newHead)];
    const commits = commitMismatch(await commitsIn(git, `${target}..${reviewedHead}`), await commitsIn(git, `${target}..${newHead}`));
    if (commits) return refuse(commits);
    const reviewedFiles = await changedFiles(git, reviewedBase, reviewedHead);
    const outside = [...await changedFiles(git, pushedBase, newHead)].filter(file => !reviewedFiles.has(file));
    if (outside.length) return refuse(`it changes ${listed(outside)}, which the reviewed change did not`);
    const targetChanged = await changedFiles(git, reviewedBase, pushedBase);
    const drifted = [...await changedFiles(git, reviewedHead, newHead)].filter(file => !targetChanged.has(file));
    if (drifted.length) return refuse(`it changes ${listed(drifted)} differently from the reviewed head, although ${targetBranch} did not change them`);
    return null;
  } catch (error) {
    return {
      error: `Cannot merge: could not compare ${subject} with the reviewed PR head ${short(reviewedHead)} `
        + `(${error instanceof Error ? error.message.slice(0, 200) : String(error)}), so it may hold commits nobody reviewed; merge again`,
    };
  }
}

/**
 * A polyrepo merge set: every repo whose merge head is not its reviewed head
 * rebased ({@link agentPushRefusal}), in one refusal, or null. `merging` holds the head
 * each repo merges, pinned (`polyrepoMergeHeads`), read after the agent's
 * last push: a repo pushed twice during the wait, or one that needed no rebase
 * and was pushed anyway, is checked at the head that lands. A repo still at
 * its reviewed head passes. A repo with no head in either map refuses.
 * PAN-5782: `reviewed` is the head each repo's review approval recorded
 * (`reviewedHeads` in the journal), which the start check already required the
 * pushed branch to be; it is never read from the pushed branch.
 *
 * Each refused head is reset on origin to the reviewed head
 * ({@link resetRefusedPush}), so the pushed branch goes back to what was
 * reviewed. The next merge's start check would refuse the refused head anyway
 * (it is not the recorded reviewed head); the reset only spares the operator
 * a manual one. That includes a head git could not
 * compare (a failed fetch, say): a rolled-back push can be pushed again, a
 * merged unreviewed one cannot be taken back. The refusal says which it was.
 */
export async function polyrepoPushRefusal<Repo extends { repoKey: string; sourceBranch: string; targetBranch: string }>(
  repos: ReadonlyArray<Repo>,
  reviewed: ReadonlyMap<string, string>,
  merging: ReadonlyMap<string, string>,
  gitFor: (repoKey: string) => GitRun,
): Promise<{ repoKeys: string[]; refusal: string } | null> {
  // Every repo is checked, and every refused one reset: one left on its branch would merge on the retry.
  const refused: Array<{ repoKey: string; refusal: string }> = [];
  for (const repo of repos) {
    const newHead = merging.get(repo.repoKey);
    const reviewedHead = reviewed.get(repo.repoKey);
    if (!reviewedHead || !newHead) {
      refused.push({ repoKey: repo.repoKey, refusal: `Cannot merge: ${repo.repoKey} has no ${reviewedHead ? 'merge head' : 'reviewed head'} to compare; merge again` });
      continue;
    }
    const git = gitFor(repo.repoKey);
    const compared = await comparePush(git, { reviewedHead, newHead, targetBranch: repo.targetBranch, repo: repo.repoKey });
    if (!compared) continue;
    // A comparison that could not run is reset too: the retry would start from the unchecked push.
    const unverified = 'error' in compared;
    const reset = await resetRefusedPush(git, repo.sourceBranch, reviewedHead, newHead, unverified);
    refused.push({ repoKey: repo.repoKey, refusal: `${unverified ? compared.error : compared.mismatch}. ${reset}` });
  }
  if (refused.length === 0) return null;
  const repoKeys = refused.map(entry => entry.repoKey);
  return {
    repoKeys,
    refusal: refused.length === 1 ? refused[0].refusal : `Cannot merge: ${refused.length} repos refused (${repoKeys.join(', ')}). ${refused.map(entry => entry.refusal).join(' | ')}`,
  };
}

/**
 * Puts `origin/<branch>` back at `reviewedHead`, leased on `refusedHead`, so a
 * refused push (or one that could not be verified, `unverified`) cannot be
 * merged by retrying. The refused commits stay in the
 * workspace, whose HEAD then differs from the reviewed head, so the next merge
 * refuses at its start check (`polyrepoMergeStart`) until a new review records
 * them or they are dropped. PAN-5782: a reset that fails its lease, or a later
 * push of the refused commits, refuses there too, because the start check
 * compares the pushed branch with the recorded reviewed head, not with itself.
 * Returns the sentence the refusal ends with.
 */
export async function resetRefusedPush(git: GitRun, branch: string, reviewedHead: string, refusedHead: string, unverified = false): Promise<string> {
  try {
    await git(`push --force-with-lease=refs/heads/${branch}:${refusedHead} origin ${reviewedHead}:refs/heads/${branch}`);
    return `Overdeck reset ${branch} on origin to the reviewed head ${short(reviewedHead)}${unverified ? ' because the push could not be verified' : ''}; `
      + 'the refused commits are still the workspace HEAD and merge only after a new review';
  } catch (error) {
    return `Overdeck could not reset ${branch} on origin to the reviewed head ${short(reviewedHead)} `
      + `(${error instanceof Error ? error.message.slice(0, 200) : String(error)}); reset it by hand. `
      + 'Until it is reset or a new review approves it, every merge of this repo refuses: the pushed branch is not its reviewed head';
  }
}
