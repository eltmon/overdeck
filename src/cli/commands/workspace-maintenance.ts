import { exitCli } from '../exit.js';
import chalk from 'chalk';
import ora from 'ora';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import type { AgentState } from '../../lib/agents.js';
import { normalizeAgentId } from '../../lib/agents/identity.js';
import { listAgentStates } from '../../lib/agents/queries.js';
import { isAlive, isConfirmedDead, type LivenessAsyncDeps, type LivenessVerdict } from '../../lib/agents/liveness.js';
import {
  getProjectSync,
  listProjectsSync,
} from '../../lib/projects.js';
import { canonicalPath } from '../../lib/projects/path-containment.js';
import { requireIssueHome } from '../../lib/issue-home.js';
import { issueProjectConfig } from '../../lib/issue-project-path.js';
import { applyProjectTemplateOverlay, mergeSkillsIntoWorkspace } from '../../lib/skills-merge.js';
import {
  addNewRepoToWorkspace,
  addReposToWorkspace,
} from '../../lib/workspace-manager.js';
import { isOverdeckWorkspace, refreshSettingsCopies, type CopiesProject } from '../../lib/workspace-manager/settings-copies.js';
import { resolveIssueHome } from '../../lib/workspace-manager/issue-members.js';
import { MemberRequestError, printAttachReply, requestIssueMembers, requestMemberRemoval } from './workspace-members-call.js';

interface UseConfigOptions {
  project?: string;
}

export async function useConfigCommand(issueId: string, options: UseConfigOptions): Promise<void> {
  const spinner = ora('Checking the Overdeck config in the workspace...').start();

  try {
    const normalizedId = issueId.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const folderName = `feature-${normalizedId}`;

    // Resolve workspace path
    let workspacePath: string;
    let project: CopiesProject;

    if (options.project) {
      const { project: projectPath } = options;
      project = listProjectsSync().find(({ config }) => canonicalPath(config.path) === canonicalPath(projectPath))?.config ?? { path: projectPath };
      const workspacesDir = join(options.project, 'workspaces');
      workspacePath = join(workspacesDir, folderName);
    } else {
      requireIssueHome(issueId);
      const projectConfig = issueProjectConfig(issueId);
      project = projectConfig ?? { path: process.cwd() };

      if (projectConfig) {
        const workspacesDir = join(projectConfig.path, projectConfig.workspace?.workspaces_dir || 'workspaces');
        workspacePath = join(workspacesDir, folderName);
      } else {
        workspacePath = join(process.cwd(), 'workspaces', folderName);
      }
    }

    if (!existsSync(workspacePath)) {
      spinner.fail(`Workspace not found: ${workspacePath}`);
      return exitCli(1);
    }

    const result = await refreshSettingsCopies(workspacePath, project);

    if (!await isOverdeckWorkspace(workspacePath)) {
      spinner.succeed('Nothing is copied into this workspace: agents get their settings from the launch.');
    } else if (result.written.length > 0) {
      spinner.succeed('Copied the Overdeck config without keys into the workspace');
    } else {
      spinner.warn('No Overdeck config was copied into the workspace');
    }

    const print = (label: string, files: string[]): void => {
      if (files.length === 0) return;
      console.log(chalk.dim(`  ${label}:`));
      for (const file of files) console.log(chalk.dim(`    • ${file}`));
    };
    print('Copied', result.written);
    print('Removed (old copies of your settings)', result.removed);
    print('Kept (Overdeck did not write these files, or somebody changed them; they may hold keys)', result.kept);
    for (const error of result.errors) console.log(chalk.yellow(`  ⚠ ${error}`));

  } catch (error: any) {
    spinner.fail(`Failed to copy config: ${error.message}`);
    return exitCli(1);
  }
}

interface UpdateOptions {
  force?: boolean;
}

/**
 * The running agent whose harness is live in `workspacePath`, if any (#4109).
 * Liveness comes from the backend-aware oracle, never the tmux-only
 * `tmuxActive` flag, which reads every Herdr agent as gone. A probe that could
 * not answer counts as live: the guard blocks the update rather than rewrite a
 * workspace under a running agent.
 */
export async function findLiveAgentInWorkspace(
  workspacePath: string,
  agents: AgentState[] = listAgentStates({ status: 'running' }),
  livenessDeps: LivenessAsyncDeps = {},
): Promise<AgentState | undefined> {
  const candidates = agents.filter((agent) => agent.workspace === workspacePath && agent.status === 'running');
  for (const agent of candidates) {
    const verdict = await isAlive(normalizeAgentId(agent.id), livenessDeps).catch(
      (): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' }),
    );
    if (!isConfirmedDead(verdict)) return agent;
  }
  return undefined;
}

export async function updateCommand(issueId: string, options: UpdateOptions): Promise<void> {
  const spinner = ora('Updating workspace skills...').start();

  try {
    const normalizedId = issueId.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const folderName = `feature-${normalizedId}`;

    // Resolve project and workspace path
    requireIssueHome(issueId);
    const projectConfig = issueProjectConfig(issueId);

    if (!projectConfig) {
      spinner.fail(`No project found for issue ${issueId}`);
      return exitCli(1);
    }

    const workspaceConfig = projectConfig.workspace;
    const workspacesDir = join(projectConfig.path, workspaceConfig?.workspaces_dir || 'workspaces');
    const workspacePath = join(workspacesDir, folderName);

    if (!existsSync(workspacePath)) {
      spinner.fail(`Workspace not found: ${workspacePath}`);
      return exitCli(1);
    }

    // Check if an agent is running in this workspace
    const agentInWorkspace = await findLiveAgentInWorkspace(workspacePath);

    if (agentInWorkspace && !options.force) {
      spinner.fail(`Agent ${agentInWorkspace.id} is running in this workspace`);
      console.log(chalk.dim('  Use --force to update anyway, or stop the agent first.'));
      return exitCli(1);
    }

    if (agentInWorkspace) {
      spinner.warn(`Agent ${agentInWorkspace.id} is running — updating anyway (--force)`);
    }

    // Merge skills, agents, and rules
    spinner.text = 'Merging skills and agents...';
    const result = mergeSkillsIntoWorkspace(workspacePath);

    // Apply project template overlay if configured
    if (workspaceConfig?.agent?.template_dir && (workspaceConfig.agent.copy_dirs || workspaceConfig.agent.symlinks)) {
      spinner.text = 'Applying project template overlay...';
      const templateDir = join(projectConfig.path, workspaceConfig.agent.template_dir);
      const overlayed = applyProjectTemplateOverlay(workspacePath, templateDir);
      result.overlayed = overlayed;
    }

    const totalMerged = result.added.length + result.updated.length;
    spinner.succeed(`Updated workspace: ${totalMerged} files (${result.added.length} new, ${result.updated.length} updated)`);

    if (result.skipped.length > 0) {
      console.log(chalk.dim(`  Skipped: ${result.skipped.length} files`));
      for (const s of result.skipped.slice(0, 5)) {
        console.log(chalk.dim(`    - ${s}`));
      }
      if (result.skipped.length > 5) {
        console.log(chalk.dim(`    ... and ${result.skipped.length - 5} more`));
      }
    }

    if (result.overlayed.length > 0) {
      console.log(chalk.cyan(`  Overlayed: ${result.overlayed.length} project template files`));
    }

  } catch (error: any) {
    spinner.fail(`Failed to update workspace: ${error.message}`);
    return exitCli(1);
  }
}

interface AddRepoOptions {
  dryRun?: boolean;
  group?: string;
  new?: string;
  project?: string;
}

interface RepoGroups {
  groups: Record<string, string[] | '*'>;
}

/**
 * Load repo groups from the groups_file
 */
function loadRepoGroups(groupsFilePath: string): RepoGroups {
  const content = readFileSync(groupsFilePath, 'utf8');
  return YAML.parse(content) as RepoGroups;
}

/** The issue's home project key, or null when no single registered project owns its prefix. */
function issueHomeKey(workspaceId: string): string | null {
  try {
    return resolveIssueHome(workspaceId.toUpperCase()).key;
  } catch {
    return null;
  }
}

/**
 * PAN-6944: attach registered project `key` to the issue through the
 * dashboard's members route, then print each worktree's path, branch and PR
 * target. A dry run plans the attach and creates nothing.
 */
export async function attachRegisteredProject(workspaceId: string, key: string, dryRun = false): Promise<void> {
  const spinner = ora(`${dryRun ? 'Planning' : 'Attaching'} registered project ${key}...`).start();
  try {
    const reply = await requestIssueMembers(workspaceId, [key], 'attach', dryRun);
    if (dryRun) spinner.succeed(`Dry run: would attach ${key} to ${reply.issueId}`);
    else spinner.succeed(`Attached ${key} to ${reply.issueId}`);
    printAttachReply(reply);
  } catch (error) {
    spinner.fail(error instanceof MemberRequestError ? error.message : `Failed to attach ${key}: ${(error as Error).message}`);
    return exitCli(1);
  }
}

/**
 * PAN-6944: remove an accidentally attached member project (operator only).
 * The dashboard refuses the home, and a member with local changes, commits,
 * a claimed task, a PR or a landed merge.
 */
export async function removeRepoCommand(workspaceId: string, options: { project: string }): Promise<void> {
  const spinner = ora(`Removing member project ${options.project}...`).start();
  try {
    const reply = await requestMemberRemoval(workspaceId, options.project);
    spinner.succeed(`Removed ${reply.removed} from ${reply.issueId}`);
    for (const step of reply.steps) console.log(chalk.dim(`  ${step}`));
  } catch (error) {
    spinner.fail(error instanceof MemberRequestError ? error.message : `Failed to remove ${options.project}: ${(error as Error).message}`);
    return exitCli(1);
  }
}

/**
 * Add repositories to a progressive polyrepo workspace. A project-only call
 * (`--project <key>` naming a project other than the issue's home, with no
 * repo names, `--group` or `--new`) attaches that registered project instead.
 */
export async function addRepoCommand(workspaceId: string, repoNames: string[], options: AddRepoOptions): Promise<void> {
  const homeKey = options.project ? issueHomeKey(workspaceId) : null;
  if (options.project && options.project !== homeKey && repoNames.length === 0 && !options.group && !options.new) {
    return attachRegisteredProject(workspaceId, options.project, options.dryRun === true);
  }
  // Every other form keeps the existing polyrepo path below.
  const spinner = ora('Adding repositories...').start();

  try {
    // Normalize workspace ID
    const normalizedId = workspaceId.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const folderName = `feature-${normalizedId}`;

    // Resolve project
    let projectKey: string | null = null;
    let projectConfig: ReturnType<typeof getProjectSync> = null;
    if (options.project) {
      projectKey = options.project;
      projectConfig = getProjectSync(projectKey);
    }

    if (!projectConfig) {
      // Try to find project from workspace path
      const allProjects = listProjectsSync();
      for (const { key, config: p } of allProjects) {
        if (p.workspace?.workspaces_dir) {
          const workspacesDir = join(p.path, p.workspace.workspaces_dir);
          const workspacePath = join(workspacesDir, folderName);
          if (existsSync(workspacePath)) {
            projectKey = key;
            projectConfig = p;
            break;
          }
        }
      }
    }

    if (!projectConfig || !projectKey) {
      spinner.fail(`No project found for workspace ${workspaceId}`);
      return exitCli(1);
    }

    const workspaceConfig = projectConfig.workspace;
    if (!workspaceConfig || workspaceConfig.type !== 'polyrepo') {
      spinner.fail(`Project ${projectConfig.name} does not use polyrepo workspace`);
      return exitCli(1);
    }

    if (options.new) {
      if (options.group) {
        spinner.fail('--new cannot be combined with --group');
        return exitCli(1);
      }
      if (repoNames.length > 1) {
        spinner.fail('--new accepts at most one repository name');
        return exitCli(1);
      }

      const result = await addNewRepoToWorkspace({
        projectKey,
        projectConfig,
        featureName: normalizedId,
        gitUrl: options.new,
        repoName: repoNames[0],
        dryRun: options.dryRun,
      });
      if (!result.success) {
        spinner.fail(`Failed to register new repo: ${result.errors.join(', ')}`);
        for (const step of result.steps) console.log(chalk.dim(`  ${step}`));
        return exitCli(1);
      }

      if (options.dryRun) spinner.succeed('Dry run complete');
      else spinner.succeed(`Registered and added ${repoNames[0] || 'new repository'}`);
      for (const step of result.steps) console.log(chalk.green(`  ${step}`));
      return;
    }

    if (!workspaceConfig.progressive) {
      spinner.warn('This workspace was not created with progressive mode — all configured repos should already exist');
    }

    // Resolve repo names (expand groups if --group specified)
    let targetRepoNames = repoNames;

    if (options.group) {
      if (!workspaceConfig.groups_file) {
        spinner.fail('--group requires groups_file to be set in workspace config');
        return exitCli(1);
      }

      const groupsFilePath = join(projectConfig.path, workspaceConfig.groups_file);
      if (!existsSync(groupsFilePath)) {
        spinner.fail(`Groups file not found: ${groupsFilePath}`);
        return exitCli(1);
      }

      const groups = loadRepoGroups(groupsFilePath);

      if (options.group === 'all' || groups.groups[options.group] === '*') {
        targetRepoNames = workspaceConfig.repos!.map(r => r.name);
      } else if (Array.isArray(groups.groups[options.group])) {
        targetRepoNames = groups.groups[options.group] as string[];
      } else {
        spinner.fail(`Unknown group: ${options.group}`);
        return exitCli(1);
      }
    }

    if (targetRepoNames.length === 0) {
      spinner.fail('No repos to add');
      return exitCli(1);
    }

    // Add repos to workspace
    const result = await addReposToWorkspace({
      projectConfig,
      featureName: normalizedId,
      repoNames: targetRepoNames,
      dryRun: options.dryRun,
    });

    if (!result.success) {
      spinner.fail(`Failed to add repos: ${result.errors.join(', ')}`);
      for (const step of result.steps) {
        console.log(chalk.dim(`  ${step}`));
      }
      return exitCli(1);
    }

    if (options.dryRun) spinner.succeed('Dry run complete');
    else spinner.succeed(`Added ${targetRepoNames.length} repository(s) to workspace`);
    for (const step of result.steps) {
      if (!step.includes('Skipped')) {
        console.log(chalk.green(`  ${step}`));
      } else {
        console.log(chalk.dim(`  ${step}`));
      }
    }

  } catch (error: any) {
    spinner.fail(`Failed to add repos: ${error.message}`);
    return exitCli(1);
  }
}

// YAML parser - using simple regex-based parsing for repo-groups.yaml
const YAML = {
  parse(content: string): any {
    const result: any = { groups: {} };
    let currentSection = null;
    let currentIndent = 0;

    for (const line of content.split('\n')) {
      // Skip empty lines and comments
      if (!line.trim() || line.trim().startsWith('#')) continue;

      const indent = line.search(/\S/);
      const trimmed = line.trim();

      if (trimmed.startsWith('groups:')) {
        currentSection = 'groups';
        continue;
      }

      if (currentSection === 'groups') {
        const match = trimmed.match(/^(\w+):\s*(.*)$/);
        if (match) {
          const [, key, value] = match;
          if (value.trim() === '' || value.trim() === '*') {
            result.groups[key] = value.trim() === '*' ? '*' : [];
          } else {
            // Inline array
            result.groups[key] = value.replace(/[\[\]]/g, '').split(',').map((s: string) => s.trim()).filter(Boolean);
          }
        }
      }
    }

    return result;
  }
};
