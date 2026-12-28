/**
 * Real git + store wiring for the UAT generation engine (PAN-1737).
 *
 * Generation worktrees are PERSISTENT under `<projectRoot>/workspaces/` — the
 * live UAT stack serves from them, and the deterministic daily folder name yields the Traefik
 * host (`uat-<label>-<codename>-<mmdd>.overdeck.localhost`) via the standard
 * FEATURE_FOLDER devcontainer template.
 *
 * Pure I/O — exercised live; the orchestrator (uat-generation-engine.ts) holds
 * the tested logic.
 */
import { execFile } from 'child_process';
import { rm } from 'fs/promises';
import { isAbsolute, relative, resolve, sep } from 'path';
import { promisify } from 'util';
import { hostGitEnv } from '../git/folder-git.js';
import {
  insertUatGeneration,
  listUatGenerationNames,
  listUatGenerations,
  updateUatGeneration,
} from '../overdeck/merge-sync.js';
import { deleteLocalBranch } from '../git/branch-delete.js';
import { operatorPushRefusal } from '../projects/push-policy.js';
import { isBookkeepingOnlyMove, parseGitPathList } from './bookkeeping-paths.js';
import type { GenerationGitDeps, GenerationStorePort } from './uat-generation-engine.js';
import type { PolyrepoRepoGit } from './uat-polyrepo-engine.js';
import type { ResolvedProjectRepo } from '../project-repos.js';
import { throughGitDoor } from '../network/git-network.js';
import { isRallyId } from '../issue-id-pattern.js';

const execFileAsync = promisify(execFile);

/**
 * PAN-5966: every git call here is bounded. The reconciler's single-flight
 * holds a project until its tick settles, and the tick now also runs while
 * the train is off, so one hung fetch must not stall the project forever.
 * Generous, because assembly merges and pushes whole batches.
 */
export const GIT_CALL_TIMEOUT_MS = 10 * 60_000;
const runGit = async (args: string[], cwd: string) =>
  execFileAsync('git', args, { cwd, env: await hostGitEnv(cwd), maxBuffer: 16 * 1024 * 1024, timeout: GIT_CALL_TIMEOUT_MS });
/** PAN-7396: the reads of every reconcile tick. Assembly by hand runs in the operator's lane. */
const runRemoteGit = (args: string[], cwd: string) => throughGitDoor(cwd, args, () => runGit(args, cwd));

/** PAN-5966: cleanup git calls get a tighter bound; a branch delete is quick or stuck. */
export const CLEANUP_GIT_TIMEOUT_MS = 60_000;
// LC_ALL=C: removeOrAlreadyGone matches git's English messages.
const runCleanupGit = (args: string[], cwd: string) =>
  execFileAsync('git', args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout: CLEANUP_GIT_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } });

/**
 * What git prints when the thing a cleanup step removes is already gone.
 * PAN-5995: `worktree` is git's exact LC_ALL=C line for a path that is not a
 * registered worktree (`fatal: '<path>' is not a working tree`), so any other
 * failure that merely mentions a missing file still rejects.
 */
export const ALREADY_GONE = {
  worktree: /^fatal: '.*' is not a working tree$/m,
  remoteBranch: /remote ref does not exist/i,
} as const;

/**
 * PAN-5966: one cleanup step. Succeeds when git succeeds or reports the
 * target already gone; anything else — a refused push, an auth failure, a
 * timeout kill — rejects, so cleanup leaves `cleanedAt` unset and the next
 * tick retries. Leaked origin `uat/*` branches are what #5966 is about.
 */
export async function removeOrAlreadyGone(
  args: string[],
  cwd: string,
  gone: RegExp,
  run: (args: string[], cwd: string) => Promise<unknown> = runCleanupGit,
): Promise<void> {
  try {
    await run(args, cwd);
  } catch (err) {
    const e = err as { stderr?: unknown; killed?: unknown; message?: unknown };
    const stderr = typeof e.stderr === 'string' ? e.stderr : '';
    if (e.killed !== true && gone.test(stderr)) return;
    const detail = (stderr.trim().split('\n').pop() || (typeof e.message === 'string' ? e.message : String(err))).trim();
    throw new Error(`git ${args.join(' ')} failed${e.killed === true ? ' (timed out)' : ''}: ${detail}`);
  }
}

/**
 * PAN-6734: delete a local generation branch without `git branch -D`, which replaces the
 * repository's shared config file. An absent branch is already gone; a branch a worktree still
 * has checked out rejects, as `branch -D` did, so the next tick retries.
 */
export async function deleteLocalBranchOrGone(
  repoPath: string,
  branch: string,
  remove: typeof deleteLocalBranch = deleteLocalBranch,
): Promise<void> {
  let outcome: Awaited<ReturnType<typeof deleteLocalBranch>>;
  try {
    outcome = await remove(repoPath, branch, { force: true });
  } catch (err) {
    throw new Error(`deleting local branch ${branch} failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }
  if (outcome === 'checked-out') throw new Error(`deleting local branch ${branch} failed: a worktree has it checked out`);
}

/** A full or abbreviated commit SHA — the only base a git range may be built from. */
const GIT_SHA = /^[0-9a-f]{7,40}$/i;

/**
 * Validate a branch name against its expected namespace.
 *
 * `feature` accepts a CONFIGURED prefix, not a hardcoded `feature/`: a member
 * repo may set `branch_prefix: feat/`, and rejecting that made every one of its
 * contributions throw and get held out. The character class is unchanged, so
 * shell metacharacters and path traversal are still refused.
 */
export function safeBranchName(
  branchName: string,
  prefix: 'feature' | 'uat',
  featurePrefix = 'feature/',
): string {
  const namespace = prefix === 'uat' ? 'uat/' : featurePrefix;
  const escaped = namespace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}[A-Za-z0-9][A-Za-z0-9._-]*$`);
  if (!pattern.test(branchName)) {
    throw new Error(`unsafe ${prefix} branch name: ${branchName}`);
  }
  return branchName;
}

export function safeGenerationWorktreePath(projectRoot: string, worktreePath: string): string {
  const workspacesRoot = resolve(projectRoot, 'workspaces');
  const target = resolve(worktreePath);
  const rel = relative(workspacesRoot, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`unsafe UAT worktree path outside project workspaces: ${worktreePath}`);
  }
  // PAN-5966: a generation folder is `uat-<name>` (generationFolderName of a
  // `uat/` branch). Anything else under workspaces/ — a `feature-*` workspace
  // above all — is never a UAT path, and cleanup removes these recursively.
  if (!/^uat-[A-Za-z0-9]/.test(rel.split(sep)[0] ?? '')) {
    throw new Error(`unsafe UAT worktree path: not a uat-* generation folder: ${worktreePath}`);
  }
  return target;
}

/** Store port backed by uat-generations-db. */
export function buildUatGenerationStore(): GenerationStorePort {
  return {
    insert: (gen) => { insertUatGeneration(gen); },
    update: (name, patch) => { updateUatGeneration(name, patch); },
    listNames: () => listUatGenerationNames(),
    listChain: (projectRoot, statuses) =>
      listUatGenerations({ projectRoot, ...(statuses ? { statuses } : {}) }),
  };
}

export interface UatGenerationGitDepsOptions {
  /**
   * Root whose `workspaces/` directory may hold the worktree. Defaults to
   * `projectRoot`. A polyrepo member repo runs git in its own git root but
   * places its worktree under the WRAPPER project's `workspaces/`, so the two
   * roots differ and the path check has to be told which one governs.
   */
  workspacesRoot?: string;
  /** Branch the generation is cut from and merged back into. Defaults to `main`. */
  targetBranch?: string;
  /**
   * Namespace this repo's FEATURE branches live in, e.g. `feat/`. Defaults to
   * `feature/`. Comes from the repo's configured `branch_prefix`; a mismatch
   * makes every contribution fail validation and get held out.
   */
  featureBranchPrefix?: string;
}

/**
 * Git deps for one assembly run. The worktree path is bound on createWorktree
 * and reused by the merge/push operations that follow.
 */
export function buildUatGenerationGitDeps(
  projectRoot: string,
  options: UatGenerationGitDepsOptions = {},
): GenerationGitDeps {
  let worktreePath = '';
  const workspacesRoot = options.workspacesRoot ?? projectRoot;
  const targetBranch = options.targetBranch ?? 'main';
  const originTarget = `origin/${targetBranch}`;
  const featurePrefix = options.featureBranchPrefix ?? 'feature/';
  // PAN-7128: the issues merged into this generation, so its push can refuse an operator-push issue.
  const mergedIssues = new Set<string>();

  return {
    fetchMain: async () => {
      await runRemoteGit(['fetch', 'origin', targetBranch], projectRoot);
      const { stdout } = await runGit(['rev-parse', originTarget], projectRoot);
      return stdout.trim();
    },

    createWorktree: async (branchName, path) => {
      const safeBranch = safeBranchName(branchName, 'uat');
      worktreePath = safeGenerationWorktreePath(workspacesRoot, path);
      // A leftover worktree at this path means a previous assembly of the SAME
      // name crashed mid-build (names are collision-checked) — reclaim it.
      await runGit(['worktree', 'remove', '--force', worktreePath], projectRoot).catch(() => {});
      await runGit(['worktree', 'prune'], projectRoot).catch(() => {});
      await runGit(['worktree', 'add', '--no-track', '-B', safeBranch, worktreePath, originTarget], projectRoot);
    },

    branchHeadSha: async (branch) => {
      const safeBranch = safeBranchName(branch, 'feature', featurePrefix);
      const tryRef = async (ref: string) => (await runGit(['rev-parse', ref], projectRoot)).stdout.trim();
      return tryRef(`origin/${safeBranch}`).catch(() => tryRef(safeBranch));
    },

    isBranchContainedInMain: async (branch) => {
      const safeBranch = safeBranchName(branch, 'uat');
      const ref = await runGit(['rev-parse', '--verify', `origin/${safeBranch}`], projectRoot)
        .then(() => `origin/${safeBranch}`)
        .catch(() => safeBranch);
      return runGit(['merge-base', '--is-ancestor', ref, originTarget], projectRoot)
        .then(() => true)
        .catch(() => false);
    },

    isBookkeepingOnlyBaseMove: async ({ fromSha, toSha, batchBranch }) => {
      if (!GIT_SHA.test(fromSha) || !GIT_SHA.test(toSha)) return false;
      // A rewound main gives an empty range that would pass vacuously.
      const ancestor = await runGit(['merge-base', '--is-ancestor', fromSha, toSha], projectRoot)
        .then(() => true)
        .catch(() => false);
      if (!ancestor) return false;
      // Per commit, not the net diff: a code change and its revert still count.
      // --no-renames lists both sides of a move out of src/ into .pan/.
      const { stdout: touched } = await runGit(
        ['log', '--no-renames', '--diff-merges=first-parent', '--name-only', '--format=', `${fromSha}..${toSha}`],
        projectRoot,
      );
      let batchFiles: string[] = [];
      if (batchBranch) {
        const safeBranch = safeBranchName(batchBranch, 'uat');
        const ref = await runGit(['rev-parse', '--verify', `origin/${safeBranch}`], projectRoot)
          .then(() => `origin/${safeBranch}`)
          .catch(() => safeBranch);
        const { stdout } = await runGit(['diff', '--no-renames', '--name-only', `${fromSha}..${ref}`], projectRoot);
        batchFiles = parseGitPathList(stdout);
      }
      return isBookkeepingOnlyMove(parseGitPathList(touched), batchFiles);
    },

    mergeBranch: async (featureBranch, sha) => {
      // Prefer the origin ref — feature branches are pushed by work agents and
      // the local ref may lag.
      const safeFeatureBranch = safeBranchName(featureBranch, 'feature', featurePrefix);
      const issueSuffix = safeFeatureBranch.slice(featurePrefix.length);
      if (isRallyId(issueSuffix) || /^[a-z]+-\d+$/i.test(issueSuffix)) mergedIssues.add(issueSuffix.toUpperCase());
      const originRef = `origin/${safeFeatureBranch}`;
      // PAN-5786: a pinned commit (the reviewed head) is merged by its SHA, so a
      // push after the reviewed-head check cannot change what lands.
      if (sha !== undefined && !GIT_SHA.test(sha)) return { ok: false as const, conflict: false, reason: `not a commit SHA: ${sha.slice(0, 80)}` };
      const ref = sha ?? await runGit(['rev-parse', '--verify', originRef], worktreePath)
        .then(() => originRef)
        .catch(() => safeFeatureBranch);
      try {
        // --no-ff (PAN-5269): a feature that already contains the base would
        // otherwise fast-forward, so the uat branch would point at an existing
        // feature commit and GitHub would run no `uat/**` push CI for it.
        await runGit(['merge', '--no-ff', '--no-edit', ...(sha ? ['-m', `Merge branch '${safeFeatureBranch}' at ${sha.slice(0, 12)}`] : []), ref], worktreePath);
        return { ok: true as const };
      } catch (err) {
        const { stdout } = await runGit(['ls-files', '-u'], worktreePath).catch(() => ({ stdout: '' }));
        const conflict = stdout.trim().length > 0;
        // Leave the worktree mid-conflict — the engine decides whether the
        // assembly agent gets a shot before aborting.
        return {
          ok: false as const,
          conflict,
          reason: err instanceof Error ? (err.message.split('\n')[0] ?? 'merge failed') : String(err),
        };
      }
    },

    abortMerge: async () => {
      await runGit(['merge', '--abort'], worktreePath).catch(() => {});
    },

    push: async (branchName) => {
      // PAN-7128: a UAT branch carries every merged feature's commits, and only the operator pushes an operator-push issue's.
      for (const issueId of mergedIssues) {
        const refusal = operatorPushRefusal(issueId);
        if (refusal) throw new Error(refusal);
      }
      // No `-u` (PAN-6734): it replaces the shared config file, and nothing reads this branch's
      // upstream. `--force-with-lease` leases against origin's remote-tracking ref, not the upstream.
      await runGit(['push', '--force-with-lease', 'origin', safeBranchName(branchName, 'uat')], worktreePath);
    },

    /**
     * Flyway migrations tracked at a ref, for the union lint (PAN-3166). Reads
     * the ref rather than a worktree so a candidate can be linted before it is
     * merged.
     *
     * Feature branches resolve origin-first for the same reason mergeBranch
     * prefers it — work agents push, and the local ref may lag. The GENERATION
     * branch resolves locally only: its name is deterministic per day and
     * force-pushed, so `origin/uat/…` can still hold yesterday's tree while the
     * local ref is the one assembly just cut.
     */
    listMigrationFiles: async (ref) => {
      const safeRef = safeRefName(ref);
      const resolved = safeRef.startsWith('uat/')
        ? safeRef
        : await runGit(['rev-parse', '--verify', `origin/${safeRef}`], projectRoot)
            .then(() => `origin/${safeRef}`)
            .catch(() => safeRef);
      const { stdout } = await runGit(['ls-tree', '-r', '--name-only', resolved], projectRoot);
      return stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((path) => /(^|\/)V\d[\w.]*__.+\.sql$/i.test(path));
    },

    /** One migration's SQL at a ref, so the lint can see what it touches. */
    readMigrationFile: async (ref, path) => {
      const safeRef = safeRefName(ref);
      const resolved = safeRef.startsWith('uat/')
        ? safeRef
        : await runGit(['rev-parse', '--verify', `origin/${safeRef}`], projectRoot)
            .then(() => `origin/${safeRef}`)
            .catch(() => safeRef);
      const { stdout } = await runGit(['show', `${resolved}:${safeRepoPath(path)}`], projectRoot);
      return stdout;
    },

    /**
     * Renumber migrations on the generation branch and commit. `git mv` keeps
     * the rename visible in history, and the commit lands on the branch that
     * promotes to main — so what the operator UATs is exactly what ships.
     */
    renameMigrations: async (renames, message) => {
      if (!worktreePath) throw new Error('renameMigrations before createWorktree');
      for (const { from, to } of renames) {
        await runGit(['mv', safeRepoPath(from), safeRepoPath(to)], worktreePath);
      }
      await runGit(['commit', '--no-verify', '-m', message], worktreePath);
      const { stdout } = await runGit(['rev-parse', 'HEAD'], worktreePath);
      return stdout.trim();
    },
  };
}

/**
 * A repo-relative path safe to hand to git: no leading dash (git would read it
 * as a flag), no absolute path, no traversal out of the repo.
 */
function safeRepoPath(path: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(path) || path.includes('..')) {
    throw new Error(`unsafe repo path: ${path}`);
  }
  return path;
}

/**
 * A ref safe to pass as a git argument: no leading dash (which git would read
 * as a flag), no path traversal, no shell metacharacters. Accepts both `uat/…`
 * and any configured feature namespace, so the union lint can read either.
 */
function safeRefName(ref: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes('..')) {
    throw new Error(`unsafe git ref: ${ref}`);
  }
  return ref;
}

/**
 * The namespace part of a configured source branch: `feat/min-1` -> `feat/`.
 *
 * Exported because EVERY construction of the feature-branch adapter must use
 * the same namespace — assembly and the reconciler's anchor path both build one,
 * and a mismatch makes the reconciler reject a branch assembly just accepted.
 */
export function featureNamespaceOf(sourceBranch: string): string {
  const slash = sourceBranch.lastIndexOf('/');
  return slash >= 0 ? sourceBranch.slice(0, slash + 1) : 'feature/';
}

/**
 * Per-repo git deps for a polyrepo assembly, keyed by repoKey (PAN-3093).
 * Each repo runs git in its own root but writes its worktree under the wrapper
 * project's `workspaces/`, and cuts from its own configured target branch.
 */
export function buildPolyrepoGitDeps(
  repos: readonly ResolvedProjectRepo[],
  /** Containment-only callers include read-only repos recorded on old generations. */
  options: { includeReadOnly?: boolean } = {},
): Map<string, PolyrepoRepoGit> {
  return new Map(
    repos
      // A repo configured `readonly: true` (required === false) is never a
      // write target. Assembly uses the default filter; terminal containment
      // opts in because historical generations can record read-only repos.
      .filter((repo) => repo.required || options.includeReadOnly)
      .map((repo) => {
        let worktreePath = '';
        let generationBranch = '';
        const base = buildUatGenerationGitDeps(repo.repoPath, {
          workspacesRoot: repo.projectPath,
          targetBranch: repo.targetBranch,
          // From this repo's own configured branch_prefix.
          featureBranchPrefix: featureNamespaceOf(repo.sourceBranch),
        });

        const git: PolyrepoRepoGit = {
          ...base,
          createWorktree: async (branchName, path) => {
            await base.createWorktree(branchName, path);
            generationBranch = safeBranchName(branchName, 'uat');
            worktreePath = safeGenerationWorktreePath(repo.projectPath, path);
          },
          generationHeadSha: async () =>
            (await runGit(['rev-parse', 'HEAD'], worktreePath)).stdout.trim(),
          /**
           * Undo the merges applied since `sha` by re-pointing the generation
           * branch at it. `git reset --hard` is forbidden repo-wide, and
           * `checkout -B` reaches the same state: the branch moves, the
           * worktree follows, and nothing outside this throwaway branch moves.
           */
          resetGenerationTo: async (sha) => {
            if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`unsafe rollback sha: ${sha}`);
            if (!generationBranch) throw new Error('rollback before createWorktree');
            await runGit(['checkout', '--no-track', '-B', generationBranch, sha], worktreePath);
          },
        };
        return [repo.repoKey, git] as const;
      }),
  );
}

/**
 * Union of uat/* branches across every member repo. A generation name collides
 * if ANY member repo already has it, since the name is shared across repos.
 */
export async function listRemoteUatBranchesMulti(
  repos: readonly ResolvedProjectRepo[],
): Promise<string[]> {
  const perRepo = await Promise.all(repos.map((repo) => listRemoteUatBranches(repo.repoPath)));
  return [...new Set(perRepo.flat())];
}

/** Branch names currently present on origin under uat/* — naming collision input. */
export async function listRemoteUatBranches(projectRoot: string): Promise<string[]> {
  const { stdout } = await runRemoteGit(['ls-remote', '--heads', 'origin', 'uat/*'], projectRoot).catch(() => ({ stdout: '' }));
  return stdout
    .split('\n')
    .map((line) => line.split('\t')[1] ?? '')
    .filter((ref) => ref.startsWith('refs/heads/'))
    .map((ref) => ref.slice('refs/heads/'.length));
}

/** PAN-5995: a residue-sweep repo key is one plain path segment: no `/`, no `\`, no `..`, not empty. */
export function isSafeResidueRepoKey(repoKey: string): boolean {
  return repoKey !== '' && !/[/\\]/.test(repoKey) && !repoKey.includes('..');
}

/**
 * Polyrepo cleanup deps (PAN-3093). Each member repo owns its own worktree and
 * branch, and the wrapper folder holds them all.
 *
 * `removeGenerationResidue` also deletes the generation branch from EVERY
 * configured member repo, not just the ones the generation recorded: a global
 * hold-out can drop a repo after its branch was already created locally. That
 * branch is never pushed, but it would linger. Deleting a branch that does not
 * exist is a no-op, so the sweep is safe.
 */
export function buildPolyrepoCleanupGit(
  repos: readonly ResolvedProjectRepo[],
  projectPath: string,
): {
  removeWorktree(worktreePath: string): Promise<void>;
  deleteBranch(branchName: string): Promise<void>;
  removeRepoArtifacts(repo: { repoKey: string; repoPath: string; branch: string; worktreePath: string }): Promise<void>;
  removeGenerationResidue(
    generation: { name: string; worktreePath: string },
    recordedRepoKeys?: readonly string[],
  ): Promise<void>;
} {
  // Cleanup deletes branches locally AND on the remote, so a read-only repo must
  // be excluded here for the same reason it is excluded from assembly.
  const writable = repos.filter((repo) => repo.required);
  const byKey = new Map(writable.map((r) => [r.repoKey, r]));

  const deleteBranchIn = async (repoPath: string, branchName: string) => {
    const safeBranch = safeBranchName(branchName, 'uat');
    await deleteLocalBranchOrGone(repoPath, safeBranch);
    await removeOrAlreadyGone(['push', 'origin', '--delete', safeBranch], repoPath, ALREADY_GONE.remoteBranch);
  };

  return {
    // Unused on the polyrepo path (removeRepoArtifacts supersedes them) but the
    // deps contract still requires them.
    removeWorktree: async () => {},
    deleteBranch: async () => {},

    removeRepoArtifacts: async (repo) => {
      // Unknown key here means the repo is not in the writable set — refuse
      // rather than fall back to the caller-supplied path.
      const configured = byKey.get(repo.repoKey);
      if (!configured) {
        throw new Error(`[uat-cleanup] refusing to mutate non-writable or unknown repo: ${repo.repoKey}`);
      }
      const repoPath = configured.repoPath;
      const safePath = safeGenerationWorktreePath(projectPath, repo.worktreePath);
      await removeOrAlreadyGone(['worktree', 'remove', '--force', safePath], repoPath, ALREADY_GONE.worktree);
      await runCleanupGit(['worktree', 'prune'], repoPath).catch(() => {});
      await deleteBranchIn(repoPath, repo.branch);
    },

    removeGenerationResidue: async (generation, recordedRepoKeys = []) => {
      // Only repos the generation did NOT record: removeRepoArtifacts already
      // deleted the branch for every recorded repo, and repeating it costs a
      // full remote handshake per repo before its expected failure.
      const recorded = new Set(recordedRepoKeys);
      const swept = writable.filter((repo) => !recorded.has(repo.repoKey));
      // PAN-5995: a repo key names a folder inside the generation folder. A key
      // such as `../uat-other` would still pass the uat-* path check and reach
      // a sibling generation, so refuse the sweep before any git call.
      const unsafe = swept.filter((repo) => !isSafeResidueRepoKey(repo.repoKey));
      if (unsafe.length > 0) {
        throw new Error(`[uat-cleanup] refusing residue sweep: unsafe repo key(s): ${unsafe.map((r) => JSON.stringify(r.repoKey)).join(', ')}`);
      }
      for (const repo of swept) {
        // A failed assembly can leave an unrecorded worktree with the branch
        // checked out; remove it first, or `branch -D` fails every tick.
        const leftover = safeGenerationWorktreePath(projectPath, `${generation.worktreePath}/${repo.repoKey}`);
        await removeOrAlreadyGone(['worktree', 'remove', '--force', leftover], repo.repoPath, ALREADY_GONE.worktree);
        await runCleanupGit(['worktree', 'prune'], repo.repoPath).catch(() => {});
        await deleteBranchIn(repo.repoPath, generation.name);
      }
      // Validate before deleting: this is a recursive removal, and the check
      // refuses anything outside <projectPath>/workspaces.
      const safeFolder = safeGenerationWorktreePath(projectPath, generation.worktreePath);
      await rm(safeFolder, { recursive: true, force: true });
    },
  };
}

/** Cleanup deps: remove a generation worktree and delete its branch everywhere. */
export function buildUatGenerationCleanupGit(projectRoot: string): {
  removeWorktree(worktreePath: string): Promise<void>;
  deleteBranch(branchName: string): Promise<void>;
} {
  return {
    removeWorktree: async (path) => {
      const safePath = safeGenerationWorktreePath(projectRoot, path);
      await removeOrAlreadyGone(['worktree', 'remove', '--force', safePath], projectRoot, ALREADY_GONE.worktree);
      await runCleanupGit(['worktree', 'prune'], projectRoot).catch(() => {});
    },
    deleteBranch: async (branchName) => {
      const safeBranch = safeBranchName(branchName, 'uat');
      await deleteLocalBranchOrGone(projectRoot, safeBranch);
      await removeOrAlreadyGone(['push', 'origin', '--delete', safeBranch], projectRoot, ALREADY_GONE.remoteBranch);
    },
  };
}
