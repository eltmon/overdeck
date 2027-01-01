/**
 * Launch path shared by every spawner (PAN-3917 FR-5, W8).
 *
 * `pan start`, `pan spawn`, the review and test specialists, `pan strike`,
 * planning (`pan plan` and the dashboard's planning continuation), resume,
 * restart, crash recovery, and the message-triggered fallback relaunch place
 * their pane in the issue's workspace and stamp the same four metadata
 * tokens: `issue`, `role`, `harness`, `model` (PAN-3960). A resume or restart
 * relaunches on the backend the host selects now, never the one the agent's
 * previous pane used. This module is the one place
 * that resolves the backend (D10 selection), finds or creates the workspace,
 * and starts the pane — so a launcher is three lines and cannot forget the
 * tokens. Conversations, forks and handoffs, and `pan flywheel start` route
 * through `launchAgentPane` too (PAN-3921): the pane is named `conv-<name>`
 * and stamped with role `conversation` unless `pan handoff --role` says
 * otherwise, so a handoff started with `--issue X --role review` is X's
 * Review row.
 *
 * It also applies the pane's CPU class (PAN-4311): batch agents and lanes
 * launch under `nice`, operator conversations do not.
 *
 * Importing it registers both adapters.
 */

import { homedir } from 'node:os';

import { Effect } from 'effect';

import { assertNotShuttingDown } from '../shutdown/drain-record.js';
import { claudeProgramEnv } from '../windows/git-bash.js';
import { getHarnessBehavior, normalizeHarnessName } from '@overdeck/contracts';
import { defaultCpuClass, withCpuClass, type CpuClass } from './cpu-class.js';
import { AGENT_ID_TOKEN, HerdrBackend } from './herdr.js';
import { invalidateLiveAgentInventoryCache } from './inventory-cache.js';
import './tmux.js';
import { resolveTerminalBackend } from './registry.js';
import { hostTerminalBackendName, probeHerdrAvailability } from './select.js';
import {
  AgentNameTakenError,
  isUnsupported,
  TerminalBackendUnavailableError,
  type AgentDetectionPolicy,
  type AgentPaneRef,
  type AgentRole,
  type BackendAgentSnapshot,
  type BackendRef,
  type PaneTokens,
  type TerminalBackend,
  type TerminalBackendName,
} from './types.js';

/** Workspace that hosts operator conversations — panes with no `issue` token. */
export const CONVERSATIONS_WORKSPACE = 'conversations';

/**
 * Per-harness detection policy (PAN-3917 W12).
 *
 * Herdr's agent detector reads the pane's FOREGROUND PROCESS and matches it
 * against its own agent manifest. That works for `claude-code`, whose launcher
 * execs the real `claude` binary (proven live: detected in ~2s). It can never
 * work for a harness Overdeck runs through a host/transport process — the codex
 * app-server (`node dist/codex-app-server-host.js`), the ACP host, kimi-code,
 * ohmypi/muse — because the foreground process is node, not the harness. On
 * 2026-09-19 `agent-pan-3705-review` (codex, gpt-5.6-sol) went
 * `starting → error` exactly 61s after launch for that reason: the app-server
 * host had connected fine, and the adapter closed its pane anyway.
 *
 * Those harnesses are therefore launched PANE-BOUND: the pane is stamped,
 * launched and returned immediately, and everything that used to go through
 * Herdr's agent record (liveness, delivery) goes through the pane and the
 * harness's own transport instead.
 *
 * Codex with `codex.transport: tui` runs the codex TUI, which Herdr could
 * detect — it is still launched pane-bound, which costs it only `agent.prompt`
 * (delivery falls through to `codex-exec-resume`, the tmux path).
 */
export function detectionPolicyFor(harness: string): AgentDetectionPolicy {
  return harness === 'claude-code' ? 'required' : 'not-required';
}

/**
 * The backend this host launches into, with both adapters registered.
 *
 * PAN-3956 FR-3: when the policy is Herdr and Herdr cannot serve (no binary, or
 * no session socket for this home), this throws
 * `TerminalBackendUnavailableError` — it never resolves
 * the tmux adapter from a `herdr` policy. The probe runs on every call (never
 * memoized), so a session server started after boot is picked up at once.
 */
export async function resolveLaunchBackend(): Promise<TerminalBackend> {
  const name = await hostTerminalBackendName();
  if (name === 'herdr') {
    const probe = await probeHerdrAvailability();
    if (!probe.available) throw new TerminalBackendUnavailableError('herdr', probe.reason ?? 'unknown');
  }
  return resolveTerminalBackend(name);
}

/**
 * Close a pane a launch already created (PAN-3917 FR-3). `stopAgent` and
 * `killSession` reach a tmux session; on Herdr there is none, so the pane is
 * closed through the reference `launchAgentPane` returned. A tmux pane (or a
 * launch that never got a reference) falls through to the tmux path the caller
 * already runs.
 */
export async function closeBackendPane(pane: AgentPaneRef | null): Promise<void> {
  if (!pane || pane.backend === 'tmux') return;
  const { resolveTerminalBackend: resolve } = await import('./registry.js');
  await Effect.runPromise(resolve(pane.backend).close(pane)).catch(() => {});
  invalidateLiveAgentInventoryCache(); // PAN-6441
}

export interface LaunchPaneRequest {
  /** Issue the pane belongs to; absent for an operator conversation. */
  readonly issueId?: string;
  /** Working directory for the pane (the workspace checkout). */
  readonly cwd: string;
  /** Agent id — the tmux session name, and the Herdr live agent name. */
  readonly agentId: string;
  /** Command line to run in the pane (Overdeck's generated launcher). */
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly tokens: PaneTokens;
  /** CPU class for `nice` (PAN-4311); defaults from `tokens.role`. */
  readonly cpuClass?: CpuClass;
}

/**
 * Mark a Claude Code pane's cwd trusted before the launch (PAN-3905).
 * Only workspace creation used to do this, so an agent launched into a
 * workspace some other path made (the planner, a slot or item worktree, a
 * resume into an older workspace) stopped at Claude Code's trust dialog and
 * died with `ready-signal-timeout`. Conversations are included: their cwd is
 * the operator's explicit choice, and an untrusted one left the pane at the
 * dialog, where Herdr refuses the first message with `agent_blocked`.
 * PAN-4242: also its real path (a trailing slash or symlink wrote a key Claude
 * Code never reads) and its git repository root (without it Claude Code 2.1.x
 * asks about a worktree's project `permissions.allow` rules at startup).
 * PAN-6284: an isolated launch trusts its issue workspace, never a directory
 * below it (`trustDirForLaunch`); Claude Code applies that trust to the
 * directories inside.
 * Idempotent; a failure is non-fatal, as it is in `createWorkspace`: the agent
 * still starts and the prompt is visible.
 */
async function preTrustClaudeCodeCwd(request: LaunchPaneRequest): Promise<void> {
  if (request.tokens.harness !== 'claude-code') return;
  try {
    // Lazy: this module is imported almost everywhere; keep workspace-manager
    // out of its static import graph.
    const { claudeTrustTargets, preTrustDirectory } = await import('../workspace-manager/worktree-ops.js');
    const { trustDirForLaunch } = await import('../agent-isolation/trust.js');
    for (const dir of await claudeTrustTargets(await trustDirForLaunch(request))) await preTrustDirectory(dir);
  } catch {
    // Non-fatal.
  }
}

/** Prefix the launch with `nice` for its CPU class (PAN-4311). */
async function applyCpuClass(request: LaunchPaneRequest): Promise<readonly string[]> {
  const cpuClass = request.cpuClass ?? defaultCpuClass(request.tokens.role);
  if (cpuClass === 'interactive') return request.argv;
  // Lazy: keep config loading out of this widely imported module's static graph.
  const { loadConfigSync } = await import('../config-yaml/load.js');
  const { resources } = loadConfigSync().config;
  return withCpuClass(request.argv, cpuClass, process.platform, {
    batch: resources.agentNice,
    lane: resources.laneNice,
  });
}

/**
 * The launch project's secrets (PAN-5061 D-7): every launch path reaches this
 * chokepoint, so each pane gets its own project's `secrets_file` and no other.
 * `{}` on any error, logged without values.
 */
async function projectEnvForLaunch(request: LaunchPaneRequest): Promise<Record<string, string>> {
  try {
    // Lazy: keep projects.yaml loading out of this widely imported module's static graph.
    const { projectLaunchEnv } = await import('../projects/launch-env.js');
    return await projectLaunchEnv({ issueId: request.issueId, cwd: request.cwd });
  } catch (error) {
    console.warn(`[project-env] project secrets skipped for ${request.agentId}: ${(error as Error).message}`);
    return {};
  }
}

/** PAN-7479: the pane roles that keep the user's `advisorModel` setting. */
const ADVISOR_PANE_ROLES: ReadonlySet<AgentRole> = new Set(['plan', 'conversation']);

/**
 * Env Overdeck adds to every Claude Code pane; empty for other harnesses.
 * PAN-6352: no "This session belongs to another account" menu in an unattended pane.
 * PAN-6755: an agent pane (any role but `conversation`) does not load the operator's claude.ai
 * connectors. They act with the operator's claude.ai grant, outside the agent's own fenced
 * `overdeck` server, and each launch costs one public MCP handshake. `ENABLE_CLAUDEAI_MCP_SERVERS=false`
 * drops only those connectors (verified on Claude Code 2.1.353); `--mcp-config`, user and project
 * servers still load. Operator conversations, handoffs and the Flywheel keep them.
 * PAN-7479: only a planner or a `conversation` pane keeps the advisor tool; any other role, a new
 * one too, starts without it, because each advisor call reads the whole session uncached. The two
 * kept roles get no key at all: `0` would overwrite a value the user set.
 * PAN-7457: an agent pane does not load Claude Code's native memory (`~/.claude/projects/<cwd>/memory`).
 * It holds the user's own notes, costs about 12 K tokens per session, and agents already get the curated
 * Overdeck memory index. Conversations keep it.
 * PAN-8132: `programEnv` is the caller's `await claudeProgramEnv()`, the Git Bash on Windows.
 */
export function claudeLaunchEnv(harness: string, role: AgentRole, programEnv: Readonly<Record<string, string>>): Record<string, string> {
  if (getHarnessBehavior(normalizeHarnessName(harness)).launchCommandKind !== 'claude-code') return {};
  const env: Record<string, string> = { ...programEnv, CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' };
  if (role !== 'conversation') {
    env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  }
  if (!ADVISOR_PANE_ROLES.has(role)) env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '1';
  return env;
}

/**
 * Records the sign-in a Claude Code pane starts with and when (PAN-6352 FR-3),
 * so a refused turn from before this launch does not count against the new
 * pane (`isRefusedSinceLaunch`, PAN-8182). Non-fatal: the log line
 * never carries an identity value.
 */
async function stampClaudeLaunchAccount(request: LaunchPaneRequest): Promise<void> {
  if (getHarnessBehavior(normalizeHarnessName(request.tokens.harness)).launchCommandKind !== 'claude-code') return;
  try {
    // Lazy: keep account-identity reads out of this widely imported module's static graph.
    const { readClaudeSignInIdentity } = await import('../claude-auth.js');
    const { writeClaudeLaunchAccount } = await import('../claude-account.js');
    await writeClaudeLaunchAccount(request.agentId, await readClaudeSignInIdentity());
  } catch (error) {
    console.warn(`[launch] claude launch account not recorded for ${request.agentId}: ${(error as Error).message}`);
  }
}

/**
 * Place a pane in the issue workspace, run the launcher in it, and stamp its
 * tokens. Behaves exactly as `createSession` did on tmux. A Claude Code pane's
 * cwd is pre-trusted first (PAN-3905). The launch project's secrets go under
 * Overdeck's own launch env, so Overdeck's keys win (PAN-5061).
 */
export async function launchAgentPane(
  request: LaunchPaneRequest,
  backend?: TerminalBackend,
): Promise<AgentPaneRef> {
  assertNotShuttingDown(); // PAN-5342: a drain refuses every pane launch
  const resolved = backend ?? (await resolveLaunchBackend());

  const place = async (): Promise<AgentPaneRef> => {
    const workspace = await Effect.runPromise(
      resolved.workspaceFor(request.issueId ?? CONVERSATIONS_WORKSPACE, request.cwd),
    );
    if (isUnsupported(workspace)) {
      throw new Error(`${resolved.name} cannot host an issue workspace: ${workspace.reason}`);
    }
    if (request.issueId) {
      const { repairWorkspaceFeatureBranchUpstreams } = await import('../workspaces/feature-branch-upstream.js');
      await repairWorkspaceFeatureBranchUpstreams(request.issueId, request.cwd);
    }
    await preTrustClaudeCodeCwd(request);
    // PAN-8213: no credential of a vendor that one agent alone writes at, whatever harness starts or starts again here.
    // Lazy, as above. A throw ends the launch.
    const { guardPane } = await import('../fleet/owner-restrict.js');
    const guarded = await guardPane({ project: await projectEnvForLaunch(request), own: request.env, argv: request.argv });
    const argv = await applyCpuClass({ ...request, argv: guarded.argv });
    const pane = await Effect.runPromise(
      resolved.startAgent(workspace, {
        kind: request.tokens.harness,
        argv,
        // PAN-6352: an unattended pane must never stop on Claude Code's "This session belongs to another account" menu.
        // PAN-6755: an agent pane loads no claude.ai connectors. Last, so no project secret re-enables them.
        env: { ...guarded.env, ...claudeLaunchEnv(request.tokens.harness, request.tokens.role, await claudeProgramEnv()) },
        tokens: request.tokens,
        name: request.agentId,
        cwd: request.cwd,
        detection: detectionPolicyFor(request.tokens.harness),
      }),
    ).catch((error: unknown) => {
      const taken = nameTakenDetail(error); // PAN-5243: the name belongs to another live pane
      throw taken === null ? error : new AgentNameTakenError(request.agentId, taken);
    });
    if (isUnsupported(pane)) {
      throw new Error(`${resolved.name} could not start ${request.agentId}: ${pane.reason}`);
    }
    // PAN-6352 (CodeRabbit): stamp only once this launch owns request.agentId.
    // A duplicate-name launch (AgentNameTakenError, thrown above) must never
    // overwrite the live pane's own stamp with this request's identity.
    await stampClaudeLaunchAccount(request);
    return pane;
  };

  try {
    return await place();
  } catch (error) {
    // PAN-5842 D12: the residue reaper can close a restored workspace between
    // workspaceFor adopting it and startAgent; resolve the workspace once more.
    if (!isWorkspaceGone(error)) throw error;
    console.warn(`[launch] workspace closed under ${request.agentId}; placing again`);
    return await place();
  } finally {
    // PAN-6441: the next inventory read sees the new pane, or the absence of
    // one a failed start opened and closed again.
    invalidateLiveAgentInventoryCache();
  }
}

/**
 * True when a backend failure says the workspace no longer exists (PAN-5842):
 * Herdr answers with the `workspace_not_found` code. Walks the `cause` chain
 * the same way as `nameTakenDetail`.
 */
export function isWorkspaceGone(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    const message = typeof record.message === 'string' ? record.message : '';
    if (record.code === 'workspace_not_found' || message.includes('workspace_not_found')) return true;
    current = record.cause;
  }
  return false;
}

/**
 * The failure detail when a backend refused a launch because the agent name is
 * already held by a live pane (PAN-5243): Herdr answers `agent.rename` with the
 * `agent_name_taken` code, tmux `new-session` with "duplicate session". `null`
 * for every other failure. Walks the `cause` chain: the backend error wraps the
 * Herdr or tmux error that carries the code.
 */
export function nameTakenDetail(error: unknown): string | null {
  for (let current: unknown = error, depth = 0; current && depth < 5; depth++) {
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    const message = typeof record.message === 'string' ? record.message : '';
    if (record.code === 'agent_name_taken' || /agent_name_taken|duplicate session/.test(message)) return message || 'agent_name_taken';
    current = record.cause;
  }
  return null;
}

/**
 * Keep a tmux agent session open after its clients detach and after its
 * harness exits (`destroy-unattached off`, `remain-on-exit on`), exactly as the
 * spawners always did on tmux. A no-op for any other backend: Herdr owns its
 * panes' lifetime itself, and a Herdr pane already outlives its process.
 */
export async function keepTmuxSessionOpen(pane: AgentPaneRef | null): Promise<void> {
  if (pane?.backend !== 'tmux') return;
  const { exactPaneTarget, setOption } = await import('../tmux.js');
  await Effect.runPromise(setOption(pane.paneId, 'destroy-unattached', 'off'));
  await Effect.runPromise(setOption(exactPaneTarget(pane.paneId), 'remain-on-exit', 'on'));
}

/**
 * Prepare the tmux server before a launch on it (PAN-3960, moved here from the
 * planning spawner so no launcher imports tmux directly).
 *
 * Starts the server with a parked `overdeck-init` session when none is running,
 * then removes `unsetGlobalEnv` from the server's global environment. The tmux
 * server inherits the environment of whatever process first started it (the
 * dashboard carries all of `~/.overdeck.env`), and every session inherits the
 * server's; `-e` overrides can set a variable but never unset one.
 *
 * A no-op for any backend other than tmux. Never throws.
 */
export async function prepareTmuxServer(
  backend: TerminalBackend,
  unsetGlobalEnv: readonly string[],
): Promise<void> {
  if (backend.name !== 'tmux') return;
  const { createSession, sessionExists, tmuxExecAsync } = await import('../tmux.js');
  try {
    if (!(await Effect.runPromise(sessionExists('overdeck-init')))) {
      await Effect.runPromise(createSession('overdeck-init', homedir(), undefined));
    }
  } catch (cause) {
    console.error('[launch] Failed to start the tmux server:', cause);
  }
  for (const name of unsetGlobalEnv) {
    await tmuxExecAsync(['set-environment', '-g', '-u', name]).catch(() => {
      // Variable was not set — fine.
    });
  }
}

/**
 * Does a pane for this agent id already exist on the host's backend? On tmux
 * that is a live session; on Herdr, a live agent with that name. The spawn
 * guards use it so a second dispatch cannot stomp a running agent on either
 * backend.
 */
export async function agentPaneExists(agentId: string, backend?: TerminalBackend): Promise<boolean> {
  const resolved = backend ?? (await resolveLaunchBackend());
  if (resolved.name === 'herdr') {
    const { findHerdrAgent } = await import('./herdr.js');
    return (await findHerdrAgent(agentId)) !== null;
  }
  const { sessionExists } = await import('../tmux.js');
  return await Effect.runPromise(sessionExists(agentId));
}

/** True when a backend `close` reported success (not `unsupported`, not a failure). */
async function closeThrough(backend: TerminalBackend, pane: BackendRef): Promise<boolean> {
  try {
    const result = await Effect.runPromise(backend.close(pane));
    return !isUnsupported(result);
  } catch {
    return false;
  } finally {
    invalidateLiveAgentInventoryCache(); // PAN-6441: a closed pane leaves the next inventory read
  }
}

function tmuxSessionRef(agentId: string): AgentPaneRef {
  return { backend: 'tmux', workspaceId: agentId, paneId: agentId, terminalId: agentId, agentName: agentId };
}

/**
 * What `closeAgentPaneDetailed` did: `closed` a pane or session, found nothing
 * running (`absent`), or could not stop it (`failed`, with the reason).
 */
export interface CloseAgentPaneOptions {
  /**
   * The Herdr pane id the agent's state recorded at launch. Defaults to
   * `state.paneId` when the state says the pane is on Herdr. Closed unless
   * something in it names another owner (PAN-3966).
   */
  readonly recordedPaneId?: string;
}

/** `state.paneId` when the agent's state records a Herdr pane; never throws. */
async function recordedHerdrPaneId(agentId: string): Promise<string | undefined> {
  try {
    const { getAgentState } = await import('../agents/agent-state-read.js');
    const state = getAgentState(agentId);
    return state?.backend === 'herdr' && state.paneId ? state.paneId : undefined;
  } catch {
    return undefined;
  }
}

export type CloseAgentPaneResult =
  | { readonly outcome: 'closed' }
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'failed'; readonly reason: string };

/**
 * Terminate an agent's terminal through the host's terminal backend (PAN-3947).
 *
 * This is the one termination primitive every stop path uses (`stopAgent`,
 * `pan kill`/`pan stop`, the dashboard Stop and Pause routes, the post-merge
 * lifecycle, close-out teardown). A stop that only rewrote `state.json` — or
 * only ran `tmux kill-session` — left a Herdr pane and the idle harness in it
 * alive, so every liveness reader still saw the agent and the next start was
 * refused as "already running".
 *
 * - **Herdr:** the agent's pane — live, or residue whose shell is back at its
 *   prompt — is closed with `pane.close`. A tmux session of the same name (an
 *   agent launched before the host moved to Herdr) is killed too.
 * - **tmux:** the agent's session is killed through the tmux adapter's `close`.
 *
 * On Herdr every pane the agent occupies is closed: found by live agent name,
 * by `agentId` token, or by the pane id its state recorded (`recordedPaneId`),
 * which is the only handle left once a Herdr restore has dropped the pane's
 * tokens (PAN-3966). A workspace that belongs to the agent alone (a role run
 * launched with its own id as the issue) is closed whole. An issue workspace is
 * shared by the issue's agents and is never closed here.
 *
 * Never throws. Unlike `closeAgentPane`, it tells "nothing was running" apart
 * from "the close failed" (review of #3992, L2): a caller that reports the stop
 * to an operator must not call a failed close "already stopped". On Herdr,
 * `absent` inherits `findHerdrAgentTerminals`'s answer, which cannot tell "no
 * such pane" from "the socket did not answer the lookup".
 */
export async function closeAgentPaneDetailed(
  agentId: string,
  backend?: TerminalBackend,
  options: CloseAgentPaneOptions = {},
): Promise<CloseAgentPaneResult> {
  const { sessionExists } = await import('../tmux.js');
  const tmuxSessionLive = (): Promise<boolean> =>
    Effect.runPromise(sessionExists(agentId)).catch(() => false);
  const closeTmuxSession = async (): Promise<CloseAgentPaneResult> =>
    (await closeThrough(resolveTerminalBackend('tmux'), tmuxSessionRef(agentId)))
      ? { outcome: 'closed' }
      : { outcome: 'failed', reason: `tmux could not kill session ${agentId}` };

  let resolved: TerminalBackend;
  try {
    resolved = backend ?? (await resolveLaunchBackend());
  } catch (error) {
    // PAN-3956: Herdr is selected but down. Its panes cannot be reached, but a
    // legacy tmux session of this name still can — stop must not regress to a
    // no-op on the host that most needs it.
    const reason = error instanceof Error ? error.message : String(error);
    if (!(error instanceof TerminalBackendUnavailableError)) return { outcome: 'failed', reason };
    if (await tmuxSessionLive()) return await closeTmuxSession();
    return { outcome: 'failed', reason };
  }

  if (resolved.name === 'tmux') {
    if (!(await tmuxSessionLive())) return { outcome: 'absent' };
    return (await closeThrough(resolved, tmuxSessionRef(agentId)))
      ? { outcome: 'closed' }
      : { outcome: 'failed', reason: `tmux could not kill session ${agentId}` };
  }

  const failures: string[] = [];
  let closed = false;
  const { findHerdrAgentTerminals } = await import('./herdr-agent-terminals.js');
  const recordedPaneId = options.recordedPaneId ?? (await recordedHerdrPaneId(agentId));
  const found = await findHerdrAgentTerminals(agentId, { recordedPaneId });
  // A workspace that belongs to this agent alone goes whole, its root shell and
  // any residue with it. A pane in a shared issue workspace goes by itself.
  const closedWorkspaces = new Set<string>();
  for (const workspaceId of found.workspaceIds) {
    if (await closeThrough(resolved, { backend: resolved.name, workspaceId, cwd: '' })) {
      closed = true;
      closedWorkspaces.add(workspaceId);
    } else {
      failures.push(`${resolved.name} could not close workspace ${workspaceId}`);
    }
  }
  for (const ref of found.panes) {
    if (closedWorkspaces.has(ref.workspaceId)) continue;
    const ok = await closeThrough(resolved, {
      backend: resolved.name,
      workspaceId: ref.workspaceId,
      paneId: ref.paneId,
      terminalId: ref.terminalId,
      agentName: agentId,
    });
    if (ok) closed = true;
    else failures.push(`${resolved.name} could not close pane ${ref.paneId}`);
  }

  if (await tmuxSessionLive()) {
    const legacy = await closeTmuxSession();
    if (legacy.outcome === 'closed') closed = true;
    else if (legacy.outcome === 'failed') failures.push(legacy.reason);
  }
  if (failures.length > 0) return { outcome: 'failed', reason: failures.join('; ') };
  return closed ? { outcome: 'closed' } : { outcome: 'absent' };
}

/**
 * `closeAgentPaneDetailed` for callers that only need a boolean. Never throws.
 * Returns true only when a pane or session was closed and no close failed.
 */
export async function closeAgentPane(
  agentId: string,
  backend?: TerminalBackend,
  options: CloseAgentPaneOptions = {},
): Promise<boolean> {
  return (await closeAgentPaneDetailed(agentId, backend, options)).outcome === 'closed';
}

export interface CloseIssuePanesOptions {
  /** Only close panes whose `role` token is one of these. Omit to close every role. */
  readonly roles?: readonly AgentRole[];
}

/**
 * Close every Herdr pane stamped for an issue (PAN-3947).
 *
 * The post-merge lifecycle and close-out teardown find an issue's review, test
 * and strike terminals by tmux session name. A Herdr pane has no session name —
 * it carries the issue in its `issue` token — so on Herdr those name scans find
 * nothing and every pane survives. This reads the backend's live inventory and
 * closes the panes whose `issue` token matches (optionally filtered by `role`).
 *
 * Without a role filter (close-out) the issue's workspaces go whole, root shell
 * and residue with them. They are found by `issue` token or, when a Herdr
 * restore dropped it, by label, and every untagged pane in them counts as the
 * issue's: a restore drops pane tokens too (#4096). A workspace holding a pane
 * that names another owner (another issue, or an operator conversation) is not
 * closed whole; only the issue's and untagged panes in it are. With a role
 * filter an untagged pane is left alone, since nothing says what role it had.
 *
 * Herdr only: on tmux the callers' existing session-name scans already reach
 * every session, and a tmux pane carries no stamped tokens. Operator
 * conversation panes (`conv-*`) are never closed. Returns the agent id
 * (or pane id when the pane carries none) of every pane it closed.
 */
export async function closeIssuePanes(
  issueId: string,
  options: CloseIssuePanesOptions = {},
  backend?: TerminalBackend,
): Promise<string[]> {
  let resolved: TerminalBackend;
  let inventory: readonly BackendAgentSnapshot[];
  try {
    resolved = backend ?? (await resolveLaunchBackend());
    if (resolved.name !== 'herdr') return [];
    inventory = await listInventory(resolved);
  } catch {
    return [];
  }
  const wanted = issueId.toLowerCase();
  const agentNameOf = (pane: BackendAgentSnapshot): string =>
    (pane.tokens as Record<string, string | undefined>)[AGENT_ID_TOKEN] ?? pane.paneId;
  // An operator conversation is never an issue's agent, even if a pane were
  // ever stamped with an issue: the tmux sweeps this mirrors never match `conv-*`.
  const isConversation = (pane: BackendAgentSnapshot): boolean => agentNameOf(pane).toLowerCase().startsWith('conv-');
  const namesOtherOwner = (pane: BackendAgentSnapshot): boolean =>
    isConversation(pane) || (!!pane.tokens.issue && pane.tokens.issue.toLowerCase() !== wanted);

  const issueWorkspaces = new Set<string>();
  if (!options.roles && resolved instanceof HerdrBackend) {
    for (const id of await resolved.issueWorkspaceIds(issueId).catch(() => [])) issueWorkspaces.add(id);
  }
  const closed: string[] = [];
  const closedWorkspaces = new Set<string>();
  for (const workspaceId of issueWorkspaces) {
    const members = inventory.filter((pane) => pane.workspaceId === workspaceId);
    if (members.some(namesOtherOwner)) continue;
    if (!(await closeThrough(resolved, { backend: resolved.name, workspaceId, cwd: '' }))) continue;
    closedWorkspaces.add(workspaceId);
    closed.push(...members.map(agentNameOf));
  }

  for (const pane of inventory) {
    if (closedWorkspaces.has(pane.workspaceId)) continue;
    const ownPane = pane.tokens.issue?.toLowerCase() === wanted
      || (issueWorkspaces.has(pane.workspaceId) && !namesOtherOwner(pane));
    if (!ownPane) continue;
    if (options.roles && (!pane.tokens.role || !options.roles.includes(pane.tokens.role))) continue;
    const agentName = agentNameOf(pane);
    if (isConversation(pane)) continue;
    const ok = await closeThrough(resolved, {
      backend: resolved.name,
      workspaceId: pane.workspaceId,
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      agentName,
    });
    if (ok) closed.push(agentName);
  }
  return closed;
}

async function listInventory(backend: TerminalBackend): Promise<readonly BackendAgentSnapshot[]> {
  const result = await Effect.runPromise(backend.list());
  return isUnsupported(result) ? [] : result;
}
