/**
 * UAT generation assembly engine (PAN-1737: UAT batch trains).
 *
 * Builds one *generation* — a deterministic-per-day `uat/<label>-<codename>-<MMDD>` branch
 * off current main containing as many ready features as possible, merged in
 * queue order, with cross-feature conflicts resolved on the branch by the
 * injected `resolveConflict` hook (the assembly agent). A feature whose
 * conflict cannot be resolved is *held out* with a human-readable reason and
 * assembly continues — a single bad merge never blocks the batch.
 *
 * Each rebuild for the same label/day force-resets the same branch + persistent
 * worktree under `<projectRoot>/workspaces/`, keeping one authoritative current
 * UAT candidate instead of proliferating stale branches.
 *
 * Pure orchestrator: all git and store I/O is injected (see
 * uat-generation-deps.ts for the real wiring), so every path — happy,
 * conflict-resolved, held-out, failed — is unit-testable with fake deps.
 */
import type { BaseMove } from './bookkeeping-paths.js';
import { makeUniqueUatCandidateName } from './uat-candidate-name.js';
import { isUatGenerationPartiallyPromoted, isUatGenerationPromoting } from './uat-promote-inflight.js';
import {
  applyUnionLintPlan,
  planUnionLint,
  plannedFiles,
  seedUnionLedger,
} from './uat-union-lint.js';
import type { PolyrepoRepoContribution } from '../flywheel-merge-order.js';
import type {
  UatGeneration,
  UatGenerationMember,
  UatGenerationRepo,
  UatGenerationStatus,
} from '../overdeck/merge-sync.js';

/** A feature eligible for bundling, in merge-queue order. */
export interface ReadyFeature {
  issueId: string;
  title: string;
  /** Feature branch, e.g. feature/pan-1704. */
  branch: string;
  pr?: number;
  prUrl?: string;
  /** Issue ids this feature's changed files overlap with (from computeMergeQueue). */
  conflictsWith?: readonly string[];
  /**
   * Member repos this feature actually has a branch in (polyrepo only; the
   * monorepo ready set omits it). Populated by
   * computePolyrepoMergeQueueFromCandidates — the polyrepo engine merges only
   * these repos and skips the rest.
   */
  repoContributions?: readonly PolyrepoRepoContribution[];
}

/** Context handed to the conflict-resolution hook while the merge is mid-conflict. */
export interface ConflictContext {
  feature: ReadyFeature;
  /** Members already merged onto the branch, in order. */
  mergedIssueIds: readonly string[];
  /** The already-merged members this feature is known to overlap with. */
  conflictingIssueIds: readonly string[];
  branchName: string;
  worktreePath: string;
  /**
   * Member repo this conflict occurred in (polyrepo assembly only). Absent for
   * monorepo assembly. The hook already works purely on `worktreePath`, so
   * per-repo worktrees scope it automatically — this only names the repo in the
   * prompt and logs so an operator can tell which one blocked.
   */
  repoKey?: string;
}

/** Successful resolution: the hook committed the merge on the branch. */
export interface ConflictResolutionResult {
  files: string[];
  commitSha: string;
}

export interface GenerationGitDeps {
  /** `git fetch origin main` and return the origin/main head SHA. */
  fetchMain(): Promise<string>;
  /** Create or reset the generation worktree branch off origin/main. */
  createWorktree(branchName: string, worktreePath: string): Promise<void>;
  /** Head SHA of a feature branch (origin-first). */
  branchHeadSha(branch: string): Promise<string>;
  /** Whether a UAT branch tip is already contained in the target branch. */
  isBranchContainedInMain?(branch: string): Promise<boolean>;
  /**
   * PAN-5356: true when `fromSha` is an ancestor of `toSha` and every commit
   * between them touches only bookkeeping paths (`BOOKKEEPING_PATH_GLOBS`),
   * none of them a file `batchBranch` changes. Used by the reconciler, not
   * the engine. Omitted, false or a rejection all mean "the base really moved".
   */
  isBookkeepingOnlyBaseMove?(move: BaseMove): Promise<boolean>;
  /**
   * Merge a feature branch into the generation worktree. On conflict the
   * worktree is left MID-CONFLICT (the hook needs that state); the engine
   * decides whether to resolve or abort.
   */
  mergeBranch(featureBranch: string, sha?: string): Promise<
    { ok: true } | { ok: false; conflict: boolean; reason: string }
  >;
  /** `git merge --abort` in the generation worktree. */
  abortMerge(): Promise<void>;
  /** Push the generation branch to origin. */
  push(branchName: string): Promise<void>;
  /**
   * Files tracked at a git ref that the union lint cares about — today, Flyway
   * migrations (PAN-3166). Optional: deps that omit it skip the union lint
   * entirely, which is exactly the pre-PAN-3166 behaviour.
   */
  listMigrationFiles?(ref: string): Promise<string[]>;
  /** One migration's SQL at a ref, for deciding which objects it touches. */
  readMigrationFile?(ref: string, path: string): Promise<string>;
  /**
   * Rename migrations on the generation branch and commit, breaking a version
   * collision between migrations that touch disjoint objects. Returns the
   * commit SHA so the renumbering is auditable as a resolution.
   */
  renameMigrations?(renames: ReadonlyArray<{ from: string; to: string }>, message: string): Promise<string>;
}

export interface GenerationStorePort {
  /** Insert or reset the generation row at assembly start. */
  insert(gen: Omit<UatGeneration, 'createdAt' | 'updatedAt'>): void;
  update(
    name: string,
    // 'repos' is written only by the polyrepo engine; the monorepo path never
    // sets it, so its generations keep reading back as a synthesized N=1 entry.
    patch: Partial<Pick<UatGeneration, 'status' | 'baseSha' | 'members' | 'heldOut' | 'resolutions' | 'cleanedAt' | 'repos' | 'statusReason' | 'voidedBy' | 'cleanupAttempts' | 'cleanupNextAttemptAt'>>,
  ): void;
  /** Existing generation names. */
  listNames(): string[];
  listChain(projectRoot: string, statuses?: readonly UatGenerationStatus[]): UatGeneration[];
}

export interface AssembleGenerationInput {
  projectRoot: string;
  /** Project label for the codename, e.g. 'pan'. */
  label: string;
  /** ISO date; MMDD goes into the branch name. */
  dateIso: string;
  /** Ready features in merge-queue order. */
  features: readonly ReadyFeature[];
  /** Branch names (beyond the store) already present, e.g. live git refs. */
  takenBranchNames?: readonly string[];
}

export interface AssembleGenerationDeps {
  git: GenerationGitDeps;
  store: GenerationStorePort;
  /**
   * The assembly agent. Called mid-conflict; must either conclude the merge
   * with a commit (returning what it resolved) or return null to give up.
   * Absent hook = every conflict is held out.
   */
  resolveConflict?: (ctx: ConflictContext) => Promise<ConflictResolutionResult | null>;
  log?: (msg: string) => void;
}

/** Branch name → worktree folder name (slashes collapse to dashes). */
export function generationFolderName(branchName: string): string {
  return branchName.replace(/[^a-zA-Z0-9._-]+/g, '-');
}

/**
 * Assemble the next generation from the given ready set. Always returns the
 * generation row (status 'ready' or 'failed'); never throws — an unexpected
 * failure (a store write above all, PAN-3963) marks the row 'failed' at once
 * rather than stranding it in 'assembling' for the reconciler's stuck sweep.
 * On success, older 'ready' generations for the project flip to 'superseded'.
 */
export async function assembleUatGeneration(
  input: AssembleGenerationInput,
  deps: AssembleGenerationDeps,
): Promise<UatGeneration> {
  const log = deps.log ?? (() => {});

  const baseSha = await deps.git.fetchMain();
  const name = makeUniqueUatCandidateName({
    label: input.label,
    dateIso: input.dateIso,
  }, [...deps.store.listNames(), ...(input.takenBranchNames ?? [])]);
  const worktreePath = `${input.projectRoot}/workspaces/${generationFolderName(name)}`;

  deps.store.insert({
    name,
    worktreePath,
    projectRoot: input.projectRoot,
    baseSha,
    status: 'assembling',
    members: [],
    heldOut: [],
    resolutions: [],
    stackStartedAt: null,
    cleanedAt: null,
  });

  const members: UatGeneration['members'] = [];
  const heldOut: UatGeneration['heldOut'] = [];
  const resolutions: UatGeneration['resolutions'] = [];
  const finish = (status: UatGenerationStatus): UatGeneration => {
    deps.store.update(name, { status, members, heldOut, resolutions });
    return {
      name, worktreePath, projectRoot: input.projectRoot, baseSha,
      status, members, heldOut, resolutions,
      stackStartedAt: null, cleanedAt: null, createdAt: '', updatedAt: '',
    };
  };

  try {
    try {
      await deps.git.createWorktree(name, worktreePath);
    } catch (err) {
      log(`[uat-generation] ${name}: worktree creation failed: ${err instanceof Error ? err.message : String(err)}`);
      return finish('failed');
    }

    // Union lint (PAN-3166): owners come from the branch as just cut from the
    // target, so a member colliding with a migration already on main is caught
    // too; reservations cover every candidate branch, so an allocated version
    // cannot collide with one a later member already holds. A read failure here
    // fails the generation — a lint that quietly disables itself is worse than
    // none, because assembly would still report ready.
    let ledger: Awaited<ReturnType<typeof seedUnionLedger>>;
    try {
      ledger = await seedUnionLedger(deps.git, name, input.features.map((f) => f.branch));
    } catch (err) {
      log(`[uat-generation] ${name}: union lint could not read migrations: ${err instanceof Error ? err.message : String(err)} — marking failed`);
      return finish('failed');
    }

    for (const feature of input.features) {
      const mergedIssueIds = members.map((m) => m.issueId);
      const attemptedHeadSha = async () => deps.git.branchHeadSha(feature.branch).catch(() => 'unknown');
      const recordMember = async (): Promise<UatGenerationMember> => ({
        issueId: feature.issueId,
        title: feature.title,
        branch: feature.branch,
        headSha: await attemptedHeadSha(),
        mergeOrder: members.length + 1,
        ...(feature.pr !== undefined ? { pr: feature.pr } : {}),
        ...(feature.prUrl !== undefined ? { prUrl: feature.prUrl } : {}),
      });
      const holdOut = async (reason: string): Promise<void> => {
        heldOut.push({ issueId: feature.issueId, branch: feature.branch, headSha: await attemptedHeadSha(), reason });
      };

      // Union lint runs BEFORE the merge: git would take this branch cleanly
      // (the colliding migrations are different filenames), and the batch would
      // only fail at Flyway startup, long after assembly reported ready. A
      // collision between migrations touching disjoint objects is renumbered
      // after the merge lands; only a same-object collision holds the member out.
      const plan = await planUnionLint({
        git: deps.git,
        ledger,
        generationBranch: name,
        featureBranch: feature.branch,
        issueId: feature.issueId,
      });
      if (plan.disposition.kind === 'hold-out') {
        log(`[uat-generation] ${name}: holding ${feature.issueId} out — ${plan.disposition.reason}`);
        await holdOut(plan.disposition.reason);
        deps.store.update(name, { members, heldOut, resolutions });
        continue;
      }

      /**
       * Land any renumbering and record the member's (possibly renamed) files.
       * Returns false when a planned rename did not land: the branch would then
       * carry the very collision the lint exists to prevent, and this engine has
       * no post-merge rollback, so the caller abandons the generation rather than
       * publish a union known not to boot.
       */
      const settleUnionLint = async (): Promise<boolean> => {
        let applied: Awaited<ReturnType<typeof applyUnionLintPlan>>;
        try {
          applied = await applyUnionLintPlan(deps.git, plan, feature.issueId);
        } catch (err) {
          log(`[uat-generation] ${name}: renumbering ${feature.issueId} failed: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        }
        if (applied) {
          log(`[uat-generation] ${name}: renumbered ${feature.issueId} migrations — ${applied.note}`);
          resolutions.push({
            issueIds: [feature.issueId],
            files: applied.files,
            commitSha: applied.commitSha,
            kind: 'migration-renumber',
            note: applied.note,
          });
        } else if (plan.disposition.kind === 'renumber') {
          log(`[uat-generation] ${name}: ${feature.issueId} needed renumbering but no rename primitive is wired`);
          return false;
        }
        ledger?.record(plannedFiles(plan), feature.issueId);
        return true;
      };

      let result: Awaited<ReturnType<GenerationGitDeps['mergeBranch']>>;
      try {
        result = await deps.git.mergeBranch(feature.branch);
      } catch (err) {
        await deps.git.abortMerge().catch(() => {});
        await holdOut(`merge failed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
        deps.store.update(name, { members, heldOut, resolutions });
        continue;
      }

      if (result.ok) {
        if (!(await settleUnionLint())) return finish('failed');
        members.push(await recordMember());
        deps.store.update(name, { members, heldOut, resolutions });
        continue;
      }

      if (!result.conflict || !deps.resolveConflict) {
        await deps.git.abortMerge().catch(() => {});
        await holdOut(result.conflict
          ? `conflicts with ${conflictingWith(feature, mergedIssueIds).join(', ') || 'an earlier member'} — no assembly agent available`
          : result.reason);
        deps.store.update(name, { members, heldOut, resolutions });
        continue;
      }

      const conflictingIssueIds = conflictingWith(feature, mergedIssueIds);
      log(`[uat-generation] ${name}: resolving conflict ${feature.issueId} <-> ${conflictingIssueIds.join(', ') || '(unknown member)'}`);
      let resolution: ConflictResolutionResult | null = null;
      try {
        resolution = await deps.resolveConflict({
          feature,
          mergedIssueIds,
          conflictingIssueIds,
          branchName: name,
          worktreePath,
        });
      } catch (err) {
        log(`[uat-generation] ${name}: conflict agent threw: ${err instanceof Error ? err.message : String(err)}`);
        resolution = null;
      }

      if (resolution) {
        if (!(await settleUnionLint())) return finish('failed');
        members.push(await recordMember());
        resolutions.push({
          issueIds: [feature.issueId, ...conflictingIssueIds],
          files: resolution.files,
          commitSha: resolution.commitSha,
          kind: 'conflict',
        });
      } else {
        await deps.git.abortMerge().catch(() => {});
        await holdOut(`conflict with ${conflictingIssueIds.join(', ') || 'an earlier member'} could not be auto-resolved — waits for the next generation`);
      }
      deps.store.update(name, { members, heldOut, resolutions });
    }

    if (members.length === 0) {
      log(`[uat-generation] ${name}: nothing merged (${heldOut.length} held out) — marking failed`);
      return finish('failed');
    }

    try {
      await deps.git.push(name);
    } catch (err) {
      log(`[uat-generation] ${name}: push failed: ${err instanceof Error ? err.message : String(err)}`);
      return finish('failed');
    }

    // This generation is now the current one; older ready generations remain
    // testable but are no longer the freshest — flip them to superseded.
    // PAN-5995: never a partially promoted one; its promote must stay resumable.
    for (const older of deps.store.listChain(input.projectRoot, ['ready'])) {
      if (older.name !== name && !isUatGenerationPartiallyPromoted(older)) {
        deps.store.update(older.name, { status: 'superseded', statusReason: `replaced by ${name}` });
      }
    }

    log(`[uat-generation] ${name}: ready — ${members.length} member(s), ${resolutions.length} resolution(s), ${heldOut.length} held out`);
    return finish('ready');
  } catch (err) {
    // PAN-3963: a thrown store write (the dead `issues` FK before its
    // rebuild was the live instance) used to escape here, leaving the row in
    // 'assembling' for the 60-minute stuck sweep while the reconciler built
    // a fresh worktree every hour. Mark the generation failed at once — with
    // a STATUS-ONLY update, because finish() rewrites the member rows whose
    // write may be exactly what threw.
    const message = err instanceof Error ? err.message : String(err);
    log(`[uat-generation] ${name}: assembly aborted: ${message} — marking failed`);
    try {
      deps.store.update(name, { status: 'failed' });
    } catch (updateErr) {
      log(`[uat-generation] ${name}: could not mark the generation failed: ${updateErr instanceof Error ? updateErr.message : String(updateErr)}`);
    }
    return {
      name, worktreePath, projectRoot: input.projectRoot, baseSha,
      status: 'failed', members, heldOut, resolutions,
      stackStartedAt: null, cleanedAt: null, createdAt: '', updatedAt: '',
    };
  }
}

function conflictingWith(feature: ReadyFeature, mergedIssueIds: readonly string[]): string[] {
  const merged = new Set(mergedIssueIds.map((id) => id.toUpperCase()));
  return (feature.conflictsWith ?? []).filter((id) => merged.has(id.toUpperCase()));
}

export interface GenerationCleanupDeps {
  store: GenerationStorePort;
  /** Remove the generation's worktree directory (idempotent). */
  removeWorktree(worktreePath: string): Promise<void>;
  /** Delete the generation branch locally and on origin (idempotent). */
  deleteBranch(branchName: string): Promise<void>;
  /** Tear down the generation's live stack if one is running. */
  teardownStack?: (generation: UatGeneration) => Promise<void>;
  /**
   * Remove ONE member repo's worktree and branch (local + remote), for a
   * polyrepo generation (PAN-3093). Its PRESENCE selects per-repo teardown:
   * every generation reads back with at least one `repos` entry (monorepo rows
   * synthesize one), so a repo count cannot distinguish the two, and a polyrepo
   * generation with a single contributing repo still needs per-repo handling.
   * Omit it and cleanup behaves exactly as it did before.
   */
  removeRepoArtifacts?: (repo: UatGenerationRepo) => Promise<void>;
  /**
   * Everything left once the recorded repos are clean: the wrapper folder that
   * held the per-repo worktrees, plus the generation branch in any member repo
   * the generation stopped using (a hold-out can drop a repo after its branch
   * was already created locally — that branch is never pushed, but it lingers).
   */
  removeGenerationResidue?: (
    generation: UatGeneration,
    /** Repos the generation recorded — already cleaned by removeRepoArtifacts. */
    recordedRepoKeys?: readonly string[],
  ) => Promise<void>;
  log?: (msg: string) => void;
  /** Clock for the superseded grace period; `Date.now` by default. */
  now?: () => number;
}

/** PAN-5966: the only statuses cleanup may reap. Never `ready` or `assembling`. */
export const CLEANABLE_STATUSES: readonly UatGenerationStatus[] = ['superseded', 'invalidated', 'promoted', 'failed'];

/**
 * PAN-5966: a superseded batch can no longer merge, but an operator may still
 * be testing it, so cleanup reaps it only once no stack is running for it and
 * it has been superseded at least this long (measured from `updatedAt`, the
 * supersede write). Invalidated, promoted and failed batches are reaped at once.
 */
export const SUPERSEDED_REAP_AFTER_MS = 24 * 60 * 60 * 1000;

/** PAN-5995: the wait after the first failed cleanup; it doubles per failure. */
export const CLEANUP_BACKOFF_BASE_MS = 60_000;
/** PAN-5995: the longest wait between cleanup attempts. */
export const CLEANUP_BACKOFF_MAX_MS = 60 * 60_000;

/** Wait after the `attempts`-th consecutive failed cleanup: 1, 2, 4 … minutes, capped at 1 hour. */
export function cleanupBackoffMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 30);
  return Math.min(CLEANUP_BACKOFF_BASE_MS * 2 ** exponent, CLEANUP_BACKOFF_MAX_MS);
}

function reapable(gen: UatGeneration, now: number): boolean {
  if (!CLEANABLE_STATUSES.includes(gen.status) || gen.cleanedAt) return false;
  if (isUatGenerationPromoting(gen.name)) return false;
  // PAN-5995: a half-landed batch keeps its branches; the retried promote needs them.
  if (isUatGenerationPartiallyPromoted(gen)) return false;
  // PAN-5995: a failed cleanup waits out its backoff.
  const retryAt = Date.parse(gen.cleanupNextAttemptAt || '');
  if (Number.isFinite(retryAt) && now < retryAt) return false;
  if (gen.status !== 'superseded') return true;
  if (gen.stackStartedAt) return false;
  const supersededAt = Date.parse(gen.updatedAt || '');
  return Number.isFinite(supersededAt) && now - supersededAt >= SUPERSEDED_REAP_AFTER_MS;
}

/**
 * Reap terminal generations' stacks, branches and worktrees. PAN-5966: the
 * cleanable statuses are exactly {@link CLEANABLE_STATUSES}; a `ready` or
 * `assembling` generation is never touched, since an operator may be testing
 * it, and neither is one a promote is merging. A superseded generation can
 * never merge, so once its grace period passes with no stack running
 * ({@link SUPERSEDED_REAP_AFTER_MS}) it is reaped and flips to 'invalidated',
 * keeping why it was replaced. Any artifact removal that fails leaves
 * `cleanedAt` unset and, PAN-5995, backs the generation off: 1 minute after
 * the first failure, doubling per failure, capped at 1 hour
 * ({@link cleanupBackoffMs}). A success clears the backoff. Rows are
 * never deleted: the chain is the audit trail. Promoted generations keep
 * their row but lose branch/worktree/stack — their content lives on main now.
 */
export async function cleanupUatGenerations(
  projectRoot: string,
  deps: GenerationCleanupDeps,
): Promise<void> {
  const log = deps.log ?? (() => {});
  const now = (deps.now ?? Date.now)();

  const terminal = deps.store.listChain(projectRoot, [...CLEANABLE_STATUSES])
    .filter((gen) => reapable(gen, now));

  const backOff = (gen: UatGeneration) => {
    const attempts = (gen.cleanupAttempts ?? 0) + 1;
    const wait = cleanupBackoffMs(attempts);
    // Measured from the failure, not the tick start: a slow failure still waits the full delay.
    const failedAt = (deps.now ?? Date.now)();
    deps.store.update(gen.name, { cleanupAttempts: attempts, cleanupNextAttemptAt: new Date(failedAt + wait).toISOString() });
    log(`[uat-generation] cleanup ${gen.name}: attempt ${attempts} failed; next try in ${Math.round(wait / 60_000)}m`);
  };

  for (const gen of terminal) {
    let cleaned = true;
    if (gen.stackStartedAt && deps.teardownStack) {
      await deps.teardownStack(gen).catch((err) => {
        cleaned = false;
        log(`[uat-generation] cleanup ${gen.name}: stack teardown failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      // PAN-5966: never pull the worktree out from under a compose down still running.
      if (!cleaned) {
        backOff(gen);
        continue;
      }
    }
    if (deps.removeRepoArtifacts) {
      // Polyrepo: one worktree and one branch per member repo, then the wrapper
      // folder. Every repo is attempted even after one fails, so a single bad
      // repo cannot strand the others' artifacts; cleanedAt still stays unset.
      for (const repo of gen.repos ?? []) {
        await deps.removeRepoArtifacts(repo).catch((err) => {
          cleaned = false;
          log(`[uat-generation] cleanup ${gen.name}: ${repo.repoKey} artifact removal failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      await deps.removeGenerationResidue?.(gen, (gen.repos ?? []).map((r) => r.repoKey)).catch((err) => {
        cleaned = false;
        log(`[uat-generation] cleanup ${gen.name}: generation folder removal failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else {
      await deps.removeWorktree(gen.worktreePath).catch((err) => {
        cleaned = false;
        log(`[uat-generation] cleanup ${gen.name}: worktree removal failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      await deps.deleteBranch(gen.name).catch((err) => {
        cleaned = false;
        log(`[uat-generation] cleanup ${gen.name}: branch deletion failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    if (!cleaned) {
      backOff(gen);
      continue;
    }
    const cleanedAt = new Date().toISOString();
    const cleared = gen.cleanupAttempts || gen.cleanupNextAttemptAt
      ? { cleanupAttempts: null, cleanupNextAttemptAt: null }
      : {};
    if (gen.status === 'superseded') {
      const reaped = 'cleaned up: a superseded batch can no longer merge';
      // Keep why the batch was replaced; the cleanup only adds to it.
      deps.store.update(gen.name, { status: 'invalidated', cleanedAt, ...cleared, statusReason: gen.statusReason ? `${gen.statusReason}; ${reaped}` : reaped });
      log(`[uat-generation] cleanup: reaped superseded ${gen.name}`);
    } else {
      deps.store.update(gen.name, { cleanedAt, ...cleared });
    }
  }
}
