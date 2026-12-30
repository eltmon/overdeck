/**
 * Per-root verification evaluation (PAN-6944).
 *
 * The steps of the verification gate that depend on one repository root and
 * its project configuration: the target-branch sync, the selection of the
 * local gates and the test mode, the gate placeholders, and the dependency
 * install. `runVerificationForIssueInProcess` (verification-runner.ts) calls
 * them. For an issue that spans registered projects (members layout) the
 * runner calls {@link verifyMembers} instead of its own gate block: every
 * member runs its own project's checks in its own worktree.
 */

import { existsSync } from 'fs';
import { basename, dirname, join } from 'path';
import { homedir } from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import { DEFAULT_GATES, runQualityGates, type QualityGateResult, type QualityGateRunOptions } from './validation.js';
import { evaluateTestSkipGate } from './test-skip-run.js';
import { readLatestCiTestResult } from './verification-cycles.js';
import { resolveVerificationTestsModeDecision, selectLocalVerificationGates, targetMergeSkipLimit } from './verification-tests-mode.js';
import { skipCleanTargetMerge, syncSingleRepo, type SyncResult } from './workspace-pr-head-sync.js';
import type { ProjectConfig } from '../projects.js';
import type { WorkspaceRepoRoot } from '../project-repos.js';
import { workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { toFeatureIdent, type TemplatePlaceholders } from '../workspace-config.js';
import { parseCompositeSnapshot, type HeadAnchor } from '../git-utils.js';
import { loadWorkspaceEnvForProject } from '../workspace-env.js';
import { requireMemberConfig } from '../workspace-manager/issue-members.js';
import { isKeyedRoot, layoutOfRoot } from '../workspace-root-layout.js';
import { issuePushPolicy } from '../projects/push-policy.js';
import { issueStaysLocal } from '../projects/stays-local.js';

const execAsync = promisify(exec);

/**
 * Merge each root's target branch in. Roots whose PR-head sync already failed
 * are skipped; their failures lead the returned results.
 * PAN-6113: `unmergedBase` is set when the target was left unmerged; the gates then diff from there.
 */
export async function syncRootsToTargetBranch(
  issueId: string,
  workspacePath: string,
  repoRoots: readonly WorkspaceRepoRoot[],
  prHeadFailures: readonly SyncResult[],
  projectConfig: ProjectConfig | null | undefined,
  isPolyrepo: boolean,
  logPrefix: string,
): Promise<{ syncResults: SyncResult[]; unmergedBase: string | undefined; unmergedBases: Map<string, string> }> {
  let unmergedBase: string | undefined;
  const unmergedBases = new Map<string, string>();
  const syncResults: SyncResult[] = [...prHeadFailures];
  // PAN-8021: the commit under review must stay as it is. `pan done` looked for a conflict with the local target, and the merge looks again.
  if (issueStaysLocal(issueId)) {
    const unchanged = repoRoots.map((root) => ({ repoDir: root.dir, repoName: basename(workspacePath), targetBranch: root.targetBranch, success: true, alreadyUpToDate: true }));
    return { syncResults: [...syncResults, ...unchanged], unmergedBase, unmergedBases };
  }
  // PAN-7128: an operator-push workspace is never merged locally: a merge commit would make the reviewed head differ from the PR head.
  const operatorPush = issuePushPolicy(issueId) === 'operator';
  for (const root of repoRoots) {
    if (prHeadFailures.some(f => f.repoDir === root.dir)) continue;
    // PAN-6113: pushing a merge commit cancels the CI run already testing this PR merged with the target.
    // PAN-6944: a member uses its own project's limit.
    const maxBehind = operatorPush ? Number.MAX_SAFE_INTEGER : isPolyrepo ? null
      : targetMergeSkipLimit(layoutOfRoot(root) === 'members' ? requireMemberConfig(root.repoKey, issueId) : projectConfig);
    const repoName = isKeyedRoot(root) ? root.repoKey : undefined;
    const displayName = repoName || basename(workspacePath);
    console.log(`[${logPrefix}] Syncing ${root.targetBranch} into ${displayName} for ${issueId}...`);
    // PAN-6772: the merge runs through the root's registered git dir; a refused root fails the sync.
    let rootEnv: NodeJS.ProcessEnv;
    try {
      rootEnv = await workspaceRootGitEnv(issueId, root);
    } catch (err) {
      syncResults.push({
        repoDir: root.dir, repoName: displayName, targetBranch: root.targetBranch, success: false,
        errorOutput: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const skipped = maxBehind === null ? null : await skipCleanTargetMerge(root.dir, root.targetBranch, maxBehind, rootEnv);
    unmergedBase = skipped?.mergeBase;
    if (skipped?.mergeBase) unmergedBases.set(root.repoKey, skipped.mergeBase);
    if (!skipped && operatorPush) {
      syncResults.push({
        repoDir: root.dir, repoName: displayName, targetBranch: root.targetBranch, success: false,
        errorOutput: `origin/${root.targetBranch} could not be shown to merge cleanly into the pushed branch (a conflict, or a git error checking it), and push_policy is operator: rebase it and push again.`,
      });
      continue;
    }
    syncResults.push(skipped ?? await syncSingleRepo(root.dir, root.targetBranch, rootEnv));
  }
  return { syncResults, unmergedBase, unmergedBases };
}

/** Load project-specific gates or fall back to defaults, then split them by test mode. */
export function selectVerificationGates(
  projectConfig: ProjectConfig | null | undefined,
  workspacePath: string,
  logPrefix: string,
) {
  const configuredGates =
    projectConfig?.quality_gates && Object.keys(projectConfig.quality_gates).length > 0
      ? projectConfig.quality_gates
      : DEFAULT_GATES;
  // PAN-3965: one full-suite run per push, on CI. In `ci` mode the `test`
  // gate is not run here; the CI test job on the PR head is the test gate,
  // merge readiness requires it green, and a red run reaches the agent
  // through ci-failure-feedback.
  // Review of #3993: the mode's reason is logged and recorded in the artifact,
  // so "why did the test gate not run here" has an answer on disk.
  const testsModeDecision = resolveVerificationTestsModeDecision(projectConfig);
  const testsMode = testsModeDecision.mode;
  const { gates, deferredToCi } = selectLocalVerificationGates(configuredGates, testsMode);
  const artifactExtras = { testsMode: testsModeDecision, ...(deferredToCi.length > 0 ? { deferredToCi } : {}) };
  console.log(`[${logPrefix}] Project: ${projectConfig?.name || 'NOT FOUND'}, gates: [${Object.keys(gates).join(', ')}], tests: ${testsMode} (${testsModeDecision.reason})${deferredToCi.length > 0 ? ` (deferred to CI: ${deferredToCi.join(', ')})` : ''}, workspace: ${workspacePath}`);
  return { gates, testsMode, artifactExtras };
}

/**
 * Build template placeholders for container name resolution.
 * PAN-666: `changedBase` is the ref a changed-file-scoped gate diffs against.
 */
export function buildVerificationPlaceholders(
  workspacePath: string,
  projectConfig: ProjectConfig | null | undefined,
  changedBase: string,
): TemplatePlaceholders {
  const featureFolder = basename(workspacePath);  // e.g., 'feature-min-574'
  const featureName = featureFolder.replace(/^feature-/, '');  // e.g., 'min-574'
  const projectPath = projectConfig?.path || dirname(dirname(workspacePath));
  const domain = projectConfig?.workspace?.dns?.domain || 'localhost';
  return {
    FEATURE_NAME: featureName,
    FEATURE_IDENT: toFeatureIdent(featureName),
    FEATURE_FOLDER: featureFolder,
    BRANCH_NAME: `feature/${featureName}`,
    COMPOSE_PROJECT: `${basename(projectPath)}-${featureFolder}`,
    DOMAIN: domain,
    PROJECT_NAME: basename(projectPath),
    PROJECT_PATH: projectPath,
    PROJECTS_DIR: dirname(projectPath),
    WORKSPACE_PATH: workspacePath,
    HOME: homedir(),
    CHANGED_BASE: changedBase,
  };
}

/**
 * Install dependencies and build workspace packages for a monorepo workspace. Failures only warn.
 * `keepLockfile` (PAN-7003): the folder is not Overdeck's, so the install may not write a lockfile there.
 * Returns true when the install succeeded (PAN-6115: the `install` gate then skips the admission queue).
 */
export async function installWorkspaceDependencies(
  workspacePath: string,
  projectConfig: ProjectConfig | null | undefined,
  logPrefix: string,
  options: { keepLockfile?: boolean } = {},
): Promise<boolean> {
  if (options.keepLockfile && !existsSync(join(workspacePath, 'package.json'))) return false;
  const packageManager = projectConfig?.package_manager || 'npm';
  const keepLockfile = packageManager === 'npm' ? ' --no-save' : ' --frozen-lockfile';
  const installCmd = `${packageManager} install${options.keepLockfile ? keepLockfile : ''}`;
  let installed = false;
  try {
    console.log(`[${logPrefix}] Installing dependencies: ${installCmd}`);
    await execAsync(installCmd, { cwd: workspacePath, encoding: 'utf-8', timeout: 60000 });
    installed = true;
  } catch (installErr) {
    console.warn(`[${logPrefix}] Dependency install warning: ${(installErr as Error).message}`);
  }

  // Build workspace packages (e.g., @overdeck/contracts) before running gates
  const workspacePackages = projectConfig?.workspace_packages;
  if (workspacePackages) {
    for (const pkg of workspacePackages) {
      const pkgPath = join(workspacePath, pkg.path);
      try {
        console.log(`[${logPrefix}] Building workspace package: ${pkg.path}`);
        await execAsync(pkg.build_command, { cwd: pkgPath, encoding: 'utf-8', timeout: 30000 });
      } catch (buildErr) {
        console.warn(`[${logPrefix}] Workspace package build warning (${pkg.path}): ${(buildErr as Error).message}`);
      }
    }
  }
  return installed;
}

// ─── PAN-6944: members layout ────────────────────────────────────────────────

/** What one verification run of a spanning issue shares across its members. */
export interface MemberVerificationContext {
  issueId: string;
  /** The home workspace. The artifact, journal, waiver and CI records of the issue live there. */
  workspacePath: string;
  workspaceInfo: { isRemote?: boolean; vmName?: string };
  logPrefix: string;
  /** Each member's full head sha, read before the target sync moved any HEAD. */
  heads: ReadonlyMap<string, string>;
  onGateLog?: QualityGateRunOptions['onLog'];
  onAdmissionPhase?: QualityGateRunOptions['onAdmissionPhase'];
}

/** One member's result: the evidence the journal keys by issue, project, check and head. */
export interface MemberVerificationEvidence {
  project: string;
  head: string | undefined;
  passed: boolean;
  checks: Array<{ check: string; passed: boolean }>;
}

export interface MembersVerificationRun {
  /** Every member's gate results, each name prefixed `<key>@<head8>:`. */
  gateResults: QualityGateResult[];
  evidence: MemberVerificationEvidence[];
  /** True when any member's test gate is its CI test job. */
  testsOnCi: boolean;
}

const failedRequired = (result: QualityGateResult) => !result.passed && result.required !== false;

function memberLabel(repoKey: string, head: string | undefined): string {
  return `${repoKey}@${head?.slice(0, 8) ?? 'unknown'}`;
}

/** The full HEAD sha of a member worktree, or undefined when it has no `.git` or git refuses it. */
async function readMemberHead(issueId: string, root: WorkspaceRepoRoot): Promise<string | undefined> {
  if (!existsSync(join(root.dir, '.git'))) return undefined;
  try {
    const env = await workspaceRootGitEnv(issueId, root);
    const { stdout } = await execAsync('git rev-parse HEAD', { cwd: root.dir, encoding: 'utf-8', timeout: 10_000, env });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function missingRootResult(root: WorkspaceRepoRoot): QualityGateResult {
  const error = `The worktree of member ${root.repoKey} is missing or unreadable at ${root.dir}`;
  return { name: 'member-root', passed: false, required: true, output: error, durationMs: 0, error };
}

/** Store a member's verdict in its merge-set row. A failed write only warns: the row then stays unpassed. */
async function recordMemberVerification(issueId: string, repoKey: string, passed: boolean, logPrefix: string): Promise<void> {
  try {
    const { ensureMergeSetForIssue, upsertMergeSet, withRepoState } = await import('../merge-set.js');
    const mergeSet = ensureMergeSetForIssue(issueId);
    if (!mergeSet?.repos.some((repo) => repo.repoKey === repoKey)) {
      console.warn(`[${logPrefix}] The merge set of ${issueId} has no row for member ${repoKey}; its verification result is not stored there`);
      return;
    }
    upsertMergeSet(withRepoState(mergeSet, repoKey, { repoVerification: passed ? 'passed' : 'failed' }));
  } catch (err) {
    console.warn(`[${logPrefix}] Could not store the verification result of member ${repoKey} for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Run member `root`'s own checks against its own head: its project's quality
 * gates and test mode, its environment, its worktree as cwd and `base` as the
 * changed-file base. Its test-skip waiver must be pinned to `<key>@<sha>` and
 * its CI record to its own head, so no other member's waiver or green CI
 * covers it. The result is stored in the member's merge-set row.
 */
export async function verifyMember(
  root: WorkspaceRepoRoot,
  config: ProjectConfig,
  base: string,
  ctx: MemberVerificationContext,
): Promise<{ results: QualityGateResult[]; evidence: MemberVerificationEvidence; testsOnCi: boolean }> {
  const { issueId, logPrefix } = ctx;
  const head = ctx.heads.get(root.repoKey);
  const results: QualityGateResult[] = [];
  let testsOnCi = false;
  if (!head || !existsSync(join(root.dir, '.git'))) {
    results.push(missingRootResult(root));
  } else {
    const { gates, testsMode } = selectVerificationGates(config, root.dir, logPrefix);
    testsOnCi = testsMode === 'ci';
    // PAN-6983: BRANCH_NAME is the member's own source branch (an adopted PR keeps its branch).
    const placeholders = { ...buildVerificationPlaceholders(root.dir, config, base), BRANCH_NAME: root.sourceBranch };
    const dependenciesInstalled = !ctx.workspaceInfo.isRemote && existsSync(join(root.dir, 'package.json'))
      && await installWorkspaceDependencies(root.dir, config, logPrefix);
    const testSkipStart = Date.now();
    const testSkip = await evaluateTestSkipGate(ctx.workspacePath, [root], `${root.repoKey}@${head}`);
    if (testSkip.failed) {
      results.push({ name: 'test-skip', passed: false, required: true, output: testSkip.evidence, durationMs: Date.now() - testSkipStart, error: testSkip.error ?? 'Diff adds skipped or only-tests or removes test cases' });
    } else {
      if (testSkip.waiverApplied) {
        results.push({ name: 'test-skip', passed: true, required: true, output: testSkip.evidence, durationMs: Date.now() - testSkipStart });
      }
      results.push(...await runQualityGates(gates, root.dir, 'pre_push', {
        issueId,
        isRemote: ctx.workspaceInfo.isRemote,
        vmName: ctx.workspaceInfo.vmName,
        placeholders,
        workspaceEnv: loadWorkspaceEnvForProject(config, root.dir),
        dependenciesInstalled,
        ...(ctx.onGateLog ? { onLog: ctx.onGateLog } : {}),
        ...(ctx.onAdmissionPhase ? { onAdmissionPhase: ctx.onAdmissionPhase } : {}),
      }));
    }
    if (testsOnCi && readLatestCiTestResult(ctx.workspacePath, head.slice(0, 8)) === 'failed') {
      const error = `The CI test job of ${root.repoKey} already failed on ${head.slice(0, 8)}. Fix it and push a new commit to ${root.repoKey}.`;
      results.push({ name: 'test', passed: false, required: true, output: error, durationMs: 0, error });
    }
  }
  const passed = !results.some(failedRequired);
  await recordMemberVerification(issueId, root.repoKey, passed, logPrefix);
  const label = memberLabel(root.repoKey, head);
  return {
    results: results.map((result) => ({ ...result, name: `${label}:${result.name}` })),
    evidence: { project: root.repoKey, head, passed, checks: results.map((result) => ({ check: result.name, passed: result.passed || result.required === false })) },
    testsOnCi,
  };
}

/**
 * Verify every member of a members-layout issue, in root order, and aggregate.
 * A member whose worktree is missing or unreadable fails the run before any
 * member runs, so a broken membership records no pass. `launchHead` is the
 * composite snapshot taken before the target sync; a member it lacks is read
 * from its worktree.
 */
export async function verifyMembers(
  repoRoots: readonly WorkspaceRepoRoot[],
  unmergedBases: ReadonlyMap<string, string>,
  launchHead: HeadAnchor | undefined,
  ctx: Omit<MemberVerificationContext, 'heads'>,
): Promise<MembersVerificationRun> {
  const snapshot = parseCompositeSnapshot(launchHead);
  const heads = new Map<string, string>();
  for (const root of repoRoots) {
    const head = existsSync(join(root.dir, '.git')) ? snapshot.get(root.repoKey) ?? await readMemberHead(ctx.issueId, root) : undefined;
    if (head) heads.set(root.repoKey, head);
  }
  const missing = repoRoots.filter((root) => !heads.has(root.repoKey));
  if (missing.length > 0) {
    for (const root of missing) await recordMemberVerification(ctx.issueId, root.repoKey, false, ctx.logPrefix);
    return {
      gateResults: missing.map((root) => ({ ...missingRootResult(root), name: `${memberLabel(root.repoKey, undefined)}:member-root` })),
      evidence: missing.map((root) => ({ project: root.repoKey, head: undefined, passed: false, checks: [{ check: 'member-root', passed: false }] })),
      testsOnCi: false,
    };
  }
  const run: MembersVerificationRun = { gateResults: [], evidence: [], testsOnCi: false };
  for (const root of repoRoots) {
    const config = requireMemberConfig(root.repoKey, ctx.issueId);
    const member = await verifyMember(root, config, unmergedBases.get(root.repoKey) ?? `origin/${root.targetBranch}`, { ...ctx, heads });
    run.gateResults.push(...member.results);
    run.evidence.push(member.evidence);
    run.testsOnCi ||= member.testsOnCi;
  }
  return run;
}

/** One line per failed required member check, each starting with `<key>@<head8>:`. */
export function formatMemberFailures(gateResults: readonly QualityGateResult[]): string {
  return gateResults
    .filter(failedRequired)
    .map((result) => `${result.name} — ${(result.error ?? result.output ?? '').trim().split('\n')[0] || 'failed'}`)
    .join('\n');
}
