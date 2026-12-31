/**
 * PAN-5815: the polyrepo merge door brings each member up to date itself.
 *
 * A member whose pushed branch does not contain `origin/<target>` used to be
 * handed to the work agent with "git rebase, then force-push". The agent's git
 * guard, each repo's pre-rebase hook and the agent's own role rules all refuse
 * that, so the run waited 30 minutes and failed. Now the door merges the
 * target into the member itself, with the real git binary and without the
 * work agent:
 *
 * 1. {@link planMemberUpdate} builds the merge commit with `git merge-tree
 *    --write-tree` and `git commit-tree`. Nothing in the workspace changes, no
 *    commit hook runs, and a conflict leaves nothing to abort. It is
 *    read-only for refs, so the door plans every member before it pushes any.
 * 2. {@link publishMemberUpdate} pushes the merge commit as a plain push. Git
 *    refuses a push that is not a fast-forward, so the push cannot drop a
 *    commit from the branch. Only after the push lands does it move the
 *    workspace (`git reset --keep`), where the gates run.
 * 3. {@link doorMergeChainRefusal} is the one check of what the door may
 *    merge: the reviewed head, or the reviewed head followed by clean merges
 *    of the target and (PAN-5814) commits that touch only review-free
 *    bookkeeping paths, and nothing else. The merge start check runs it, so a retry after a
 *    dashboard restart accepts the door's own earlier push. The door runs it
 *    again on the heads it is about to verify and merge.
 *
 * A real conflict is not resolved here. The door fails the run and tells the
 * work agent to merge the target with `pan sync-main` and get the resolution
 * reviewed. The agent never rebases and never force-pushes.
 *
 * This module imports nothing from `merge-target.ts`, which imports it.
 */

import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { mergeTreeEnv, readHead, withPrivateWorktree } from '../../../../lib/git/private-worktree.js';
import { changedGitlinks, parseGitlinks, parseRawDiffZ, pathsNeedingReview } from '../../../../lib/cloister/bookkeeping-paths.js';
import { fetchAgain } from '../../../../lib/git/fetch-again.js';

const execAsync = promisify(exec);

/**
 * Runs `git <args>` in one repo's workspace; rejects on a nonzero exit, with
 * the exit code as `code`. The merge route runs it with {@link DOOR_GIT_ENV}.
 */
export type MemberGitRun = (args: string) => Promise<{ stdout: string }>;

/**
 * PAN-5814: the environment the door's git runs in. The workspace is the
 * agent's, so neither `refs/replace/*` nor `info/grafts` there may change
 * which commits, parents or trees the door reads.
 */
export const DOOR_GIT_ENV = { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null' } as const;

/** PAN-5814: output the door's git may print. `ls-tree -r` of a large repository is far past exec's 1 MiB default. */
export const DOOR_GIT_MAX_BUFFER = 256 * 1024 * 1024;

/**
 * How many door merges may sit on top of a reviewed head. Each retry after
 * the target moved again adds one, because a fast-forward push cannot replace
 * an earlier one. Past this, the member needs a new review.
 */
export const MAX_DOOR_MERGES = 8;

/**
 * PAN-5814: how many bookkeeping-only commits (`.pan/**`, `.overdeck/memory/**`:
 * continue files, pre-sync commits of plan state) may sit on top of a reviewed
 * head. They change no code, so they need no review; the cap only bounds the walk.
 */
export const MAX_BOOKKEEPING_COMMITS = 32;

/**
 * How long the door's push may take. A member's own pre-push hook runs on it
 * (MYN's beads hook allows itself 300 s), so the door's 30 s git timeout
 * would fail a push that is only slow.
 */
export const DOOR_PUSH_TIMEOUT_MS = 6 * 60 * 1000;

/**
 * The door's git in one member's workspace `dir`. PAN-6735: `gitEnv` is the member's trusted git
 * environment (`workspaceRootGitEnv`), so git runs through the git dir the registered checkout
 * records for the member, never the member's `.git` file; {@link DOOR_GIT_ENV} goes on top.
 * PAN-6855: `merge-tree` runs in a private tree (`private-worktree.ts`), because it can run a command
 * a submodule's config in the workspace names.
 */
export function doorMemberGit(dir: string, gitEnv: NodeJS.ProcessEnv): MemberGitRun {
  const run = (args: string, cwd: string, env: NodeJS.ProcessEnv) => execAsync(`git ${args}`, {
    cwd,
    encoding: 'utf-8',
    timeout: args.startsWith('push ') ? DOOR_PUSH_TIMEOUT_MS : 30000,
    env: { ...env, ...DOOR_GIT_ENV },
    maxBuffer: DOOR_GIT_MAX_BUFFER,
  });
  return async (args) => {
    if (!args.startsWith('merge-tree ')) return run(args, dir, gitEnv);
    const workspace = { dir, env: gitEnv };
    return withPrivateWorktree(workspace, await readHead(workspace), (tree) => run(args, tree.dir, mergeTreeEnv(tree)));
  };
}

function short(sha: string | null | undefined): string {
  return sha?.trim() ? sha.trim().slice(0, 12) : 'unknown';
}

function same(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = a?.trim().toLowerCase();
  const y = b?.trim().toLowerCase();
  return !!x && !!y && (x.startsWith(y) || y.startsWith(x));
}

function exitCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** It is put into git commands, so it must be a sha and nothing else. */
function isSha(value: string): boolean {
  return /^[0-9a-f]{7,64}$/i.test(value.trim());
}

/** True when `ancestor` is an ancestor of (or is) `of`; false when it is not; throws when git cannot tell. */
async function isAncestor(git: MemberGitRun, ancestor: string, of: string): Promise<boolean> {
  try {
    await git(`merge-base --is-ancestor ${ancestor} ${of}`);
    return true;
  } catch (error) {
    if (exitCode(error) === 1) return false;
    throw error;
  }
}

/**
 * The tree of a clean merge of `ours` and `theirs`, or the conflicted paths.
 * `git merge-tree --write-tree` exits 1 on a conflict and prints the tree,
 * then (with `--name-only`) one conflicted path per line. Any other failure
 * throws.
 */
async function cleanMergeTree(git: MemberGitRun, ours: string, theirs: string): Promise<{ tree: string } | { conflicts: string[] }> {
  try {
    const { stdout } = await git(`merge-tree --write-tree --name-only --no-messages ${ours} ${theirs}`);
    return { tree: stdout.split('\n')[0].trim() };
  } catch (error) {
    if (exitCode(error) !== 1) throw error;
    const stdout = String((error as { stdout?: unknown }).stdout ?? '');
    const conflicts = [...new Set(stdout.split('\n').slice(1).map(line => line.trim()).filter(Boolean))];
    return { conflicts };
  }
}

/**
 * Null when `head` is `reviewedHead`, or `reviewedHead` followed only by, in
 * any order:
 * - merges the door could have made: each a two-parent merge whose first
 *   parent is the commit below it, whose second parent is on
 *   `origin/<targetBranch>`, and whose tree is the clean merge of the two;
 * - (PAN-5814) one-parent commits whose own change touches only review-free
 *   bookkeeping paths (`pathsNeedingReview`: `.pan/**` except the
 *   instruction-bearing prefixes, and no submodule pointer or symbolic link), such as a continue-file commit or a pre-sync
 *   commit of plan state.
 * Otherwise the refusal.
 *
 * Each commit is judged by its own change, never by the net diff of the
 * range, so a code edit followed by its revert still refuses. Paths are read
 * NUL-separated, with their modes, without rename detection and with every
 * submodule shown (`--ignore-submodules=none`), so moving a code file under
 * `.pan/` refuses. Submodule pointers are also compared directly from both
 * trees (`ls-tree`), which no ignore setting or git version can hide, so any
 * pointer change refuses. A one-parent commit that
 * shows no change refuses too: nothing proves it is bookkeeping. Walking first parents down to `reviewedHead` proves
 * it is an ancestor; a head that never reaches it refuses.
 *
 * This is stricter than the work-agent push check (`agentPushRefusal`), which
 * skips merge commits and allows a different edit in a file both sides
 * changed. A door merge holds no hand edit, so a merge commit whose tree is
 * not the clean merge (an edit slipped into it), a commit that touches code,
 * or a second parent from anywhere but the target refuses. The target is
 * fetched first; a git step that fails refuses too.
 */
export async function doorMergeChainRefusal(
  git: MemberGitRun,
  check: { repoKey: string; reviewedHead: string; head: string; targetBranch: string },
): Promise<string | null> {
  try {
    return await doorMergeChainCheck(git, check);
  } catch (error) {
    return `Cannot merge: could not check ${check.repoKey}'s branch at ${short(check.head)} against its reviewed head ${short(check.reviewedHead)} (${errorText(error)}); merge again`;
  }
}

/**
 * {@link doorMergeChainRefusal}, except that a git step that fails throws
 * instead of refusing. PAN-5926: the UAT ready set needs that difference,
 * because an outage must skip its tick, never drop a member.
 */
export async function doorMergeChainCheck(
  git: MemberGitRun,
  check: { repoKey: string; reviewedHead: string; head: string; targetBranch: string },
): Promise<string | null> {
  const { repoKey, reviewedHead, head, targetBranch } = check;
  if (same(head, reviewedHead)) return null;
  const refuse = (detail: string) => `Cannot merge: ${repoKey}'s branch at ${short(head)} is not its reviewed head ${short(reviewedHead)} `
    + `plus bookkeeping-only commits and clean merges of ${targetBranch}: ${detail}`;
  if (!isSha(head) || !isSha(reviewedHead)) return refuse('a head is not a commit sha');
  const target = `origin/${targetBranch}`;
  await fetchAgain(() => git(`fetch origin ${targetBranch}`));
  let commit = head.trim();
  let merges = 0;
  let bookkeeping = 0;
  for (;;) {
    const parents = (await git(`rev-list --parents -n 1 ${commit}`)).stdout.trim().split(/\s+/).slice(1);
    if (parents.length === 1) {
      const [parent] = parents;
      // NUL-separated and untrimmed (` .pan/x` is not `.pan/x`), with modes, and with every submodule shown.
      const touched = parseRawDiffZ((await git(`diff-tree -r -z --raw --no-renames --ignore-submodules=none ${parent} ${commit}`)).stdout);
      const pointers = changedGitlinks(parseGitlinks((await git(`ls-tree -r -z ${parent}`)).stdout), parseGitlinks((await git(`ls-tree -r -z ${commit}`)).stdout));
      if (touched.length === 0 && pointers.length === 0) return refuse(`commit ${short(commit)} shows no change, so nothing proves it holds only bookkeeping`);
      const code = [...new Set([...pointers, ...pathsNeedingReview(touched)])];
      if (code.length > 0) {
        return refuse(`commit ${short(commit)} changes ${code.slice(0, 5).join(', ')}${code.length > 5 ? ` and ${code.length - 5} more` : ''}, `
          + 'which is not bookkeeping, so it holds changes nobody reviewed');
      }
      bookkeeping += 1;
      if (bookkeeping > MAX_BOOKKEEPING_COMMITS) return refuse(`it holds more than ${MAX_BOOKKEEPING_COMMITS} bookkeeping commits above the reviewed head`);
      if (same(parent, reviewedHead)) return null;
      commit = parent;
      continue;
    }
    if (parents.length !== 2) {
      return refuse(`commit ${short(commit)} is neither a bookkeeping-only commit nor a merge of ${targetBranch}, so it holds changes nobody reviewed`);
    }
    merges += 1;
    if (merges > MAX_DOOR_MERGES) return refuse(`it is more than ${MAX_DOOR_MERGES} merges above the reviewed head`);
    const [ours, theirs] = parents;
    if (!await isAncestor(git, theirs, target)) {
      return refuse(`merge ${short(commit)} brings in ${short(theirs)}, which is not on ${targetBranch}`);
    }
    const merged = await cleanMergeTree(git, ours, theirs);
    if ('conflicts' in merged) {
      return refuse(`merge ${short(commit)} resolves a conflict (${merged.conflicts.slice(0, 5).join(', ') || 'unnamed paths'}), and a resolution needs a review`);
    }
    const tree = (await git(`rev-parse ${commit}^{tree}`)).stdout.trim();
    if (tree !== merged.tree) {
      return refuse(`merge ${short(commit)} changes content beyond a clean merge of ${targetBranch}`);
    }
    if (same(ours, reviewedHead)) return null;
    commit = ours;
  }
}

export type MemberUpdatePlan =
  /** The branch already contains the target. */
  | { kind: 'current'; head: string }
  /** `head` is a new merge commit on top of `base`, not pushed yet. */
  | { kind: 'merge'; base: string; head: string }
  /** Merging the target conflicts in these paths; nothing was changed. */
  | { kind: 'conflict'; files: string[] }
  | { kind: 'refusal'; refusal: string };

/**
 * What the door does to bring one member up to date with
 * `origin/<targetBranch>`: nothing, push a merge commit it made from `base`
 * (the member's pushed head, checked by the start check), or hand a conflict
 * to the work agent. Writes only git objects, never a ref or the workspace.
 */
export async function planMemberUpdate(
  git: MemberGitRun,
  member: { repoKey: string; reviewedHead: string; base: string; sourceBranch: string; targetBranch: string },
): Promise<MemberUpdatePlan> {
  const { repoKey, reviewedHead, base, sourceBranch, targetBranch } = member;
  const target = `origin/${targetBranch}`;
  try {
    await fetchAgain(() => git(`fetch origin ${targetBranch}`));
    if (await isAncestor(git, target, base)) return { kind: 'current', head: base };
    const targetHead = (await git(`rev-parse ${target}`)).stdout.trim();
    const merged = await cleanMergeTree(git, base, targetHead);
    if ('conflicts' in merged) return { kind: 'conflict', files: merged.conflicts };
    const message = `Merge remote-tracking branch '${target}' into ${sourceBranch}`;
    const head = (await git(`commit-tree ${merged.tree} -p ${base} -p ${targetHead} -m ${quote(message)}`)).stdout.trim();
    // The same check every later step runs, on the commit just made.
    const refusal = await doorMergeChainRefusal(git, { repoKey, reviewedHead, head, targetBranch });
    return refusal ? { kind: 'refusal', refusal } : { kind: 'merge', base, head };
  } catch (error) {
    return { kind: 'refusal', refusal: `Cannot merge: could not bring ${repoKey} up to date with ${targetBranch} (${errorText(error)}); no repo was changed, merge again` };
  }
}

/**
 * Bring the workspace to `head`, which the pushed branch already holds, but
 * only from `from`, the head the door checked. `reset --keep` refuses rather
 * than overwrite a local change. Null when done, else the refusal.
 */
export async function moveWorkspace(git: MemberGitRun, repoKey: string, from: string, head: string): Promise<string | null> {
  try {
    const now = (await git('rev-parse HEAD')).stdout.trim();
    if (same(now, head)) return null;
    if (!same(now, from)) {
      return `Cannot merge: ${repoKey}'s workspace HEAD moved to ${short(now)} from ${short(from)} during the merge; merge again`;
    }
    await git(`reset --keep ${head}`);
    return null;
  } catch (error) {
    return `Cannot merge: could not move ${repoKey}'s workspace to ${short(head)}, which its branch now holds (${errorText(error)}); merge again`;
  }
}

/**
 * Push a planned merge commit to the member's branch, then move the workspace
 * to it. The push is a plain push of the commit's sha: git refuses it unless
 * it fast-forwards the branch from `base`, so it never drops a commit. Null
 * when done, else the refusal. A member pushed before a later step failed is
 * left as it is: the next merge's start check accepts it.
 */
export async function publishMemberUpdate(
  git: MemberGitRun,
  member: { repoKey: string; sourceBranch: string; base: string; head: string },
): Promise<string | null> {
  const { repoKey, sourceBranch, base, head } = member;
  try {
    await git(`push origin ${head}:refs/heads/${sourceBranch}`);
  } catch (error) {
    return `Cannot merge: could not push ${repoKey}'s update ${short(head)} to ${sourceBranch} (${errorText(error)}); merge again`;
  }
  return moveWorkspace(git, repoKey, base, head);
}

/** One member as the start check left it. */
export interface MemberToUpdate {
  repoKey: string;
  sourceBranch: string;
  targetBranch: string;
  reviewedHead: string;
  /** The head the start check accepted, which the door starts from. */
  pushedHead: string;
  /**
   * PAN-5814: `pushedHead` is the workspace HEAD ahead of the pushed branch
   * (a clean merge of the target sync-main never pushed). The door pushes it as a
   * fast-forward even when the target needs no merge.
   */
  unpushed?: boolean;
  /** The workspace HEAD the start check read. */
  workspaceHead: string;
  /** PAN-6983: an adopted PR's branch, which the door never pushes; a member that needs a push is refused. */
  adopted?: boolean;
}

/** PAN-6983: the refusal for an adopted member the door would have to push. */
export function adoptedPushRefusal(member: Pick<MemberToUpdate, 'repoKey' | 'targetBranch'>, why: 'behind' | 'unpushed'): string {
  const state = why === 'behind' ? `is behind ${member.targetBranch}` : 'has commits that are not pushed';
  return `${member.repoKey}: adopted PR ${state}, and Overdeck never pushes an adopted PR's branch. Bring the PR up to date on its forge, then run pan review request again.`;
}

export type MembersUpdate =
  /** Every member's branch and workspace now contain its target; `merged` lists the members the door pushed a merge to. */
  | { heads: Map<string, string>; merged: string[] }
  /** Merging the target conflicts in these members; no member was changed. */
  | { conflicts: Array<{ repoKey: string; targetBranch: string; files: string[] }> }
  | { refusal: string };

/**
 * Bring every member up to date, all or nothing up to the first push: each
 * member's tree is checked clean (`cleanTreeRefusal`) and its update planned
 * before any member is pushed, so a conflict or refusal in one changes no
 * branch. Then each workspace is moved to its start head and each planned
 * merge is published. A member whose start head is not pushed yet
 * (PAN-5814, `unpushed`) is pushed even when it needs no merge.
 */
export async function bringMembersUpToDate(
  members: ReadonlyArray<MemberToUpdate>,
  gitFor: (repoKey: string) => MemberGitRun,
  cleanTreeRefusal: (repoKey: string) => Promise<string | null>,
): Promise<MembersUpdate> {
  const plans: Array<{ member: MemberToUpdate; plan: MemberUpdatePlan }> = [];
  for (const member of members) {
    const dirty = await cleanTreeRefusal(member.repoKey);
    if (dirty) return { refusal: dirty };
    const plan = await planMemberUpdate(gitFor(member.repoKey), { ...member, base: member.pushedHead });
    if (plan.kind === 'refusal') return { refusal: plan.refusal };
    if (member.adopted && plan.kind === 'merge') return { refusal: adoptedPushRefusal(member, 'behind') };
    if (member.adopted && plan.kind === 'current' && member.unpushed) return { refusal: adoptedPushRefusal(member, 'unpushed') };
    plans.push({ member, plan });
  }
  const conflicts = plans.flatMap(({ member, plan }) => (plan.kind === 'conflict' ? [{ repoKey: member.repoKey, targetBranch: member.targetBranch, files: plan.files }] : []));
  if (conflicts.length > 0) return { conflicts };

  const heads = new Map<string, string>();
  const merged: string[] = [];
  for (const { member, plan } of plans) {
    const git = gitFor(member.repoKey);
    const moved = await moveWorkspace(git, member.repoKey, member.workspaceHead, member.pushedHead);
    if (moved) return { refusal: moved };
    if (plan.kind === 'merge') {
      const published = await publishMemberUpdate(git, { repoKey: member.repoKey, sourceBranch: member.sourceBranch, base: plan.base, head: plan.head });
      if (published) return { refusal: published };
      merged.push(member.repoKey);
    } else if (plan.kind === 'current' && member.unpushed) {
      const published = await publishMemberUpdate(git, { repoKey: member.repoKey, sourceBranch: member.sourceBranch, base: plan.head, head: plan.head });
      if (published) return { refusal: published };
    }
    if (plan.kind === 'merge' || plan.kind === 'current') heads.set(member.repoKey, plan.head);
  }
  return { heads, merged };
}

/**
 * The message the work agent gets when merging the target conflicts. The door
 * changed no branch. The agent merges (never rebases), resolves, pushes, and
 * asks for a review of the resolution, because the door merges only reviewed
 * content.
 */
export function memberConflictMessage(issueId: string, conflicts: ReadonlyArray<{ repoKey: string; targetBranch: string; files: string[] }>): string {
  const lines = conflicts.map(({ repoKey, targetBranch, files }) => `- ${repoKey}: origin/${targetBranch} conflicts in ${files.slice(0, 10).join(', ') || 'unnamed paths'}`);
  return `MERGE BLOCKED for ${issueId}: the merge door could not bring these repos up to date, because merging the target branch conflicts:\n\n${lines.join('\n')}\n\n`
    + `The door changed no branch. Resolve it with a merge, never a rebase: run \`pan sync-main ${issueId}\`, resolve the conflicts and commit, `
    + `then push each repo's branch (sync-main does not push). The resolution needs a review before the merge can run again, `
    + `so re-request review with \`pan review request ${issueId}\`. Do NOT merge PRs/MRs yourself.`;
}
