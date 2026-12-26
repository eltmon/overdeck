/**
 * PAN-6513: the observe-only acceptance hook after a passed verification run.
 *
 * Role: for a project that opts in (`verification.acceptance.enabled: true` in
 * projects.yaml), evaluate every scenario-referencing criterion of the issue's
 * plan at the workspace's HEAD commit with the independent evaluator
 * (factory-runner.ts) and log one line per result. The verification worker
 * calls {@link runAcceptanceAfterVerification} after it has written its
 * result, so review dispatch never waits for this, and a pass can never turn
 * into an error here.
 *
 * Trust rule: results are observe-only. Nothing here changes the verification
 * outcome, throws into the worker or blocks review; only the merge gate can
 * enforce them (`readAcceptanceMergeDecision`, factory-proof-load.ts).
 * A disabled project returns before reading the plan, running git or touching
 * the receipt store. Scenarios come only from the trusted manifest at the base
 * commit (factory-cases-load.ts), never from the candidate.
 *
 * Bounds (NFR-3): evaluations run one at a time; once the run has spent
 * {@link ACCEPTANCE_RUN_BUDGET_MS} on them, the remaining criteria get an
 * `unknown`/`budget-exhausted` receipt without running. Only single-repo
 * layouts (plan home = primary repo, no polyrepo root, D-13) and local
 * workspaces are supported; anything else is skipped with a log line.
 */

import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { Effect } from 'effect';
import { hostGitEnv } from '../git/folder-git.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { defaultBranchForRepo, resolveWorkspaceRepoRoots, type WorkspaceRepoRoot } from '../project-repos.js';
import { layoutOfRoot } from '../workspace-root-layout.js';
import { findProjectByPath, getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../projects.js';
import { collectScenarioRefs, resolveScenario, type TrustedManifestResult } from '../xbrief/factory-cases.js';
import { loadTrustedScenarioManifest } from '../xbrief/factory-cases-load.js';
import { readWorkspacePlan } from '../xbrief/io.js';
import type { XBriefDocument } from '../xbrief/types.js';
import type { AcceptanceOutcome } from './factory-receipts.js';
import {
  evaluateScenario,
  sweepStaleWorkDirs,
  type EvaluateScenarioInput,
  type EvaluateScenarioResult,
  type EvaluationResolution,
} from './factory-runner.js';
import type { VerificationRunnerOutcome, WorkspaceInfo } from './verification-types.js';

const execFileAsync = promisify(execFile);

export const ACCEPTANCE_RUN_BUDGET_MS = 20 * 60 * 1000;

const DEFAULT_TIMEOUT_SECONDS = 300;
const MIN_TIMEOUT_SECONDS = 10;
const MAX_TIMEOUT_SECONDS = 1800;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

export interface AcceptanceConfig {
  enabled: boolean;
  timeoutMs: number;
}

/** `verification.acceptance` of a project: default off, 300 s, timeout clamped to 10–1800 s. */
export function resolveAcceptanceConfig(project: ProjectConfig | null): AcceptanceConfig {
  const raw = project?.verification?.acceptance;
  const seconds = raw?.timeout_seconds;
  const timeoutSeconds =
    typeof seconds === 'number' && Number.isFinite(seconds)
      ? Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, seconds))
      : DEFAULT_TIMEOUT_SECONDS;
  return { enabled: raw?.enabled === true, timeoutMs: Math.round(timeoutSeconds * 1000) };
}

export interface AcceptanceResultLine {
  criterion: { itemId: string; subItemId: string };
  outcome: AcceptanceOutcome | 'refused';
  evaluationId?: string;
  reason?: string;
}

export type AcceptanceRunSummary =
  | { status: 'disabled' | 'remote-unsupported' | 'unsupported-layout' | 'no-plan' | 'no-scenarios' }
  | { status: 'evaluated'; commit: string; results: AcceptanceResultLine[] }
  | { status: 'error'; message: string };

export interface AcceptanceVerificationDeps {
  resolveProject: (issueId: string) => { projectKey: string; project: ProjectConfig | null } | null;
  readPlan: (workspacePath: string) => Promise<XBriefDocument | null>;
  repoRoots: (issueId: string, workspacePath: string) => WorkspaceRepoRoot[];
  planHome: (workspacePath: string) => string;
  git: (cwd: string, args: string[]) => Promise<string>;
  loadManifest: (planHome: string) => Promise<TrustedManifestResult>;
  evaluate: (input: EvaluateScenarioInput) => Promise<EvaluateScenarioResult>;
  sweep: () => Promise<number>;
  now: () => number;
  log: (line: string) => void;
}

const defaultDeps: AcceptanceVerificationDeps = {
  resolveProject: (issueId) => {
    const resolved = resolveProjectFromIssueSync(issueId);
    return resolved ? { projectKey: resolved.projectKey, project: getProjectSync(resolved.projectKey) } : null;
  },
  readPlan: (workspacePath) => Effect.runPromise(readWorkspacePlan(workspacePath)),
  repoRoots: resolveWorkspaceRepoRoots,
  planHome: resolvePlanHome,
  git: async (cwd, args) => (await execFileAsync('git', ['-C', cwd, ...args], { env: await hostGitEnv(cwd), encoding: 'utf8', timeout: 30_000 })).stdout,
  // The same base-branch rule as the planning-time check in factory-cases-load.ts.
  loadManifest: (planHome) =>
    loadTrustedScenarioManifest(planHome, defaultBranchForRepo(findProjectByPath(planHome), planHome)),
  evaluate: (input) => evaluateScenario(input),
  sweep: () => sweepStaleWorkDirs(),
  now: Date.now,
  log: (line) => console.log(line),
};

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Evaluate the issue's scenario-referencing criteria at the workspace HEAD.
 * Never rejects: any failure becomes `{ status: 'error' }` and a warning.
 */
export async function runAcceptanceEvaluations(
  args: { issueId: string; workspacePath: string; isRemote: boolean; logPrefix: string },
  deps: Partial<AcceptanceVerificationDeps> = {},
): Promise<AcceptanceRunSummary> {
  const d: AcceptanceVerificationDeps = { ...defaultDeps, ...deps };
  try {
    const resolved = d.resolveProject(args.issueId);
    const config = resolveAcceptanceConfig(resolved?.project ?? null);
    if (!resolved || !config.enabled) return { status: 'disabled' };
    if (args.isRemote) {
      d.log(`[${args.logPrefix}] acceptance skipped: remote workspaces are not supported`);
      return { status: 'remote-unsupported' };
    }

    const doc = await d.readPlan(args.workspacePath);
    if (!doc) return { status: 'no-plan' };
    const refs = collectScenarioRefs(doc);
    if (refs.length === 0) return { status: 'no-scenarios' };

    const roots = d.repoRoots(args.issueId, args.workspacePath);
    const primary = roots[0];
    const planHome = d.planHome(args.workspacePath);
    if (
      !primary ||
      // PAN-6944: a members workspace, like a wrapper, has no single repo to hold a receipt.
      roots.some((root) => layoutOfRoot(root) !== 'single' || root.degradedPolyrepo) ||
      (await canonicalPath(planHome)) !== (await canonicalPath(primary.dir))
    ) {
      d.log(
        `[${args.logPrefix}] acceptance skipped: only a single-repo layout whose plan home is the primary repo is supported`,
      );
      return { status: 'unsupported-layout' };
    }

    const commit = (await d.git(primary.dir, ['rev-parse', 'HEAD'])).trim();
    if (!COMMIT_PATTERN.test(commit)) {
      return { status: 'error', message: `HEAD of ${primary.dir} is not a 40-hex commit` };
    }
    await d.sweep();
    const manifest = await d.loadManifest(planHome);

    const started = d.now();
    const results: AcceptanceResultLine[] = [];
    for (const { itemId, subItemId, ref } of refs) {
      const resolution: EvaluationResolution =
        ref.digest === undefined
          ? {
              status: 'unknown',
              scenarioId: ref.id,
              reason: 'not-pinned',
              detail: 'the reference has no scenarioDigest; run pan plan finalize to pin it',
            }
          : resolveScenario({ scenario: ref }, manifest);
      const spent = d.now() - started;
      const result = await d.evaluate({
        projectKey: resolved.projectKey,
        issueId: args.issueId,
        repoKey: primary.repoKey,
        repoRoot: primary.dir,
        commit,
        criterion: { itemId, subItemId },
        scenarioId: ref.id,
        scenarioDigest: ref.digest ?? '',
        resolution,
        timeoutMs: config.timeoutMs,
        deadline: started + ACCEPTANCE_RUN_BUDGET_MS,
        ...(spent >= ACCEPTANCE_RUN_BUDGET_MS
          ? {
              forceUnknown: {
                reason: 'budget-exhausted' as const,
                detail: `this verification run already spent ${Math.round(spent / 1000)} s on acceptance checks`,
              },
            }
          : {}),
      });
      const line: AcceptanceResultLine =
        result.status === 'recorded'
          ? {
              criterion: { itemId, subItemId },
              outcome: result.receipt.outcome,
              evaluationId: result.receipt.evaluationId,
              ...(result.receipt.reason ? { reason: result.receipt.reason } : {}),
            }
          : { criterion: { itemId, subItemId }, outcome: 'refused', reason: result.reason };
      results.push(line);
      d.log(
        `[${args.logPrefix}] acceptance ${itemId}/${subItemId} ${line.outcome} (${line.reason ?? '-'}) ${line.evaluationId ?? '-'}`,
      );
    }
    return { status: 'evaluated', commit, results };
  } catch (error) {
    const message = errorMessage(error);
    console.warn(`[${args.logPrefix}] acceptance checks failed: ${message}`);
    return { status: 'error', message };
  }
}

/**
 * The verification worker's hook. Runs the acceptance checks only after a
 * `passed` outcome and never rejects.
 */
export async function runAcceptanceAfterVerification(
  result: VerificationRunnerOutcome,
  request: { issueId: string; workspacePath: string; workspaceInfo: WorkspaceInfo; logPrefix: string },
  deps: Partial<AcceptanceVerificationDeps> = {},
): Promise<void> {
  if (result.outcome !== 'passed') return;
  try {
    await runAcceptanceEvaluations(
      {
        issueId: request.issueId,
        workspacePath: request.workspacePath,
        isRemote: request.workspaceInfo.isRemote,
        logPrefix: request.logPrefix,
      },
      deps,
    );
  } catch (error) {
    console.warn(`[${request.logPrefix}] acceptance checks failed: ${errorMessage(error)}`);
  }
}
