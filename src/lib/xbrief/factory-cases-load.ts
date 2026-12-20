/**
 * Loads the trusted scenario manifest from the base revision (PAN-6512).
 *
 * The manifest `.pan/scenarios.json` is read from git objects at the commit
 * that `origin/<base branch>` names, or the local `<base branch>` when that
 * ref does not exist, never from the working tree, so a candidate branch
 * cannot change the scenarios its own criteria are checked against. The
 * loader never fetches and runs at most four read-only git commands:
 * `rev-parse` (origin, then local), `ls-tree`, `cat-file -s`, `cat-file blob`.
 *
 * The git reads live in `readBaseRevisionBlob`, which the workflow manifest
 * loader (`.pan/workflows.json`, PAN-6516) shares, so there is one copy of
 * the base-revision logic.
 *
 * Every failure is a typed value, so no exported function rejects. Pure
 * parsing and resolution live in `factory-cases.ts`.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hostGitEnv } from '../git/folder-git.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { defaultBranchForRepo } from '../project-repos.js';
import { findProjectByPath } from '../projects.js';
import {
  SCENARIO_MANIFEST_PATH,
  applyScenarioPins,
  collectScenarioRefs,
  lintPlanScenarioRefs,
  parseScenarioManifest,
  planScenarioPins,
  type TrustedManifestResult,
} from './factory-cases.js';
import type { QualityIssue } from './quality-lint.js';
import type { XBriefDocument } from './types.js';

const execFileAsync = promisify(execFile);

/** Runs git in `repoRoot`; resolves stdout and rejects on a non-zero exit. */
export type ScenarioGit = (repoRoot: string, args: string[]) => Promise<string>;

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1_048_576;
const BASE_BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const LS_TREE_LINE = /^(\d{6}) (\w+) ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t/;

const defaultGit: ScenarioGit = async (repoRoot, args) => {
  const { stdout } = await execFileAsync('git', ['-C', repoRoot, ...args], {
    env: await hostGitEnv(repoRoot),
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout;
};

/** First stderr line of a failed git call (or its message), never more. */
export function firstErrorLine(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() !== ''
    ? stderr
    : error instanceof Error ? error.message : String(error);
  return (text.trim().split('\n')[0] ?? '').slice(0, 200);
}

async function resolveBaseCommit(repoRoot: string, baseBranch: string, git: ScenarioGit): Promise<{ baseRef: string; baseCommit: string } | null> {
  for (const baseRef of [`origin/${baseBranch}`, baseBranch]) {
    try {
      const baseCommit = (await git(repoRoot, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`])).trim();
      if (COMMIT_PATTERN.test(baseCommit)) return { baseRef, baseCommit };
    } catch {
      // Try the next ref; neither resolving is `no-base-ref`.
    }
  }
  return null;
}

export type BaseRevisionBlob =
  | { status: 'absent'; baseRef: string; baseCommit: string }
  | { status: 'unavailable'; reason: 'no-base-ref' | 'bad-base-branch' | 'git-failed'; detail: string }
  | { status: 'invalid'; baseRef: string; baseCommit: string; error: string }
  | { status: 'read'; baseRef: string; baseCommit: string; text: string };

/**
 * Reads one regular blob (at most 1 MiB) at `path` in the base revision of
 * `repoRoot`; never the working tree, never fetches. Shared by the scenario
 * and workflow manifest loaders (PAN-6516). Never rejects.
 */
export async function readBaseRevisionBlob(repoRoot: string, baseBranch: string, path: string, git: ScenarioGit = defaultGit): Promise<BaseRevisionBlob> {
  if (!BASE_BRANCH_PATTERN.test(baseBranch) || baseBranch.includes('..')) {
    return { status: 'unavailable', reason: 'bad-base-branch', detail: 'base branch name is not a safe git ref name' };
  }
  const base = await resolveBaseCommit(repoRoot, baseBranch, git);
  if (!base) {
    return { status: 'unavailable', reason: 'no-base-ref', detail: `neither origin/${baseBranch} nor ${baseBranch} resolves to a commit` };
  }
  const { baseRef, baseCommit } = base;
  const invalid = (error: string): BaseRevisionBlob => ({ status: 'invalid', baseRef, baseCommit, error });
  try {
    const listing = await git(repoRoot, ['ls-tree', '-z', baseCommit, '--', path]);
    const line = listing.split('\0')[0] ?? '';
    if (line === '') return { status: 'absent', baseRef, baseCommit };
    const match = LS_TREE_LINE.exec(line);
    if (!match) return invalid('manifest tree entry could not be read');
    const [, mode, type, oid] = match;
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
      return invalid(`manifest is not a regular file (mode ${mode}, type ${type})`);
    }
    const size = Number((await git(repoRoot, ['cat-file', '-s', oid])).trim());
    if (!Number.isFinite(size) || size > MAX_MANIFEST_BYTES) return invalid(`manifest exceeds ${MAX_MANIFEST_BYTES} bytes`);
    return { status: 'read', baseRef, baseCommit, text: await git(repoRoot, ['cat-file', 'blob', oid]) };
  } catch (error) {
    return { status: 'unavailable', reason: 'git-failed', detail: firstErrorLine(error) };
  }
}

/** Reads and parses `.pan/scenarios.json` at the base revision of `repoRoot`. */
export async function loadTrustedScenarioManifest(repoRoot: string, baseBranch: string, git: ScenarioGit = defaultGit): Promise<TrustedManifestResult> {
  const blob = await readBaseRevisionBlob(repoRoot, baseBranch, SCENARIO_MANIFEST_PATH, git);
  if (blob.status === 'invalid') return { status: 'invalid', baseRef: blob.baseRef, baseCommit: blob.baseCommit, errors: [blob.error] };
  if (blob.status !== 'read') return blob;
  const parsed = parseScenarioManifest(blob.text);
  if (!parsed.ok) return { status: 'invalid', baseRef: blob.baseRef, baseCommit: blob.baseCommit, errors: parsed.errors };
  return { status: 'loaded', baseRef: blob.baseRef, baseCommit: blob.baseCommit, manifest: parsed.manifest };
}

export interface ScenarioCheckDeps {
  git: ScenarioGit;
  planHome: (workspacePath: string) => string;
  /** Receives the resolved plan-home repo root, so a polyrepo `pan_records.repo` uses its own `default_branch`. */
  baseBranch: (repoRoot: string) => string;
}

export interface ScenarioCheckResult {
  issues: QualityIssue[];
  doc: XBriefDocument;
  pins: ReadonlyMap<string, string>;
  manifest: TrustedManifestResult | null;
}

/** The production deps, shared with the workflow check in `factory-recipes-load.ts` (PAN-6516). */
export const defaultScenarioCheckDeps: ScenarioCheckDeps = {
  git: defaultGit,
  planHome: resolvePlanHome,
  baseBranch: (repoRoot) => defaultBranchForRepo(findProjectByPath(repoRoot), repoRoot),
};

/**
 * Planning-time scenario check. A plan without references returns at once,
 * calling no dep. Otherwise it loads the trusted manifest, lints every
 * reference and, when there are no issues, returns the plan with digests
 * pinned on unpinned references. With issues it returns the input `doc`
 * unchanged and empty pins. Never rejects.
 */
export async function checkPlanScenarios(workspacePath: string, doc: XBriefDocument, deps: Partial<ScenarioCheckDeps> = {}): Promise<ScenarioCheckResult> {
  if (collectScenarioRefs(doc).length === 0) return { issues: [], doc, pins: new Map(), manifest: null };
  const { git, planHome, baseBranch } = { ...defaultScenarioCheckDeps, ...deps };
  let manifest: TrustedManifestResult;
  try {
    const repoRoot = planHome(workspacePath);
    manifest = await loadTrustedScenarioManifest(repoRoot, baseBranch(repoRoot), git);
  } catch (error) {
    manifest = { status: 'unavailable', reason: 'plan-home-unresolved', detail: firstErrorLine(error) };
  }
  const issues = lintPlanScenarioRefs(doc, manifest);
  if (issues.length > 0) return { issues, doc, pins: new Map(), manifest };
  const pins = planScenarioPins(doc, manifest);
  return { issues, doc: applyScenarioPins(doc, pins), pins, manifest };
}
