/**
 * PAN-6514: load the trusted acceptance evidence policy and decide a merge.
 *
 * Role: the I/O half of the merge-gate acceptance decision. The merge doors
 * call {@link readAcceptanceMergeDecision} (the common merge gate and the
 * merge-set gate) or {@link acceptanceMergeRefusal} (the pre-merge re-check in
 * triggerMerge and the forge-merge route); the judgement itself is the pure
 * factory-proof.ts.
 *
 * Trust rule (D-2, D-3): the required criteria are the scenario references of
 * the issue's finalized spec at the plan-integrity reference commit, read with
 * `git show <reference>:<specPath>`, never the workspace copy the work agent
 * can edit. Scenario versions come from the trusted manifest at the base
 * branch. Receipts are only read; nothing here writes a file, a receipt, a
 * journal entry or a status.
 *
 * Cost and failure (NFR-1, NFR-3): a project in `disabled` mode returns before
 * any workspace, git, manifest or receipt-store access. Nothing rejects: a
 * project that cannot be resolved is `disabled` (it cannot have opted in), and
 * any other failure becomes an `unavailable` assessment, which `enforce`
 * refuses and `observe` reports.
 *
 * Layout (D-6): only a single-repo project whose plan home is the primary repo
 * can carry receipts (PAN-6513); other layouts with required scenarios are
 * `unavailable`/`unsupported-layout`. A strike merges from the sibling
 * `feature-<id>-strike` worktree.
 */

import { execFile } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { hostGitEnv } from '../git/folder-git.js';
import { getIssueWorkspacePath } from '../overdeck/issue-projects.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { defaultBranchForRepo, resolveWorkspaceRepoRoots, type WorkspaceRepoRoot } from '../project-repos.js';
import { layoutOfRoot } from '../workspace-root-layout.js';
import { findProjectByPath, getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import {
  collectScenarioRefs,
  resolveScenario,
  type CriterionScenarioRef,
  type TrustedManifestResult,
} from '../xbrief/factory-cases.js';
import { loadTrustedScenarioManifest } from '../xbrief/factory-cases-load.js';
import { parseXBriefDocument } from '../xbrief/io.js';
import { targetRefOf } from '../projects/stays-local.js';
import {
  assessRequiredEvidence,
  decideAcceptanceMerge,
  resolveAcceptanceMergeMode,
  type AcceptanceMergeDecision,
  type EvidenceHead,
  type EvidencePolicy,
  type RequiredCriterion,
} from './factory-proof.js';
import { listReceipts, type AcceptanceReceipt } from './factory-receipts.js';
import { resolvePlanReference } from './plan-integrity-run.js';

const execFileAsync = promisify(execFile);

export interface AcceptanceMergeDeps {
  resolveProject: (issueId: string) => { projectKey: string; project: ProjectConfig | null } | null;
  workspacePath: (issueId: string) => string | null;
  exists: (path: string) => Promise<boolean>;
  repoRoots: (issueId: string, workspacePath: string) => WorkspaceRepoRoot[];
  planHome: (workspacePath: string) => string;
  planReference: typeof resolvePlanReference;
  git: (cwd: string, args: string[]) => Promise<string>;
  loadManifest: (planHome: string) => Promise<TrustedManifestResult>;
  listReceipts: (projectKey: string, issueId: string) => Promise<AcceptanceReceipt[]>;
  realpath: (path: string) => Promise<string>;
  log: (line: string) => void;
}

export interface AcceptanceMergeOptions {
  /** The merge lands a strike branch: read the policy from the `feature-<id>-strike` worktree. */
  strike?: boolean;
}

const defaultDeps: AcceptanceMergeDeps = {
  resolveProject: (issueId) => {
    const resolved = resolveProjectFromIssueSync(issueId);
    return resolved ? { projectKey: resolved.projectKey, project: getProjectSync(resolved.projectKey) } : null;
  },
  workspacePath: getIssueWorkspacePath,
  exists: async (path) => {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  },
  repoRoots: resolveWorkspaceRepoRoots,
  planHome: resolvePlanHome,
  planReference: resolvePlanReference,
  git: async (cwd, args) =>
    (await execFileAsync('git', ['-C', cwd, ...args], { env: await hostGitEnv(cwd), encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout,
  // The same base-branch rule as PAN-6513 (factory-verification.ts) and the planning-time check.
  loadManifest: (planHome) =>
    loadTrustedScenarioManifest(planHome, defaultBranchForRepo(findProjectByPath(planHome), planHome)),
  listReceipts,
  realpath,
  log: (line) => console.log(line),
};

class ManifestError extends Error {}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function canonicalPath(d: AcceptanceMergeDeps, path: string): Promise<string> {
  try {
    return await d.realpath(path);
  } catch {
    return path;
  }
}

/** D-6: the branch being merged; a strike merges from the sibling `feature-<id>-strike` worktree. */
function mergeWorkspacePath(d: AcceptanceMergeDeps, issueId: string, options: AcceptanceMergeOptions): string | null {
  const feature = d.workspacePath(issueId);
  if (!feature || !options.strike) return feature;
  return join(dirname(feature), `${basename(feature)}-strike`);
}

/** D-2: required references from the finalized spec at the plan-integrity reference commit. */
async function referenceScenarioRefs(
  d: AcceptanceMergeDeps,
  issueId: string,
  planHome: string,
  roots: readonly WorkspaceRepoRoot[],
): Promise<Array<{ itemId: string; subItemId: string; ref: CriterionScenarioRef }>> {
  const planHomeReal = await canonicalPath(d, planHome);
  let targetBranch: string | undefined;
  for (const root of roots) {
    if ((await canonicalPath(d, root.dir)) === planHomeReal) {
      targetBranch = root.targetBranch;
      break;
    }
  }
  targetBranch ??= roots[0]?.targetBranch ?? 'main';
  const reference = await d.planReference(planHome, issueId, targetRefOf(issueId, targetBranch));
  if (!reference) return [];
  const refs = new Map<string, { itemId: string; subItemId: string; ref: CriterionScenarioRef }>();
  for (const specPath of reference.specPaths) {
    const raw = await d.git(planHome, ['show', `${reference.sha}:${specPath}`]);
    for (const entry of collectScenarioRefs(parseXBriefDocument(raw, `${reference.sha}:${specPath}`))) {
      const key = `${entry.itemId}\u0000${entry.subItemId}`;
      if (!refs.has(key)) refs.set(key, entry);
    }
  }
  return [...refs.values()];
}

async function loadPolicyFor(
  d: AcceptanceMergeDeps,
  issueId: string,
  projectKey: string,
  options: AcceptanceMergeOptions,
): Promise<EvidencePolicy> {
  const policyIssueId = issueId.toUpperCase();
  try {
    const workspacePath = mergeWorkspacePath(d, issueId, options);
    if (!workspacePath || !(await d.exists(workspacePath))) {
      return {
        status: 'unavailable',
        reason: 'no-workspace',
        detail: `the workspace ${workspacePath ?? `for ${policyIssueId}`} does not exist on this machine`,
      };
    }
    const roots = d.repoRoots(issueId, workspacePath);
    const planHome = d.planHome(workspacePath);
    const refs = await referenceScenarioRefs(d, issueId, planHome, roots);
    if (refs.length === 0) return { status: 'loaded', projectKey, issueId: policyIssueId, required: [] };

    const primary = roots[0];
    if (
      !primary ||
      // PAN-6944: a members workspace, like a wrapper, has no single repo to hold a receipt.
      roots.some((root) => layoutOfRoot(root) !== 'single' || root.degradedPolyrepo) ||
      (await canonicalPath(d, planHome)) !== (await canonicalPath(d, primary.dir))
    ) {
      return {
        status: 'unavailable',
        reason: 'unsupported-layout',
        detail: 'acceptance checks do not support a polyrepo project or a separate plan-home repo, so no receipt can exist',
      };
    }

    let manifest: TrustedManifestResult;
    try {
      manifest = await d.loadManifest(planHome);
    } catch (error) {
      throw new ManifestError(errorMessage(error));
    }
    const required: RequiredCriterion[] = refs.map(({ itemId, subItemId, ref }) => ({
      itemId,
      subItemId,
      scenarioId: ref.id,
      resolution:
        ref.digest === undefined
          ? {
              status: 'unknown',
              scenarioId: ref.id,
              reason: 'not-pinned',
              detail: 'the reference has no scenarioDigest; run pan plan finalize to pin it',
            }
          : resolveScenario({ scenario: ref }, manifest),
    }));
    return { status: 'loaded', projectKey, issueId: policyIssueId, required };
  } catch (error) {
    return {
      status: 'unavailable',
      reason: error instanceof ManifestError ? 'manifest-unavailable' : 'plan-unreadable',
      detail: errorMessage(error),
    };
  }
}

/** The trusted policy for an issue; never rejects. `projectKey` is null when the issue has no project. */
export async function loadEvidencePolicy(
  issueId: string,
  options: AcceptanceMergeOptions = {},
  deps: Partial<AcceptanceMergeDeps> = {},
): Promise<{ policy: EvidencePolicy; projectKey: string | null }> {
  const d: AcceptanceMergeDeps = { ...defaultDeps, ...deps };
  let resolved: ReturnType<AcceptanceMergeDeps['resolveProject']>;
  try {
    resolved = d.resolveProject(issueId);
  } catch (error) {
    return { policy: { status: 'unavailable', reason: 'no-project', detail: errorMessage(error) }, projectKey: null };
  }
  if (!resolved) {
    return { policy: { status: 'unavailable', reason: 'no-project', detail: `${issueId} resolves to no project` }, projectKey: null };
  }
  return { policy: await loadPolicyFor(d, issueId, resolved.projectKey, options), projectKey: resolved.projectKey };
}

/**
 * The acceptance evidence decision for a merge of `heads` (the reviewed
 * heads, D-1). Never rejects and never writes.
 */
export async function readAcceptanceMergeDecision(
  issueId: string,
  heads: readonly EvidenceHead[],
  options: AcceptanceMergeOptions = {},
  deps: Partial<AcceptanceMergeDeps> = {},
): Promise<AcceptanceMergeDecision> {
  const d: AcceptanceMergeDeps = { ...defaultDeps, ...deps };
  let resolved: ReturnType<AcceptanceMergeDeps['resolveProject']>;
  let mode: ReturnType<typeof resolveAcceptanceMergeMode>;
  try {
    resolved = d.resolveProject(issueId);
    if (!resolved) return { mode: 'disabled', ok: true };
    mode = resolveAcceptanceMergeMode(resolved.project);
  } catch (error) {
    console.warn(`[merge] ${issueId} acceptance evidence: project unreadable, treated as disabled: ${errorMessage(error)}`);
    return { mode: 'disabled', ok: true };
  }
  if (mode.mode === 'disabled') return { mode: 'disabled', ok: true };

  let policy = await loadPolicyFor(d, issueId, resolved.projectKey, options);
  let receipts: AcceptanceReceipt[] = [];
  if (policy.status === 'loaded' && policy.required.length > 0) {
    try {
      receipts = await d.listReceipts(resolved.projectKey, issueId.toUpperCase());
    } catch (error) {
      policy = { status: 'unavailable', reason: 'plan-unreadable', detail: `receipts unreadable: ${errorMessage(error)}` };
    }
  }
  return decideAcceptanceMerge(mode, assessRequiredEvidence(policy, heads, receipts), heads);
}

/**
 * The merge-door form: null to proceed, else the `Cannot merge: …` refusal.
 * Logs one line (D-10) whenever the assessment is not satisfied, in either
 * observe or enforce mode.
 */
export async function acceptanceMergeRefusal(
  issueId: string,
  heads: readonly EvidenceHead[],
  options: AcceptanceMergeOptions = {},
  deps: Partial<AcceptanceMergeDeps> = {},
): Promise<string | null> {
  const log = deps.log ?? defaultDeps.log;
  const decision = await readAcceptanceMergeDecision(issueId, heads, options, deps);
  if (decision.assessment && decision.assessment.status !== 'satisfied') {
    log(`[merge] ${issueId} acceptance evidence (${decision.mode}): ${decision.reason ?? decision.assessment.status}`);
  }
  return decision.ok ? null : `Cannot merge: ${decision.reason ?? 'acceptance evidence is not satisfied'}`;
}
