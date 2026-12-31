/**
 * PAN-8279: planning notes that a workspace holds on top of the pull request's head.
 *
 * The merge door works in a workspace that is at the head of the pull request. A commit there that
 * nobody pushed made it refuse, also when the commit held nothing but planning notes: a continue file
 * or a draft, which need no review. Such notes are set aside: the workspace branch moves back to the
 * pull request's head, and the files stay on disk as the uncommitted planning files that every step of
 * the door accepts. Before the door returns, they are commits again, so the removal of the workspace
 * does not find uncommitted work.
 *
 * Which commits are notes is `doorMergeChainRefusal`'s answer, one commit at a time, without its merges
 * of the target. When anything is in doubt the workspace stays as it is, and the door's own check
 * refuses. The branch moves only from the commit that was read, so a commit the agent makes meanwhile
 * is never overwritten.
 */
import { commitPlanArtifacts, planArtifactCommitMessage } from '../../../../lib/overdeck/plan-artifact-commit.js';
import { sameKnownCommit } from './merge-target.js';
import { doorMemberGit, doorMergeChainRefusal } from './polyrepo-member-update.js';

export interface WorkspaceNotes {
  issueId: string;
  dir: string;
  /** The trusted git environment of `dir`. */
  env: NodeJS.ProcessEnv;
  /** The workspace's branch. */
  branch: string;
  targetBranch: string;
  /** The head of the pull request. */
  prHead: string;
  /** The name of the repository in a refusal. */
  repoKey: string;
}

/**
 * Move the workspace to `prHead` when it is ahead of it by planning notes only. Resolves to the way
 * back, which commits the notes again: the same commits, or one new commit when the door moved the
 * branch. Null when there was nothing to set aside, or when in doubt. Neither it nor the returned
 * function throws.
 */
export async function setNotesAside(notes: WorkspaceNotes): Promise<(() => Promise<void>) | null> {
  const { issueId, dir, env, branch, targetBranch, prHead, repoKey } = notes;
  const git = doorMemberGit(dir, env);
  const read = async (args: string): Promise<string> => (await git(args)).stdout.trim();
  const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);
  const log = (message: string): void => console.warn(`[merge] ${issueId}: ${message}`);
  /** On the workspace's own branch, with no merge under way. A rebase detaches HEAD. */
  const onBranch = async (): Promise<boolean> =>
    await read('symbolic-ref -q HEAD').catch(() => '') === `refs/heads/${branch}`
    && !await git('rev-parse -q --verify MERGE_HEAD').then(() => true, () => false);
  /** The index follows the branch, so nothing of the notes looks staged. What the agent staged elsewhere stays. */
  const unstageNotes = () => git('reset -q -- .pan').catch(error => log(`could not unstage the planning notes: ${reason(error)}`));

  let ahead: string;
  let head: string;
  let paths: string[];
  try {
    ahead = await read('rev-parse HEAD');
    if (!ahead || sameKnownCommit(ahead, prHead) || !/^[0-9a-f]{7,64}$/i.test(prHead.trim())) return null;
    if (!await onBranch()) return null;
    head = await read(`rev-parse -q --verify ${prHead.trim()}^{commit}`);
    if (!head || await read(`rev-list --min-parents=2 --max-count=1 ${head}..${ahead}`)) return null;
    if (await doorMergeChainRefusal(git, { repoKey, reviewedHead: head, head: ahead, targetBranch })) return null;
    paths = (await git(`diff --name-only -z --no-renames ${head} ${ahead}`)).stdout.split('\0').filter(Boolean);
    await git(`update-ref -m "overdeck: planning notes set aside for the merge" HEAD ${head} ${ahead}`);
  } catch {
    return null;
  }
  await unstageNotes();
  console.log(`[merge] ${issueId}: ${repoKey} is ahead of the PR head ${head.slice(0, 12)} by planning notes only; they are set aside until the merge ends`);

  return async () => {
    let failure: string;
    try {
      if (await onBranch()) {
        // Still at the PR head: the same commits come back. Git refuses when the branch moved after this read.
        if (await read('rev-parse HEAD') === head
          && await git(`update-ref -m "overdeck: planning notes put back" HEAD ${ahead} ${head}`).then(() => true, () => false)) {
          await unstageNotes();
          return;
        }
        if (paths.length === 0) return;
        const result = await commitPlanArtifacts({ cwd: dir, env, paths, message: planArtifactCommitMessage(issueId) });
        if (result.committed || result.reason === 'nothing to commit') return;
        failure = result.reason;
      } else {
        failure = `the workspace is not on ${branch}, or a merge is in progress there`;
      }
    } catch (error) {
      failure = reason(error);
    }
    // The removal of a merged workspace deletes an uncommitted continue file, so the commits keep a name.
    const ref = `refs/overdeck/planning-notes/${issueId.toLowerCase()}/${ahead}`;
    const kept = await git(`update-ref ${ref} ${ahead}`).then(() => `; their commits are kept at ${ref}`, () => '');
    log(`the planning notes stay uncommitted: ${failure}${kept}`);
  };
}
