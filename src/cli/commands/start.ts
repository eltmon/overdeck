import { hostGitEnv } from '../../lib/git/folder-git.js';
import { exitCli } from '../exit.js';
import { withHerdrCliHint } from '../herdr-hint.js';
import chalk from 'chalk';
import ora, { type Ora } from 'ora';
import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { createInterface } from 'readline/promises';
import { promisify } from 'util';
import { exec, execFile, execSync } from 'child_process';
const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
import { applyGitRepoExecGuard } from '../../lib/git-repo-exec-guard.js';
import { clearAgentPaused, clearAgentTroubled, getAgentState, spawnAgent } from '../../lib/agents.js';
import { appendOperatorInterventionEvent } from '../../lib/operator-interventions.js';
import { attachHintLines, resolveAttach } from '../../lib/terminal-backends/attach-hint.js';
import { AgentAlreadyRunningError } from '../../lib/agents/start-claim.js';
import { resolveCliStartedBy } from '../../lib/agents/provenance.js';
import { buildWorkspaceCreateEnv } from '../../lib/child-env.js';
import { dashboardFetch } from '../../lib/dashboard-client/agent-credential.js';
import { describeConflictingWorkAgents } from '../../lib/work-agent-conflicts.js';
import { resolveModel as resolveRoleModel, loadConfigSync as loadYamlConfig, type RoleEffort } from '../../lib/config-yaml.js';
import { resolveEffort, InvalidEffortError } from '../../lib/agents/resolve-effort.js';
import { EFFORT_LEVELS, type EffortSource, KNOWN_HARNESSES } from '@overdeck/contracts';
import { syncMainIntoWorkspace } from '../../lib/cloister/merge-agent.js';
import { resolveWorkspaceRepoRoots, type WorkspaceRepoRoot } from '../../lib/project-repos.js';
import { hideStartGateSyncOutput, resolveStartGateGit } from '../../lib/workspaces/start-gate-git.js';
import { isKeyedRoot, layoutOfRoot } from '../../lib/workspace-root-layout.js';
import { resolveProjectFromIssueSync, hasProjects, type ResolvedProject } from '../../lib/projects.js';
import { resolveGitHubIssue, resolveTrackerType } from '../../lib/tracker-utils.js';
import { runGh } from '../../lib/github-quota/run-gh.js';
import { createJiraTrackerForIssue, createRallyTrackerForIssue } from '../../lib/tracker/factory.js';
import { Effect } from 'effect';
import { getLinearApiKey } from '../../lib/shadow-utils.js';
import { getReadableWorkspacePanPaths } from '../../lib/pan-dir/index.js';
import { resolveSwarmPolicy } from '../../lib/swarm-policy.js';
import type { RuntimeName } from '../../lib/runtimes/types.js';
import { findPlanSync, readWorkspacePlanSync } from '../../lib/xbrief/io.js';
import { checkPlanFreshness, formatPlanFreshnessRefusal } from '../../lib/xbrief/freshness.js';
import { findIssuePlan } from '../../lib/xbrief/issue-plan-lookup.js';
import { decideInlinePlanning, gatherInlineFacts } from '../../lib/planning/inline-plan.js';
import { writeAutoStartXBrief, type AutoSynthesizeIssueInput } from '../../lib/xbrief/auto-synthesize.js';
import { transitionStartedXBrief, updateWorkspaceDraftPlanStatus } from './start-status.js';
import { headDeletionEpoch } from './start-freshness.js';
import {
  buildStartPlanningBody,
  printPlanningConnectionError,
  streamPlanningSession,
} from './planning-stream.js';
import { createPlanningProgress, createPrepProgress, runStartPrepStep, warnSyncMainFailure } from './start-prep-progress.js';
/**
 * Check if an issue ID is a Linear issue (has team prefix like MIN-, PAN-, etc.)
 */
function isLinearIssue(issueId: string): boolean {
  return /^[A-Z]+-\d+$/i.test(issueId);
}

import { shouldSkipTrackerUpdate } from '../../lib/shadow-mode.js';
import { createShadowState, updateShadowState } from '../../lib/shadow-state.js';
import { loadConfigSync } from '../../lib/config.js';
import {
  loadWorkspaceMetadata,
  findRemoteWorkspaceMetadata,
} from '../../lib/remote/workspace-metadata.js';
import { isRemoteAvailable } from '../../lib/remote/index.js';
import type { RemoteWorkspaceMetadata } from '../../lib/remote/interface.js';
import type { SpawnRemoteAgentOptions } from '../../lib/remote/remote-agents.js';
import { assertCanStartFresh, getWorkAgentLifecycleState } from '../../lib/work-agent-lifecycle.js';
import { launchModelId, normalizeModelOverride } from '../../lib/model-validation.js';
import { retirementSentence } from '../../lib/model-retirements.js';
import { MODEL_CAPABILITIES } from '../../lib/model-capabilities.js';
import type { ModelId } from '../../lib/settings.js';
import { resolvePlanningMode, type PlanningMode } from './planning-mode.js';
import type { IssueOptions } from './start-options.js';
import { freshSessionRefusal, prepareFreshWorkAgentSession } from './start-fresh-session.js';
import { isCleanCheckoutRoot, previewStart, printStartChecks } from './start-preview.js';
import { workspaceNeedsSetup } from '../../lib/workspace-manager/setup-marker.js';

/**
 * Determine workspace location based on flags and config
 * Returns: 'local' | 'remote' | null (null means check both)
 */
function determineWorkspaceLocation(options: IssueOptions): 'local' | 'remote' | null {
  // Explicit flags take precedence
  if (options.remote && options.local) {
    throw new Error('Cannot specify both --remote and --local');
  }

  if (options.remote) {
    return 'remote';
  }

  if (options.local) {
    return 'local';
  }

  // Check config for default location
  const config = loadConfigSync();
  if (config.remote?.enabled && config.remote.default_location) {
    return config.remote.default_location;
  }

  // Default: check both (local takes precedence if both exist)
  return null;
}

async function confirmHostOverride(options: IssueOptions): Promise<boolean> {
  if (!options.host) return true;

  if (!process.stdin.isTTY) {
    if (options.yes) {
      console.warn(chalk.yellow('--host --yes given in a non-interactive context; bypassing workspace isolation.'));
      return true;
    }
    console.error(chalk.red('Error: --host requires an interactive confirmation, or pass --yes for non-interactive use.'));
    return false;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(chalk.bold('Are you sure? This bypasses workspace isolation. (y/N) '))).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

async function resolveExplicitHarnessFlag(
  rawHarness: string | undefined,
  model: string | undefined,
): Promise<RuntimeName | undefined> {
  if (rawHarness === undefined) {
    return undefined;
  }

  if (!KNOWN_HARNESSES.has(rawHarness)) {
    const harness = rawHarness;
    process.stderr.write(`Invalid --harness value: ${harness}. Expected 'claude-code', 'pi', 'ohmypi', 'codex', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok', or 'antigravity'.\n`);
    return exitCli(1);
  }
  const harness = rawHarness as RuntimeName;

  if (model) {
    const { canUseHarness } = await import('../../lib/harness-policy.js');
    const { getProviderAuthMode } = await import('../../lib/agents.js');
    const { resolveCodexPolicyContext } = await import('../../lib/codex/policy-context.js');
    const authMode = await getProviderAuthMode(model, harness);
    const decision = canUseHarness(harness, model, authMode, await resolveCodexPolicyContext(harness, model, authMode));
    if (!decision.allowed) {
      process.stderr.write(`${decision.reason}\n`);
      return exitCli(1);
    }
  }

  return harness;
}

/**
 * Find workspace directory - checks local first, then remote metadata
 */
function findWorkspaceWithLocation(
  issueId: string,
  location: 'local' | 'remote' | null,
  labels: string[] = []
): { workspacePath: string | null; isRemote: boolean } {
  const normalizedId = issueId.toLowerCase();

  // If explicitly remote, only check remote
  if (location === 'remote') {
    const remoteMetadata = findRemoteWorkspaceMetadata(issueId);
    if (remoteMetadata) {
      return { workspacePath: remoteMetadata.id, isRemote: true };
    }
    return { workspacePath: null, isRemote: true };
  }

  // If explicitly local or no preference, check local first
  if (location === 'local' || location === null) {
    const localWorkspace = findLocalWorkspace(issueId, labels);
    if (localWorkspace) {
      return { workspacePath: localWorkspace, isRemote: false };
    }
  }

  // If no local workspace found and no explicit local preference, check remote
  if (location === null) {
    const remoteMetadata = findRemoteWorkspaceMetadata(issueId);
    if (remoteMetadata) {
      return { workspacePath: remoteMetadata.id, isRemote: true };
    }
  }

  return { workspacePath: null, isRemote: false };
}

/**
 * Find the local workspace directory for an issue.
 */
function findLocalWorkspace(issueId: string, labels: string[] = []): string | null {
  const normalizedId = issueId.toLowerCase();

  // First, try to resolve from project registry
  const resolved = resolveProjectFromIssueSync(issueId, labels);
  if (resolved) {
    const workspaceName = `feature-${normalizedId}`;
    const workspacePath = join(resolved.projectPath, 'workspaces', workspaceName);
    if (existsSync(workspacePath)) {
      return workspacePath;
    }
    // Also try without "feature-" prefix
    const altPath = join(resolved.projectPath, 'workspaces', normalizedId);
    if (existsSync(altPath)) {
      return altPath;
    }
  }

  // Fall back to searching upward from cwd (backward compatible)
  let dir = process.cwd();
  for (let i = 0; i < 10; i++) {
    const workspacesDir = join(dir, 'workspaces');
    if (existsSync(workspacesDir)) {
      // Look for feature-{issue-id} workspace
      const workspaceName = `feature-${normalizedId}`;
      const workspacePath = join(workspacesDir, workspaceName);
      if (existsSync(workspacePath)) {
        return workspacePath;
      }

      // Also try without "feature-" prefix
      const altPath = join(workspacesDir, normalizedId);
      if (existsSync(altPath)) {
        return altPath;
      }
    }

    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return null;
}

/**
 * Find the workspace directory for an issue (local only - backward compatible).
 * @deprecated Use findLocalWorkspace or findWorkspaceWithLocation instead
 */
function findWorkspace(issueId: string, labels: string[] = []): string | null {
  return findLocalWorkspace(issueId, labels);
}

export async function fetchIssueForAutoStart(issueId: string): Promise<AutoSynthesizeIssueInput> {
  const github = resolveGitHubIssue(issueId);
  if (github.isGitHub) {
    try {
      const { stdout } = await runGh(['issue', 'view', String(github.number), '--repo', `${github.owner}/${github.repo}`, '--json', 'title,body,url'], {
        caller: 'cli',
        timeout: 15000,
      });
      const parsed = JSON.parse(stdout) as { title?: string; body?: string; url?: string };
      return { issueId, title: parsed.title || issueId, body: parsed.body || '', url: parsed.url };
    } catch {
      return { issueId, title: issueId, body: '' };
    }
  }

  // PAN-5152, PAN-6605: a Jira or Rally issue's title, description and browse URL.
  const owner = resolveTrackerType(issueId);
  if (owner === 'jira' || owner === 'rally') {
    try {
      const tracker = owner === 'jira' ? createJiraTrackerForIssue(issueId) : createRallyTrackerForIssue(issueId);
      const issue = await Effect.runPromise(tracker.getIssue(issueId));
      return { issueId, title: issue.title || issueId, body: issue.description, url: issue.url };
    } catch {
      return { issueId, title: issueId, body: '' };
    }
  }

  if (isLinearIssue(issueId)) {
    const apiKey = await Effect.runPromise(getLinearApiKey());
    if (apiKey) {
      try {
        const { createLinearClient } = await import('../../lib/tracker/linear-client.js');
        const client = createLinearClient(apiKey);
        const results = await client.searchIssues(issueId, { first: 1 });
        const issue = results.nodes[0];
        if (issue) {
          return { issueId, title: issue.title, body: issue.description ?? '', url: issue.url };
        }
      } catch { /* fall through */ }
    }
  }

  return { issueId, title: issueId, body: '' };
}

/** PAN-4211: `--force` clears the troubled gate the way dashboard `clearGates` does. */
/**
 * PAN-5243: another start owns this agent (a start claim mid-launch, or a live
 * pane whose record is starting or running). Report the winner, touch nothing,
 * exit 0 — callers such as the dashboard's planning auto-handoff and the
 * Flywheel read that as "agent is live", never as spawn-failed. False for any
 * other error, and for a leftover pane on a stopped record, which stays exit 1.
 */
export async function reportLostStartRace(error: unknown, id: string, agentId: string, spinner: Pick<Ora, 'info'>): Promise<boolean> {
  if (!(error instanceof AgentAlreadyRunningError)) return false;
  const state = getAgentState(agentId);
  if (error.phase === 'running' && state?.status !== 'running' && state?.status !== 'starting') return false;
  spinner.info(error.message);
  await printAlreadyRunningHints(id, state ?? { id: agentId });
  return true;
}

/** The "already running" hints: the live pane, how to message it, how to attach (PAN-5243). Exits 0. */
async function printAlreadyRunningHints(id: string, state: Parameters<typeof resolveAttach>[0] & { paneId?: string }): Promise<void> {
  console.log('');
  if (state.paneId) console.log(chalk.dim('Pane:    '), chalk.cyan(state.paneId));
  console.log(chalk.dim('Message it:'), chalk.cyan(`pan tell ${id} "..."`));
  console.log(chalk.dim('Attach:  '), chalk.cyan((await resolveAttach(state)).command));
  process.exitCode = 0;
}

async function clearTroubledForForce(agentId: string, issueId: string): Promise<void> {
  await Effect.runPromise(clearAgentTroubled(agentId));
  await appendOperatorInterventionEvent({ issueId, kind: 'untroubled', source: 'pan start --force' });
}

/**
 * Ensure remote workspace exists, auto-create if needed
 */
async function ensureRemoteWorkspace(
  issueId: string,
  spinner: Ora
): Promise<RemoteWorkspaceMetadata | null> {
  // Check if remote workspace already exists
  const existing = findRemoteWorkspaceMetadata(issueId);
  if (existing) {
    return existing;
  }

  // Auto-create remote workspace
  spinner.text = 'Creating remote workspace...';

  const config = loadConfigSync();
  if (!config.remote?.enabled) {
    throw new Error('Remote workspaces not enabled. Run `pan remote setup`');
  }

  // Check remote availability
  const availability = await isRemoteAvailable();
  if (!availability.available) {
    throw new Error(`Remote not available: ${availability.reason}`);
  }

  // Import workspace creation logic
  const { createRemoteWorkspace } = await import('../../lib/remote-workspace.js');

  try {
    const metadata = await createRemoteWorkspace(issueId);
    return metadata;
  } catch (error: any) {
    throw new Error(`Failed to create remote workspace: ${error.message}`);
  }
}

/**
 * Find the project root (contains workspaces/, .git, or CLAUDE.md)
 * First checks project registry, then falls back to searching upward.
 */
export function findProjectRoot(issueId?: string, labels: string[] = []): string {
  // If we have an issue ID, try to resolve from registry first
  if (issueId) {
    const resolved = resolveProjectFromIssueSync(issueId, labels);
    if (resolved) {
      return resolved.projectPath;
    }
  }

  // Fall back to searching upward from cwd
  let dir = process.cwd();
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'workspaces')) ||
        existsSync(join(dir, '.git')) ||
        existsSync(join(dir, 'CLAUDE.md'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

import {
  buildWorkAgentPrompt,
  getTrackerContext,
  readPlanningContext,
} from '../../lib/cloister/work-agent-prompt.js';

/**
 * Validate that the resolved xBRIEF belongs to the current issue.
 * Uses findPlan (resolves main-side spec first, then workspace fallback).
 */
function validatePlanMatchesIssue(workspacePath: string, issueId: string): { valid: boolean; wrongIssue?: string } {
  const planPath = findPlanSync(workspacePath);

  if (!planPath) {
    return { valid: true };
  }

  try {
    const raw = readFileSync(planPath, 'utf-8');
    const parsed = JSON.parse(raw);
    const planIssueId = parsed?.plan?.id;

    if (planIssueId && planIssueId.toLowerCase() !== issueId.toLowerCase()) {
      return { valid: false, wrongIssue: planIssueId.toUpperCase() };
    }
  } catch {
    // If we can't read/parse the file, let other validations handle it
  }

  return { valid: true };
}


/**
 * Validate that the continue file belongs to the current issue.
 * If the continue file is for a different issue (cross-contamination from git merge),
 * remove it to prevent the agent from working on the wrong issue.
 *
 * Returns valid:true if the continue file matches the current issue or doesn't exist.
 */
function validateAndCleanStateFile(workspacePath: string, issueId: string): { valid: boolean; removed: boolean; wrongIssue?: string } {
  const upperId = issueId.toUpperCase();
  const { continuePath } = getReadableWorkspacePanPaths(workspacePath);

  if (!existsSync(continuePath)) {
    return { valid: true, removed: false };
  }

  try {
    const { unlinkSync } = require('fs');
    const raw = readFileSync(continuePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed.issueId && typeof parsed.issueId === 'string') {
      const recordedId = parsed.issueId.toUpperCase();
      if (recordedId !== upperId) {
        try { unlinkSync(continuePath); } catch { /* ignore */ }
        console.warn(chalk.yellow(`⚠️  Removed stale continue file (was for ${recordedId}, not ${upperId})`));
        console.warn(chalk.dim('   This can happen when branches are merged. The agent will start fresh.'));
        return { valid: false, removed: true, wrongIssue: recordedId };
      }
    }
    return { valid: true, removed: false };
  } catch {
    return { valid: true, removed: false };
  }
}

interface WorkspaceRootBranchChecks {
  /** The branch checked out in `dir`; a rejection counts as an unknown branch. */
  readBranch: (dir: string) => Promise<string>;
  /** Move a clean single-repo checkout off main; null when it cannot. */
  repairBranch: (dir: string) => Promise<string | null>;
  report: (line: string) => void;
  refuse: (message: string) => Promise<never>;
}

/**
 * The preflight line for one workspace root. PAN-6944: a member names its worktree,
 * which lives beside the home workspace under `.members/`, not inside it.
 */
function workspaceRootFoundLine(root: WorkspaceRepoRoot, branch: string): string {
  if (!isKeyedRoot(root)) return `Found workspace on branch: ${branch}`;
  const at = layoutOfRoot(root) === 'members' ? ` at ${root.dir}` : '';
  return `Found workspace repo ${root.repoKey} on branch: ${branch}${at}`;
}

/**
 * Refuse a workspace root on main/master or an unknown branch, in root order (the home first).
 * PAN-6944: only a single-repo checkout is moved to its feature branch; a wrapper sub-repo or a
 * member is refused, never repaired.
 */
async function verifyWorkspaceRootBranches(roots: readonly WorkspaceRepoRoot[], checks: WorkspaceRootBranchChecks): Promise<void> {
  for (const root of roots) {
    const branch = await checks.readBranch(root.dir).catch(() => '');
    if ((branch === 'main' || branch === 'master') && !isKeyedRoot(root)) {
      const repairedBranch = await checks.repairBranch(root.dir);
      if (repairedBranch) {
        checks.report(`Moved clean workspace to branch: ${repairedBranch}`);
        continue;
      }
    }
    if (!branch || branch === 'main' || branch === 'master') {
      await checks.refuse(`Workspace${isKeyedRoot(root) ? ` repo ${root.repoKey}` : ''} is on ${branch || 'an unknown'} branch`);
    }
    checks.report(workspaceRootFoundLine(root, branch));
  }
}

interface PostCreateValidationFailureOptions {
  spinner: Ora;
  issueId: string;
  projectRoot: string;
  workspaceCreatedThisRun: boolean;
  message: string;
  printDetails: () => void;
}

async function failPostCreateValidation(options: PostCreateValidationFailureOptions): Promise<never> {
  options.spinner.fail(options.message);
  options.printDetails();

  if (options.workspaceCreatedThisRun) {
    const nodeDir = dirname(process.execPath);
    try {
      await execFileAsync('pan', ['workspace', 'destroy', options.issueId, '--force', '--project', options.projectRoot], {
        cwd: options.projectRoot,
        encoding: 'utf-8',
        timeout: 120000,
        env: { ...process.env, PATH: `${nodeDir}:${process.env.PATH}` },
      });
      console.log(chalk.dim(`Rolled back workspace created for ${options.issueId}.`));
    } catch (rollbackErr: any) {
      console.warn(chalk.yellow(`Warning: failed to roll back workspace for ${options.issueId}: ${rollbackErr.message}`));
    }
  }

  return exitCli(1);
}

type WorkspaceCreateRun = (command: string, options: { cwd: string; encoding: 'utf-8'; timeout: number; env: NodeJS.ProcessEnv }) => Promise<unknown>;

async function createIssueWorkspace(id: string, projectRoot: string, run: WorkspaceCreateRun = execAsync): Promise<void> {
  await run(`pan workspace create ${id} --local`,
    { cwd: projectRoot, encoding: 'utf-8', timeout: 60000, env: buildWorkspaceCreateEnv({ PATH: `${dirname(process.execPath)}:${process.env.PATH}` }) });
}

/** Put a clean workspace that is on main back on its feature branch; null when it changed nothing. Exported for tests. */
export async function repairMainBranchWorkspace(workspace: string, normalizedId: string): Promise<string | null> {
  const featureBranch = `feature/${normalizedId}`;
  // PAN-6850, PAN-6875: an agent may have written this workspace and its worktree record, so git runs none of
  // its hooks or filters (`--quiet`: the change summary `git switch` prints would enter a submodule).
  try {
    const env = { ...(await hostGitEnv(workspace) ?? process.env) };
    applyGitRepoExecGuard(env);
    if (!(await isCleanCheckoutRoot(workspace))) return null;

    const { stdout: matchingBranches } = await execFileAsync('git', ['branch', '--list', featureBranch], {
      cwd: workspace,
      encoding: 'utf-8',
      env,
    });
    const branchExists = matchingBranches
      .split('\n')
      .map((line) => line.replace(/^[*+\s]+/, '').trim())
      .includes(featureBranch);

    await execFileAsync('git', branchExists ? ['switch', '--quiet', '--no-guess', featureBranch] : ['switch', '--quiet', '--no-track', '-c', featureBranch], {
      cwd: workspace,
      encoding: 'utf-8',
      env,
    });
    return featureBranch;
  } catch {
    return null;
  }
}

import { resolvePanStartSpawnModel } from './start-spawn-model.js';
import { bookStartRefusal } from '../../lib/orders/release-prereqs.js';
import { ensureOrderIssueStore } from '../../lib/orders/resolver.js';
import { startConstraintWarning } from './start-constraint-warning.js';
import { adoptedBranchWorkRefusal } from '../../lib/workspace-manager/issue-members.js';
import { requireStartableIssue } from '../../lib/issue-home.js';

/** The validated `--model` value; a retired id becomes its successor and one stderr line says so (PAN-8044). */
function replaceRetiredModel(value: string | undefined): string | undefined {
  const model = normalizeModelOverride(value);
  const written = value?.trim();
  if (model && written && model !== written) {
    const nameOf = (id: string) => (MODEL_CAPABILITIES[id as ModelId]?.displayName ?? id).replace(/ \(deprecated\)$/, '');
    process.stderr.write(`${retirementSentence(written, new Date().toISOString().slice(0, 10), nameOf)}\n`);
  }
  return model;
}

export async function issueCommand(id: string, options: IssueOptions): Promise<void> {
  // PAN-4734 FR-2: `--machine fly` starts a work agent on a new Fly machine, the same as --remote.
  if (options.machine?.toLowerCase() === 'fly') {
    options.remote = true;
    delete options.machine;
  }
  if (options.machine && await (await import('./start-machine.js')).startOnMachine(id, options)) { // PAN-4651
    const warning = await startConstraintWarning(id); // PAN-6395: the same advisory line as a local start
    if (warning) console.warn(warning);
    return;
  }
  process.env['OVERDECK_AGENT_STARTED_BY'] = resolveCliStartedBy('operator:cli:pan-start');
  try {
    const model = replaceRetiredModel(options.model);
    if (model) options.model = model;
    const planModel = replaceRetiredModel(options.planModel);
    if (planModel) options.planModel = planModel;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return exitCli(1);
  }
  if (!(await confirmHostOverride(options))) {
    return exitCli(1);
  }
  // PAN-6983: an issue that tracks adopted PRs on their own branches gets no work agent.
  try {
    requireStartableIssue(id); // PAN-7807: before the current folder can be taken for the project
    const adopted = adoptedBranchWorkRefusal(id) ?? (await import('../../lib/projects/plain-folder.js')).plainFolderBuildRefusal(id) ?? (options.remote ? (await import('../../lib/projects/plan-place.js')).splitWorkflowRefusal(id.toUpperCase()) : null);
    if (adopted) {
      process.stderr.write(`${adopted}\n`);
      return exitCli(1);
    }
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return exitCli(1);
  }

  // Normalize issue ID (MIN-648 -> min-648 for tmux session name)
  const normalizedId = id.toLowerCase();
  const agentId = `agent-${normalizedId}`;
  const existingAgentState = getAgentState(agentId);
  const spawnModel = resolvePanStartSpawnModel(agentId, options.model, options.fresh, existingAgentState?.model && launchModelId(existingAgentState.model));
  // PAN-636 — validate only an explicit --harness flag up front. Flagless
  // spawns intentionally forward undefined so spawnAgent's resolveHarness()
  // applies role/provider defaults after model resolution.
  const requestedHarness = await resolveExplicitHarnessFlag(options.harness, spawnModel);

  // PAN-1845: validate --tier early so an invalid tier fails before any
  // workspace setup. The CLI flag overrides config.remote.resiliency_tier for
  // this spawn only.
  const VALID_TIERS = ['ephemeral', 'durable'] as const;
  if (options.tier && !VALID_TIERS.includes(options.tier as (typeof VALID_TIERS)[number])) {
    process.stderr.write(`Invalid --tier value: ${options.tier}. Expected 'ephemeral' or 'durable'.\n`);
    return exitCli(1);
  }

  // Resolve --effort through the single resolver: explicit > roles.work.effort
  // > project > default, clamped to what the work model/harness support.
  const yamlConfig = loadYamlConfig().config;
  const workModel = spawnModel || resolveRoleModel('work', undefined, yamlConfig);
  let resolvedEffort: RoleEffort;
  let resolvedEffortSource: EffortSource;
  try {
    const resolved = resolveEffort({ explicit: options.effort, role: 'work', issueId: id, model: workModel, harness: requestedHarness, config: yamlConfig });
    resolvedEffort = resolved.effort;
    resolvedEffortSource = resolved.source;
    if (resolved.warning) process.stderr.write(`${resolved.warning}\n`);
  } catch (error) {
    if (!(error instanceof InvalidEffortError)) throw error;
    process.stderr.write(`Invalid --effort value: ${options.effort}. Expected one of ${EFFORT_LEVELS.join(', ')}.\n`);
    return exitCli(1);
  }

  // Resolve planning mode for pan start (PAN-2407): explicit --plan wins over
  // legacy --auto, then config.planning.default_mode, then shipped default 'auto'.
  let resolvedPlanningMode: PlanningMode;
  let planningModeExplicit: boolean;
  try {
    const planningResolution = resolvePlanningMode({
      planFlag: options.plan,
      legacyAuto: options.auto,
      configDefault: yamlConfig.planning?.defaultMode,
    });
    resolvedPlanningMode = planningResolution.mode;
    planningModeExplicit = planningResolution.explicit;
    for (const warning of planningResolution.warnings) {
      console.warn(warning);
    }
  } catch (error) {
    process.stderr.write(chalk.red(`${error instanceof Error ? error.message : String(error)}\n`));
    return exitCli(1);
  }
  options.planningMode = resolvedPlanningMode;
  // Preserve legacy behavior until route-unplanned-to-planning bead fully wires
  // resolved mode into the spawn path.
  options.auto = resolvedPlanningMode === 'skip';

  const shouldClearPauseBeforeSpawn = existingAgentState?.paused === true && options.force === true;
  if (existingAgentState?.paused === true && !options.force) {
    process.stderr.write(chalk.red(`Agent ${agentId} is paused and will not be started.\n`));
    if (existingAgentState.pausedReason) {
      process.stderr.write(chalk.red(`Pause reason: ${existingAgentState.pausedReason}\n`));
    }
    process.stderr.write(chalk.red(`Run pan unpause ${id} to clear the pause, or pan start ${id} --force to override.\n`));
    return exitCli(1);
  }
  const shouldClearTroubledBeforeSpawn = existingAgentState?.troubled === true && options.force === true;
  if (existingAgentState?.troubled === true && !options.force) {
    const failures = existingAgentState.consecutiveFailures ?? 0;
    process.stderr.write(chalk.red(`Agent ${agentId} is troubled (${failures} failure${failures === 1 ? '' : 's'}) and will not be started.\n`));
    if (existingAgentState.lastFailureReason) {
      process.stderr.write(chalk.red(`Last failure: ${existingAgentState.lastFailureReason}\n`));
    }
    process.stderr.write(chalk.red(`Investigate the crash cause, then run pan untroubled ${id} to clear the gate, or pan start ${id} --force to clear it and start now.\n`));
    return exitCli(1);
  }

  // No-op with exit 0 when the work agent is already live and running.
  // Paused/troubled cases are handled above; stopped-but-resumable cases are
  // left for assertCanStartFresh below so the user sees the resume/fresh
  // guidance unchanged (hazard H2).
  //
  // PAN-3150: --fresh is an explicit request to REPLACE the current session, so
  // it must not be swallowed by this no-op. An inert-but-alive agent still reads
  // as `isRunning`, and the flywheel is forbidden `pan kill` — without this the
  // only recovery door for a frozen agent is closed to the one role that runs
  // unattended.
  const lifecycleState = await getWorkAgentLifecycleState(agentId);
  const swarmActive = resolveSwarmPolicy(id).mode === 'always';
  if (lifecycleState.isRunning && !lifecycleState.isRunningButStuck && !options.fresh) {
    console.log(chalk.green(`Work agent for ${id} is already running.`));
    await printAlreadyRunningHints(id, existingAgentState ?? { id: agentId });
    return;
  }
  const conflict = await describeConflictingWorkAgents(id, agentId, { ignoreRegisteredSlots: swarmActive });
  if (conflict) {
    process.stderr.write(chalk.red(conflict));
    return exitCli(1);
  }
  // PAN-6944: the order book that holds the issue decides when it starts, because its items build on each other.
  // Starting it anyway (--off-book, --force) is not built yet.
  const bookRefusal = await bookStartRefusal(id, { readOnly: options.dryRun }, { prepareIssueStore: ensureOrderIssueStore });
  if (bookRefusal) {
    process.stderr.write(chalk.red(`${bookRefusal}\n`));
    return exitCli(1);
  }
  const spinner = ora(`Preparing workspace for ${id}...`).start();
  const prep = createPrepProgress(spinner);
  try {
    const locationPreference = determineWorkspaceLocation(options);
    // Log project resolution info
    const resolved = resolveProjectFromIssueSync(id);
    if (resolved) spinner.text = `Resolved project: ${resolved.projectName} (${resolved.projectPath})`;
    const { workspacePath, isRemote } = findWorkspaceWithLocation(id, locationPreference);

    // Overflow scale-out (PAN-1676): a FRESH issue (no workspace anywhere, no
    // explicit --local) routes to a fly.io machine when the local work pool is
    // already at max_work_agents and remote.overflow_to_remote is enabled.
    // Compute this before the PAN-2407 planning route so the start-planning
    // request reports the resolved workspace location (local vs remote).
    let overflowToRemote = false;
    if (!isRemote && !workspacePath && !options.local && locationPreference !== 'local') {
      const overflowConfig = loadConfigSync().remote;
      if (overflowConfig?.enabled && overflowConfig.overflow_to_remote) {
        const { getConcurrencyLimits, countRunningAgents } = await import('../../lib/cloister/concurrency.js');
        const limits = getConcurrencyLimits();
        const counts = await countRunningAgents();
        if (counts.work >= limits.maxWorkAgents) {
          overflowToRemote = true;
          console.log(chalk.cyan(
            `Local work pool full (${counts.work}/${limits.maxWorkAgents}) — overflowing ${id} to a remote fly.io machine.`
          ));
        }
      }
    }
    const effectiveRemote = isRemote || overflowToRemote || (locationPreference === 'remote' && !workspacePath);
    // PAN-3917: the pre-spawn state-worktree migration this used to run here
    // (reconcileStartState -> state-home.ts/admin/state-migrate.ts) is gone
    // with the state layer — there is no longer a permanent-state worktree to
    // reconcile before spawning.

    // PAN-2407: route unplanned issues to the start-planning endpoint before
    // any workspace creation or remote provisioning.
    const projectRoot = findProjectRoot(id);
    const existingPlan = await findIssuePlan({ issueId: id, projectRoot, localWorkspace: isRemote ? findLocalWorkspace(id) : workspacePath });
    let planningReason: string | undefined;
    // PAN-7326: the small path. An automatic start takes it for an XS issue; --plan inline asks for it.
    if (!existingPlan && (resolvedPlanningMode === 'inline' || (resolvedPlanningMode === 'auto' && !planningModeExplicit))) {
      const decision = decideInlinePlanning(await gatherInlineFacts({
        issueId: id, projectRoot, explicit: resolvedPlanningMode === 'inline', remote: effectiveRemote, swarmActive,
      }));
      if (resolvedPlanningMode === 'inline' && !decision.use) {
        spinner.fail(`${id} cannot take the small path: ${decision.reason}. Use pan start ${id} --plan auto.`);
        return exitCli(1);
      }
      resolvedPlanningMode = options.planningMode = decision.use ? 'inline' : 'auto';
      planningReason = decision.reason;
      if (!options.dryRun) {
        spinner.info(decision.use
          ? `Small path for ${id}: one session plans and builds (${decision.reason}).`
          : `A planner plans ${id} first: ${decision.reason}.`);
        spinner.start(`Preparing workspace for ${id}...`);
      }
    }
    // PAN-6395: warn, never refuse, when a dependency or a busy zone holds the issue back.
    const constraintWarning = await startConstraintWarning(id, { planned: Boolean(existingPlan) || resolvedPlanningMode === 'skip' || resolvedPlanningMode === 'inline', dryRun: options.dryRun });
    if (constraintWarning) { spinner.warn(constraintWarning); spinner.start(`Preparing workspace for ${id}...`); }

    // PAN-8202: a dry run ends here, before the first step that changes something.
    const plannerFirst = !existingPlan && (resolvedPlanningMode === 'auto' || resolvedPlanningMode === 'interactive');
    if (options.dryRun) {
      const problems: string[] = [];
      if (!plannerFirst && options.fresh) {
        const refusal = await freshSessionRefusal(id, { force: options.force });
        if (refusal) problems.push(refusal);
      } else if (!plannerFirst && !swarmActive && (workspacePath || isRemote)) {
        await assertCanStartFresh(id, { allowPausedForce: shouldClearPauseBeforeSpawn, allowTroubledForce: shouldClearTroubledBeforeSpawn })
          .catch((error: Error) => { problems.push(error.message); });
      }
      const changes = plannerFirst ? [] : [
        ...(shouldClearPauseBeforeSpawn ? [`--force would clear the pause of ${agentId}`] : []),
        ...(shouldClearTroubledBeforeSpawn ? [`--force would clear the troubled state of ${agentId}`] : []),
        ...(options.fresh && existingAgentState ? [`--fresh would ${lifecycleState.hasLivePane ? 'stop the live session and ' : ''}drop the saved session of ${agentId}; the workspace, branch and commits stay`] : []),
      ];
      if (effectiveRemote && !plannerFirst) {
        if (problems.length > 0) {
          spinner.info('Dry run: nothing was changed.');
          printStartChecks([], problems);
          return exitCli(1);
        }
        await (await import('./start-remote.js')).startRemoteWorkAgent(id, options, spinner, { projectRoot });
        printStartChecks(changes);
        return;
      }
      await previewStart({
        issueId: id, projectRoot, workspace: isRemote ? findLocalWorkspace(id) : workspacePath, plan: existingPlan, planningMode: resolvedPlanningMode, planningReason, model: workModel, remoteAfterPlanning: effectiveRemote, changes, problems,
      }, spinner);
      return;
    }

    if (!existingPlan) {
      if (resolvedPlanningMode === 'auto' || resolvedPlanningMode === 'interactive') {
        spinner.text = `Starting ${resolvedPlanningMode} planning session for ${id}...`;
        if (options.model) {
          // --model is the persisted WORK model; planning keeps its configured
          // default unless --plan-model names one. Say so,
          // because the pre-fix behavior silently handed the model to planning
          // instead.
          spinner.info(
            `Work agent model for ${id}: ${options.model} (planning uses ${options.planModel ?? 'the configured default'})`,
          );
        }
        let sessionName = '';
        try {
          const response = await dashboardFetch(
            `/api/issues/${encodeURIComponent(id)}/start-planning`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: buildStartPlanningBody({
                auto: resolvedPlanningMode === 'auto',
                autoStart: true,
                probe: false,
                model: options.planModel,
                workModel: options.model,
                harness: options.harness,
                effort: options.effort,
                workspaceLocation: effectiveRemote ? 'remote' : 'local',
                startedBy: process.env['OVERDECK_AGENT_STARTED_BY'],
                // PAN-5498: confirmHostOverride() already confirmed --host above.
                hostOverrideIssueId: options.host ? id : undefined,
              }),
            },
          );

          if (!response.ok) {
            let message = `Planning failed (${response.status})`;
            try {
              const data = (await response.json()) as { error?: string; hint?: string };
              message = data.error || data.hint || message;
            } catch {
              const text = await response.text().catch(() => '');
              if (text) message = text;
            }
            throw new Error(message);
          }

          await streamPlanningSession(response, {
            issueId: id,
            ...createPlanningProgress(spinner, (name) => { sessionName = name; }),
          });

          spinner.succeed(
            `${resolvedPlanningMode === 'auto' ? 'Auto-planning' : 'Planning'} session started for ${id}${sessionName ? ` (${sessionName})` : ''}. The work agent will start automatically after planning finalizes.`,
          );
          return;
        } catch (error) {
          spinner.fail(error instanceof Error ? error.message : String(error));
          printPlanningConnectionError(id, error);
          return exitCli(1);
        }
      }
      // mode === 'skip' or 'inline': fall through to the existing auto-synthesize path.
    }

    // --fresh drops the saved session and, since PAN-3150, cycles a live one
    // itself. The helper runs the lifecycle guard before wiping the state dir.
    if (options.fresh) {
      const fresh = await prepareFreshWorkAgentSession(id, { force: options.force });
      for (const line of fresh.messages) console.log(chalk.dim(line));
      if (!fresh.ok) {
        console.error(chalk.red(fresh.error));
        return exitCli(1);
      }
    } else if (!swarmActive) {
      try {
        await assertCanStartFresh(id, {
          allowPausedForce: shouldClearPauseBeforeSpawn,
          allowTroubledForce: shouldClearTroubledBeforeSpawn,
        });
      } catch (error) {
        if (workspacePath || isRemote) {
          throw error;
        }
      }
    }

    // Handle remote workspace
    if (effectiveRemote) {
      const agentId = `agent-${id.toLowerCase()}`;
      await (await import('./start-remote.js')).startRemoteWorkAgent(id, options, spinner, {
        projectRoot: resolved?.projectPath ?? findProjectRoot(id),
        beforeStart: async () => {
          if (shouldClearPauseBeforeSpawn) await Effect.runPromise(clearAgentPaused(agentId));
          if (shouldClearTroubledBeforeSpawn) await clearTroubledForForce(agentId, id);
        },
      });
      return;
    }

    // Handle local workspace
    let workspace = workspacePath;
    const workspaceExisted = !!workspace;
    let workspaceCreatedThisRun = false;
    let skipSyncMainForUnsafeWorkspace = false;

    // PAN-4171, PAN-8091: `pan workspace create` resumes an unfinished setup, also around a folder with only plan files; neither is rolled back.
    const resumingSetup = !!workspace && workspaceNeedsSetup(workspace);
    if (!workspace || resumingSetup) {
      prep.update(resumingSetup ? `Finishing workspace setup for ${id}...` : `Creating workspace for ${id}...`);
      const expectedWorkspacePath = workspace ?? join(projectRoot, 'workspaces', `feature-${normalizedId}`);
      try {
        await createIssueWorkspace(id, projectRoot);
        workspace = expectedWorkspacePath;
        workspaceCreatedThisRun = !resumingSetup;
      } catch (wsErr) {
        spinner.fail(`Failed to create workspace for ${id}: ${(wsErr as Error).message}`);
        return exitCli(1);
      }
    }

    const workspaceRepoRoots = resolveWorkspaceRepoRoots(normalizedId, workspace);
    if (workspaceExisted) {
      // PAN-7728: an older workspace may lack the hide rule, and sync-main commits what git sees as dirty.
      if (!workspaceRepoRoots.some((root) => layoutOfRoot(root) === 'wrapper')) {
        const git = await resolveStartGateGit(id, workspace);
        if (git.trusted) {
          const { syncExclude } = await hideStartGateSyncOutput(id, workspace, git);
          if (syncExclude.warning) spinner.warn(`Could not hide Overdeck sync output from git: ${syncExclude.warning}`);
        }
      }
      for (const root of workspaceRepoRoots) {
        let branch = '';
        try {
          branch = execSync('git branch --show-current', {
            cwd: root.dir,
            env: await hostGitEnv(root.dir),
            encoding: 'utf8'
          }).trim();
        } catch { /* post-sync verification emits the canonical failure */ }
        if (branch === 'main' || branch === 'master') {
          // PAN-6944: only a single-repo checkout is repaired; a wrapper sub-repo or member is refused below.
          const repairedBranch = !isKeyedRoot(root)
            ? await repairMainBranchWorkspace(root.dir, normalizedId)
            : null;
          if (repairedBranch) {
            prep.update(`Moved clean workspace to branch: ${repairedBranch}`);
            continue;
          }
        }
        if (!branch || branch === 'main' || branch === 'master') {
          skipSyncMainForUnsafeWorkspace = true;
          prep.update(`Workspace repo ${root.repoKey} is on ${branch || 'an unknown'} branch; skipping sync-main until validation runs`);
          break;
        }
      }
    }

    // If workspace was created during planning, main may have moved forward.
    // Fetch and merge latest main before the agent starts working.
    if (workspaceExisted && !skipSyncMainForUnsafeWorkspace) {
      prep.update('Syncing latest main into workspace...');
      let syncConflictFiles: string[] | undefined;
      try {
        await runStartPrepStep(prep, spinner, 'sync-main', async (signal) => {
          const syncResult = await syncMainIntoWorkspace(workspace, id, signal);
          if (syncResult.success) {
            prep.update(syncResult.alreadyUpToDate ? 'Workspace already up to date with main' : `Synced main into workspace (${syncResult.commitCount ?? 0} commit(s))`);
          } else {
            syncConflictFiles = syncResult.conflictFiles;
            const conflictHint = syncConflictFiles?.length ? ` Conflicts: ${syncConflictFiles.join(', ')}.` : '';
            spinner.warn(`Could not sync main: ${syncResult.reason || 'unknown reason'}${conflictHint}`);
          }
        });
      } catch (syncErr: unknown) {
        warnSyncMainFailure(spinner, syncErr);
      }

      // PAN-1872: a sync-main conflict must not strand the issue. Continue
      // spawning the work agent so it can resolve the conflicts and re-submit.
      if (syncConflictFiles && syncConflictFiles.length > 0) {
        prep.update(`Preparing agent to resolve ${syncConflictFiles.length} sync-main conflict(s)...`);
      }
    }

    // CRITICAL: Verify every workspace repo is NOT on main/master or an empty branch.
    await verifyWorkspaceRootBranches(workspaceRepoRoots, {
      readBranch: async (dir) => execSync('git branch --show-current', { cwd: dir, env: await hostGitEnv(dir), encoding: 'utf8' }).trim(),
      repairBranch: (dir) => repairMainBranchWorkspace(dir, normalizedId),
      report: (line) => prep.update(line),
      refuse: (message) => failPostCreateValidation({
        spinner,
        issueId: id,
        projectRoot,
        workspaceCreatedThisRun,
        message,
        printDetails: () => {
          console.log('');
          console.log(chalk.red('CRITICAL: Work agents must NOT run on main/master or an unknown branch.'));
          console.log(chalk.red('This bypasses the entire review/test/merge workflow.'));
          console.log('');
          console.log(chalk.bold('To fix:'));
          console.log(`  1. Create a proper workspace: ${chalk.cyan(`pan workspace ${id}`)}`);
          // git-config-write-ok: printed advice, not run
          console.log(`  2. Or checkout a feature branch: ${chalk.cyan(`git checkout -b feature/${normalizedId}`)}`);
        },
      }),
    });

    prep.update(`Found workspace: ${workspace}`);

    // Validate continue file belongs to this issue (prevent cross-contamination from git merges)
    prep.update('Validating workspace state...');
    const stateValidation = validateAndCleanStateFile(workspace, id);
    if (stateValidation.removed) {
      spinner.warn(`Cleaned stale planning state from ${stateValidation.wrongIssue}`);
    }

    // Validate spec.vbrief.json belongs to this issue (prevent stale workspace plan state from the wrong issue)
    const planValidation = validatePlanMatchesIssue(workspace, id);
    if (!planValidation.valid) {
      await failPostCreateValidation({
        spinner,
        issueId: id,
        projectRoot,
        workspaceCreatedThisRun,
        message: `Workspace planning artifacts are for ${planValidation.wrongIssue}, not ${id}`,
        printDetails: () => {
          console.log('');
          console.log(chalk.red(`The workspace contains a stale plan from a different issue.`));
          if (workspaceExisted) {
            console.log(chalk.dim(`This can happen when a workspace is reused or a branch is repurposed.`));
            console.log('');
            console.log(chalk.bold('To fix this:'));
            console.log(`  ${chalk.cyan(`1. Clean the workspace planning artifacts`)}`);
            console.log(`  ${chalk.cyan(`2. Run planning again: pan plan ${id}`)}`);
          } else {
            console.log(chalk.dim(`A freshly-created workspace inherited the wrong .pan/spec.vbrief.json from the project tree.`));
            console.log('');
            console.log(chalk.bold('To fix this:'));
            console.log(`  ${chalk.cyan(`1. Remove workspace-only .pan/spec.vbrief.json from the main worktree`)}`);
            console.log(`  ${chalk.cyan(`2. Ensure .pan/spec.vbrief.json is ignored`)}`);
            console.log(`  ${chalk.cyan(`3. Run planning again: pan plan ${id}`)}`);
          }
        },
      });
    }

    if ((options.auto || resolvedPlanningMode === 'inline') && !findPlanSync(workspace)) {
      prep.update(`Synthesizing minimal xBRIEF for ${id}...`);
      const issue = await fetchIssueForAutoStart(id);
      await Effect.runPromise(writeAutoStartXBrief(workspace, issue, { inline: resolvedPlanningMode === 'inline' }));
    }

    if (!findPlanSync(workspace)) {
      await failPostCreateValidation({
        spinner,
        issueId: id,
        projectRoot,
        workspaceCreatedThisRun,
        message: `The required xBRIEF checklist for ${id} is missing or unreadable`,
        printDetails: () => {
          console.log(chalk.dim(`Run \`pan plan ${id}\` and finalize a readable implementation plan before starting work.`));
        },
      });
    }

    // PAN-3917: refuse to spawn against a plan written for files that have
    // since moved or been deleted — the agent would spin on missing paths.
    if (options.skipFreshness) {
      console.log(chalk.yellow('⚠ Skipping plan-freshness preflight (--skip-freshness)'));
    } else {
      const plan = readWorkspacePlanSync(workspace);
      // Only paths HEAD deleted after the plan was written are drift (PAN-4212).
      const freshness = plan ? checkPlanFreshness(plan, workspace, existsSync, headDeletionEpoch(workspace, await hostGitEnv(workspace))) : null;
      if (freshness && freshness.missing.length > 0) {
        await failPostCreateValidation({
          spinner,
          issueId: id,
          projectRoot,
          workspaceCreatedThisRun,
          message: `The plan for ${id} references files that no longer exist`,
          printDetails: () => {
            console.log('');
            console.log(formatPlanFreshnessRefusal(freshness.missing, id));
          },
        });
      }
    }

    prep.update('Building agent prompt with planning context...');
    const trackerContext = await runStartPrepStep(prep, spinner, 'tracker-context', (signal) => getTrackerContext(id, workspace, signal), '');
    const prompt = await buildWorkAgentPrompt({ issueId: id, env: 'LOCAL', workspacePath: workspace, projectRoot, trackerContext });
    prep.update('Spawning agent...');

    // `pan start --host --yes` does not attach to the work-agent tmux session.
    // After spawnAgent finishes session creation, this command only prints the
    // details below and exits; any remaining pre-spawn delay is tracker/prompt work.
    if (shouldClearPauseBeforeSpawn) {
      await Effect.runPromise(clearAgentPaused(agentId));
    }
    if (shouldClearTroubledBeforeSpawn) {
      await clearTroubledForForce(agentId, id);
    }
    const agent = await runStartPrepStep(prep, spinner, 'spawn', () => spawnAgent({
      issueId: id,
      workspace,
      harness: requestedHarness,
      model: spawnModel,
      role: 'work',
      prompt,
      allowHost: options.host,
      startedBy: process.env['OVERDECK_AGENT_STARTED_BY']!,
      autoSpawnConsentRequired: process.env['OVERDECK_AUTO_SPAWN_CONSENT_REQUIRED'] === '1',
      effort: resolvedEffort,
      effortSource: resolvedEffortSource,
      foreman: resolveSwarmPolicy(id).mode === 'always' || undefined,
    }));
    const kickoffFailed = agent.role === 'work' && agent.kickoffDelivered === false;
    if (kickoffFailed) {
      spinner.fail(`Agent spawned but kickoff delivery was not confirmed: ${agent.id}`);
      for (const line of ['', chalk.red(`Kickoff delivery did not land for ${agent.id}.`), chalk.dim('The live session is preserved and the agent may be idle until the kickoff lands.'), chalk.dim('Deacon will retry delivery after the stuck threshold, or you can send a manual message now:'), `  pan tell ${id} "continue from your kickoff brief"`]) console.log(line);
      process.exitCode = 1; return;
    }
    spinner.succeed(`Agent spawned: ${agent.id}`);

    try {
      const transition = await transitionStartedXBrief(projectRoot, id);
      if (transition.moved) {
        console.log(chalk.green(`  ✓ xBRIEF moved ${transition.fromDir} → active`));
      }
    } catch (err: any) {
      console.warn(chalk.dim(`  ⚠ Could not update main xBRIEF lifecycle: ${err?.message ?? String(err)}`));
    }

    try {
      updateWorkspaceDraftPlanStatus(workspace);
    } catch (err: any) {
      console.warn(chalk.dim(`  ⚠ Could not set workspace xBRIEF status=running: ${err?.message ?? String(err)}`));
    }

    const skipTrackerUpdate = await shouldSkipTrackerUpdate(id, options.shadow);

    if (skipTrackerUpdate) {
      await createShadowState(id, 'open', 'pan start');
      await updateShadowState(id, 'in_progress', 'pan start');
      console.log(chalk.cyan(`  👻 Shadow mode: tracking status locally`));
    }

    console.log('');
    console.log(chalk.bold('Agent Details:'));
    console.log(`  Session:    ${chalk.cyan(agent.id)}`);
    console.log(`  Workspace:  ${workspace}`);
    console.log(`  Harness:    ${agent.harness ?? 'claude-code'}`);
    console.log(`  Model:      ${agent.model}`);
    console.log(`  Role:       ${agent.role}`);
    if (resolvedEffort) console.log(`  Effort:     ${resolvedEffort}`);
    const planningContext = await readPlanningContext(workspace);
    const taskCount = readWorkspacePlanSync(workspace)?.plan.items.length ?? 0;
    if (planningContext || taskCount > 0) {
      console.log('');
      console.log(chalk.bold('Context Loaded:'));
      if (planningContext) console.log(`  Planning:   ${chalk.green('✓')} continue.json`);
      if (taskCount > 0) console.log(`  Tasks:      ${chalk.green('✓')} ${taskCount} checklist items`);
    }

    console.log('');
    console.log(chalk.dim('Commands:'));
    for (const line of await attachHintLines(agent)) console.log(line);
    console.log(`  Message:  pan tell ${id} "your message"`);
    console.log(`  Kill:     pan kill ${id}`);

  } catch (error: any) {
    if (await reportLostStartRace(error, id, agentId, spinner)) return;
    spinner.fail(withHerdrCliHint(error.message));
    return exitCli(1);
  }
}

export const __testInternals = { createIssueWorkspace, failPostCreateValidation, findLocalWorkspace, repairMainBranchWorkspace, replaceRetiredModel, resolveExplicitHarnessFlag, runStartPrepStep, verifyWorkspaceRootBranches };
