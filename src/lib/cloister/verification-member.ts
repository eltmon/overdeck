/**
 * Per-root verification evaluation (PAN-6944).
 *
 * The steps of the verification gate that depend on one repository root and
 * its project configuration: the target-branch sync, the selection of the
 * local gates and the test mode, the gate placeholders, and the dependency
 * install. `runVerificationForIssueInProcess` (verification-runner.ts) calls
 * them. The per-member loop for issues that span registered projects is to be
 * added here (PAN-6944 item verify-per-member).
 */

import { basename, dirname, join } from 'path';
import { homedir } from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import { DEFAULT_GATES } from './validation.js';
import { resolveVerificationTestsModeDecision, selectLocalVerificationGates, targetMergeSkipLimit } from './verification-tests-mode.js';
import { skipCleanTargetMerge, syncSingleRepo, type SyncResult } from './workspace-pr-head-sync.js';
import type { ProjectConfig } from '../projects.js';
import type { WorkspaceRepoRoot } from '../project-repos.js';
import { workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { toFeatureIdent, type TemplatePlaceholders } from '../workspace-config.js';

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
): Promise<{ syncResults: SyncResult[]; unmergedBase: string | undefined }> {
  let unmergedBase: string | undefined;
  const syncResults: SyncResult[] = [...prHeadFailures];
  // PAN-6113: pushing a merge commit cancels the CI run already testing this PR merged with the target.
  const maxBehind = isPolyrepo ? null : targetMergeSkipLimit(projectConfig);
  for (const root of repoRoots) {
    if (prHeadFailures.some(f => f.repoDir === root.dir)) continue;
    const repoName = isPolyrepo ? root.repoKey : undefined;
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
    syncResults.push(skipped ?? await syncSingleRepo(root.dir, root.targetBranch, rootEnv));
  }
  return { syncResults, unmergedBase };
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

/** Install dependencies and build workspace packages for a monorepo workspace. Failures only warn. */
export async function installWorkspaceDependencies(
  workspacePath: string,
  projectConfig: ProjectConfig | null | undefined,
  logPrefix: string,
): Promise<void> {
  const packageManager = projectConfig?.package_manager || 'npm';
  const installCmd = packageManager === 'bun' ? 'bun install' : `${packageManager} install`;
  try {
    console.log(`[${logPrefix}] Installing dependencies: ${installCmd}`);
    await execAsync(installCmd, { cwd: workspacePath, encoding: 'utf-8', timeout: 60000 });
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
}
