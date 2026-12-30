/**
 * Committing `.pan/` artifacts (PAN-3917 W9).
 *
 * No daemon commits .pan/ behind your back, and there is no state branch.
 * Whoever writes a planning
 * artifact commits it, on the branch it belongs to: per-issue artifacts (spec
 * promotion, drafts, continue files) on the issue's feature branch inside the
 * issue workspace; project-level artifacts (order books, notes, the parked
 * list, the backlog sequence) on `main` in the project's plan home — when
 * `decideProjectArtifactCommit` (`project-artifact-policy.ts`, PAN-6945)
 * allows it; the callers ask, this module does not. The backlog
 * sequence and order-book verbs push that commit too (`pushPlanArtifacts`,
 * PAN-3923, #4108), so the plan home does not drift ahead of origin. Moving
 * the branch onto a pushed or already-landed tip can collide with an
 * untracked `.pan/` file the checkout never staged (PAN-4224); that file is
 * backed up rather than clobbered or stashed.
 *
 * Async git only — this runs from the CLI and from server-reachable code.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { dirname, join, relative, resolve } from 'node:path';
import { hostGitEnv } from '../git/folder-git.js';
import { gitEnvForWorkspaceDir } from '../git/trusted-git-env.js';
import { throughGitDoor } from '../network/git-network.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { planStaysOutOfGit } from '../projects/plan-place.js';
import { execFileOnce, execFileRead } from '../spawn-helper/client.js';
import type { Side } from './combine-values.js';
import { combineOrderIndex, combinePlanFile, ORDERS_DIR, ORDERS_INDEX_PATH } from './plan-files-combine.js';
import { placeOfRemote, rememberPlanPushStop } from './plan-push-stopped.js';

const execFileAsync = promisify(execFile);

export interface CommitPlanArtifactsOptions {
  /** The checkout whose `.pan/` holds the artifacts (a workspace, or the plan home). */
  readonly cwd: string;
  /** Paths to stage. Absolute, or relative to `cwd`. Defaults to the whole `.pan/` tree. */
  readonly paths?: readonly string[];
  /** Commit subject. */
  readonly message: string;
  /**
   * PAN-6702: the environment git runs with: an issue workspace repository's trusted git
   * environment (`trustedGitEnv`), so git never reads the workspace's `.git` file.
   */
  readonly env?: NodeJS.ProcessEnv;
}

export type CommitPlanArtifactsResult =
  | { readonly committed: true; readonly sha: string }
  | { readonly committed: false; readonly reason: string };

/** `chore(workspace): plan artifacts for PAN-1` — the subject the verbs use. */
export function planArtifactCommitMessage(issueId: string): string {
  return `chore(workspace): plan artifacts for ${issueId.toUpperCase()}`;
}

/**
 * Stage and commit `.pan/` artifacts. A clean tree is not a failure: it means
 * the artifact was already committed, and the caller carries on.
 */
export async function commitPlanArtifacts(
  options: CommitPlanArtifactsOptions,
): Promise<CommitPlanArtifactsResult> {
  const cwd = resolve(options.cwd);
  const pathspecs = (options.paths ?? ['.pan']).map((p) =>
    p.startsWith('/') ? relative(cwd, p) || '.' : p,
  );
  let exec: { cwd: string; env?: NodeJS.ProcessEnv };
  try {
    exec = { cwd, env: options.env ?? await hostGitEnv(cwd) };
  } catch (cause) {
    return { committed: false, reason: (cause as Error).message };
  }

  try {
    await execFileAsync('git', ['add', '--', ...pathspecs], exec);
    const { stdout: staged } = await execFileAsync(
      'git',
      ['diff', '--cached', '--name-only', '--', ...pathspecs],
      exec,
    );
    if (!staged.trim()) return { committed: false, reason: 'nothing to commit' };

    await execFileAsync('git', ['commit', '-m', options.message, '--only', '--', ...pathspecs], exec);
    const { stdout: sha } = await execFileAsync('git', ['rev-parse', 'HEAD'], exec);
    return { committed: true, sha: sha.trim() };
  } catch (cause) {
    // The staging above is ours; a failed commit must not leave it behind for
    // the next commit in the repo to pick up. The reset is pathspec-scoped, so
    // nothing outside the artifacts this call touched is unstaged.
    await execFileAsync('git', ['reset', '-q', '--', ...pathspecs], exec).catch(() => {});
    const message = cause instanceof Error ? cause.message : String(cause);
    return { committed: false, reason: message.split('\n')[0] };
  }
}

/**
 * Commit any pending `.pan/continues/` or `.pan/specs/` changes a server
 * writer dirtied inside `workspacePath`, before a caller moves the
 * branch there — a dirty tracked file makes a rebase or merge refuse, and server writers
 * (feedback, session history, spec transitions) never commit their own
 * writes (PAN-4225). `pan done`'s update from the target branch and the approve
 * route's in-place pre-review rebase call this first. A merge's rebase does
 * not: it rebases the reviewed PR head in its own worktree (PAN-5776).
 * `gitRoots` (PAN-6702): the workspace's repository roots with their trusted git
 * environments. Given them, git runs with the plan home's environment
 * (`gitEnvForWorkspaceDir`): a polyrepo wrapper plan home is left uncommitted
 * (no git runs there, and no update or push touches it), and any other plan home
 * inside the workspace that is no root is refused. The approve route's rebase
 * passes its workspace root (PAN-6735).
 * An issue whose plan stays out of git (PAN-8090) has nothing to commit here.
 */
export async function commitPendingIssueArtifacts(
  workspacePath: string,
  issueId: string,
  gitRoots?: ReadonlyArray<{ readonly dir: string; readonly gitEnv: NodeJS.ProcessEnv }>,
): Promise<void> {
  if (planStaysOutOfGit(issueId)) return;
  const planHome = resolvePlanHome(workspacePath);
  const paths = [join('.pan', 'continues'), join('.pan', 'specs')].filter((p) => existsSync(join(planHome, p)));
  if (paths.length === 0) return;

  const git = gitRoots ? await gitEnvForWorkspaceDir(planHome, workspacePath, gitRoots) : { run: true as const };
  if (!git.run) return;
  const result = await commitPlanArtifacts({
    cwd: planHome,
    paths,
    message: planArtifactCommitMessage(issueId),
    ...(git.env ? { env: git.env } : {}),
  });
  if (!result.committed && result.reason !== 'nothing to commit') {
    throw new Error(`Could not commit pending plan artifacts for ${issueId}: ${result.reason}`);
  }
}

/** An untracked `.pan/` file moved aside because it collided with a path `reset --keep` was about to start tracking. */
export interface PlanArtifactBackup {
  /** The path (relative to `cwd`) the file was moved aside from. */
  readonly path: string;
  /** Where its original bytes now live. */
  readonly backup: string;
}

export type PushPlanArtifactsResult =
  | {
      readonly pushed: true;
      /** The tip that landed on the remote. */
      readonly sha: string;
      /** True when origin had moved and the commits were replayed onto it. */
      readonly rebased: boolean;
      /** Set when the push landed but the local branch could not follow it. */
      readonly warning?: string;
      /** Untracked files moved aside before the move, whose bytes differed from what's now tracked. */
      readonly backedUp?: readonly PlanArtifactBackup[];
    }
  | {
      readonly pushed: false;
      /** True when there was nothing to push to (no upstream, nothing ahead). */
      readonly skipped: boolean;
      /** PAN-4166: the drift is large, so a person starts the repair (`byPerson`). */
      readonly held?: true;
      readonly reason: string;
      /** For a push that stopped: why, for the operator, as the end of a sentence with "because". No git terms. */
      readonly plain?: string;
      /** Set when nothing was left to push, but something needs a look. */
      readonly warning?: string;
      /** Untracked files moved aside before the move, whose bytes differed from what's now tracked. */
      readonly backedUp?: readonly PlanArtifactBackup[];
    };

const PUSH_TIMEOUT_MS = 120_000;
/** PAN-4166: a verb combines at most this many local commits, none older than a day. More waits for a person. */
export const MAX_UNATTENDED_COMMITS = 20;
export const MAX_UNATTENDED_AGE_MS = 24 * 60 * 60_000;
/** The local tips from before a combined push, newest last. */
const BACKUP_REFS = 'refs/overdeck/plan-backup/';
const KEPT_BACKUPS = 10;
/**
 * One ref a branch: a commit whose parents are a local tip and the combined
 * commit that was pushed for it. Written when the branch could not follow.
 */
export const COMBINED_REFS = 'refs/overdeck/plan-combined/';
/**
 * PAN-5698: the agent git shim refuses pushes to the default branch. These
 * pushes are pan's own (only `.pan/` commits, never forced), so they carry the
 * switch `pan`'s own git operations use; `pan backlog write-sequence` runs
 * from the sequencer agent's pane.
 */
const PAN_GIT_OP = { OVERDECK_PAN_GIT_OP: '1' };

/**
 * PAN-7324: the repair button runs a push in the dashboard server, and a large drift takes hundreds of git starts, each of
 * which stops the server for about 26 ms when it starts the program itself. So the spawn helper starts what only reads, and
 * what only adds objects or fills an index in a scratch folder. What moves a ref or the working tree starts directly. The
 * CLI has no helper and starts everything directly.
 */
const READS = new Set(['cat-file', 'config', 'diff', 'for-each-ref', 'log', 'ls-files', 'ls-tree', 'merge-base', 'rev-list', 'rev-parse', 'symbolic-ref']);
const OBJECT_WRITES = new Set(['commit-tree', 'hash-object', 'merge-tree', 'read-tree', 'update-index', 'write-tree']);

async function git(cwd: string, args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  const [command] = args as [string];
  const start = READS.has(command) ? execFileRead : OBJECT_WRITES.has(command) ? execFileOnce : execFileAsync;
  const run = () => start('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
    timeout: PUSH_TIMEOUT_MS,
  });
  const { stdout } = await (command === 'fetch' || command === 'push' ? throughGitDoor(cwd, args, run) : run());
  return stdout.trim();
}

function firstLine(cause: unknown): string {
  const err = cause as { stderr?: string; message?: string };
  const text = (err?.stderr || err?.message || String(cause)).trim();
  return text.split('\n').find((line) => line.trim())?.trim() ?? text;
}

type FollowTipResult =
  | { readonly moved: true; readonly backedUp?: readonly PlanArtifactBackup[] }
  | { readonly moved: false; readonly headMoved: true }
  | { readonly moved: false; readonly headMoved: false; readonly cause: string };

/**
 * Move `cwd` onto `tip` with `reset --keep`, which carries uncommitted work
 * across but refuses to overwrite an untracked file that `tip` would start
 * tracking (PAN-4224: origin gained a `.pan/` file through a merge the
 * checkout never staged, e.g. a promoted draft). Any such colliding file is
 * moved aside first: deleted afterward if its bytes matched what's now
 * tracked, kept and reported in `backedUp` otherwise. Every git call this
 * makes — including detecting collisions and staging them, not just the
 * `reset --keep` itself — is covered by one failure path: on any error,
 * every file moved aside so far (even a partial set-aside, e.g. a second
 * `rename` failing after the first succeeded) is restored to where it was,
 * and this function reports the failure as a result instead of throwing.
 * Never `git stash`, never `git clean`.
 */
async function followTip(cwd: string, head: string, tip: string): Promise<FollowTipResult> {
  const backupRoot = join(cwd, '.overdeck', 'plan-artifact-backups');
  const stampDir = join(backupRoot, new Date().toISOString().replace(/[:.]/g, '-'));
  const staged: { readonly path: string; readonly backup: string; readonly identical: boolean }[] = [];

  // rmdir only ever removes an empty directory, so walking up from a removed
  // file's directory and stopping at the first non-empty one is safe even
  // when a sibling backup under the same stamp is being kept.
  const removeEmptyAncestors = async (start: string): Promise<void> => {
    for (let dir = start; dir !== stampDir; dir = dirname(dir)) {
      try {
        await rmdir(dir);
      } catch {
        return;
      }
    }
  };

  try {
    if ((await git(cwd, ['rev-parse', 'HEAD'])) !== head) return { moved: false, headMoved: true };

    const added = (
      await git(cwd, ['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', 'HEAD', tip, '--', '.pan/'])
    )
      .split('\0')
      .filter(Boolean);
    // No --exclude-standard: an ignored file at a path origin newly tracks is
    // still a collision `reset --keep` would clobber without a backup.
    const untracked = new Set(
      (await git(cwd, ['ls-files', '--others', '-z', '--', '.pan/'])).split('\0').filter(Boolean),
    );
    const collisions = added.filter((path) => untracked.has(path));

    for (const path of collisions) {
      const identical =
        (await git(cwd, ['hash-object', join(cwd, path)])) === (await git(cwd, ['rev-parse', `${tip}:${path}`]).catch(() => ''));
      const backup = join(stampDir, path);
      await mkdir(dirname(backup), { recursive: true });
      await rename(join(cwd, path), backup);
      staged.push({ path, backup, identical });
    }
    if (staged.length > 0) {
      const gitignore = join(backupRoot, '.gitignore');
      await access(gitignore).catch(() => writeFile(gitignore, '*\n', 'utf8'));
    }

    await git(cwd, ['reset', '--quiet', '--keep', tip]);
  } catch (cause) {
    for (const { path, backup } of staged) {
      await rename(backup, join(cwd, path)).catch(() => {});
      await removeEmptyAncestors(dirname(backup));
    }
    await rmdir(stampDir).catch(() => {});
    return { moved: false, headMoved: false, cause: firstLine(cause) };
  }

  const backedUp: PlanArtifactBackup[] = [];
  for (const { path, backup, identical } of staged) {
    if (identical) {
      await rm(backup, { force: true }).catch(() => {});
      await removeEmptyAncestors(dirname(backup));
    } else {
      backedUp.push({ path, backup });
    }
  }
  if (staged.length > 0) await rmdir(stampDir).catch(() => {});

  return backedUp.length > 0 ? { moved: true, backedUp } : { moved: true };
}

type CombineResult =
  | { readonly combined: true; readonly tip: string; readonly warnings: readonly string[] }
  | { readonly combined: false; readonly reason: string; readonly plain: string };

/** Where the two sides had the same planning files last. Without a combined push in between, one commit. */
type CombineBase = Readonly<Record<Side, string>>;

/**
 * Git's merge base, or, after a combined push that the branch could not follow,
 * the local tip of that push and the commit that was pushed for it.
 */
async function combineBase(cwd: string, branch: string, head: string, onto: string): Promise<CombineBase> {
  const isIn = (commit: string, of: string) => git(cwd, ['merge-base', '--is-ancestor', commit, of]).then(() => true, () => false);
  const parents = await git(cwd, ['log', '-1', '--format=%P', `${COMBINED_REFS}${branch}`, '--']).catch(() => '');
  const [local, pushed] = parents.split(' ');
  if (local && pushed && (await isIn(local, head)) && (await isIn(pushed, onto))) return { local, upstream: pushed };
  const base = await git(cwd, ['merge-base', onto, head]);
  return { local: base, upstream: base };
}

/**
 * PAN-4166: one commit on `onto` that holds what both sides changed since they
 * split, by content (`plan-files-combine.ts`). Every superseded version of the
 * backlog sequence can conflict, and only the newest one matters. Writes
 * objects only: no branch moves and no working tree changes.
 */
async function combineOnto(cwd: string, base: CombineBase, head: string, onto: string, commits: number): Promise<CombineResult> {
  const listed = async (args: readonly string[]) => (await git(cwd, args)).split('\0').filter(Boolean);
  // Every file a local commit touched, also when the last one put it back.
  const changed = [...new Set(await listed(['log', '--format=', '--name-only', '--no-renames', '-z', `${base.local}..${head}`]))];
  const other = changed.find((path) => !path.startsWith('.pan/backlog/') && !path.startsWith(ORDERS_DIR));
  if (other) return { combined: false, reason: `the local commits also change ${other}, which is no backlog or order book file`, plain: 'the changes include planning files that Overdeck cannot join by itself' };

  const readBlob = async (blob: string): Promise<string> => {
    const { stdout } = await execFileRead('git', ['cat-file', 'blob', blob], {
      cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: PUSH_TIMEOUT_MS,
    });
    return stdout;
  };
  const read = async (commit: string, path: string): Promise<string | null> =>
    ((await listed(['ls-tree', '--name-only', '-z', commit, '--', path])).length === 0 ? null : readBlob(`${commit}:${path}`));
  /** The blobs a side gave the file since the base, oldest first; null where it deleted the file. */
  const blobsOf = async (side: Side, path: string): Promise<Array<string | null>> => {
    const range = side === 'local' ? `${base.local}..${head}` : `${base.upstream}..${onto}`;
    const raw = await git(cwd, ['log', '--reverse', '--first-parent', '-m', '--raw', '--no-abbrev', '--no-renames', '--format=', range, '--', path]);
    return raw.split('\n').filter((line) => line.startsWith(':')).map((line) => line.split(' ')[3]!).map((blob) => (/^0+$/.test(blob) ? null : blob));
  };
  const versions = async (path: string) => {
    const [was, local, upstream] = await Promise.all([read(base.local, path), read(head, path), read(onto, path)]);
    const history = async <T>(side: Side, value: (text: string | null) => T): Promise<T[]> => {
      const values: T[] = [];
      // One at a time: a backlog sequence has 700 KB, and a large drift has hundreds of them.
      for (const blob of await blobsOf(side, path)) values.push(value(blob === null ? null : await readBlob(blob)));
      return values;
    };
    return { base: was, local, upstream, history };
  };

  const files = new Map<string, string | null>();
  const warnings: string[] = [];
  for (const path of changed) {
    if (path === ORDERS_INDEX_PATH) continue;
    const result = await combinePlanFile(path, await versions(path));
    if (!result.ok) return { combined: false, reason: result.reason, plain: result.plain };
    files.set(path, result.value.text);
    if (result.value.warning) warnings.push(result.value.warning);
  }
  if (changed.some((path) => path.startsWith(ORDERS_DIR))) {
    const index = await versions(ORDERS_INDEX_PATH);
    const books = new Map(files);
    for (const path of await listed(['ls-tree', '--name-only', '-z', onto, '--', ORDERS_DIR])) {
      if (!books.has(path)) books.set(path, await read(onto, path));
    }
    const result = combineOrderIndex(index, (id) => books.get(`${ORDERS_DIR}${id}.json`) ?? null);
    if (!result.ok) return { combined: false, reason: result.reason, plain: result.plain };
    files.set(ORDERS_INDEX_PATH, result.value);
  }

  const scratch = await mkdtemp(join(tmpdir(), 'overdeck-plan-combine-'));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    const blobFile = join(scratch, 'blob');
    await git(cwd, ['read-tree', onto], env);
    for (const [path, text] of files) {
      if (text === null) {
        await git(cwd, ['update-index', '--force-remove', '--', path], env);
        continue;
      }
      await writeFile(blobFile, text, 'utf8');
      const blob = await git(cwd, ['hash-object', '-w', '--no-filters', '--', blobFile]);
      await git(cwd, ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], env);
    }
    const tree = await git(cwd, ['write-tree'], env);
    if (tree === (await git(cwd, ['rev-parse', `${onto}^{tree}`]))) return { combined: true, tip: onto, warnings };
    const message = `chore(workspace): planning files of ${commits} local commit${commits === 1 ? '' : 's'}`;
    return { combined: true, tip: await git(cwd, ['commit-tree', tree, '-p', onto, '-m', message]), warnings };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Keeps the local tip readable after the branch moves onto a combined commit. The newest ones stay. */
async function backUpTip(cwd: string, head: string): Promise<void> {
  const listed = await git(cwd, ['for-each-ref', '--sort=refname', '--format=%(objectname) %(refname)', BACKUP_REFS]);
  const refs = listed.split('\n').filter(Boolean).map((line) => line.split(' '));
  // A push that failed kept this tip already; a second copy would push out an older one.
  if (refs.some(([sha]) => sha === head)) return;
  await git(cwd, ['update-ref', `${BACKUP_REFS}${new Date().toISOString().replace(/[:.]/g, '-')}`, head]);
  for (const [sha, ref] of refs.slice(0, Math.max(0, refs.length + 1 - KEPT_BACKUPS))) await git(cwd, ['update-ref', '-d', ref, sha]);
}

/** Best effort: without it the next combine starts from an older base, and refuses more. */
async function rememberCombined(cwd: string, branch: string, local: string, pushed: string): Promise<void> {
  try {
    const marker = await git(cwd, ['commit-tree', `${pushed}^{tree}`, '-p', local, '-p', pushed, '-m', 'combined planning files']);
    await git(cwd, ['update-ref', `${COMBINED_REFS}${branch}`, marker]);
  } catch (cause) {
    console.warn(`[plan-artifacts] could not remember the combined push of ${branch}: ${firstLine(cause)}`);
  }
}

export interface PushPlanArtifactsOptions {
  /** A person asked for it, so a large drift is combined too. */
  readonly byPerson?: boolean;
}

/**
 * Push the plan-artifact commits a verb just made on the plan home's branch
 * (PAN-3923). Project-level artifacts such as the backlog sequence are
 * committed on `main` in the operator's checkout; unpushed, local main drifts
 * ahead of origin and the next release needs a rebase.
 *
 * It refuses outright when the branch holds a merge commit over its upstream.
 * Otherwise it only ever replays the commits upstream actually lacks: a
 * cherry-pick-equivalence check drops any local commit whose patch already
 * landed on upstream under a different sha (a squash merge of a prior push),
 * so replaying never produces an empty duplicate. It pushes only when every
 * remaining commit touches `.pan/` alone, so an unrelated local commit never
 * rides along. When origin has moved, it replays the remaining commits onto
 * the fetched upstream with git plumbing (the operator's checkout is usually
 * dirty, so a working-tree rebase would refuse), pushes the replayed tip, and
 * moves the branch onto it with `reset --keep`, which carries uncommitted
 * work across. If every local commit already landed, or the replay turns out
 * to be a no-op, it self-heals by moving the branch onto upstream without
 * pushing. When a commit conflicts, both sides are combined by content instead
 * (PAN-4166, `combineOnto`), and the old tip stays under a backup ref; a large
 * drift is held for a person. It never forces, never skips hooks, and reports a
 * reason instead of throwing.
 */
export async function pushPlanArtifacts(cwdInput: string, options: PushPlanArtifactsOptions = {}): Promise<PushPlanArtifactsResult> {
  const cwd = resolve(cwdInput);
  const result = await pushOrSkip(cwd, options);
  await rememberPlanPushStop(cwd, result.pushed || result.skipped ? null : { why: result.plain ?? null, details: result.reason });
  return result;
}

async function pushOrSkip(cwd: string, options: PushPlanArtifactsOptions): Promise<PushPlanArtifactsResult> {
  let branch: string;
  let upstream: string;
  try {
    branch = await git(cwd, ['symbolic-ref', '--short', 'HEAD']);
  } catch {
    return { pushed: false, skipped: true, reason: 'HEAD is detached' };
  }
  try {
    upstream = await git(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  } catch {
    return { pushed: false, skipped: true, reason: `${branch} has no upstream` };
  }
  const remote = await git(cwd, ['config', '--get', `branch.${branch}.remote`]).catch(() => upstream.split('/')[0]);
  const target = await git(cwd, ['config', '--get', `branch.${branch}.merge`]).catch(() => `refs/heads/${branch}`);

  const place = async () => placeOfRemote(await git(cwd, ['config', '--get', `remote.${remote}.url`]).catch(() => ''));

  try {
    await git(cwd, ['fetch', '--quiet', remote]);
  } catch (cause) {
    return { pushed: false, skipped: false, reason: `could not fetch ${remote}: ${firstLine(cause)}`, plain: `${await place()} could not be reached` };
  }

  const selfHeal = async (onto: string): Promise<PushPlanArtifactsResult> => {
    const result = await followTip(cwd, head, onto);
    if (!result.moved) {
      const reason = result.headMoved
        ? `${branch} moved meanwhile; run git pull --rebase in ${cwd}`
        : `could not move ${branch} onto ${upstream} (${result.cause}); run git pull --rebase in ${cwd}`;
      const plain = result.headMoved ? 'something else was saved at the same moment' : 'another change on this computer is in the way';
      return { pushed: false, skipped: false, reason, plain };
    }
    return {
      pushed: false,
      skipped: true,
      reason: `${branch} was already on ${upstream}; moved ${branch} onto it`,
      ...(result.backedUp ? { backedUp: result.backedUp } : {}),
    };
  };

  let head: string;
  let onto: string;
  let pending: string[];
  try {
    head = await git(cwd, ['rev-parse', 'HEAD']);
    onto = await git(cwd, ['rev-parse', upstream]);
    const local = (await git(cwd, ['rev-list', '--reverse', `${onto}..${head}`])).split('\n').filter(Boolean);
    if (local.length === 0) return { pushed: false, skipped: true, reason: `${branch} is not ahead of ${upstream}` };

    const merges = (await git(cwd, ['rev-list', '--merges', `${onto}..${head}`])).split('\n').filter(Boolean);
    if (merges.length > 0) {
      return {
        pushed: false,
        skipped: false,
        reason: `${branch} has merge commits over ${upstream}; not replaying them, push ${branch} by hand`,
        plain: `this computer also has other work that ${await place()} does not have yet`,
      };
    }

    pending = (
      await git(cwd, ['rev-list', '--reverse', '--cherry-pick', '--right-only', '--no-merges', `${onto}...${head}`])
    )
      .split('\n')
      .filter(Boolean);
    if (pending.length === 0) return await selfHeal(onto);

    const touched = (await git(cwd, ['log', '--no-walk', '--format=', '--name-only', ...pending])).split('\n').filter(Boolean);
    const unrelated = [...new Set(touched.filter((path) => !path.startsWith('.pan/')))];
    if (unrelated.length > 0) {
      const sample = unrelated.slice(0, 3).join(', ') + (unrelated.length > 3 ? ', …' : '');
      return {
        pushed: false,
        skipped: false,
        reason: `${branch} has unpushed commits outside .pan/ (${sample}); not pushing them, push ${branch} by hand`,
        plain: `this computer also has other work that ${await place()} does not have yet`,
      };
    }

    // The card promises it before a person presses the button; a verb needs it only when it combines.
    if (options.byPerson) await backUpTip(cwd, head);

    if ((await git(cwd, ['merge-base', onto, head])) === onto) {
      await git(cwd, ['push', '--quiet', remote, `${head}:${target}`], PAN_GIT_OP);
      return { pushed: true, sha: head, rebased: false };
    }
  } catch (cause) {
    return { pushed: false, skipped: false, reason: `could not push to ${upstream}: ${firstLine(cause)}`, plain: `${await place()} did not take the changes` };
  }

  // Origin moved: replay the plan-artifact commits it lacks onto it without
  // touching the working tree, then push the replayed tip.
  let tip = onto;
  let replayed = false;
  let combined: { readonly warnings: readonly string[] } | undefined;
  const warned = () => (combined?.warnings.length ? combined.warnings.join('; ') : undefined);
  try {
    for (const commit of pending) {
      let tree: string;
      try {
        tree = (await git(cwd, ['merge-tree', '--write-tree', `--merge-base=${commit}^`, tip, commit])).split('\n')[0];
      } catch {
        const conflict = `${commit.slice(0, 10)} conflicts with ${upstream}`;
        const oldest = Date.parse(await git(cwd, ['log', '-1', '--format=%cI', pending[0]]));
        if (!options.byPerson && (pending.length > MAX_UNATTENDED_COMMITS || Date.now() - oldest > MAX_UNATTENDED_AGE_MS)) {
          return {
            pushed: false,
            skipped: false,
            held: true,
            reason: `${conflict}, and ${pending.length} commit(s) wait since ${new Date(oldest).toISOString().slice(0, 10)}; a person must repair ${branch}, with the button under Needs you in the dashboard or by hand (docs/BACKLOG-SEQUENCING.md, "When both sides changed")`,
            plain: 'the same list was changed in two places',
          };
        }
        const result = await combineOnto(cwd, await combineBase(cwd, branch, head, onto), head, onto, pending.length);
        if (!result.combined) {
          return { pushed: false, skipped: false, reason: `${conflict}: ${result.reason}; merge ${upstream} into ${branch} by hand`, plain: result.plain };
        }
        await backUpTip(cwd, head);
        combined = { warnings: result.warnings };
        tip = result.tip;
        replayed = tip !== onto;
        break;
      }
      // The patch already landed under a different sha (e.g. a squash merge):
      // replaying it here would produce an empty, duplicate commit.
      if (tree === (await git(cwd, ['rev-parse', `${tip}^{tree}`]))) continue;
      const [name, email, date, ...body] = (await git(cwd, ['log', '-1', '--format=%an%n%ae%n%aI%n%B', commit])).split('\n');
      tip = await git(cwd, ['commit-tree', tree, '-p', tip, '-m', body.join('\n')], {
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_AUTHOR_DATE: date,
      });
      replayed = true;
    }
    if (!replayed) {
      const healed = await selfHeal(onto);
      if (!combined || healed.pushed || !healed.skipped) return healed;
      const warning = warned();
      return {
        ...healed,
        reason: `${upstream} has the newer planning files, so ${pending.length} local commit(s) added nothing; moved ${branch} onto it`,
        ...(warning ? { warning } : {}),
      };
    }
    await git(cwd, ['push', '--quiet', remote, `${tip}:${target}`], PAN_GIT_OP);
  } catch (cause) {
    return { pushed: false, skipped: false, reason: `could not push to ${upstream}: ${firstLine(cause)}`, plain: `${await place()} did not take the changes` };
  }

  // The replayed commits are on the remote. Move the branch onto them only if
  // nothing committed meanwhile; `reset --keep` refuses rather than overwrite
  // an uncommitted change to a file the move would touch.
  const follow = `run git pull --rebase in ${cwd}`;
  const result = await followTip(cwd, head, tip);
  if (!result.moved) {
    if (combined) await rememberCombined(cwd, branch, head, tip);
    const warning = result.headMoved
      ? `pushed, but ${branch} moved meanwhile; ${follow}`
      : `pushed, but could not move ${branch} onto the pushed commits (${result.cause}); ${follow}`;
    return { pushed: true, sha: tip, rebased: true, warning: [warned(), warning].filter(Boolean).join('; ') };
  }
  const warning = warned();
  return { pushed: true, sha: tip, rebased: true, ...(warning ? { warning } : {}), ...(result.backedUp ? { backedUp: result.backedUp } : {}) };
}
