/**
 * `pan start <id> --dry-run` (PAN-8202): what a start would do, and nothing else.
 *
 * `projectStart` reads git refs, the project registry and the files of an
 * existing workspace, and answers a plain value. It never writes: no fetch, no
 * worktree, no branch, no hold, no session. `issueCommand` calls
 * `previewStart` before the first step of a start that changes something, so a
 * dry run cannot reach those steps. A reason why the real start would refuse is
 * a `problem`: the preview still prints, then exits 1.
 *
 * It reads the refs that are already here. The real start fetches first, so its
 * base can be newer than the commit shown.
 */
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import chalk from 'chalk';
import type { Ora } from 'ora';

import { readPlanningContext } from '../../lib/cloister/work-agent-prompt.js';
import { hostGitEnv } from '../../lib/git/folder-git.js';
import { applyGitRepoExecGuard } from '../../lib/git-repo-exec-guard.js';
import { homeWorkspacePath } from '../../lib/issue-home-record.js';
import { issueProjectConfig } from '../../lib/issue-project-path.js';
import { getPRDDraftPath, hasPRDDraft } from '../../lib/prd-draft.js';
import { resolveWorkspaceRepoRoots } from '../../lib/project-repos.js';
import { operatorPushWorkflowRefusal } from '../../lib/projects/push-policy.js';
import { folderStaysLocal } from '../../lib/projects/stays-local.js';
import { isKeyedRoot } from '../../lib/workspace-root-layout.js';
import { isWorkspaceSetupIncomplete } from '../../lib/workspace-manager/setup-marker.js';
import { readWorkspacePlanSync } from '../../lib/xbrief/io.js';
import { exitCli } from '../exit.js';
import type { PlanningMode } from './planning-mode.js';

const execFileAsync = promisify(execFile);

export interface StartPreviewRequest {
  issueId: string;
  projectRoot: string;
  /** The issue's workspace when one exists. */
  workspace: string | null;
  /** The issue's plan, as `findIssuePlan` answers it, or null. */
  plan: string | null;
  planningMode: PlanningMode;
  /** Why the small path was chosen or not, when that was decided. */
  planningReason?: string;
  model: string;
  /** The planner works here, and the work agent then starts on a new Fly machine. */
  remoteAfterPlanning?: boolean;
  /** What `--fresh` and `--force` would change first, one sentence each. */
  changes?: readonly string[];
  /** Why the start would refuse, found by the caller. */
  problems?: readonly string[];
}

export interface RepoPreview {
  /** The repository's key; null when the workspace has one repository. */
  key: string | null;
  branch: string;
  action: 'create' | 'reuse';
  /** What the branch starts from, or what it holds now. */
  base: string;
}

export interface StartPreview {
  headline: string;
  agentId: string;
  workspace: { path: string; action: 'create' | 'reuse' | 'finish' };
  repos: RepoPreview[];
  problems: string[];
}

/** Git that only reads: no hooks or filters of the repository, and no refresh of its index. */
async function readGit(dir: string, args: readonly string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...(await hostGitEnv(dir) ?? process.env), GIT_OPTIONAL_LOCKS: '0' };
  applyGitRepoExecGuard(env);
  return (await execFileAsync('git', [...args], { cwd: dir, encoding: 'utf-8', env })).stdout.trim();
}

/** The short commit of `ref`, or null when it does not exist or git cannot read `dir`. */
async function commitOf(dir: string, ref: string): Promise<string | null> {
  return readGit(dir, ['rev-parse', '--verify', '--quiet', '--short', `${ref}^{commit}`]).catch(() => null);
}

/** Whether `dir` is the top of a checkout without changes, so a start may switch it off main. */
export async function isCleanCheckoutRoot(dir: string): Promise<boolean> {
  const [topLevel, status] = await Promise.all([
    readGit(dir, ['rev-parse', '--show-toplevel']),
    readGit(dir, ['status', '--porcelain', '--ignore-submodules=dirty']),
  ]);
  return resolve(topLevel) === resolve(dir) && status === '';
}

interface PlannedRepo {
  key: string | null;
  repoPath: string;
  branch: string;
  /** Null: the branch is cut from what the checkout has as HEAD (a project without a workspace config). */
  defaultBranch: string | null;
}

/** The worktrees that `pan workspace create` makes, in its order. */
function plannedRepos(issueId: string, projectRoot: string): PlannedRepo[] {
  const project = issueProjectConfig(issueId);
  const config = project?.workspace;
  const branch = `feature/${issueId.toLowerCase()}`;
  if (!project || !config) return [{ key: null, repoPath: projectRoot, branch, defaultBranch: null }];
  if (config.type !== 'polyrepo' || !config.repos) {
    return [{ key: null, repoPath: project.path, branch, defaultBranch: config.default_branch || 'main' }];
  }
  const included = config.progressive && config.always_include
    ? config.repos.filter((repo) => config.always_include!.includes(repo.name))
    : config.repos;
  return included.filter((repo) => repo.link_type !== 'symlink').map((repo) => ({
    key: repo.name,
    repoPath: resolve(project.path, repo.path),
    branch: `${repo.branch_prefix || 'feature/'}${issueId.toLowerCase()}`,
    defaultBranch: repo.default_branch || config.default_branch || 'main',
  }));
}

/** The branch choice of `createWorktree`: a branch that exists is kept, else a new one is cut from the base. */
async function projectNewWorktree(repo: PlannedRepo, problems: string[]): Promise<RepoPreview> {
  const { key, repoPath, branch, defaultBranch } = repo;
  const existing = await commitOf(repoPath, `refs/heads/${branch}`);
  if (existing) return { key, branch, action: 'reuse', base: `the existing local branch at ${existing}` };
  const local = folderStaysLocal(repoPath);
  if (defaultBranch !== null && !local) {
    const pushed = await commitOf(repoPath, `refs/remotes/origin/${branch}`);
    if (pushed) return { key, branch, action: 'reuse', base: `origin/${branch} at ${pushed}` };
    const fetched = await commitOf(repoPath, `refs/remotes/origin/${defaultBranch}`);
    return { key, branch, action: 'create', base: `origin/${defaultBranch}${fetched ? ` at ${fetched}` : ''}; the start fetches it first` };
  }
  const name = defaultBranch === null ? 'the checked-out commit' : `the local branch ${defaultBranch}`;
  const at = await commitOf(repoPath, defaultBranch === null ? 'HEAD' : `refs/heads/${defaultBranch}`);
  if (!at) problems.push(`${repoPath} has no commit to start ${branch} from: git cannot read ${name}.`);
  return { key, branch, action: 'create', base: at ? `${name} at ${at}` : name };
}

/** The branches of a workspace that exists, under the rule of `verifyWorkspaceRootBranches`. */
async function projectExistingWorktrees(issueId: string, workspace: string, problems: string[]): Promise<RepoPreview[]> {
  const repos: RepoPreview[] = [];
  for (const root of resolveWorkspaceRepoRoots(issueId.toLowerCase(), workspace)) {
    const key = isKeyedRoot(root) ? root.repoKey : null;
    const branch = await readGit(root.dir, ['branch', '--show-current']).catch(() => '');
    if (branch && branch !== 'main' && branch !== 'master') {
      const at = await commitOf(root.dir, 'HEAD');
      repos.push({ key, branch, action: 'reuse', base: at ? `its current commit ${at}` : 'a branch without commits' });
      continue;
    }
    if (branch && key === null && await isCleanCheckoutRoot(root.dir).catch(() => false)) {
      const feature = `feature/${issueId.toLowerCase()}`;
      const existing = await commitOf(root.dir, `refs/heads/${feature}`);
      repos.push({ key, branch: feature, action: existing ? 'reuse' : 'create', base: `the workspace, which is clean and on ${branch}` });
      continue;
    }
    problems.push(`Workspace${key ? ` repo ${key}` : ''} is on ${branch || 'an unknown'} branch.`);
  }
  return repos;
}

function headlineOf(request: StartPreviewRequest): string {
  const { issueId, plan, planningMode, planningReason } = request;
  if (plan) return `Would start the work agent for ${issueId} from its plan`;
  if (planningMode === 'inline') return `Would start ${issueId} on the small path (${planningReason}): one session plans and builds`;
  if (planningMode === 'skip') return `Would start the work agent for ${issueId} with a minimal plan made from the issue text`;
  return `Would start ${planningMode} planning session for ${issueId} (work agent auto-starts on finalize)`;
}

/** What `pan start` would do for `request`. Reads only. */
export async function projectStart(request: StartPreviewRequest): Promise<StartPreview> {
  const { issueId, projectRoot, workspace } = request;
  const problems = [...(request.problems ?? [])];
  const config = issueProjectConfig(issueId);
  const unfinished = workspace !== null && isWorkspaceSetupIncomplete(workspace);
  const path = workspace
    ?? (config?.workspace ? homeWorkspacePath(config, issueId) : resolve(projectRoot, 'workspaces', `feature-${issueId.toLowerCase()}`));
  const repos: RepoPreview[] = [];
  if (workspace && !unfinished) repos.push(...await projectExistingWorktrees(issueId, workspace, problems));
  else for (const repo of plannedRepos(issueId, projectRoot)) repos.push(await projectNewWorktree(repo, problems));
  return {
    headline: headlineOf(request),
    agentId: `agent-${issueId.toLowerCase()}`,
    workspace: { path, action: unfinished ? 'finish' : workspace ? 'reuse' : 'create' },
    repos,
    problems,
  };
}

const WORKSPACE_ACTIONS = { create: 'would create', reuse: 'would reuse', finish: 'would finish its setup' } as const;

/** Print what a start would change first and why it would refuse. */
export function printStartChecks(changes: readonly string[] = [], problems: readonly string[] = []): void {
  for (const change of changes) console.log(`  First:      ${change}`);
  for (const problem of problems) console.error(chalk.red(`This start would refuse: ${problem}`));
}

/** Print the preview of `request`; exits 1 when the start would refuse. */
export async function previewStart(request: StartPreviewRequest, spinner: Pick<Ora, 'info'>): Promise<void> {
  const { issueId, plan, workspace } = request;
  const preview = await projectStart(request);
  spinner.info(preview.headline);
  console.log('');
  console.log(chalk.bold('Dry run: nothing was changed.'));
  console.log(`  Agent ID:   ${preview.agentId}`);
  console.log(`  Workspace:  ${preview.workspace.path} (${WORKSPACE_ACTIONS[preview.workspace.action]})`);
  for (const repo of preview.repos) {
    console.log(`  Branch:     ${repo.key ? `${repo.key}: ` : ''}${repo.branch} (would ${repo.action})`);
    console.log(`  Base:       ${repo.key ? `${repo.key}: ` : ''}${repo.base}`);
  }
  console.log(`  Model:      ${request.model}`);
  if (request.remoteAfterPlanning) {
    const refusal = operatorPushWorkflowRefusal(issueId);
    console.log(`  Then:       ${refusal ? `the work agent could not start remotely: ${refusal}` : 'the work agent would start on a new Fly machine after planning'}`);
  }
  printStartChecks(request.changes, []);

  console.log('');
  console.log(chalk.bold('Context:'));
  console.log(`  Plan:       ${plan ?? 'None'}`);
  if (workspace) {
    console.log(`  Planning:   ${await readPlanningContext(workspace) ? 'Found (.pan/continue.json)' : 'None'}`);
    console.log(`  Tasks:      ${readWorkspacePlanSync(workspace)?.plan.items.length ?? 0} checklist items`);
  }
  if (await hasPRDDraft(issueId).catch(() => false)) console.log(`  Pre-workspace PRD: ${chalk.green('✓')} ${getPRDDraftPath(issueId)}`);

  if (preview.problems.length > 0) {
    printStartChecks([], preview.problems);
    return exitCli(1);
  }
}
