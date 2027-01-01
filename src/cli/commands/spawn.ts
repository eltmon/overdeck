/**
 * `pan spawn` — put a worker pane on one xBRIEF item (PAN-3917 FR-14).
 *
 * The foreman (the issue's `work` pane) calls this to dispatch a cross-family
 * worker. The pane is created through the terminal backend, inside the issue's
 * workspace, stamped with the FR-5 metadata tokens `{issue, role: 'worker',
 * harness, model}` so the issue tree renders it under its issue.
 *
 * Every worker gets its own worktree under `<workspace>/.swarm/<item>/` on the
 * branch `<feature-branch>-<item>`, so two workers never share a working tree.
 * It commits there and hands back; the foreman integrates, pushes and runs
 * `pan task done` (PAN-4340). `--shared` (foreman or operator only) runs the
 * worker in the workspace itself, for strictly serial use.
 *
 * Nothing about the pane is persisted: the backend is the owner of session
 * liveness and is read live.
 *
 * The pane's `OVERDECK_CLAIM_ID` is its agent name (PAN-4339 FR-7), so
 * `pan task claim` records a claimant id that liveness can actually probe,
 * rather than the exited `pan spawn` CLI process's own pid.
 *
 * The pane runs the harness CLI itself, with no launcher script, so only the
 * harnesses in `SPAWN_HARNESSES` can be spawned (#4511). It also has no
 * `state.json`, so it cannot hold an isolated agent's token: while
 * `agents.isolation` is on, `pan spawn` refuses and names `pan worker run`.
 *
 * Without a launcher script, a Claude Code worker gets its role settings
 * (PAN-7457) from here: `--no-chrome`, and `--settings` with a file, because the
 * JSON is too long for a pane command.
 */

import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import chalk from 'chalk';
import type { Command } from 'commander';
import { Effect } from 'effect';
import { EFFORT_LEVELS, type EffortLevel } from '@overdeck/contracts';

import { exitCli } from '../exit.js';
import { printOwnershipIssues } from './ownership-report.js';
import { resolveIssueId } from '../../lib/issue-id.js';
import { resolveProjectFromIssueSync } from '../../lib/projects.js';
import { readWorkspacePlanSync } from '../../lib/xbrief/io.js';
import { createItemWorktree } from '../../lib/workspaces/item-worktree.js';
import { resolveEffort, InvalidEffortError, type EffortConfigSlice } from '../../lib/agents/resolve-effort.js';
import { isAgentIsolationActive } from '../../lib/agent-isolation/config.js';
import { requireBoundary, VendorBoundaryError } from '../../lib/fleet/owner-restrict.js';
import { prepareHarnessLaunch } from '../../lib/harness-binary.js';
// launch.js registers both adapters at import time and owns the one backend
// resolution (policy + Herdr availability probe, PAN-3956).
import { claudeLaunchEnv, detectionPolicyFor, resolveLaunchBackend } from '../../lib/terminal-backends/launch.js';
import { claudeProgramEnv } from '../../lib/windows/git-bash.js';
import { launchDirFor } from '../../lib/skill-overrides/launcher-lines.js';
import { assertNotShuttingDown } from '../../lib/shutdown/drain-record.js';
import {
  isUnsupported,
  type AgentPaneRef,
  type TerminalBackend,
} from '../../lib/terminal-backends/types.js';

export interface SpawnOptions {
  issue?: string;
  item?: string;
  model?: string;
  harness?: string;
  shared?: boolean;
  effort?: string;
}

export interface SpawnDeps {
  /** Resolve the backend to spawn through. Injected by the test. */
  readonly resolveBackend?: () => Promise<TerminalBackend>;
  /** Create the item worktree. Injected by the test. */
  readonly createWorktree?: (workspacePath: string, itemId: string) => Promise<string>;
  /** The caller's environment. Injected by the test. */
  readonly env?: NodeJS.ProcessEnv;
  /** Pre-loaded effort config slice. Injected by the test so resolution never reads the developer's live config. */
  readonly effortConfig?: EffortConfigSlice;
  /** Whether a `worker` launch must be isolated. Injected by the test. */
  readonly isolationActive?: () => boolean;
  /** Refuses while a vendor has one writer (PAN-8213). Injected by the test. */
  readonly boundary?: typeof requireBoundary;
  /** Resolve the harness binary and run its launch preflight. Injected by the test. */
  readonly prepareHarness?: (harness: SpawnHarness, options: { model: string }) => Promise<{ binaryPath: string }>;
  /** The `--settings` JSON of a Claude Code worker. Injected by the test. */
  readonly workerSettings?: (ctx: { cwd: string; issueId: string }) => Promise<string>;
}

/** The harnesses whose CLI a pane can run directly, without a generated launcher. */
export const SPAWN_HARNESSES = ['claude-code', 'codex'] as const;
export type SpawnHarness = (typeof SPAWN_HARNESSES)[number];

function isSpawnHarness(harness: string): harness is SpawnHarness {
  return (SPAWN_HARNESSES as readonly string[]).includes(harness);
}

/** The argv flags that make a harness launch at the resolved effort. */
export function spawnWorkerEffortArgs(harness: SpawnHarness, effort: EffortLevel): string[] {
  return harness === 'claude-code' ? ['--effort', effort] : ['-c', `model_reasoning_effort=${effort}`];
}

async function defaultWorkerSettings(ctx: { cwd: string; issueId: string }): Promise<string> {
  const { roleSettingsJson } = await import('../../lib/skill-overrides/role-launch.js');
  return roleSettingsJson(ctx, 'worker');
}

/**
 * PAN-7457: the argv flags that give a Claude Code worker its role settings, with the JSON in a
 * mode 0600 file in the pane's launch dir. Fail open: on an error the worker starts without it.
 */
async function claudeWorkerRoleArgs(
  agentName: string,
  ctx: { cwd: string; issueId: string },
  settings: (ctx: { cwd: string; issueId: string }) => Promise<string>,
): Promise<string[]> {
  try {
    const dir = launchDirFor(agentName);
    if (!dir) throw new Error(`no launch directory for ${agentName}`);
    const json = await settings(ctx);
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'role-settings.json');
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, json, { mode: 0o600 });
    await rename(temp, file);
    return ['--no-chrome', '--settings', file];
  } catch (error) {
    console.warn(chalk.yellow(`Role settings not applied to ${agentName}: ${error instanceof Error ? error.message : String(error)}`));
    return ['--no-chrome'];
  }
}

/**
 * The same resolution every launcher uses: an unavailable Herdr is a
 * `TerminalBackendUnavailableError`, not a raw socket error.
 */
async function defaultResolveBackend(): Promise<TerminalBackend> {
  return resolveLaunchBackend();
}

export async function spawnCommand(options: SpawnOptions, deps: SpawnDeps = {}): Promise<void> {
  if (!options.issue) {
    console.error(chalk.red('--issue is required.'));
    return exitCli(1);
  }
  if (!options.item) {
    console.error(chalk.red('--item is required: pan spawn puts one worker on one xBRIEF item.'));
    return exitCli(1);
  }
  if (!options.model) {
    console.error(chalk.red('--model is required: the foreman picks the worker model.'));
    return exitCli(1);
  }

  const env = deps.env ?? process.env;
  if (options.shared && env.OVERDECK_ITEM_ID) {
    console.error(chalk.red(
      '--shared is for the foreman or an operator: a pan spawn worker cannot put another worker in the shared workspace.',
    ));
    return exitCli(1);
  }

  const issueId = resolveIssueId(options.issue);
  const resolved = resolveProjectFromIssueSync(issueId);
  if (!resolved?.projectPath) {
    console.error(chalk.red(`Could not resolve a registered project for ${issueId}.`));
    return exitCli(1);
  }

  const workspacePath = join(resolved.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  if (!existsSync(workspacePath)) {
    console.error(chalk.red(`${issueId} has no workspace at ${workspacePath}. Run pan start ${issueId} first.`));
    return exitCli(1);
  }

  const doc = readWorkspacePlanSync(workspacePath);
  const item = doc?.plan.items.find(({ id }) => id === options.item);
  if (!doc || !item) {
    console.error(chalk.red(`${options.item} is not an item of ${issueId}'s xBRIEF.`));
    return exitCli(1);
  }
  printOwnershipIssues(doc, issueId, console, item.id);

  const harness = options.harness ?? 'claude-code';
  if (!isSpawnHarness(harness)) {
    console.error(chalk.red(`pan spawn cannot launch harness '${harness}'; expected one of ${SPAWN_HARNESSES.join(', ')}.`));
    return exitCli(1);
  }
  if ((deps.isolationActive ?? (() => isAgentIsolationActive('worker')))()) {
    console.error(chalk.red(
      'pan spawn cannot isolate its pane, and agents.isolation is on. Use `pan worker run`, which starts an isolated worker.',
    ));
    return exitCli(1);
  }

  try {
    (deps.boundary ?? requireBoundary)('claude-code', false);
  } catch (error) {
    const { message } = error as Error;
    console.error(chalk.red(error instanceof VendorBoundaryError
      ? `${message} pan spawn cannot isolate its pane; use \`pan worker run\`.`
      : `Could not check whether a vendor has one writer, so nothing was started: ${message}`));
    return exitCli(1);
  }

  let workerEffort: ReturnType<typeof resolveEffort>;
  try {
    workerEffort = resolveEffort({
      explicit: options.effort,
      itemEffort: item.metadata?.effort,
      planEffort: doc.plan.metadata?.effort,
      role: 'worker',
      issueId,
      model: options.model,
      harness,
      config: deps.effortConfig,
    });
  } catch (error) {
    if (error instanceof InvalidEffortError) {
      console.error(chalk.red(`Unknown --effort ${options.effort}; expected one of ${EFFORT_LEVELS.join(', ')}.`));
      return exitCli(1);
    }
    throw error;
  }
  if (workerEffort.warning) console.warn(chalk.yellow(workerEffort.warning));

  let binaryPath: string;
  try {
    ({ binaryPath } = await (deps.prepareHarness ?? prepareHarnessLaunch)(harness, { model: options.model }));
  } catch (error) {
    console.error(chalk.red((error as Error).message));
    return exitCli(1);
  }

  const cwd = options.shared
    ? workspacePath
    : await (deps.createWorktree ?? createItemWorktree)(workspacePath, item.id);

  const backend = await (deps.resolveBackend ?? defaultResolveBackend)();

  const workspace = await Effect.runPromise(backend.workspaceFor(issueId, workspacePath));
  if (isUnsupported(workspace)) {
    console.error(chalk.red(`The ${backend.name} backend cannot host ${issueId}'s workspace: ${workspace.reason}`));
    return exitCli(1);
  }

  const agentName = `${issueId.toLowerCase()}-${item.id}`;

  // PAN-3905: an item worktree is a fresh directory Claude Code has never
  // seen; trust it before launch or the worker stops at the trust dialog.
  // This path calls the backend directly, not launchAgentPane, so it does it
  // itself.
  let roleArgs: string[] = [];
  if (harness === 'claude-code') {
    roleArgs = await claudeWorkerRoleArgs(agentName, { cwd, issueId }, deps.workerSettings ?? defaultWorkerSettings);
    try {
      const { preTrustDirectory } = await import('../../lib/workspace-manager/worktree-ops.js');
      await preTrustDirectory(cwd);
    } catch {
      // Non-fatal: the worker still starts and the prompt is visible.
    }
  }

  assertNotShuttingDown(); // PAN-5342
  const pane = await Effect.runPromise(
    backend.startAgent(workspace, {
      kind: harness,
      argv: [binaryPath, '--model', options.model, ...spawnWorkerEffortArgs(harness, workerEffort.effort), ...roleArgs],
      env: {
        OVERDECK_ISSUE_ID: issueId,
        OVERDECK_ITEM_ID: item.id,
        OVERDECK_CLAIM_ID: agentName,
        ...claudeLaunchEnv(harness, 'worker', await claudeProgramEnv()),
      },
      tokens: { issue: issueId, role: 'worker', harness, model: options.model },
      name: agentName,
      cwd,
      detection: detectionPolicyFor(harness),
    }),
  );
  if (isUnsupported(pane)) {
    console.error(chalk.red(`The ${backend.name} backend could not start the worker: ${pane.reason}`));
    return exitCli(1);
  }

  console.log((pane as AgentPaneRef).paneId);
}

export function registerSpawnCommand(program: Command): void {
  program
    .command('spawn')
    .description('Create a worker pane for one xBRIEF item in its own item worktree')
    .requiredOption('--issue <id>', 'Issue the worker belongs to')
    .requiredOption('--item <item>', 'xBRIEF item the worker takes')
    .requiredOption('--model <model>', 'Model the worker runs on')
    .option('--harness <harness>', 'Coding-agent harness: claude-code | codex (default: claude-code)')
    .option('--effort <level>', 'Reasoning effort: low | medium | high | xhigh | max (defaults to the item/plan metadata, then roles.worker.effort)')
    .option('--shared', 'Run the worker in the issue workspace instead of an item worktree (foreman/operator only; serial use)')
    .action(async (options: SpawnOptions) => spawnCommand(options));
}
