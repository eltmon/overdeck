import { isHarnessNativeTarget } from '../context-layers/native-instructions.js';
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, unlinkSync } from 'fs';
import { join, dirname, basename, resolve } from 'path';
import { homedir } from 'os';
import { exec } from 'child_process';
import { promisify } from 'util';
import {
  replacePlaceholders,
  getDefaultWorkspaceConfig,
} from '../workspace-config.js';
import { addDnsEntry, syncDnsToWindows } from '../dns.js';
import { addTunnelIngress } from '../tunnel.js';
import { createHumeConfig } from '../hume.js';
import { mergeSkillsIntoWorkspace, mergePanSkillsIntoWorkspace } from '../skills-merge.js';
import { loadConfigSync as loadYamlConfig } from '../config-yaml.js';
import {
  PAN_CONTEXT_FILENAME,
  PAN_CONTINUE_FILENAME,
  PAN_DIRNAME,
  PAN_FEEDBACK_DIRNAME,
  PAN_SESSIONS_FILENAME,
} from '../pan-dir/index.js';
import { ensurePanGitignore } from './migration.js';
import { refreshSettingsCopies } from './settings-copies.js';
import { ensurePolyrepoWorkspaceGitignore, commitPolyrepoWorkspaceGitignoreAsync, initPolyrepoWorkspaceGitAsync } from './polyrepo-gitignore.js';
export { ensurePolyrepoWorkspaceGitignore, commitPolyrepoWorkspaceGitignoreAsync } from './polyrepo-gitignore.js';
import { createPolyrepoMembers } from './polyrepo-members.js';
import { ensureWorkspaceSyncExclude } from './sync-exclude.js';
import {
  assignPort,
  copyProjectTemplateDirs,
  createWorktree,
  installPreRebaseHook,
  preTrustDirectory,
  restorePreWorktreeMetadata,
  stagePreWorktreeMetadata,
  validateFeatureName,
} from './worktree-ops.js';
import { checkDiskFloor, reserveDiskFloor } from '../disk-floor.js';
import { estimateWorkspaceDiskCost, invalidateWorkspaceDiskCostMemo } from '../workspace/disk-cost.js';
import { prepareStackNetworks } from '../workspace/stack-subnets.js';
import { hasPackageJson, installCommandFor } from './dependency-install.js';
import { setupStepError } from './step-failure.js';
import { writeWorkspaceEnvFile } from './workspace-env-file.js';
import type { WorkspaceCreateOptions, WorkspaceCreateResult } from './types.js';
import {
  clearWorkspaceSetupIncomplete,
  isWorkspaceSetupIncomplete,
  markWorkspaceSetupIncomplete,
} from './setup-marker.js';
import { recordWorkspaceSetupFiles } from '../workspaces/overdeck-written-paths.js';
import { getProjectByPath, getWorkspaceForIssue } from '../workspaces/resolver.js';
import { issuesRepoStop, markTicketsWorkspace } from '../projects/issues-repo.js';
import { staysLocalUnsupported } from '../projects/stays-local.js';
import { prepareTicketsWorkspace } from './tickets-workspace.js';
import { createWorkspace as createWorkspaceRow, deleteWorkspace, upsertProjectFromConfig } from '../workspaces/writer.js';
import { storeWorkspaceHome } from '../issue-home.js';
import { listProjectsSync } from '../projects.js';
import {
  createWorkspacePlaceholders as createPlaceholders,
  sanitizeComposeFile,
  renderDevcontainer,
  processTemplates,
} from '../workspace/devcontainer-renderer.js';

export { isHarnessNativeTarget } from '../context-layers/native-instructions.js';

const execAsync = promisify(exec);

/**
 * Create a new workspace (git worktree + scaffolding). The disk reservation
 * taken for its host (and optional stack) phase is released when it returns,
 * success or failure, because from then on statfs sees the bytes (PAN-4961).
 */
export async function createWorkspace(options: WorkspaceCreateOptions): Promise<WorkspaceCreateResult> {
  // PAN-6944: the explicit members plus the current book item's, read before anything is created.
  const { createMemberPlan } = await import('../orders/book-members.js');
  let members: { members: string[]; steps: string[] };
  try {
    const stop = issuesRepoStop(options.featureName.toUpperCase()); // PAN-8020: an old workspace of another issue
    if (stop) throw new Error(stop);
    members = await createMemberPlan(options.featureName.toUpperCase(), options.memberProjects);
    const unsupported = staysLocalUnsupported(options.featureName.toUpperCase(), members.members); // PAN-8021
    if (unsupported) throw new Error(unsupported);
  } catch (error) {
    return { success: false, workspacePath: '', errors: [error instanceof Error ? error.message : String(error)], steps: [] };
  }
  const hold = { release: async () => {} };
  try {
    const result = await createWorkspaceHoldingReservation(options, hold);
    if (result.success) result.steps.push(...members.steps);
    if (result.success && members.members.length) await attachCreateMembers(options, members.members, result);
    return result;
  } finally {
    await hold.release();
  }
}

/**
 * PAN-6944: attach the member projects after the home exists (a dry run lists
 * them). The attach revalidates each key, its access and the membership. A
 * failure names the member and leaves the home intact.
 */
async function attachCreateMembers(options: WorkspaceCreateOptions, keys: string[], result: WorkspaceCreateResult): Promise<void> {
  const { attachIssueMembers } = await import('./member-attach.js');
  try {
    const attached = await attachIssueMembers(options.featureName.toUpperCase(), keys, { dryRun: options.dryRun });
    result.steps.push(...attached.steps.map((step) => (options.dryRun ? `[DRY RUN] ${step}` : step)));
  } catch (error) {
    result.success = false;
    result.errors.push(error instanceof Error ? error.message : String(error));
  }
}

export { writeWorkspaceEnvFile } from './workspace-env-file.js';

async function createWorkspaceHoldingReservation(
  options: WorkspaceCreateOptions,
  hold: { release: () => Promise<void> },
): Promise<WorkspaceCreateResult> {
  const { projectConfig, featureName, startDocker, dryRun, onProgress } = options;
  const progress = (label: string, detail: string, status: 'active' | 'complete' | 'error' = 'active') => {
    onProgress?.({ label, detail, status });
  };
  const result: WorkspaceCreateResult = {
    success: true,
    workspacePath: '',
    errors: [],
    steps: [],
  };

  // Validate feature name
  if (!validateFeatureName(featureName)) {
    result.success = false;
    result.errors.push('Invalid feature name. Use alphanumeric and hyphens only.');
    return result;
  }

  // Reject 'main' as feature name
  if (featureName === 'main') {
    result.success = false;
    result.errors.push('Cannot create workspace for "main". Use base repos directly.');
    return result;
  }

  const workspaceConfig = projectConfig.workspace || getDefaultWorkspaceConfig();
  const workspacesDir = join(projectConfig.path, workspaceConfig.workspaces_dir || 'workspaces');
  const featureFolder = `feature-${featureName}`;
  const workspacePath = join(workspacesDir, featureFolder);
  result.workspacePath = workspacePath;

  if (dryRun) {
    result.steps.push('[DRY RUN] Would create workspace at: ' + workspacePath);
    return result;
  }

  // PAN-7807: a ticket of a prefix that several projects share keeps this project as its home.
  try {
    await storeWorkspaceHome(featureName, projectConfig.path);
  } catch (error) {
    result.success = false;
    result.errors.push(error instanceof Error ? error.message : String(error));
    return result;
  }

  // PAN-4961: admission counts every in-flight workspace setup, so concurrent
  // starts cannot all pass the floor and then together run the disk out.
  const cost = await estimateWorkspaceDiskCost(projectConfig);
  const admission = await reserveDiskFloor({
    path: projectConfig.path,
    bytes: cost.hostBytes + (startDocker ? cost.stackBytes : 0),
    label: `workspace:${featureName}`,
  });
  if (!admission.ok) {
    result.success = false;
    result.errors.push(admission.error);
    return result;
  }
  hold.release = async () => {
    await admission.reservation.release();
    invalidateWorkspaceDiskCostMemo(projectConfig.path);
  };

  // PAN-1990 FR-6/AC-4: create the kind='issue' workspace row before any git
  // worktree operation — never skipped and never swallowed. Idempotent
  // (getWorkspaceForIssue check). If the project row hasn't been boot-seeded
  // yet, seed it here from the same projects.yaml entry the worktree is about
  // to be created under (the same idempotent upsert boot-seeding uses), so the
  // row always exists ahead of the worktree rather than waiting on a later
  // backfill to retroactively guess it from the directory.
  const issueId = featureName.toUpperCase();
  // Non-blocking review fix: track the row WE created here so it can be
  // compensated (deleted) if the worktree itself never gets created —
  // otherwise a failed worktree creation leaves an active-looking issue
  // workspace row whose path was never actually created.
  //
  // Review fix (cycle 3): compensation must NOT fire for a failure that
  // happens AFTER the worktree already exists on disk (port assignment,
  // devcontainer rendering, tunnel/Hume setup, Docker startup all add
  // `result.errors` post-worktree) — deleting the row at that point would
  // stroke the registry blind to a real, on-disk worktree until a later boot
  // backfill, and a retry would collide with the existing non-metadata path.
  //
  // Review fix (cycle 4): `worktreeCreated` must be set true as soon as ANY
  // durable content exists on disk, not only once the ENTIRE worktree step
  // succeeds — for polyrepo, that's the container directory itself (set
  // right after `mkdirSync`, below), since a later sub-repo failing after an
  // earlier one succeeded still leaves real worktrees/symlinks under it. For
  // monorepo, `createWorktree` removes a worktree when post-add setup fails,
  // so the single post-loop checkpoint is correct there.
  let createdWorkspaceRowId: string | null = null;
  let worktreeCreated = false;
  if (!getWorkspaceForIssue(issueId)) {
    let project = getProjectByPath(projectConfig.path);
    if (!project) {
      const projectKey = listProjectsSync().find((p) => p.config.path === projectConfig.path)?.key;
      if (!projectKey) {
        result.success = false;
        result.errors.push(`No projects.yaml entry found for path ${projectConfig.path}; cannot create workspace row for ${issueId}.`);
        return result;
      }
      upsertProjectFromConfig(projectKey, projectConfig);
      project = getProjectByPath(projectConfig.path);
    }
    createdWorkspaceRowId = await createWorkspaceRow({
      projectId: project!.id,
      kind: 'issue',
      name: featureFolder,
      path: workspacePath,
      branchName: `feature/${featureName}`,
      issueId,
      createdBy: options.createdBy,
    });
  }

  const outcome = await (async (): Promise<WorkspaceCreateResult> => {
  // A failed auto-plan/start can leave only orchestration metadata at the
  // future workspace path. Stage it so `git worktree add` sees a clean target,
  // then merge it back into the real worktree after creation.
  let stagedMetadataPath: string | null = null;
  // PAN-4171: an earlier create made the worktree but its setup never
  // finished. Keep the worktree (it may hold work) and re-run the setup steps.
  const resumingSetup = existsSync(workspacePath) && isWorkspaceSetupIncomplete(workspacePath);
  if (resumingSetup) {
    worktreeCreated = true;
    result.steps.push('Resuming unfinished workspace setup');
  } else if (markTicketsWorkspace(workspacePath, issueId) || existsSync(workspacePath)) {
    // PAN-8090: a private ticket's mark is written before the worktree, so a creation that stops halfway has it too.
    stagedMetadataPath = stagePreWorktreeMetadata(workspacePath);
    if (stagedMetadataPath) {
      result.steps.push('Staged pre-worktree .pan metadata');
    } else {
      result.success = false;
      result.errors.push(`Workspace already exists at ${workspacePath}`);
      return result;
    }
  }

  // Create placeholders
  const placeholders = createPlaceholders(projectConfig, featureName, workspacePath);

  progress('Creating git worktree', `feature/${featureName}`);

  // Handle polyrepo vs monorepo
  if (workspaceConfig.type === 'polyrepo' && workspaceConfig.repos) {
    // Polyrepo workspaces need a root container for child repo worktrees and
    // symlinks. Monorepo worktrees must let git create the target directory.
    // On a resumed create the wrapper directory (and some members) already
    // exist from the earlier run that wrote the marker.
    if (!resumingSetup) {
      mkdirSync(workspacePath, { recursive: true });
      result.steps.push('Created workspace directory');
    }
    // Review fix (cycle 4): mark preservation as soon as the polyrepo
    // container directory exists, not only after every sub-repo succeeds.
    // If repo A's worktree (or a symlink) is created before repo B fails,
    // `result.success` becomes false and the function returns before the
    // single post-loop checkpoint below ever runs — real content already
    // exists on disk at this path regardless of how many repos ultimately
    // succeed, so compensation must never delete the row for it.
    worktreeCreated = true;
    // PAN-6135: mark the wrapper unfinished before creating any member, so a
    // retry after a mid-loop failure (even one on the very first member)
    // resumes member creation instead of a caller reading the unmarked
    // wrapper as a finished workspace.
    markWorkspaceSetupIncomplete(workspacePath);

    const memberResult = await createPolyrepoMembers({
      projectPath: projectConfig.path,
      workspacePath,
      workspaceConfig,
      featureName,
    });
    result.steps.push(...memberResult.steps);
    if (memberResult.errors.length > 0) {
      result.errors.push(...memberResult.errors);
      result.success = false; // Fail the entire workspace creation if any member fails
    }
  } else if (resumingSetup) {
    // Monorepo: the single worktree was created by the run that wrote the
    // marker; only the setup below is re-run.
  } else {
    // Monorepo: create single worktree
    const branchName = `feature/${featureName}`;
    const defaultBranch = workspaceConfig.default_branch || 'main';
    const worktreeResult = await createWorktree(projectConfig.path, workspacePath, branchName, defaultBranch);
    if (worktreeResult.success) {
      result.steps.push(`Created worktree: ${branchName} (from ${defaultBranch})`);
    } else {
      result.errors.push(worktreeResult.message);
      result.success = false; // Fail the entire workspace creation if worktree fails
    }
  }

  if (!result.success) {
    restorePreWorktreeMetadata(stagedMetadataPath, workspacePath);
    progress('Creating git worktree', 'Worktree creation failed', 'error');
    return result;
  }

  // The worktree (or every polyrepo sub-repo worktree/symlink) now exists on
  // disk — any failure from here on must not delete the workspace row.
  worktreeCreated = true;
  restorePreWorktreeMetadata(stagedMetadataPath, workspacePath);
  // PAN-4171: until the last setup step has run, a retry must resume setup
  // rather than treat the existing directory as a ready workspace.
  markWorkspaceSetupIncomplete(workspacePath);

  if (workspaceConfig.type === 'polyrepo' && workspaceConfig.repos) {
    // PAN-6735: the wrapper is a repository before any launch, so the sandbox write-denies its git
    // dir. Without it an isolated agent could create the wrapper's .git, which host git then reads,
    // so a failure is fatal; the setup-incomplete marker stays and a retry resumes (PAN-4171).
    try {
      const initMessage = await initPolyrepoWorkspaceGitAsync(workspacePath);
      if (initMessage) result.steps.push(initMessage);
    } catch (initErr: any) {
      result.errors.push(`Could not initialise the polyrepo workspace git repository: ${initErr.message}`);
      result.success = false;
      progress('Creating git worktree', 'Polyrepo workspace git init failed', 'error');
      return result;
    }
    // PAN-2386: polyrepo scaffold workspaces are separate git repos that check out
    // sub-repos as sibling directories. Without a workspace-level .gitignore, those
    // sub-repo directories show as untracked and block agent auto-start. Write a
    // scaffold .gitignore before any git status checks.
    try {
      const { added, removed } = ensurePolyrepoWorkspaceGitignore(workspacePath, workspaceConfig.repos);
      if (added.length > 0 || removed.length > 0) {
        result.steps.push(`Updated .gitignore for polyrepo workspace (${added.length} added, ${removed.length} removed)`);
        // The .gitignore itself must be committed or it becomes the untracked file
        // that blocks auto-start. Only commit when workspacePath is a git repo
        // (myn-style polyrepo workspaces use the scaffold repo as workspacePath).
        const commitMessage = await commitPolyrepoWorkspaceGitignoreAsync(workspacePath);
        if (commitMessage) {
          result.steps.push(commitMessage);
        }
      }
    } catch (gitignoreErr: any) {
      // Non-fatal — log but do not block workspace creation
      result.steps.push(`Warning: could not create workspace .gitignore: ${gitignoreErr.message}`);
    }
  }

  // PAN-5395: a single-repo workspace's .claude/ sync output must not read as
  // user changes (dirty start gate, pan done preflight) or be swept up by
  // `git add -A`. Hide it in this worktree only; never fatal.
  if (workspaceConfig.type !== 'polyrepo') {
    const syncExclude = await ensureWorkspaceSyncExclude(workspacePath);
    if (syncExclude.status === 'written') result.steps.push('Hid Overdeck sync output (.claude/) from git in this worktree');
    if (syncExclude.warning) result.steps.push(`Warning: could not hide Overdeck sync output from git: ${syncExclude.warning}`);
  }

  // PAN-8090: a symlinked repository is the project's own checkout, which this workspace does not change.
  const repoDirs = (workspaceConfig.repos ?? []).filter((repo) => repo.link_type !== 'symlink').map((repo) => join(workspacePath, repo.name));
  await prepareTicketsWorkspace(issueId, workspacePath, repoDirs);

  progress('Creating git worktree', 'Worktree ready', 'complete');

  // Clear stale workspace-local runtime state inherited from main.
  // Keep canonical plan state (.pan/spec.vbrief.json); clear only mutable
  // per-workspace artifacts that would belong to a previous issue/session.
  // SAFETY: resolve() to absolute path and verify it's under a known workspace prefix
  // to prevent path traversal from ever reaching rmSync.
  const resolvedWorkspace = resolve(workspacePath);
  const resolvedPanDir = resolve(resolvedWorkspace, PAN_DIRNAME);
  const isUnderWorkspacesDir = resolvedWorkspace.match(/\/workspaces\/feature-[a-z0-9-]+$/);
  if (!resumingSetup && isUnderWorkspacesDir && existsSync(join(resolvedWorkspace, '.git'))) {
    if (resolvedPanDir === join(resolvedWorkspace, PAN_DIRNAME) && existsSync(resolvedPanDir)) {
      for (const filePath of [
        join(resolvedPanDir, PAN_CONTINUE_FILENAME),
        join(resolvedPanDir, PAN_SESSIONS_FILENAME),
        join(resolvedPanDir, PAN_CONTEXT_FILENAME),
      ]) {
        if (existsSync(filePath)) {
          unlinkSync(filePath);
        }
      }

      const feedbackDir = join(resolvedPanDir, PAN_FEEDBACK_DIRNAME);
      if (existsSync(feedbackDir)) {
        rmSync(feedbackDir, { recursive: true, force: true });
      }
    }

    result.steps.push('Cleared stale workspace-local .pan runtime state');
  }

  // Ensure runtime-only Overdeck and Claude Code sync paths are in the project's .gitignore
  try {
    ensurePanGitignore(projectConfig.path);
    result.steps.push('Verified runtime-only Overdeck and Claude Code sync paths are in .gitignore');
  } catch (gitignoreErr: any) {
    // Non-fatal — log but don't block workspace creation
    result.steps.push(`Warning: could not update .gitignore: ${gitignoreErr.message}`);
  }

  // Sanitize any docker-compose files in the workspace to use platform-agnostic paths
  // This handles files inherited from worktrees that may have hardcoded home paths
  const devcontainerDir = join(workspacePath, '.devcontainer');
  if (existsSync(devcontainerDir)) {
    const composeFiles = readdirSync(devcontainerDir)
      .filter(f => f.includes('compose') && (f.endsWith('.yml') || f.endsWith('.yaml')));
    for (const composeFile of composeFiles) {
      sanitizeComposeFile(join(devcontainerDir, composeFile));
    }
    if (composeFiles.length > 0) {
      result.steps.push(`Sanitized ${composeFiles.length} compose file(s) for platform compatibility`);
    }
  }

  // Install dependencies using the project's package manager.
  // Stale or partial node_modules from a previous failed install can leave broken symlinks
  // (e.g. packages/contracts/node_modules/tsdown → missing .bun store entry) that make
  // Docker init containers fail with ERR_MODULE_NOT_FOUND. Wipe any existing node_modules
  // before installing so bun always starts from a clean slate.
  progress('Installing dependencies', projectConfig.package_manager || 'detecting...');
  if (!hasPackageJson(workspacePath)) {
    // PAN-4929: a polyrepo container root has no package.json; npm would walk up to an
    // ancestor, fail, and leave a stray lockfile there.
    result.steps.push('No root package.json; skipped root install');
    progress('Installing dependencies', 'No root package.json — skipped', 'complete');
  } else {
    const pkgManager = projectConfig.package_manager || (existsSync(join(workspacePath, 'bun.lock')) ? 'bun' : 'npm');

    // Remove stale node_modules directories (root + nested workspace packages) before install
    const staleModulesDirs = [
      join(workspacePath, 'node_modules'),
      ...(projectConfig.workspace_packages ?? []).map(p => join(workspacePath, p.path, 'node_modules')),
    ];
    for (const dir of staleModulesDirs) {
      if (existsSync(dir)) {
        await execAsync(`rm -rf "${dir}"`);
      }
    }

    // Re-check before the install: space may have gone since admission. The
    // setup-incomplete marker stays, so a retry resumes (PAN-4171).
    const installDiskError = await checkDiskFloor(workspacePath);
    if (installDiskError) {
      result.errors.push(installDiskError);
      result.success = false;
      progress('Installing dependencies', 'Disk low — workspace creation held', 'error');
      return result;
    }

    const installCmd = installCommandFor(pkgManager, workspacePath);
    try {
      // No timeout — cold installs on fresh machines can take several minutes.
      // A failed install leaves a broken workspace; treat it as fatal.
      await execAsync(installCmd, { cwd: workspacePath, encoding: 'utf-8' });
      result.steps.push(`Installed dependencies (${pkgManager})`);
      progress('Installing dependencies', `${pkgManager} — done`, 'complete');
    } catch (installErr: any) {
      const msg = `Dependency install failed (${pkgManager}): ${installErr.message?.slice(0, 200)}`;
      result.errors.push(msg);
      result.success = false;
      progress('Installing dependencies', 'Failed — workspace creation aborted', 'error');
      return result;
    }
  }

  // Opt-in per-repo installs for polyrepo repos that set package_manager (PAN-4929).
  // Unset means a container or the quality gates own that repo's dependencies.
  if (workspaceConfig.type === 'polyrepo' && workspaceConfig.repos) {
    for (const repo of workspaceConfig.repos) {
      if (repo.link_type === 'symlink' || !repo.package_manager) continue;
      const repoDir = join(workspacePath, repo.name);
      if (!existsSync(repoDir)) continue; // progressive mode: repo not added yet
      if (!hasPackageJson(repoDir)) {
        result.steps.push(`${repo.name}: no package.json; skipped install`);
        continue;
      }
      const repoDiskError = await checkDiskFloor(repoDir);
      if (repoDiskError) {
        result.errors.push(repoDiskError);
        result.success = false;
        progress('Installing dependencies', `Disk low — workspace creation held in ${repo.name}`, 'error');
        return result;
      }
      progress('Installing dependencies', `${repo.name} (${repo.package_manager})`);
      try {
        await execAsync(installCommandFor(repo.package_manager, repoDir), { cwd: repoDir, encoding: 'utf-8' });
        result.steps.push(`Installed dependencies in ${repo.name} (${repo.package_manager})`);
      } catch (installErr: any) {
        result.errors.push(`Dependency install failed in ${repo.name} (${repo.package_manager}): ${installErr.message?.slice(0, 200)}`);
        result.success = false;
        progress('Installing dependencies', `Failed in ${repo.name} — workspace creation aborted`, 'error');
        return result;
      }
    }
  }

  // Package installers such as Husky regenerate the resolved hooks directory.
  // Reinstall the guard after dependencies so workspace creation cannot erase it.
  const hookTargets = workspaceConfig.type === 'polyrepo' && workspaceConfig.repos
    ? workspaceConfig.repos
      .filter(repo => repo.link_type !== 'symlink')
      .map(repo => join(workspacePath, repo.name))
      .filter(path => existsSync(join(path, '.git')))
    : [workspacePath];
  try {
    for (const hookTarget of hookTargets) {
      // A resumed setup finds a worktree that may hold earlier work, so its own settings are not trusted.
      await installPreRebaseHook(hookTarget, { fresh: !resumingSetup });
    }
  } catch (hookErr: any) {
    result.errors.push(`Pre-rebase guard install failed: ${hookErr.message?.slice(0, 200)}`);
    result.success = false;
    return result;
  }

  // Build workspace packages (e.g., @overdeck/contracts) so types resolve correctly
  const workspacePackages = projectConfig.workspace_packages;
  if (workspacePackages && workspacePackages.length > 0) {
    progress('Building workspace packages', workspacePackages.map(p => p.path).join(', '));
    for (const pkg of workspacePackages) {
      try {
        // No timeout — tsdown builds can be slow on first run with a cold cache.
        await execAsync(pkg.build_command, { cwd: join(workspacePath, pkg.path), encoding: 'utf-8' });
        result.steps.push(`Built workspace package: ${pkg.path}`);
      } catch (buildErr: any) {
        const msg = `Workspace package build failed (${pkg.path}): ${buildErr.message?.slice(0, 200)}`;
        result.errors.push(msg);
        result.success = false;
        progress('Building workspace packages', `Failed on ${pkg.path} — workspace creation aborted`, 'error');
        return result;
      }
    }
    progress('Building workspace packages', 'Packages built', 'complete');
  }

  // Configure DNS
  if (workspaceConfig.dns) {
    const dnsMethod = workspaceConfig.dns.sync_method || 'wsl2hosts';
    for (const entryPattern of workspaceConfig.dns.entries) {
      const hostname = replacePlaceholders(entryPattern, placeholders);

      if (addDnsEntry(dnsMethod, hostname)) {
        result.steps.push(`Added DNS entry: ${hostname} (${dnsMethod})`);
      }
    }

    // Sync to Windows if using wsl2hosts method
    if (dnsMethod === 'wsl2hosts') {
      const synced = await syncDnsToWindows();
      if (synced) {
        result.steps.push('Synced DNS to Windows hosts file');
      }
    }
  }

  // Assign ports
  if (workspaceConfig.ports) {
    for (const [portName, portConfig] of Object.entries(workspaceConfig.ports)) {
      const portFile = join(projectConfig.path, `.${portName}-ports`);
      try {
        const port = assignPort(portFile, featureFolder, portConfig.range);
        result.steps.push(`Assigned ${portName} port: ${port}`);
        // Add to placeholders for use in templates
        (placeholders as any)[`${portName.toUpperCase()}_PORT`] = String(port);
      } catch (error) {
        result.errors.push(`Failed to assign ${portName} port: ${error}`);
      }
    }
  }

  // Install base Overdeck skills/agents/rules from cache
  progress('Installing skills & templates', 'Overdeck skills, agents, rules');
  const mergeResult = mergeSkillsIntoWorkspace(workspacePath);
  const mergeTotal = mergeResult.added.length + mergeResult.updated.length;
  if (mergeTotal > 0) {
    result.steps.push(`Installed ${mergeTotal} Overdeck files (${mergeResult.added.length} new, ${mergeResult.updated.length} updated)`);
  }

  // Overlay project-local skills from .pan/skills/ (higher precedence than global cache)
  const panMergeResult = mergePanSkillsIntoWorkspace(projectConfig.path, workspacePath);
  if (panMergeResult.added.length > 0) {
    result.steps.push(`Installed ${panMergeResult.added.length} project-local skill file(s) from .pan/skills/ (${panMergeResult.overlayed.join(', ')})`);
  }

  // Process agent templates (project template overlay — wins over Overdeck base)
  if (workspaceConfig.agent?.template_dir) {
    const templateDir = join(projectConfig.path, workspaceConfig.agent.template_dir);

    // Process template files
    const configuredTemplates = workspaceConfig.agent.templates;
    const discoveredTemplates = configuredTemplates === undefined
      ? readdirSync(templateDir)
        .filter((source) => source.endsWith('.template'))
        .map((source) => ({ source, target: source.slice(0, -'.template'.length) }))
      : configuredTemplates;
    const safeTemplates = discoveredTemplates.filter(({ target }) => !isHarnessNativeTarget(target));
    const templateSteps = processTemplates(
      templateDir,
      workspacePath,
      placeholders,
      safeTemplates,
    );
    result.steps.push(...templateSteps);

    // Copy .claude/ directories from project template (copy_dirs replaces legacy symlinks)
    const dirsToSync = (workspaceConfig.agent.copy_dirs || workspaceConfig.agent.symlinks)
      ?.filter((dir) => !isHarnessNativeTarget(dir));
    if (dirsToSync) {
      const copySteps = copyProjectTemplateDirs(templateDir, workspacePath, dirsToSync, placeholders);
      result.steps.push(...copySteps);
    }
  }

  // Generate .env file
  if (workspaceConfig.env?.template) {
    const envContent = replacePlaceholders(workspaceConfig.env.template, placeholders);
    writeWorkspaceEnvFile(workspacePath, envContent);
    result.steps.push('Created .env file');
  }

  // PAN-6006: the closed-issue reaper treats what the template and `.env`
  // steps wrote as regenerable only while each file keeps this hash.
  try {
    await recordWorkspaceSetupFiles(workspacePath, projectConfig.path, workspaceConfig);
  } catch (err) {
    result.errors.push(`Failed to record the files setup wrote: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Render the workspace's `.devcontainer/` from the project's compose
  // template. All template processing, file copies, $HOME sanitization, and
  // ./dev symlink wiring lives in `renderDevcontainerSync` so the same code path
  // is used here, by `ensureDevcontainer` (self-heal), and by any future
  // re-render command. See `./workspace/devcontainer-renderer.ts`.
  if (workspaceConfig.docker?.compose_template) {
    try {
      const renderResult = renderDevcontainer({
        workspacePath,
        projectConfig,
        featureName,
      });
      result.steps.push(...renderResult.steps);
      for (const warning of renderResult.warnings) {
        result.errors.push(warning);
      }
    } catch (err: any) {
      result.errors.push(`Failed to render .devcontainer/: ${err.message ?? err}`);
    }
  }

  // Note: Beads initialization is handled by the calling command (workspace.ts)
  // With beads v0.47.1+, worktrees use shared database with labels for isolation
  // The workspace.ts command creates a bead with workspace:issue-id label

  // Set up Cloudflare tunnel for external access (before Docker so containers can use tunnel URLs)
  if (workspaceConfig.tunnel) {
    const tunnelResult = await addTunnelIngress(workspaceConfig.tunnel, placeholders);
    result.steps.push(...tunnelResult.steps);
    if (!tunnelResult.success) {
      result.errors.push(setupStepError('Tunnel setup', tunnelResult.steps));
    }
  }

  // Create Hume EVI config and write env file for Docker (before Docker so containers pick up the config ID)
  let humeFailed = false;
  if (workspaceConfig.hume) {
    const humeResult = await createHumeConfig(workspaceConfig.hume, placeholders, {
      project: { key: projectConfig.name, config: projectConfig },
    });
    result.steps.push(...humeResult.steps);
    if (humeResult.configId) {
      writeFileSync(
        join(workspacePath, '.hume-config'),
        `HUME_CONFIG_ID=${humeResult.configId}\nVITE_HUME_CONFIG_ID=${humeResult.configId}\n`,
      );
      result.steps.push('Wrote .hume-config with Hume EVI config ID');
    }
    if (!humeResult.success) {
      humeFailed = true;
      result.errors.push(setupStepError('Hume EVI config setup', humeResult.steps));
    }
  }

  progress('Installing skills & templates', 'Skills and templates ready', 'complete');

  // Start Docker containers if requested
  if (startDocker) {
    progress('Starting Docker containers', 'Building and starting services');
    // Check for Traefik
    if (workspaceConfig.docker?.traefik) {
      // Always use the installed Traefik location (~/.overdeck/traefik/), not the
      // template source in projects.yaml. The template is copied to ~/.overdeck/traefik/
      // during `pan install`, and the installed copy has the correct volume mounts
      // (dynamic configs, certs) relative to ~/.overdeck/traefik/.
      const traefikPath = join(homedir(), '.overdeck', 'traefik', 'docker-compose.yml');
      if (existsSync(traefikPath)) {
        try {
          await execAsync(`docker compose -f "${traefikPath}" up -d`, { cwd: join(homedir(), '.overdeck', 'traefik') });
          result.steps.push('Started Traefik');
        } catch (error: any) {
          const msg = error?.message || String(error);
          if (msg.includes('port is already allocated') || msg.includes('address already in use')) {
            // Traefik (or another reverse proxy) is already running — not an error
            result.steps.push('Traefik already running (port in use)');
          } else {
            result.errors.push(`Failed to start Traefik: ${error}`);
          }
        }
      }
    }

    // Start workspace containers
    const composeLocations = [
      join(workspacePath, 'docker-compose.yml'),
      join(workspacePath, 'docker-compose.yaml'),
      join(workspacePath, '.devcontainer', 'docker-compose.yml'),
      join(workspacePath, '.devcontainer', 'docker-compose.devcontainer.yml'),
    ];

    for (const composePath of composeLocations) {
      if (existsSync(composePath)) {
        const composeDiskError = await checkDiskFloor(workspacePath);
        if (composeDiskError) {
          result.errors.push(composeDiskError);
          break;
        }
        try {
          // Don't pass -p: the compose file's `name:` field is the authority.
          // Passing -p with a different value creates a second Docker project
          // on container restart, splitting services onto separate networks.
          await prepareStackNetworks({ composeFile: composePath });
          await execAsync(`docker compose -f "${composePath}" up -d --build`, { cwd: dirname(composePath), timeout: 300000 });
          result.steps.push(`Started containers from ${basename(composePath)}`);
        } catch (error) {
          result.errors.push(`Failed to start containers: ${error}`);
        }
        break;
      }
    }
  }

  if (startDocker) {
    progress('Starting Docker containers', 'Containers running', 'complete');
  }

  // Pre-trust workspace directory in Claude Code so agents don't get the trust prompt
  try {
    await preTrustDirectory(workspacePath);
    result.steps.push('Pre-trusted workspace in Claude Code');
  } catch {
    // Non-fatal — agent can still work, user will just see trust prompt
  }

  // PAN-8064: no copy of the user's settings; a workspace of Overdeck itself gets one without secrets. This runs before
  // the caveman step, which writes `.caveman-variant` again: its write time tells the old copies.
  const copies = await refreshSettingsCopies(workspacePath, projectConfig);
  if (copies.written.length > 0) result.steps.push(`Wrote the Overdeck config without keys (${copies.written.join(', ')})`);
  if (copies.kept.length > 0) result.steps.push(`Kept settings files that Overdeck did not write or somebody changed: ${copies.kept.join(', ')}`);
  for (const error of copies.errors) result.steps.push(`Warning: settings copies: ${error}`);

  // Inject caveman hooks into workspace .claude/settings.json (if enabled in config)
  try {
    const { determineCavemanVariant, injectCavemanSettings } = await import('../caveman/workspace.js');
    const yamlConfig = loadYamlConfig();
    const cavemanConfig = yamlConfig.config.caveman;
    const variant = determineCavemanVariant(cavemanConfig);
    await injectCavemanSettings(workspacePath, variant);
    if (variant === 'enabled') {
      result.steps.push('Injected caveman compression hooks into .claude/settings.json');
    } else if (variant === 'disabled') {
      result.steps.push('Caveman A/B test: assigned disabled variant for this workspace');
    }
  } catch (cavemanErr: unknown) {
    // Non-fatal — workspace works without caveman
    result.steps.push(`Caveman setup skipped: ${cavemanErr instanceof Error ? cavemanErr.message : String(cavemanErr)}`);
  }

  try {
    const { injectMemoryHookSettings } = await import('../caveman/workspace.js');
    await injectMemoryHookSettings(workspacePath);
    result.steps.push('Injected memory hooks into .claude/settings.json');
  } catch (memoryHookErr: unknown) {
    result.steps.push(`Memory hook setup skipped: ${memoryHookErr instanceof Error ? memoryHookErr.message : String(memoryHookErr)}`);
  }

  // PAN-4171: every setup step has run. Soft failures above (ports, tunnel,
  // Docker) are reported in `errors` but are not re-run on a retry. PAN-5489:
  // a failed Hume step keeps the marker, so the next create re-runs it and
  // writes .hume-config (the step reuses an existing config by name).
  if (!humeFailed) clearWorkspaceSetupIncomplete(workspacePath);

  result.success = result.errors.length === 0;
  return result;
  })();

  if (!outcome.success && createdWorkspaceRowId && !worktreeCreated) {
    try {
      await deleteWorkspace(createdWorkspaceRowId);
    } catch (err) {
      outcome.errors.push(`Also failed to compensate the pre-created workspace row: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return outcome;
}
