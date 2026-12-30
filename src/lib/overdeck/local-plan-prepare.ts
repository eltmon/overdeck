/**
 * Prepare the local plan store of an issue whose plan stays out of git (PAN-7128 WI-3).
 *
 * For an issue whose project has `push_policy: operator` or keeps its tickets
 * in a repository of their own (`planStaysOutOfGit`, PAN-8090), item status and the
 * approved plan move to `<OVERDECK_HOME>/local-plans/<ISSUE>/` (see
 * `xbrief/local-plan-store.ts`), and `.pan/` and `.overdeck/` are hidden from
 * git in every worktree of the issue, so `git add -A` never puts Overdeck's
 * plan files into a commit.
 *
 * The store is built in a temporary sibling directory and renamed into place,
 * so no reader ever sees a store without its spec. When the rename finds a
 * store already there, another process won and the temporary one is
 * discarded. An issue planned before the setting was turned on keeps the
 * status of its tracked continue file: that file is copied into the store.
 * An ordinary issue with no store returns at once and starts no git process.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { computeWorkspaceRepoRoots, resolveProjectReposForIssue } from '../project-repos.js';
import { planStaysOutOfGit } from '../projects/plan-place.js';
import { ensureOwnedExcludeBlock, type OwnedExcludeOptions } from '../workspace-manager/sync-exclude.js';
import { ApprovedPlanUnavailableError, readApprovedPlan } from '../xbrief/approved-plan.js';
import { CONTINUE_FILENAME_SUFFIX } from '../xbrief/continue-state.js';
import { hasLocalPlan, localPlanDir, localPlanSpecPath, writeLocalPlanSpec } from '../xbrief/local-plan-store.js';

/**
 * Everything under `.pan/` and `.overdeck/` except curated project memory (`.overdeck/memory/`),
 * which is committed work product (PAN-3957 D17). Git cannot re-include a path under an ignored
 * directory, so `.overdeck/` is ignored entry by entry and the memory folder is then re-included.
 */
export const PLAN_EXCLUDE_PATTERNS = ['/.pan/', '/.overdeck/*', '!/.overdeck/memory/'] as const;

export interface PrepareLocalPlanInput {
  issueId: string;
  workspacePath: string;
  /** The finalized spec file (finalize passes it); otherwise the approved plan is read from git. */
  specPath?: string;
}

export interface PrepareLocalPlanDeps {
  staysOutOfGit?: (issueId: string) => boolean;
  /** The issue's repository roots in the workspace with their target branches. */
  repoRoots?: (issueId: string, workspacePath: string) => ReadonlyArray<{ dir: string; targetBranch: string }>;
  planHome?: (workspacePath: string) => string;
}

function defaultRepoRoots(issueId: string, workspacePath: string): ReadonlyArray<{ dir: string; targetBranch: string }> {
  return computeWorkspaceRepoRoots(resolveProjectReposForIssue(issueId), issueId, workspacePath);
}

async function approvedSpecJson(issueId: string, planHome: string, targetBranch: string, specPath?: string): Promise<string> {
  if (specPath) return readFile(specPath, 'utf-8');
  try {
    return `${JSON.stringify(await readApprovedPlan({ issueId, planHome, targetBranch }), null, 2)}\n`;
  } catch (error) {
    // PAN-8090: `pan start --auto` writes a plan without finalize, and nothing commits it when plans stay out of git.
    if (error instanceof ApprovedPlanUnavailableError && error.notInGit) {
      const { findSpecByIssue } = await import('../pan-dir/specs.js');
      const written = await Effect.runPromise(findSpecByIssue(planHome, issueId)).catch(() => null);
      if (written) return readFile(written.path, 'utf-8');
    }
    throw new Error(`The approved plan for ${issueId} could not be read from git; run pan plan finalize again.`);
  }
}

/** Builds the store in a temporary directory and renames it into place. False when another process won. */
async function createStore(issueId: string, specJson: string, trackedContinue: string): Promise<boolean> {
  const dir = localPlanDir(issueId);
  await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
  const temp = `${dir}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await mkdir(temp, { mode: 0o700 });
    await writeFile(join(temp, 'spec.xbrief.json'), specJson, { encoding: 'utf-8', mode: 0o600 });
    if (existsSync(trackedContinue)) await copyFile(trackedContinue, join(temp, 'continue.xbrief.json'));
    try {
      await rename(temp, dir);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code === 'ENOTEMPTY' || code === 'EEXIST') && hasLocalPlan(issueId)) return false;
      throw error;
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** Hides `.pan/` and `.overdeck/` (except curated memory) from git in each worktree. Warns, never throws. */
export async function hidePlanFiles(dirs: Iterable<string>, options: OwnedExcludeOptions = {}): Promise<void> {
  for (const dir of new Set(dirs)) {
    const result = await ensureOwnedExcludeBlock(dir, 'plan', PLAN_EXCLUDE_PATTERNS, options);
    if (result.status === 'skipped' && result.warning) {
      console.warn(`PAN-7128: could not hide .pan/ and .overdeck/ from git in ${dir}: ${result.warning}`);
    }
  }
}

export async function prepareLocalPlan(
  { issueId, workspacePath, specPath }: PrepareLocalPlanInput,
  deps: PrepareLocalPlanDeps = {},
): Promise<{ created: boolean }> {
  const exists = hasLocalPlan(issueId);
  if (!exists && !(deps.staysOutOfGit ?? planStaysOutOfGit)(issueId)) return { created: false };

  const planHome = (deps.planHome ?? resolvePlanHome)(workspacePath);
  const roots = (deps.repoRoots ?? defaultRepoRoots)(issueId, workspacePath);
  const targetBranch = roots.find((root) => root.dir === planHome)?.targetBranch ?? roots[0]?.targetBranch ?? 'main';

  let created = false;
  if (!exists) {
    const specJson = await approvedSpecJson(issueId, planHome, targetBranch, specPath);
    const trackedContinue = join(planHome, '.pan', 'continues', `${issueId.toUpperCase()}${CONTINUE_FILENAME_SUFFIX}`);
    created = await createStore(issueId, specJson, trackedContinue);
  } else if (specPath) {
    // Re-planning: the new spec replaces the stored one; the continue file stays.
    writeLocalPlanSpec(issueId, await readFile(specPath, 'utf-8'));
  } else if (!existsSync(localPlanSpecPath(issueId))) {
    writeLocalPlanSpec(issueId, await approvedSpecJson(issueId, planHome, targetBranch));
  }

  await hidePlanFiles([...roots.map((root) => root.dir), workspacePath]);
  return { created };
}
