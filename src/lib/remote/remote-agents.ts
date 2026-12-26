/**
 * Remote Agent Management
 *
 * Spawn and manage Claude agents on remote Fly.io machines.
 * Agents run in tmux sessions for persistence and monitoring.
 *
 * PAN-1249: Effect migration. FlyProvider methods now return Effects.
 * Internal helpers run the Effects via `Effect.runPromise` at the boundary
 * with the existing async function shape so existing callers keep working
 * (caller migration is intentionally out of scope for this batch).
 */

import { Effect } from 'effect';
import { createFlyProvider } from './fly-provider.js';
import type { FlyProvider } from './fly-provider.js';
import type { RemoteWorkspaceMetadata, ExecResult } from './interface.js';
import { join } from 'path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'fs';
import { access } from 'fs/promises';
import {
  buildRemoteTmuxCommand,
  ensureRemoteTmuxContext,
  REMOTE_PAN_DIR,
  runSsh,
  shellQuote,
} from './remote-tmux.js';
import type { RemoteTmuxTarget } from './remote-tmux.js';
import { countFlyMachines } from '../anywhere/fly/machine-store.js';
import { countSpriteMachines } from '../anywhere/sprites/machine-store.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { getClaudePermissionFlags, getClaudePermissionFlagsString, resolvePermissionMode } from '../claude-permissions.js';
import type { ClaudePermissionMode } from '../config.js';
import {
  withAutoSpawnConsentClaim,
  type AcceptAutoSpawnConsent,
} from '../planning/auto-spawn-consent.js';
import { withConcurrencyLimit } from '../concurrency.js';
import { getOverdeckHome } from '../paths.js';
import { createAgentStateChangeReader, noteAgentStateChange } from '../agents/agent-state-changes.js';
import { isOperatorStartedBy } from '../agents/provenance.js';
import { determineModel } from '../agents/provider-env.js';
import { resolveEffort } from '../agents/resolve-effort.js';

import { deliverRemoteKeyed } from './remote-keyed-delivery.js';
import { sanitizePanePasteText } from '../terminal-backends/pane-paste-text.js';
import type { RemoteKeyedDeliveryOutcome, RemoteKeyedExec } from './remote-keyed-delivery.js';
export type { RemoteKeyedDeliveryOutcome, RemoteKeyedExec } from './remote-keyed-delivery.js';

/** At each call, so that the files lie in the same home as the notes about them (PAN-7379). */
const agentsDir = (): string => join(getOverdeckHome(), 'agents');
export const REMOTE_HOST_HEARTBEAT_PATH = `${REMOTE_PAN_DIR}/host-heartbeat`;

const PUSH_DAEMON_INTERVAL_SECONDS = 300;
const EPHEMERAL_WATCHDOG_INTERVAL_SECONDS = 60;
const EPHEMERAL_HEARTBEAT_STALE_THRESHOLD_SECONDS = 5 * 60;

export interface PushDaemonOptions {
  issueId: string;
  branch: string;
  intervalSeconds?: number;
  logFile?: string;
  /** The repository the daemon commits and pushes (PAN-4734: a linked agent's VM worktree). */
  workdir?: string;
}

/**
 * Generate a self-contained Node.js heartbeat script that commits and pushes
 * /workspace changes on an interval. The script reads config from environment
 * variables when run directly, and exports `runHeartbeat` for testing.
 */
export function generatePushDaemonScript(options: PushDaemonOptions): string {
  const intervalSeconds = options.intervalSeconds ?? PUSH_DAEMON_INTERVAL_SECONDS;
  const logFile = options.logFile ?? `${REMOTE_PAN_DIR}/push-daemon.log`;
  const issueIdLiteral = JSON.stringify(options.issueId);
  const branchLiteral = JSON.stringify(options.branch);
  const workdirLiteral = JSON.stringify(options.workdir ?? '/workspace');

  return [
    "const { execFile } = require('child_process');",
    "const fs = require('fs');",
    "const path = require('path');",
    '',
    'function log(message) {',
    '  try {',
    `    fs.appendFileSync(${JSON.stringify(logFile)}, '[' + new Date().toISOString() + '] ' + message + '\\n');`,
    '  } catch {}',
    '}',
    '',
    'function runOnce() {',
    `  const cwd = ${workdirLiteral};`,
    '  try {',
    `    if (!fs.existsSync(path.join(cwd, '.git'))) {`,
    "      log('Not a git repository; skipping heartbeat');",
    '      return;',
    '    }',
    '  } catch (err) {',
    `    log('Error checking repository: ' + (err && err.message ? err.message : String(err)));`,
    '    return;',
    '  }',
    '',
    "  execFile('git', ['-C', cwd, 'add', '-A'], (err) => {",
    '    if (err) {',
    "      log('git add failed: ' + (err.message || String(err)));",
    '      return;',
    '    }',
    "    execFile('git', ['-C', cwd, 'diff', '--cached', '--quiet'], (err) => {",
    '      if (!err) {',
    '        return;',
    '      }',
    `      const message = 'wip(remote): heartbeat for ' + ${issueIdLiteral};`,
    '      execFile(',
    "        'git',",
    `        ['-C', cwd, '-c', 'user.name=Overdeck Remote', '-c', 'user.email=remote@overdeck.local', 'commit', '-m', message],`,
    '        (err) => {',
    '          if (err) {',
    "            log('git commit failed: ' + (err.message || String(err)));",
    '            return;',
    '          }',
    `          execFile('git', ['-C', cwd, 'push', 'origin', ${branchLiteral}], (err) => {`,
    '            if (err) {',
    "              log('git push failed: ' + (err.message || String(err)));",
    '            }',
    '          });',
    '        }',
    '      );',
    '    });',
    '  });',
    '}',
    '',
    'function runHeartbeat(config) {',
    '  runOnce();',
    '  setInterval(runOnce, config.intervalSeconds * 1000);',
    '}',
    '',
    'if (require.main === module) {',
    '  runHeartbeat({',
    `    intervalSeconds: Number(process.env.PAN_INTERVAL_SECONDS || '${intervalSeconds}'),`,
    '  });',
    '}',
    '',
    'module.exports = { runHeartbeat };',
  ].join('\n');
}

/**
 * Install a detached tmux heartbeat daemon on the VM that continuously commits
 * and pushes the feature branch for the issue.
 */
export async function installPushDaemon(
  provider: FlyProvider,
  vmName: string,
  issueId: string,
  workdir = '/workspace',
): Promise<void> {
  const branch = `feature/${issueId.toLowerCase()}`;
  const baseName = `push-daemon-${issueId.toLowerCase()}`;
  const scriptPath = `${REMOTE_PAN_DIR}/${baseName}.js`;
  const logFile = `${REMOTE_PAN_DIR}/${baseName}.log`;

  const script = generatePushDaemonScript({ issueId, branch, logFile, workdir });
  await writeRemoteFile(provider, vmName, scriptPath, script);

  const envVars = [
    `PAN_ISSUE_ID=${shellQuote(issueId)}`,
    `PAN_BRANCH=${shellQuote(branch)}`,
    `PAN_LOG_FILE=${shellQuote(logFile)}`,
    `PAN_INTERVAL_SECONDS=${PUSH_DAEMON_INTERVAL_SECONDS}`,
  ].join(' ');

  const daemonCmd = `${envVars} node ${scriptPath}`;
  const tmuxCmd = buildRemoteTmuxCommand([
    'new-session',
    '-d',
    '-s',
    baseName,
    '-c',
    workdir,
    daemonCmd,
  ]);
  const result = await runSsh(provider, vmName, tmuxCmd);
  if (result.exitCode !== 0) {
    throw new Error(`Failed to start push daemon on ${vmName}: ${result.stderr}`);
  }
}

export interface EphemeralWatchdogOptions {
  heartbeatPath: string;
  intervalSeconds?: number;
  staleThresholdSeconds?: number;
  logFile?: string;
}

/**
 * Generate a self-contained Node.js watchdog script for ephemeral-tier VMs.
 * The script polls a host-heartbeat freshness file and stops the machine by
 * killing PID 1 when the heartbeat is older than the configured threshold.
 * With Fly restart.policy:'no', the machine stays stopped.
 */
export function generateEphemeralWatchdogScript(options: EphemeralWatchdogOptions): string {
  const heartbeatPathLiteral = JSON.stringify(options.heartbeatPath);
  const logFileLiteral = JSON.stringify(options.logFile ?? `${REMOTE_PAN_DIR}/ephemeral-watchdog.log`);
  const intervalSeconds = options.intervalSeconds ?? EPHEMERAL_WATCHDOG_INTERVAL_SECONDS;
  const staleThresholdSeconds = options.staleThresholdSeconds ?? EPHEMERAL_HEARTBEAT_STALE_THRESHOLD_SECONDS;

  return [
    "const fs = require('fs');",
    "const { execFile } = require('child_process');",
    '',
    'function log(message) {',
    '  try {',
    `    fs.appendFileSync(${logFileLiteral}, '[' + new Date().toISOString() + '] ' + message + '\\n');`,
    '  } catch {}',
    '}',
    '',
    'function stopMachine() {',
    "  log('Host heartbeat stale — stopping machine (kill 1)');",
    "  execFile('kill', ['1'], () => {});",
    '}',
    '',
    'function checkHeartbeat(config) {',
    '  try {',
    `    if (!fs.existsSync(${heartbeatPathLiteral})) {`,
    "      log('Heartbeat file not present yet; waiting for host');",
    '      return;',
    '    }',
    `    const stat = fs.statSync(${heartbeatPathLiteral});`,
    '    const ageSeconds = (Date.now() - stat.mtimeMs) / 1000;',
    '    if (ageSeconds > config.staleThresholdSeconds) {',
    '      log(`Heartbeat stale: ${Math.round(ageSeconds)}s > ${config.staleThresholdSeconds}s`);',
    '      stopMachine();',
    '    } else {',
    '      log(`Heartbeat fresh: ${Math.round(ageSeconds)}s <= ${config.staleThresholdSeconds}s`);',
    '    }',
    '  } catch (err) {',
    "    log('Error checking heartbeat: ' + (err && err.message ? err.message : String(err)));",
    '  }',
    '}',
    '',
    'function runWatchdog(config) {',
    '  checkHeartbeat(config);',
    '  setInterval(() => checkHeartbeat(config), config.intervalSeconds * 1000);',
    '}',
    '',
    'if (require.main === module) {',
    '  runWatchdog({',
    `    intervalSeconds: Number(process.env.PAN_WATCHDOG_INTERVAL_SECONDS || '${intervalSeconds}'),`,
    `    staleThresholdSeconds: Number(process.env.PAN_WATCHDOG_STALE_SECONDS || '${staleThresholdSeconds}'),`,
    '  });',
    '}',
    '',
    'module.exports = { runWatchdog, checkHeartbeat, stopMachine };',
  ].join('\n');
}

/**
 * Install a detached tmux watchdog session on an ephemeral-tier VM. The
 * watchdog self-stops the machine when the host heartbeat goes stale.
 */
export async function installEphemeralWatchdog(
  provider: FlyProvider,
  vmName: string,
  issueId: string,
): Promise<void> {
  const baseName = `ephemeral-watchdog-${issueId.toLowerCase()}`;
  const scriptPath = `${REMOTE_PAN_DIR}/${baseName}.js`;
  const logFile = `${REMOTE_PAN_DIR}/${baseName}.log`;

  const script = generateEphemeralWatchdogScript({
    heartbeatPath: REMOTE_HOST_HEARTBEAT_PATH,
    intervalSeconds: EPHEMERAL_WATCHDOG_INTERVAL_SECONDS,
    staleThresholdSeconds: EPHEMERAL_HEARTBEAT_STALE_THRESHOLD_SECONDS,
    logFile,
  });
  await writeRemoteFile(provider, vmName, scriptPath, script);

  const envVars = [
    `PAN_WATCHDOG_HEARTBEAT_PATH=${shellQuote(REMOTE_HOST_HEARTBEAT_PATH)}`,
    `PAN_WATCHDOG_LOG_FILE=${shellQuote(logFile)}`,
    `PAN_WATCHDOG_INTERVAL_SECONDS=${EPHEMERAL_WATCHDOG_INTERVAL_SECONDS}`,
    `PAN_WATCHDOG_STALE_SECONDS=${EPHEMERAL_HEARTBEAT_STALE_THRESHOLD_SECONDS}`,
  ].join(' ');

  const daemonCmd = `${envVars} node ${scriptPath}`;
  const tmuxCmd = buildRemoteTmuxCommand([
    'new-session',
    '-d',
    '-s',
    baseName,
    '-c',
    '/workspace',
    daemonCmd,
  ]);
  const result = await runSsh(provider, vmName, tmuxCmd);
  if (result.exitCode !== 0) {
    throw new Error(`Failed to start ephemeral watchdog on ${vmName}: ${result.stderr}`);
  }
}

export interface RemoteAgentState {
  id: string;
  issueId: string;
  vmName: string;
  model: string;
  status: 'starting' | 'running' | 'stopped' | 'error';
  startedAt: string;
  lastActivity?: string;
  location: 'remote';
  startedBy: string;
  tier?: 'ephemeral' | 'durable';
  /** PAN-4734: a work agent running as a conversation on a linked Fly machine. */
  linked?: true;
  environmentId?: string;
  linkId?: string;
  flyMachineId?: string;
  conversationName?: string;
  /** The tmux session and socket on the VM (`conv-<name>`, `overdeck`); absent ⇒ `id` and home's socket. */
  tmuxSession?: string;
  tmuxSocket?: string;
  projectKey?: string;
  /** The VM worktree the agent works in; absent ⇒ `/workspace`. */
  workdir?: string;
}

/**
 * Get agent state file path
 */
function getRemoteAgentStateFile(agentId: string): string {
  return join(agentsDir(), agentId, 'remote-state.json');
}

/**
 * Save remote agent state
 */
export function saveRemoteAgentState(state: RemoteAgentState): void {
  const dir = join(agentsDir(), state.id);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(getRemoteAgentStateFile(state.id), JSON.stringify(state, null, 2));
  noteAgentStateChange(state.id);
}

/**
 * Load remote agent state
 */
export function loadRemoteAgentState(agentId: string): RemoteAgentState | null {
  const file = getRemoteAgentStateFile(agentId);
  if (!existsSync(file)) return null;

  try {
    return JSON.parse(readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

// PAN-7379: which of the thousands of agent folders have a remote state file. A list looks only into new folders and those
// with a note (agent-state-changes.ts); the full look of the dashboard finds a file that appeared without one.
let remoteFolders: { dir: string; mtimeMs: number; looked: Set<string>; remote: Set<string> } | null = null;
let readChanges = createAgentStateChangeReader();
/** Folders that the full look found different; the next list looks into them itself, so that a late answer decides nothing. */
const differentFolders = new Set<string>();

/** Test seam. */
export function _resetRemoteAgentFoldersForTests(): void {
  remoteFolders = null;
  differentFolders.clear();
  readChanges = createAgentStateChangeReader();
}

function foldersWithRemoteState(): string[] {
  const dir = agentsDir();
  const noted = readChanges();
  const info = statSync(dir, { throwIfNoEntry: false });
  if (!info) {
    remoteFolders = null;
    return [];
  }
  if (noted === 'all' || remoteFolders?.dir !== dir) remoteFolders = { dir, mtimeMs: NaN, looked: new Set(), remote: new Set() };
  const folders = remoteFolders;
  const look = new Set([...(noted === 'all' ? [] : noted), ...differentFolders]);
  differentFolders.clear();
  if (folders.mtimeMs !== info.mtimeMs) {
    const names = new Set(readdirSync(dir));
    for (const name of names) if (!folders.looked.has(name)) look.add(name);
    for (const name of folders.remote) if (!names.has(name)) folders.remote.delete(name);
    folders.looked = names;
    folders.mtimeMs = info.mtimeMs;
  }
  for (const name of look) {
    if (existsSync(getRemoteAgentStateFile(name))) folders.remote.add(name);
    else folders.remote.delete(name);
  }
  return [...folders.remote];
}

/** The agents that have a `remote-state.json`, running or not. For readers that would otherwise open it for every agent there ever was. */
export function agentsWithRemoteState(): ReadonlySet<string> {
  return new Set(foldersWithRemoteState());
}

/** For the full look: finds a remote state file that appeared or went away without a note. */
export async function recheckRemoteStateFiles(names: readonly string[]): Promise<void> {
  await withConcurrencyLimit(names.map((name) => async (): Promise<void> => {
    const exists = await access(getRemoteAgentStateFile(name)).then(() => true, () => false);
    if (remoteFolders && exists !== remoteFolders.remote.has(name)) differentFolders.add(name);
  }), 16);
}

/**
 * List remote agent states currently running/starting.
 * Local file scan only — no fly API calls.
 */
export function listActiveRemoteAgentStates(): RemoteAgentState[] {
  return foldersWithRemoteState()
    .map((agentId) => loadRemoteAgentState(agentId))
    .filter((state): state is RemoteAgentState =>
      state?.location === 'remote' && (state.status === 'running' || state.status === 'starting'));
}

export interface RefreshHostHeartbeatDeps {
  listActiveRemoteAgentStates?: typeof listActiveRemoteAgentStates;
  createFlyProvider?: typeof createFlyProvider;
  now?: () => Date;
}

/**
 * Refresh the host-heartbeat freshness file on every active ephemeral-tier VM.
 * The hygiene scheduler calls this every 60 s (PAN-4295); the VM-side ephemeral watchdog uses
 * the file's mtime to decide when to self-stop the machine.
 */
export async function refreshHostHeartbeatForEphemeralVms(
  deps: RefreshHostHeartbeatDeps = {},
): Promise<string[]> {
  const activeStates = (deps.listActiveRemoteAgentStates ?? listActiveRemoteAgentStates)();
  const ephemeralStates = activeStates.filter(
    // Missing tier defaults to ephemeral: older states pre-date tier tracking,
    // and writing a heartbeat is harmless for durable VMs while essential for
    // ephemeral ones that may still have a watchdog installed. A linked work
    // agent's Fly machine record owns its heartbeat (PAN-4734 FR-10).
    (state) => state.tier !== 'durable' && state.linked !== true,
  );
  if (ephemeralStates.length === 0) return [];

  const fly = (deps.createFlyProvider ?? createFlyProvider)();
  const now = deps.now ? deps.now() : new Date();
  const heartbeatContent = now.toISOString();
  const actions: string[] = [];

  for (const state of ephemeralStates) {
    try {
      const result = await runSsh(
        fly,
        state.vmName,
        `mkdir -p ${shellQuote(REMOTE_PAN_DIR)} && echo ${shellQuote(heartbeatContent)} > ${shellQuote(REMOTE_HOST_HEARTBEAT_PATH)}`,
      );
      if (result.exitCode !== 0) {
        const output = result.stderr.trim() || result.stdout.trim() || 'no output';
        actions.push(
          `Host heartbeat failed for ${state.issueId.toUpperCase()} on ${state.vmName} (exit ${result.exitCode}): ${output}`,
        );
        continue;
      }
      actions.push(`Host heartbeat refreshed for ${state.issueId.toUpperCase()} on ${state.vmName}`);
    } catch (err: any) {
      actions.push(
        `Host heartbeat failed for ${state.issueId.toUpperCase()} on ${state.vmName}: ${err.message ?? String(err)}`,
      );
    }
  }

  return actions;
}

export interface RemoteSpendCapResult {
  allowed: boolean;
  current: number;
  cap: number;
  message?: string;
}

export interface CheckRemoteSpendCapDeps {
  listActiveRemoteAgentStates?: typeof listActiveRemoteAgentStates;
  /** Fly machines count toward the same cap (PAN-4652 FR-12). */
  countFlyMachines?: () => number;
  /** Sprites count toward the same cap (PAN-5838 FR-8). */
  countSpriteMachines?: () => number;
}

/**
 * Enforce the configured remote.max_concurrent_agents cap before spawning a
 * new remote work agent. A cap of zero or unset is treated as unlimited,
 * preserving today's behavior.
 */
export function checkRemoteSpendCap(
  config: { remote?: { max_concurrent_agents?: number } },
  deps: CheckRemoteSpendCapDeps = {},
): RemoteSpendCapResult {
  const cap = config.remote?.max_concurrent_agents ?? 0;
  let flyMachines = 0;
  try {
    flyMachines = (deps.countFlyMachines ?? countFlyMachines)();
  } catch (error) {
    if (cap > 0) throw error; // fail closed only when a cap applies
  }
  let spriteMachines = 0;
  try {
    spriteMachines = (deps.countSpriteMachines ?? countSpriteMachines)();
  } catch (error) {
    if (cap > 0) throw error; // fail closed only when a cap applies
  }
  // A linked work agent runs on a Fly machine that is already counted (PAN-4734 FR-10).
  const legacyAgents = (deps.listActiveRemoteAgentStates ?? listActiveRemoteAgentStates)()
    .filter((state) => state.linked !== true).length;
  const current = legacyAgents + flyMachines + spriteMachines;

  if (!cap || cap <= 0) {
    return { allowed: true, current, cap: 0 };
  }

  if (current >= cap) {
    return {
      allowed: false,
      current,
      cap,
      message: `Remote agent cap reached: ${current}/${cap} active remote agents, Fly machines and Sprites. Stop an existing remote agent, remove a Fly machine or Sprite, or raise remote.max_concurrent_agents.`,
    };
  }

  return { allowed: true, current, cap };
}

export interface RemoteDurabilityPreflightResult {
  ok: boolean;
  missing: Array<'push_daemon' | 'volume'>;
  message?: string;
}

/**
 * Verify that the remote machine satisfies the durability requirements for the
 * chosen tier before the work agent starts. Durable tier requires a persistent
 * volume mounted at /workspace; the continuous push daemon is wired by the
 * spawn path itself, so this gate focuses on machine-level guarantees.
 */
export async function checkRemoteDurabilityPreflight(
  provider: FlyProvider,
  vmName: string,
  tier: 'ephemeral' | 'durable',
): Promise<RemoteDurabilityPreflightResult> {
  const missing: Array<'push_daemon' | 'volume'> = [];

  if (tier === 'durable') {
    const mountCheck = await runSsh(
      provider,
      vmName,
      "mount | grep -q ' on /workspace ' && echo mounted || echo missing",
    );
    if (mountCheck.stdout.trim() !== 'mounted') {
      missing.push('volume');
    }
  }

  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      message:
        `Durability preflight failed for ${tier} tier on ${vmName}: missing ${missing.join(', ')}. ` +
        `Durable remote work requires a Fly volume mounted at /workspace. ` +
        `Destroy this machine and re-create it with the durable tier, or spawn as ephemeral.`,
    };
  }

  return { ok: true, missing: [] };
}

/** PAN-4734: the VM tmux session and socket that hold this agent (legacy: the agent id, home's socket). */
export function remoteTmuxTarget(agentId: string): RemoteTmuxTarget {
  const state = loadRemoteAgentState(agentId);
  return { session: state?.tmuxSession ?? agentId, socket: state?.tmuxSocket };
}

/**
 * Check if remote agent session exists
 */
async function remoteSessionExists(
  provider: FlyProvider,
  vmName: string,
  sessionName: string,
  socket?: string,
): Promise<boolean> {
  await ensureRemoteTmuxContext(provider, vmName);
  const result = await runSsh(
    provider,
    vmName,
    `${buildRemoteTmuxCommand(['has-session', '-t', sessionName], socket)} 2>/dev/null && echo exists || echo not-found`,
  );
  return result.stdout.trim() === 'exists';
}

export interface SpawnRemoteAgentOptions {
  issueId: string;
  workspace: RemoteWorkspaceMetadata;
  model?: string;
  prompt?: string;
  phase?: string;
  startedBy: string;
  autoSpawnConsentRequired?: boolean;
  tier?: 'ephemeral' | 'durable';
  effort?: string;
}

/**
 * Write a file on the VM via base64 chunks. The Machines exec API rejects
 * payloads somewhere above 4KB (PayloadTooLarge), so large content — agent
 * prompts are 25KB+ — must be appended in slices and decoded at the end.
 * Throws on any failed write: a missing prompt file produces an agent that
 * silently starts with no instructions.
 */
export async function writeRemoteFile(
  provider: FlyProvider,
  vmName: string,
  remotePath: string,
  content: string,
): Promise<void> {
  const b64 = Buffer.from(content).toString('base64');
  const tmp = `${remotePath}.b64`;
  const init = await runSsh(provider, vmName, `mkdir -p $(dirname ${remotePath}) && : > ${tmp}`);
  if (init.exitCode !== 0) {
    throw new Error(`Failed to create ${tmp} on ${vmName}: ${init.stderr}`);
  }
  // ~16KB HTTP body ceiling on the exec API; 8KB chunks leave headroom.
  // Pace writes — per-machine exec actions are rate-limited (429 on bursts).
  const CHUNK = 8192;
  for (let i = 0; i < b64.length; i += CHUNK) {
    const chunk = b64.slice(i, i + CHUNK);
    const res = await runSsh(provider, vmName, `printf %s '${chunk}' >> ${tmp}`);
    if (res.exitCode !== 0) {
      throw new Error(`Failed writing chunk ${i / CHUNK} of ${remotePath} on ${vmName}: ${res.stderr}`);
    }
    if (i + CHUNK < b64.length) {
      await new Promise((r) => setTimeout(r, 350));
    }
  }
  const fin = await runSsh(provider, vmName, `base64 -d < ${tmp} > ${remotePath} && rm ${tmp} && wc -c < ${remotePath}`);
  if (fin.exitCode !== 0) {
    throw new Error(`Failed to decode ${remotePath} on ${vmName}: ${fin.stderr}`);
  }
  const written = parseInt(fin.stdout.trim(), 10);
  const expected = Buffer.byteLength(content);
  if (written !== expected) {
    throw new Error(`Size mismatch writing ${remotePath} on ${vmName}: wrote ${written}, expected ${expected}`);
  }
}

/**
 * Spawn a Claude agent on a remote VM
 */
export async function spawnRemoteAgent(options: SpawnRemoteAgentOptions): Promise<RemoteAgentState> {
  if (isOperatorStartedBy(options.startedBy) || options.autoSpawnConsentRequired !== true) {
    return spawnRemoteAgentWithoutConsentClaim(options);
  }

  return withAutoSpawnConsentClaim(
    options.issueId,
    // PAN-3022: an operator start never reaches this path, so claim.workModel
    // (the planning cycle's --model) outranks options.model here.
    (acceptConsent, claim) => spawnRemoteAgentWithoutConsentClaim(
      { ...options, model: claim.workModel ?? options.model }, acceptConsent,
    ),
    { isAccepted: (state) => state.status === 'running' },
  );
}

/** PAN-5151: the Fly VM has no Overdeck hooks, so auto would prompt on every tool call. */
export function assertRemotePermissionModeSupported(mode: ClaudePermissionMode = resolvePermissionMode()): void {
  if (mode !== 'auto') return;
  throw new Error(
    'Remote Fly agents need claude.permissionMode: bypass. The Fly VM has no Overdeck auto-approve hook, '
      + 'so under auto every tool call would wait for approval. Set Bypass in Settings → Permissions, or start with PAN_YOLO=true.',
  );
}

async function spawnRemoteAgentWithoutConsentClaim(
  options: SpawnRemoteAgentOptions,
  acceptConsent?: AcceptAutoSpawnConsent,
): Promise<RemoteAgentState> {
  assertRemotePermissionModeSupported();
  const { issueId, workspace, startedBy, prompt } = options;
  // No explicit model → the configured work-role routing, same as a local
  // spawn. Throws when routing cannot resolve; never a literal model ID.
  const model = determineModel({ model: options.model, role: 'work' });
  const workEffort = resolveEffort({
    explicit: options.effort,
    role: 'work',
    issueId,
    model,
    harness: 'claude-code',
  });
  if (workEffort.warning) console.warn(`[remote-agents] ${workEffort.warning}`);
  const tier = options.tier ?? 'ephemeral';

  const agentId = `agent-${issueId.toLowerCase()}`;
  const vmName = workspace.vmName;

  const fly = createFlyProvider({ resiliencyTier: tier });

  // Check if VM is running
  const vmStatus = await Effect.runPromise(fly.getStatus(vmName));
  if (vmStatus !== 'running') {
    throw new Error(`VM ${vmName} is not running. Start it with: pan workspace start ${issueId}`);
  }

  // Check if agent already exists
  if (await remoteSessionExists(fly, vmName, agentId)) {
    throw new Error(`Agent ${agentId} already running on ${vmName}. Use 'pan tell' to message it.`);
  }

  // Durability preflight: durable-tier machines must have a persistent volume
  // mounted at /workspace before we run work that expects to survive restarts.
  const durability = await checkRemoteDurabilityPreflight(fly, vmName, tier);
  if (!durability.ok) {
    throw new Error(durability.message);
  }

  // Create agent state
  const state: RemoteAgentState = {
    id: agentId,
    issueId,
    vmName,
    model,
    status: 'starting',
    startedAt: new Date().toISOString(),
    location: 'remote',
    startedBy,
    tier,
  };

  saveRemoteAgentState(state);

  // The VM runs everything as root, and Claude Code refuses the bypass
  // permission mode as root unless IS_SANDBOX=1 says it is in a sandbox
  // (PAN-4295 smoke test). A Fly machine is that sandbox.
  const sandboxExport = 'export IS_SANDBOX=1';

  // Write prompt to file on remote VM if provided
  let claudeCmd: string;

  if (prompt) {
    // Write prompt to file on VM (chunked: the exec API rejects large payloads)
    const promptFile = `/workspace/.pan/prompts/${agentId}.md`;
    await writeRemoteFile(fly, vmName, promptFile, prompt);

    // Create launcher script
    const launcherScript = `/workspace/.pan/prompts/${agentId}-launcher.sh`;
    const launcherContent = generateLauncherScript({
      role: 'work',
      spawnMode: 'remote',
      overdeckEnv: { noAgentShims: 'the guard directory is a path on this host, not on the remote VM' },
      gitGuardMode: 'default',
      workingDir: '/workspace',
      changeDir: false,
      setRemotePath: true,
      promptFile,
      baseCommand: 'claude',
      permissionFlags: getClaudePermissionFlags(),
      extraEnvExports: [sandboxExport, `export OVERDECK_AGENT_STARTED_BY=${shellQuote(startedBy)}`],
      extraArgs: `--effort ${workEffort.effort}`,
      model,
    });
    await writeRemoteFile(fly, vmName, launcherScript, launcherContent);
    const chmodRes = await runSsh(fly, vmName, `chmod +x ${launcherScript}`);
    if (chmodRes.exitCode !== 0) {
      throw new Error(`Failed to chmod launcher on ${vmName}: ${chmodRes.stderr}`);
    }

    claudeCmd = `bash ${launcherScript}`;
  } else {
    claudeCmd = `IS_SANDBOX=1 OVERDECK_AGENT_STARTED_BY=${shellQuote(startedBy)} claude ${getClaudePermissionFlagsString()} --model ${model} --effort ${workEffort.effort}`;
  }

  console.log(`[claude-invoke] purpose=remote-agent | model=${model} | effort=${workEffort.effort} | source=remote-agents.ts | vm=${vmName} | agent=${agentId} | command="${claudeCmd}"`);

  await ensureRemoteTmuxContext(fly, vmName);

  // Create tmux session on remote VM
  const tmuxCmd = buildRemoteTmuxCommand(['new-session', '-d', '-s', agentId, '-c', '/workspace', claudeCmd]);
  const result = await runSsh(fly, vmName, tmuxCmd);

  if (result.exitCode !== 0) {
    state.status = 'error';
    saveRemoteAgentState(state);
    throw new Error(`Failed to start agent: ${result.stderr}`);
  }
  await acceptConsent?.();

  // Install a continuous commit+push heartbeat daemon in its own tmux session.
  // This runs independently of the agent session and survives agent crashes.
  await installPushDaemon(fly, vmName, issueId);

  // Ephemeral-tier VMs self-stop when the host heartbeat goes stale, so a
  // laptop-closed / deacon-dead scenario does not leave a fleet running forever.
  // Durable-tier VMs are explicitly meant to outlive the host and get no watchdog.
  if (tier === 'ephemeral') {
    await installEphemeralWatchdog(fly, vmName, issueId);
  }

  // Update status
  state.status = 'running';
  saveRemoteAgentState(state);

  return state;
}

/**
 * Get remote agent output from tmux session
 */
export async function getRemoteAgentOutput(
  agentId: string,
  vmName: string,
  lines: number = 100
): Promise<string> {
  const fly = createFlyProvider();
  await ensureRemoteTmuxContext(fly, vmName);

  const target = remoteTmuxTarget(agentId);
  const result = await runSsh(
    fly,
    vmName,
    buildRemoteTmuxCommand(['capture-pane', '-t', target.session, '-p', '-S', `-${lines}`], target.socket),
  );
  return result.stdout;
}

/**
 * Send message to remote agent
 */
export async function sendToRemoteAgent(
  agentId: string,
  vmName: string,
  message: string,
  deps: { createFlyProvider?: typeof createFlyProvider } = {},
): Promise<{ ok: boolean; failure?: string }> {
  const fly = (deps.createFlyProvider ?? createFlyProvider)();
  await ensureRemoteTmuxContext(fly, vmName);

  const target = remoteTmuxTarget(agentId);
  const promptFile = `${REMOTE_PAN_DIR}/prompts/${agentId}-message.txt`;
  // PAN-6231: the remote pane receives the sanitized text.
  const messageBase64 = Buffer.from(sanitizePanePasteText(message)).toString('base64');
  // Every delivery step runs over SSH and can fail at the remote tmux layer
  // with a nonzero exit code even when the SSH transport itself succeeds.
  // Check each one — a failed write/load/paste/send must not report success.
  const steps: Array<{ label: string; command: string }> = [
    {
      label: 'prompt-file write',
      command: `mkdir -p ${shellQuote(`${REMOTE_PAN_DIR}/prompts`)} && echo ${shellQuote(messageBase64)} | base64 -d > ${shellQuote(promptFile)}`,
    },
    { label: 'load-buffer', command: buildRemoteTmuxCommand(['load-buffer', '-b', agentId, promptFile], target.socket) },
    { label: 'paste-buffer', command: buildRemoteTmuxCommand(['paste-buffer', '-b', agentId, '-t', target.session, '-d'], target.socket) },
  ];
  for (const step of steps) {
    const result = await runSsh(fly, vmName, step.command);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || 'no output';
      return { ok: false, failure: `remote ${step.label} failed for ${agentId} on ${vmName} (exit ${result.exitCode}): ${detail}` };
    }
  }
  await new Promise(resolve => setTimeout(resolve, 300));
  const sendResult = await runSsh(fly, vmName, buildRemoteTmuxCommand(['send-keys', '-t', target.session, 'C-m'], target.socket));
  if (sendResult.exitCode !== 0) {
    const detail = sendResult.stderr.trim() || sendResult.stdout.trim() || 'no output';
    return { ok: false, failure: `remote send-keys failed for ${agentId} on ${vmName} (exit ${sendResult.exitCode}): ${detail}` };
  }
  // Cleanup is best-effort: a leftover prompt file never makes a delivered
  // message undelivered.
  await runSsh(fly, vmName, `rm -f ${shellQuote(promptFile)}`);
  return { ok: true };
}

/** Keyed remote delivery (PAN-2997) into the agent's VM tmux session (PAN-4734). */
export async function sendToRemoteAgentKeyed(
  agentId: string,
  vmName: string,
  message: string,
  dedupKey: string,
  exec?: RemoteKeyedExec,
): Promise<RemoteKeyedDeliveryOutcome> {
  return deliverRemoteKeyed(agentId, remoteTmuxTarget(agentId), vmName, message, dedupKey, exec);
}


/**
 * Check if remote agent is still running
 */
export async function isRemoteAgentRunning(
  agentId: string,
  vmName: string
): Promise<boolean> {
  const fly = createFlyProvider();
  const target = remoteTmuxTarget(agentId);
  return remoteSessionExists(fly, vmName, target.session, target.socket);
}

/**
 * Kill remote agent session
 */
export async function killRemoteAgent(
  agentId: string,
  vmName: string
): Promise<void> {
  const fly = createFlyProvider();
  await ensureRemoteTmuxContext(fly, vmName);
  const target = remoteTmuxTarget(agentId);
  await runSsh(
    fly,
    vmName,
    `${buildRemoteTmuxCommand(['kill-session', '-t', target.session], target.socket)} 2>/dev/null || true`,
  );

  // Update state
  const state = loadRemoteAgentState(agentId);
  if (state) {
    state.status = 'stopped';
    saveRemoteAgentState(state);
  }
}

/**
 * Get list of running remote agents on a VM
 */
export async function listRemoteAgents(vmName: string): Promise<string[]> {
  const fly = createFlyProvider();
  await ensureRemoteTmuxContext(fly, vmName);

  const result = await runSsh(
    fly,
    vmName,
    `${buildRemoteTmuxCommand(['list-sessions', '-F', '#{session_name}'])} 2>/dev/null || true`,
  );
  if (!result.stdout.trim()) {
    return [];
  }

  return result.stdout.trim().split('\n').filter((name) => name.startsWith('agent-'));
}

/**
 * Poll remote agent for status updates
 * Returns parsed events from the agent output
 */
export async function pollRemoteAgentStatus(
  agentId: string,
  vmName: string
): Promise<{
  isRunning: boolean;
  lastOutput: string;
  toolUses: string[];
}> {
  const fly = createFlyProvider();

  // Check if session exists
  const target = remoteTmuxTarget(agentId);
  const isRunning = await remoteSessionExists(fly, vmName, target.session, target.socket);

  if (!isRunning) {
    return { isRunning: false, lastOutput: '', toolUses: [] };
  }

  // Get recent output
  const output = await getRemoteAgentOutput(agentId, vmName, 50);

  // Parse tool uses from output (simple pattern matching)
  const toolUses: string[] = [];
  const toolPattern = /(?:Using|Calling|Running)\s+(\w+)\s+tool/gi;
  let match;
  while ((match = toolPattern.exec(output)) !== null) {
    toolUses.push(match[1]);
  }

  return {
    isRunning,
    lastOutput: output,
    toolUses,
  };
}
