import { materializeMuseContext } from '../runtimes/muse-context.js';
import { resolveMuseSessionPath, museSessionId } from '../runtimes/storage/muse.js';
import { randomUUID } from 'node:crypto';
import { exec } from 'node:child_process';
import { existsSync, createReadStream } from 'node:fs';
import { mkdir, writeFile, readFile, readdir, stat, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { BLANKED_PROVIDER_ENV } from '../child-env.js';
import { adoptsSuccessor, chosenModelId, launchModelId, MODEL_ID_PATTERN } from '../model-validation.js';
import { getClaudePermissionFlagsString, ensureClaudePermissionFlag } from '../claude-permissions.js';
import { ensureAutoApproveHookReady } from '../agents/hook-readiness.js';
import { getDefaultCwd } from '../default-cwd.js';
import {
  listConversations,
  getConversationByName,
  getConversationByTmuxSession,
  markConversationEnded,
  markConversationActive,
  updateLastAttached,
  setConversationModel,
  setConversationHarness,
  setConversationEffort,
  backfillConversationModel,
  archiveConversation,
  removeFavorite,
  updateSpawnError,
  clearConversationFailureState,
  hasOtherActiveConversationOnTmuxSession,
  type LegacyConversation as Conversation,
} from './conversations.js';
import { capturePane } from '../tmux.js';
import { findManagedServerPidAsync } from '../tmux-server-pid.js';
import { execFileRead } from '../spawn-helper/client.js';
import { deliverAgentMessage, writeChannelsBridgeMcpConfig, dismissDevChannelsDialog, waitForReadySignal, clearReadySignal } from '../agents.js';
import { detectionPolicyFor, keepTmuxSessionOpen, launchAgentPane, resolveLaunchBackend } from '../terminal-backends/launch.js';
import { cpuClassForConversation } from '../terminal-backends/cpu-class.js';
import type { AgentPaneRef, TerminalBackend, TerminalBackendName } from '../terminal-backends/types.js';
import { normalizeHarnessName, type AgentRole } from '@overdeck/contracts';
import { conversationStarts } from './keyed-turns.js';
import { conversationStateDir, readConversationPaneRole, writeConversationPaneRole } from './conversation-pane-role.js';
import { revokeAgentMcpTokens } from '../mcp/agent-token.js';
import { conversationTokenRole, prepareCodexOverdeckMcp, prepareAgentLaunchAccess } from '../mcp/agent-injection.js';
import { codexLaunchPermissions } from '../agent-isolation/codex.js';
import { isAgentIsolationActive } from '../agent-isolation/config.js';
import { cwdRefusal } from './cwd-containment.js';
import { conversationWriteRefusal } from './conversation-release.js';
import { readHomeViewState } from './home-view.js';
import { createKeptConversation, retryStart, wakeKeptStart } from './kept-start.js';
import { copyFirstFiles, leaveStartFolder, startFolder } from './start-folder.js';
import { readStartWait } from './start-wait-registry.js';
import { shutdownDrainingRefusal } from '../shutdown/refusal.js'; import { startFailureMessage } from '../deploy/deployment-coherence.js';
import { closeConversationPane, conversationHarnessAlive, conversationSessionAlive, waitForConversationSession } from './conversation-liveness.js';
import { isSupersededConversation, resolveClearChainHead } from './conversation-clear-chain.js';
import {
  getAgentRuntimeBaseCommand,
  getProviderExportsForModel,
  getProviderAuthMode,
} from '../agents.js';
import { writeBridgeToken } from '../bridge-token.js';
import { isClaudeCodeChannelsEnabled, loadConfigSync } from '../config-yaml.js';
import { writePtyToken } from '../pty-token.js';
import { canUseHarness, googleHarnessRefusal } from '../harness-policy.js';
import { HarnessResolutionError, resolveHarness } from '../harness-resolve.js';
import { prepareHarnessLaunch } from '../harness-binary.js';
import { getProviderForModel, UnknownModelError } from '../providers.js';
import { isValidConversationEffort, resolveConversationEffort } from './conversation-effort.js';
import { getOhmypiCodexAuthStatus } from '../ohmypi-codex-auth.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { ConversationStartOrigin } from './conversation-started-by.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { piFifoPaths } from '../runtimes/pi-fifo.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { launchWorkspaceEnv } from '../fleet/owner-restrict.js';
import { waitForClaudeReady } from './claude-readiness.js';
import { piFamilyNotReadyMessage, waitForPiTuiReady } from './conversation-pi-readiness.js';
import { claudeSystemPromptFiles, getAcpLauncherFields, waitForCodexAppServerReady, waitForHostReady, waitForPromptReady } from '../agents/runtime-command.js';
import { reapPrimeAgentDaemon } from '../prime-agent/daemon.js';
import { getPrimeAgentLauncherFields } from '../prime-agent/launcher-fields.js';
import { requirePrimeAgentSessionFile } from '../runtimes/storage/prime-agent.js';
import { claudeGlobalContextFile, codexGlobalContextFile, workspaceContextFile, piGlobalContextFile } from '../context-layers/layers.js';
import { ensureSessionContextBriefingFile } from '../briefing-freshness.js';
import { getOverdeckHome } from '../paths.js';
import { getPiFamilyProfile, type PiFamilyHarness } from '../runtimes/pi-family.js';
import { sessionFilePath } from '../runtimes/storage/claude-code.js';
import { resolvePtySupervisorScriptPath } from '../channels/pty-supervisor-locate.js';
import { buildResumeContract, type ResumeCause } from '../resume-contract.js';
import { readLatestIndexedSessionId } from '../session-history.js';
import { deleteRewindSnapshots } from '../conversations/rewind-snapshots.js';
import { captureTurnSnapshot, deleteTurnSnapshots } from '../conversations/turn-snapshots.js';
import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { getEventStore } from '../../dashboard/server/event-store.js';
import { markRespawnPending } from '../../dashboard/server/services/pending-respawn.js';
import { cleanupConversationAttachments, cleanupUnreferencedConversationAttachments } from '../../dashboard/server/services/conversation-attachments.js';
import { prepareFirstMessage } from './conversation-first-message.js';
import { noteFirstMessageDelivery, type recordFirstMessageDelivery } from './conversation-first-message-delivery.js';
import { setupRefusal } from './conversation-resume-setup.js';
import { readLauncherPinnedSessionId, resolveCodexRolloutPath } from '../agents/transcript-resolver.js';
import { closeCompanionTerminalForOwner } from './companion-terminal/index.js';
import { sendConversationControlCommand, isPiControlChannelHarness, resolveConversationDeliveryMethod } from './conversation-delivery.js';
import { assertKimiResumeContractResult, deliverMandatoryKimiResumeContext } from './resume-contract-delivery.js';
import { deliverResumeNoticeOrKickoff, type KickoffDeliverer } from './conversation-undelivered-kickoff.js';
import { kimiHomeDefault, kimiSessionsRoot, kimiWirePath } from '../runtimes/storage/kimi-code.js';
import { codexSessionsRoot, extractThreadIdFromRollout } from '../runtimes/storage/codex.js';
import { piResumeSessionId, piSessionsRoot } from '../runtimes/storage/pi.js';
import { conversationContextEnvExports, conversationLaunchContext, type ConversationLaunchContext } from './conversation-launch-context.js';
import { managedBotJobOfTerminal } from './managed-bot-runner.js';
import { ConversationCreateInputError, parseConversationLaunchContext, resolveConversationCreateTarget } from './conversation-create-input.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../flywheel/constants.js';
import { clearConversationStop, recordConversationStop } from './conversation-stop-marks.js';
import { RALLY_ID } from '../issue-id-pattern.js';
const execAsync = promisify(exec);
const PROCESS_CLEANUP_GRACE_MS = 750;
const PTY_SUPERVISOR_SOCKET_WAIT_MS = 30_000;
export type ProcessTableRow = {
  pid: number;
  ppid: number;
  args: string;
};
function parseProcessTable(output: string): ProcessTableRow[] {
  return output
    .split('\n')
    .map((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (!match) return null;
      return {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        args: match[3] ?? '',
      };
    })
    .filter((row): row is ProcessTableRow => row !== null && Number.isFinite(row.pid) && Number.isFinite(row.ppid));
}
export async function readProcessTable(): Promise<ProcessTableRow[]> {
  const { stdout } = await execFileRead('ps', ['-eo', 'pid=,ppid=,args='], {
    encoding: 'utf-8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return parseProcessTable(stdout);
}
function collectProcessTree(rootPids: number[], rows: ProcessTableRow[]): number[] {
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    const children = childrenByParent.get(row.ppid) ?? [];
    children.push(row.pid);
    childrenByParent.set(row.ppid, children);
  }
  const seen = new Set<number>();
  const ordered: number[] = [];
  const visit = (pid: number) => {
    if (seen.has(pid) || pid === process.pid) return;
    seen.add(pid);
    for (const child of childrenByParent.get(pid) ?? []) visit(child);
    ordered.push(pid);
  };
  for (const pid of rootPids) visit(pid);
  return ordered;
}
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function terminatePids(pids: number[]): Promise<void> {
  if (pids.length === 0) return;
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
    }
  }
  await new Promise((resolve) => setTimeout(resolve, PROCESS_CLEANUP_GRACE_MS));
  for (const pid of pids) {
    if (!isProcessAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
    }
  }
}
export function conversationRuntimeRootPids(conv: Conversation, rows: ProcessTableRow[], extraSessionIds: readonly string[] = [], serverPid?: number): number[] {
  const launcherScript = join(getOverdeckHome(), 'conversations', conv.tmuxSession, 'launcher.sh');
  const sessionIds = new Set([conv.claudeSessionId, ...extraSessionIds].map((id) => id?.trim()).filter((id): id is string => !!id));
  const sessionNeedles = [...sessionIds].flatMap((id) => [`--resume ${id}`, `--session-id ${id}`]);
  return rows
    .filter((row) => {
      if (row.pid === process.pid) return false;
      if (serverPid !== undefined && row.pid === serverPid) return false;
      if (row.args.includes(launcherScript)) return true;
      return sessionNeedles.some((needle) => row.args.includes(needle));
    })
    .map((row) => row.pid);
}
async function killConversationRuntimeProcesses(conv: Conversation): Promise<void> {
  const rows = await readProcessTable();
  const [pinned, serverPid] = await Promise.all([readLauncherPinnedSessionId(conv.tmuxSession), findManagedServerPidAsync(rows)]); // PAN-2652: the cmdline keeps the launched id after fork adoption
  const pids = collectProcessTree(conversationRuntimeRootPids(conv, rows, pinned ? [pinned] : [], serverPid), rows);
  await terminatePids(pids);
}
export async function stopConversationRuntime(conv: Conversation, name: string): Promise<void> {
  if (hasOtherActiveConversationOnTmuxSession(conv.tmuxSession, name)) return;
  await closeCompanionTerminalForOwner(conv.tmuxSession); // PAN-3974: the companion goes with its runtime
  await closeConversationPane(conv.tmuxSession);
  // D3: a pane close can kill the Prime host before it reaps its private daemon.
  if (getHarnessBehavior(conv.harness).capabilities.reapsPrivateDaemonOnStop) {
    await reapPrimeAgentDaemon(conv.tmuxSession).catch((error: unknown) => {
      console.warn(`[conversations] failed to reap the Prime Agent daemon for ${name}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  try {
    await killConversationRuntimeProcesses(conv);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[conversations] failed to cleanup runtime processes for ${name}: ${msg}`);
  }
  await revokeAgentMcpTokens(name, { agentKind: 'conversation', dir: conversationStateDir(conv.tmuxSession) }); // PAN-4927; never throws
}
// Canonical model-id shape lives in model-validation.ts — it permits the
// square-bracket context suffix (e.g. `k3[1m]`) that a local copy of this
// pattern once rejected (PAN-2979). Shell safety comes from single-quote
// wrapping at the launcher, not from this character set.
const SAFE_MODEL_PATTERN = MODEL_ID_PATTERN;
export const SAFE_EFFORT_PATTERN = /^(low|medium|high)$/; // lane door only (PAN-4223 D20); conversations validate through conversation-effort.ts (PAN-4254)
const SAFE_ISSUE_ID_PATTERN = new RegExp(`^(?:${RALLY_ID}|[A-Z0-9]+-[0-9]+)$`);
const PI_CONVERSATION_SOURCE_CONTRACT = [
  'Pi conversation source contract:',
  "A message marked source:'extension' was injected by the Overdeck orchestrator or another agent, not typed by the human operator.",
  'Treat it as coordination guidance; do not attribute it to the human operator.',
].join(' ');
/** `deferReadiness`: see `ResolveHarnessInput`. */
export async function resolveAllowedHarness(requested: unknown, model?: string | null, options: { deferReadiness?: boolean } = {}): Promise<RuntimeName> {
  if (!model) return 'claude-code';
  const explicit: RuntimeName | undefined =
    requested === 'pi' || requested === 'ohmypi' || requested === 'claude-code' || requested === 'codex' || requested === 'acp' || requested === 'kimi-code' || requested === 'opencode' || requested === 'muse' || requested === 'prime-agent' || requested === 'grok' || requested === 'antigravity'
      ? requested
      : undefined;
  return resolveHarness({ model, explicit, ...options });
}
export async function isInsideGitWorkTree(dir: string): Promise<boolean> {
  try {
    const { stdout } = await execAsync('git rev-parse --is-inside-work-tree', { cwd: dir, encoding: 'utf-8' });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}
export { piFamilyNotReadyMessage, waitForPiTuiReady };
export function shouldReportUnresolvedLiveSession(
  conv: Pick<Conversation, 'status' | 'harness'> | null | undefined,
): boolean {
  if (!conv || conv.status !== 'active') return false;
  return getHarnessBehavior(conv.harness).sessionIdSource === 'launcher-session-id';
}
export function conversationSessionAliveFromState(
  conv: Pick<Conversation, 'status' | 'forkStatus'>,
  tmuxSessionAlive: boolean,
): boolean {
  return conv.status === 'active' && !conv.forkStatus && tmuxSessionAlive;
}

export function conversationNeedsRunningRepair(
  conv: Pick<Conversation, 'status' | 'forkStatus'> & { clearedToConvId?: number | null },
  tmuxSessionAlive: boolean,
  harnessProcessAlive: boolean,
): boolean {
  return conv.status === 'ended' && !conv.forkStatus && conv.clearedToConvId == null && tmuxSessionAlive && harnessProcessAlive;
}
/** Generate a default conversation name, e.g. 20260404-1234 */
export function generateConversationName(): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${date}-${Math.floor(Math.random() * 9000 + 1000)}`;
}
/** Sanitize a user-provided name to be safe for tmux session names */
function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64);
}
/** Is the conversation's pane alive on the host's backend (PAN-3921: the conversation liveness door)? */
export async function tmuxSessionExists(sessionName: string): Promise<boolean> {
  return conversationSessionAlive(sessionName);
}
export async function waitForTmuxSession(sessionName: string, timeoutMs = 30000): Promise<void> {
  return waitForConversationSession(sessionName, timeoutMs);
}
export function shouldUseSupervisorForConversation(
  harness: RuntimeName,
  options: { codexTransport?: 'app-server' | 'tui' } = {},
): boolean {
  if (options.codexTransport === 'app-server') return false;
  return getHarnessBehavior(harness).supportsPtySupervisor && process.env.OVERDECK_DOCKER_WORKSPACE !== '1' && process.env.PAN_DOCKER !== '1';
}
/**
 * PTY supervisor for a conversation (PAN-3921). On Herdr it is refused only
 * around a harness Herdr must detect (claude-code): node-pty would hide it
 * from the foreground-process detector (PAN-3917 W12). A pane-bound harness
 * (kimi-code, muse, codex TUI) has no Herdr agent record, so `agent.prompt`
 * cannot reach it and the supervisor socket stays its delivery path.
 */
export function conversationUsesSupervisor(
  harness: RuntimeName,
  backend: TerminalBackendName,
  options: { codexTransport?: 'app-server' | 'tui' } = {},
): boolean {
  if (!shouldUseSupervisorForConversation(harness, options)) return false;
  return backend === 'tmux' || detectionPolicyFor(harness) !== 'required';
}
export async function waitForConversationRuntimeReady(tmuxSession: string, harness: RuntimeName, mode: 'spawn' | 'respawn'): Promise<void> {
  const kind = getHarnessBehavior(harness).readinessKind;
  switch (kind) {
    case 'muse-tui-prompt':
      if (!await waitForPromptReady(tmuxSession, harness, 60)) throw new Error('Muse Code did not become interactive within 60 seconds');
      return;
    // Host-backed harnesses use the conversation liveness door, not the agent oracle.
    case 'acp-host-ready':
      await waitForHostReady(tmuxSession, 'acp', 30, { sessionExists: tmuxSessionExists });
      return;
    case 'prime-agent-host-ready':
      await waitForHostReady(tmuxSession, 'prime-agent', 60, { sessionExists: tmuxSessionExists });
      return;
    case 'ohmypi-ready-file':
      if (!await waitForPiTuiReady(tmuxSession, undefined, harness)) throw new Error(piFamilyNotReadyMessage(tmuxSession, harness));
      return;
    case 'kimi-session-signal':
      // PAN-1837: the native kimi binary never prints Claude Code's ready markers, so wait on its own prompt.
      if (!await waitForPromptReady(tmuxSession, harness, 30)) throw new Error(`Kimi Code did not become interactive in ${tmuxSession} within the startup window.`);
      return;
    case 'codex-tui-prompt':
    case 'codex-app-server-ready':
      // PAN-4903: an app-server conversation takes its first message only through
      // the host socket, so wait until the host answers `ready`. Without this the
      // first delivery raced the socket bind and fell through to a terminal paste
      // (on Herdr, a tmux "no current target"). A TUI conversation's supervisor
      // socket is already awaited inside the spawn.
      if ((loadConfigSync().config.codex?.transport ?? 'app-server') === 'app-server') {
        await waitForCodexAppServerReady(tmuxSession, 60, { sessionExists: tmuxSessionExists });
      }
      return;
    case 'claude-session-signal':
      if (mode === 'respawn') await waitForReadySignal(tmuxSession, 30);
      else {
        await waitForClaudeReady(tmuxSession);
        console.log(`[conversations] Claude ready in ${tmuxSession}`);
      }
      return;
    default: {
      const unreachable: never = kind;
      throw new Error(`unknown readiness kind ${String(unreachable)}`);
    }
  }
}
export async function handleConversationSwitchModel(
  name: string,
  body: Record<string, unknown>,
): Promise<ReturnType<typeof jsonResponse>> {
  const conv = getConversationByName(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  const refusal = conversationWriteRefusal(conv); if (refusal) return refusal;
  if (conv.awaitingStart) return jsonResponse({ error: 'This conversation has not started yet. Change the model after it starts.', code: 'awaiting-start' }, { status: 409 }); // PAN-8169
  const chosen = chosenModelId(typeof body['model'] === 'string' ? body['model'].trim() : undefined, conv.model);
  const model = chosen && launchModelId(chosen); // PAN-8044: what runs; `chosen` is what the row stores
  const currentHarness: RuntimeName = conv.harness ?? 'claude-code';
  const requestedHarness = body['harness'];
  let harness: RuntimeName = currentHarness;
  const requestedRuntime = normalizeHarnessName(requestedHarness);
  if (requestedRuntime) {
    if (requestedRuntime !== currentHarness) {
      const policyModel = model ?? conv.model ?? '';
      const decision = canUseHarness(
        requestedRuntime,
        policyModel,
        await getProviderAuthMode(policyModel),
      );
      if (!decision.allowed) {
        return jsonResponse(
          { error: decision.reason ?? 'Harness not allowed for this model' },
          { status: 400 },
        );
      }
    }
    harness = requestedRuntime;
  }
  const googleRefusal = model ? googleHarnessRefusal(harness, model) : null; // PAN-7431: also when the harness stays (a live pi can set_model)
  if (googleRefusal) return jsonResponse({ error: googleRefusal }, { status: 400 });
  const harnessChanged = harness !== currentHarness;
  const refusedCwd = await cwdRefusal(conv.cwd);
  if (refusedCwd) return jsonResponse({ error: refusedCwd }, { status: 400 });
  if (model && !SAFE_MODEL_PATTERN.test(model)) {
    return jsonResponse({ error: 'Invalid model' }, { status: 400 });
  }
  const livePiSwitch = isPiControlChannelHarness(currentHarness) && conv.status !== 'ended';
  if (conv.claudeSessionId && harnessChanged) {
    return jsonResponse(
      { error: 'Conversation harness is locked once a conversation has started' },
      { status: 409 },
    );
  }
  if (conv.claudeSessionId && !livePiSwitch && !adoptsSuccessor(conv.model, chosen)) { // PAN-8044: the session already runs the successor
    return jsonResponse(
      { error: 'Conversation model is locked once a conversation has started' },
      { status: 409 },
    );
  }
  if (model) {
    if (livePiSwitch && !adoptsSuccessor(conv.model, chosen)) {
      await sendConversationControlCommand(conv, { type: 'set_model', model });
    }
    setConversationModel(name, chosen!);
  }
  if (harnessChanged) setConversationHarness(name, harness);
  if (conv.effort) {
    const nextEffort = isValidConversationEffort(conv.effort, harness)
      ? resolveConversationEffort({ effort: conv.effort, model, harness, issueId: conv.issueId ?? undefined })
      : null;
    if (nextEffort !== conv.effort) setConversationEffort(name, nextEffort);
  }
  const updated = getConversationByName(name) ?? conv;
  return jsonResponse({
    ...updated,
    model: chosen ?? updated.model,
    harness,
    sessionAlive: false,
  });
}
function getPtySupervisorSocketPath(agentId: string): string {
  return join(getOverdeckHome(), 'sockets', `pty-${agentId}.sock`);
}
/**
 * Pull the supervisor's own failure out of the tmux pane it died in.
 *
 * A supervisor that cannot load its native node-pty exits instantly with an
 * ERR_MODULE_NOT_FOUND on stderr; all the spawn path sees is the socket that
 * never appeared. Reporting only the timeout hides the actual cause and sent
 * an operator hunting the memory governor instead (PAN-3172).
 */
export function extractSupervisorFailure(paneText: string): string | null {
  const lines = paneText.split('\n').map((line) => line.trim()).filter(Boolean);
  const errors = lines.filter((line) => /error|cannot find|ERR_[A-Z_]+|pty-supervisor:/i.test(line));
  const chosen = errors.slice(-3);
  if (chosen.length === 0) return null;
  return chosen.join(' | ').slice(0, 500);
}

export async function waitForPtySupervisorSocket(agentId: string, timeoutMs = PTY_SUPERVISOR_SOCKET_WAIT_MS): Promise<void> {
  const socketPath = getPtySupervisorSocketPath(agentId);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const info = await stat(socketPath);
      if ((info.mode & 0o777) === 0o600) return;
    } catch {
    }
    await new Promise(r => setTimeout(r, 250));
  }
  const failure = extractSupervisorFailure(await capturePane(agentId, 40));
  const detail = failure ? `supervisor output: ${failure}` : 'the supervisor pane shows no error output (a healthy harness statusline); the supervisor may have bound its socket under a different OVERDECK_HOME';
  throw new Error(`Timed out waiting for PTY supervisor socket ${socketPath} — ${detail}`);
}
export async function waitForPtySupervisorOrFallback(
  agentId: string,
  timeoutMs = PTY_SUPERVISOR_SOCKET_WAIT_MS,
  sessionAlive: (name: string) => Promise<boolean> = tmuxSessionExists,
): Promise<void> {
  try {
    await waitForPtySupervisorSocket(agentId, timeoutMs);
  } catch (error) {
    if (!await sessionAlive(agentId)) throw error;
    console.warn(
      `[conversations] PTY supervisor socket unavailable for ${agentId}; `
      + `continuing with fallback delivery: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
export async function extractModelFromSessionFile(sessionFile: string): Promise<string | null> {
  try {
    if (!existsSync(sessionFile)) return null;
    const stream = createReadStream(sessionFile, { encoding: 'utf-8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        if (entry.type === 'assistant' && entry.message?.model) {
          return entry.message.model as string;
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  } catch {
  }
  return null;
}
let backfillRunning = false;
export async function backfillConversationModels(resolveSessionFile: (conv: Conversation) => Promise<string | null>): Promise<void> {
  if (backfillRunning) return;
  backfillRunning = true;
  try {
    const convs = listConversations();
    const probe = await Promise.all(
      convs.map(async (conv) => (!conv.model ? await resolveSessionFile(conv) : null)),
    );
    const candidates = convs.filter((_, i) => probe[i] !== null);
    const BATCH_SIZE = 10;
    let backfilled = 0;
    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      const batch = candidates.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async (conv) => {
          const sessionFile = await resolveSessionFile(conv);
          if (!sessionFile) return false;
          const model = await extractModelFromSessionFile(sessionFile);
          if (model && SAFE_MODEL_PATTERN.test(model)) {
            backfillConversationModel(conv.name, model);
            return true;
          }
          return false;
        }),
      );
      backfilled += results.filter(Boolean).length;
    }
    if (backfilled > 0) {
      console.log(`[conversations] Backfilled model for ${backfilled} conversation(s)`);
    }
  } finally {
    backfillRunning = false;
  }
}
export function startConversationModelBackfill(resolveSessionFile: (conv: Conversation) => Promise<string | null>): void {
  void backfillConversationModels(resolveSessionFile).catch((err: unknown) => {
    console.error('[conversations] Model backfill failed:', err);
  });
}
async function claudeConversationSystemPromptFiles(cwd: string): Promise<string[]> {
  return claudeSystemPromptFiles(cwd, 'claude-code');
}
async function codexConversationSystemPromptFiles(cwd: string): Promise<string[]> {
  return claudeSystemPromptFiles(cwd, 'codex');
}
async function ensurePiConversationSourceContractFile(): Promise<string> {
  const contextDir = join(getOverdeckHome(), 'context');
  await mkdir(contextDir, { recursive: true });
  const path = join(contextDir, 'pi-conversation-source-contract.md');
  await writeFile(path, `${PI_CONVERSATION_SOURCE_CONTRACT}\n`, 'utf-8');
  return path;
}
export async function piConversationSystemPromptFiles(cwd: string, harness: RuntimeName = 'ohmypi'): Promise<string[]> {
  const files = await claudeSystemPromptFiles(cwd, harness);
  files.push(await ensurePiConversationSourceContractFile());
  return files;
}
function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
/** Runs the replacement of a conversation's pane, or refuses it: nothing is closed or launched outside `place` (PAN-8248). */
export type PlacePane = <T>(place: () => Promise<T>) => Promise<T>;
export async function spawnConversationSession(
  tmuxSession: string,
  cwd: string,
  claudeSessionId: string,
  model?: string,
  effort?: string,
  issueId?: string,
  resume = false,
  harness: RuntimeName = 'claude-code',
  plainFork = false,
  launch: { role?: AgentRole; backend?: TerminalBackend; placePane?: PlacePane } & ConversationLaunchContext = {},
): Promise<void> {
  model = model && launchModelId(model); // PAN-8044: every conversation launch
  const bareContext = launch.bareContext === true;
  const behavior = getHarnessBehavior(harness);
  const launchEffort = resolveConversationEffort({ effort, model, harness, issueId });
  const harnessLaunch = await prepareHarnessLaunch(harness, { model }); // PAN-8169: before the hook, so a missing agent is what the person reads about
  if (behavior.launchCommandKind === 'claude-code') await ensureAutoApproveHookReady(); // PAN-5151
  const stateDir = conversationStateDir(tmuxSession);
  await mkdir(stateDir, { recursive: true });
  if (launch.role) await writeConversationPaneRole(tmuxSession, launch.role);
  const role: AgentRole = launch.role ?? await readConversationPaneRole(tmuxSession);
  // PAN-4932: the overdeck MCP server, owned by the conversation row (D-4, D-6, D-7).
  // Resolved here (ahead of the Codex branch below) so both it and the later
  // Claude Code overdeckMcp spread share one row read.
  // A bot's session is bare too, but its token and its boundary are not optional (PAN-8189).
  const tokenRow = bareContext && managedBotJobOfTerminal(tmuxSession) === null ? null : getConversationByTmuxSession(tmuxSession);
  clearReadySignal(tmuxSession);
  const launcherScript = join(stateDir, 'launcher.sh');
  const permissionFlags = getClaudePermissionFlagsString();
  let runtimeCommand = `claude ${permissionFlags}`;
  let providerExportsStr = '';
  let piFields: {
    harness: PiFamilyHarness;
    piEffort?: string;
    piMode: 'tui';
    piExtensionPath: string;
    piSessionDir: string;
    resumeSessionId?: string;
  } | undefined;
  let codexFields: {
    harness: 'codex';
    codexMode: 'app-server' | 'tui';
    codexHome: string;
    codexSessionDir: string;
    codexEffort?: string;
    codexNativeEndpoint?: boolean;
    resumeSessionId?: string;
  } | undefined;
  let acpFields: (Awaited<ReturnType<typeof getAcpLauncherFields>> & { resumeSessionId?: string }) | undefined;
  let primeLaunch: Awaited<ReturnType<typeof getPrimeAgentLauncherFields>> | undefined;
  const museSavedSession = behavior.launchCommandKind === 'muse-tui' && resume ? await resolveMuseSessionPath(tmuxSession) : null;
  const museFields = behavior.launchCommandKind === 'muse-tui' ? {
    harness: 'muse' as const,
    museModel: model,
    museEffort: launchEffort,
    museContextFile: bareContext ? undefined : await materializeMuseContext(tmuxSession, cwd),
    museResumeSessionId: museSavedSession ? museSessionId(museSavedSession) : undefined,
  } : undefined;
  let kimiCodeFields: { harness: 'kimi-code'; kimiCodeModel: string; kimiCodeYolo: true; kimiContextDelivery: 'initial-message'; kimiCodeEffort?: string; resumeSessionId?: string } | undefined;
  let codexTransport: 'app-server' | 'tui' | undefined;
  if (behavior.launchCommandKind === 'acp-host') {
    if (!model) throw new Error('ACP conversation requires a model');
    if (!SAFE_MODEL_PATTERN.test(model)) throw new Error('Invalid model name');
    const sessionIdPath = join(getOverdeckHome(), 'agents', tmuxSession, 'acp-session-id');
    const resumeSessionId = resume
      ? await readFile(sessionIdPath, 'utf-8').then((value) => value.trim() || undefined).catch(() => undefined)
      : undefined;
    await rm(sessionIdPath, { force: true }); // PAN-3357: not a dir removal
    acpFields = {
      ...(await getAcpLauncherFields(tmuxSession, model, cwd, harnessLaunch.binaryPath, 'work', launchEffort, harness)),
      ...(bareContext ? { acpContextFile: undefined } : {}),
      resumeSessionId,
    };
    runtimeCommand = 'acp-host';
  } else if (behavior.launchCommandKind === 'prime-agent-host') {
    if (!model) throw new Error('Prime Agent conversation requires a model');
    if (!SAFE_MODEL_PATTERN.test(model)) throw new Error('Invalid model name');
    // Unlike acp-session-id, the pointer and the recorded id stay: the host
    // verifies the resumed session against both (D7).
    primeLaunch = await getPrimeAgentLauncherFields(tmuxSession, model, cwd, harnessLaunch.binaryPath, {
      authMode: await getProviderAuthMode(model), effort: launchEffort,
      resumeSessionFile: resume ? await requirePrimeAgentSessionFile(tmuxSession) : undefined,
      withContext: !bareContext,
    });
    runtimeCommand = 'prime-agent-host';
  } else if (model) {
    if (!SAFE_MODEL_PATTERN.test(model)) {
      throw new Error('Invalid model name');
    }
    runtimeCommand = await getAgentRuntimeBaseCommand(model, undefined, undefined, harness);
    // Map permissions through the canonical helper; Claude rejects the literal `auto` flag.
    runtimeCommand = ensureClaudePermissionFlag(runtimeCommand);
    providerExportsStr = (await getProviderExportsForModel(model, harness)).trim();
    if (behavior.launchCommandKind === 'ohmypi-rpc') {
      const piProfile = getPiFamilyProfile(harness);
      if (piProfile.checksOmpCodexAuth && getProviderForModel(model).name === 'openai') {
        const auth = await getOhmypiCodexAuthStatus({ refreshIfExpired: true });
        if (auth.status === 'missing' || auth.status === 'expired') {
          throw new Error(
            'ohmypi ChatGPT/Codex login (openai-codex) has expired and could not be refreshed. ' +
            'Re-authenticate with `pan pi-auth login`, then retry.',
          );
        }
      }
      const paths = piFifoPaths(tmuxSession);
      const piSessionDir = piSessionsRoot(paths.agentDir);
      await mkdir(paths.agentDir, { recursive: true, mode: 0o700 });
      await mkdir(piSessionDir, { recursive: true, mode: 0o700 });
      // PAN-5223: readiness waits on this launch's ready.json; a previous launch's file would pass it early.
      await rm(paths.readyPath, { force: true });
      // PAN-5852 P-1: resume a rewind's or fork's cut copy when the locator names it.
      const storedPiSessionId = resume
        ? await piResumeSessionId(paths.agentDir, claudeSessionId, readLatestIndexedSessionId(tmuxSession))
        : undefined;
      piFields = {
        harness: piProfile.harness,
        piEffort: launchEffort,
        piMode: 'tui',
        piExtensionPath: piProfile.resolveExtensionPath() ?? piProfile.extensionCandidates().at(-1)!,
        piSessionDir,
        resumeSessionId: storedPiSessionId || undefined,
      };
    } else if (behavior.usesCodexHome) {
      const codexHome = join(getOverdeckHome(), 'agents', tmuxSession, 'codex-home-v2');
      const codexConfig = loadConfigSync().config.codex;
      codexTransport = codexConfig?.transport ?? 'app-server';
      // PAN-5754 D-13: a lane conversation (token role worker) is isolated and never gets danger-full-access.
      const codexIsolated = !!tokenRow && isAgentIsolationActive(conversationTokenRole(tokenRow, role, tmuxSession));
      const { approvalPolicy: codexApprovalPolicy, sandboxMode: codexSandboxMode, approvalsReviewer: codexApprovalsReviewer } = codexLaunchPermissions(codexConfig?.permissionMode, codexIsolated);
      const { initCodexHome } = await import('../runtimes/codex.js');
      initCodexHome(codexHome, {
        trustedDir: cwd,
        model,
        effort: launchEffort,
        approvalPolicy: codexApprovalPolicy,
        sandboxMode: codexSandboxMode,
        approvalsReviewer: codexApprovalsReviewer,
        mcpServers: tokenRow ? await prepareCodexOverdeckMcp({ agentId: tokenRow.name, agentKind: 'conversation', role: conversationTokenRole(tokenRow, role, tmuxSession), harness, dir: stateDir, cwd, issueId, skillConversation: tmuxSession }) : undefined,
      });
      const resumeSessionId = resume
        ? await resolveCodexRolloutPath(tmuxSession, { agentsDirOverride: join(getOverdeckHome(), 'agents') })
          .then((rollout) => rollout ? extractThreadIdFromRollout(rollout) ?? undefined : undefined)
        : undefined;
      codexFields = {
        harness: 'codex',
        codexMode: codexTransport,
        codexEffort: launchEffort,
        codexHome,
        codexSessionDir: codexSessionsRoot(codexHome),
        ...(codexTransport === 'app-server' ? { codexNativeEndpoint: true } : {}),
        resumeSessionId,
      };
    } else if (behavior.launchCommandKind === 'kimi-code-tui') {
      // PAN-1837 review fix: read the persisted kimi-session-id when resuming
      // so a stopped Kimi conversation actually resumes its native session
      // (-S <id>) instead of always launching fresh and silently overwriting
      // the pinned transcript pointer with a brand-new session directory.
      // Resume only when Kimi's pinned transcript still exists.
      let kimiResumeSessionId: string | undefined;
      if (resume) {
        const kimiSessionIdPath = join(getOverdeckHome(), 'agents', tmuxSession, 'kimi-session-id');
        const pinnedId = await readFile(kimiSessionIdPath, 'utf-8').then((value) => value.trim() || undefined).catch(() => undefined);
        if (pinnedId) {
          const wireExists = await stat(kimiWirePath(kimiHomeDefault(), cwd, pinnedId)).then(() => true, () => false);
          if (wireExists) kimiResumeSessionId = pinnedId;
        }
      }
      kimiCodeFields = {
        harness: 'kimi-code',
        kimiCodeModel: model,
        kimiCodeYolo: true,
        kimiContextDelivery: 'initial-message',
        kimiCodeEffort: launchEffort,
        ...(kimiResumeSessionId ? { resumeSessionId: kimiResumeSessionId } : {}),
      };
    }
  }
  const backend = launch.backend ?? await resolveLaunchBackend();
  const useSupervisor = conversationUsesSupervisor(harness, backend.name, { codexTransport });
  let supervisorScriptPath: string | undefined;
  if (useSupervisor) {
    supervisorScriptPath = resolvePtySupervisorScriptPath();
    await writePtyToken(tmuxSession);
  }
  let channelsBridgeMcpConfig: string | undefined;
  if (
    !piFields &&
    !codexFields &&
    !acpFields &&
    !primeLaunch &&
    !kimiCodeFields &&
    !museFields &&
    !plainFork &&
    isClaudeCodeChannelsEnabled() &&
    (!model || getProviderForModel(model).name === 'anthropic') &&
    process.env.CLAUDE_CODE_USE_BEDROCK !== '1' &&
    process.env.CLAUDE_CODE_USE_VERTEX !== '1' &&
    process.env.CLAUDE_CODE_USE_FOUNDRY !== '1' &&
    process.env.OVERDECK_DOCKER_WORKSPACE !== '1' &&
    process.env.PAN_DOCKER !== '1'
  ) {
    channelsBridgeMcpConfig = join(stateDir, 'agent-mcp.json');
    writeBridgeToken(tmuxSession);
    await writeChannelsBridgeMcpConfig(channelsBridgeMcpConfig, tmuxSession);
  }
  // PAN-5754: a lane conversation (token role worker) also gets the isolation fields; a plain one does not.
  const overdeckMcp = tokenRow
    ? await prepareAgentLaunchAccess({ agentId: tokenRow.name, agentKind: 'conversation', role: conversationTokenRole(tokenRow, role, tmuxSession), harness, dir: stateDir, cwd, issueId, skillConversation: tmuxSession })
    : {};
  // PAN-1837 review fix: the tmux-create + session-capture sequence below is
  // wrapped per-bucket (withKimiSessionCaptureLock) for kimi-code conversations
  // and genuinely awaited — not fire-and-forget — so two conversations sharing
  // one cwd never snapshot the same "existing sessions" set and race for the
  // same newest directory. Non-kimi harnesses run this closure directly,
  // unaffected by the lock.
  let pane: AgentPaneRef | null = null;
  const launchTmuxAndCaptureSession = async (): Promise<void> => {
    // Conversations have no AgentState row, so the dashboard can't resolve
    // their wire.jsonl without a conversation-owned captured session id —
    // snapshot the bucket now (before the tmux session exists, and — for
    // kimi-code — inside the per-bucket lock) so the capture below can diff
    // against it instead of guessing from mtime. Skipped when kimiCodeFields
    // already carries a verified resumeSessionId (PAN-1837 review fix): a
    // true resume must not snapshot/capture a replacement id and overwrite
    // the pinned transcript pointer.
    let kimiExistingSessionsBefore: Set<string> | undefined;
    if (kimiCodeFields && !kimiCodeFields.resumeSessionId) {
      try {
        kimiExistingSessionsBefore = new Set(await readdir(kimiSessionsRoot(kimiHomeDefault(), cwd)));
      } catch {
        kimiExistingSessionsBefore = new Set();
      }
    }

    const launcherTmp = `${launcherScript}.${randomUUID()}.tmp`;
    await writeFile(
      launcherTmp,
      generateLauncherScript({
        role: 'work',
        spawnMode: 'conversation',
        workingDir: cwd, workspaceEnv: await launchWorkspaceEnv(cwd),
        setTerminalEnv: true,
        unsetProviderEnv: true,
        managedStateKey: tmuxSession,
        ghShim: { id: tmuxSession, denyGrantLabels: tmuxSession === FLYWHEEL_CONVERSATION_SESSION, ...(tokenRow ? { cacheOwner: tokenRow.name } : {}) },
        gitGuardMode: 'default',
        // Hooks attribute by OVERDECK_AGENT_ID when there is no $TMUX to read (Herdr).
        overdeckEnv: { ...(issueId ? { issueId } : {}), ...((piFields || codexFields || acpFields || primeLaunch || useSupervisor || backend.name !== 'tmux') ? { agentId: tmuxSession } : { noAgentShims: 'ghShim installs the conversation shims, and hooks read $TMUX' }) },
        extraEnvExports: [
          harnessLaunch.pathExport,
          `export OVERDECK_DASHBOARD_URL="http://127.0.0.1:${process.env['API_PORT'] ?? process.env['PORT'] ?? '3011'}"`,
          // PAN-3920: every harness knows its conversation, so `pan worker run` can name its parent.
          `export OVERDECK_CONVERSATION=${JSON.stringify(tmuxSession)}`,
          ...conversationContextEnvExports(launch, harness),
        ],
        providerExports: providerExportsStr || undefined,
        trapHup: true,
        baseCommand: runtimeCommand,
        // PAN-4185: bare = no launch bundle, so no compose or receipt step either.
        appendSystemPromptFiles: bareContext
          ? []
          : piFields
          ? await piConversationSystemPromptFiles(cwd, harness)
          : codexFields
            ? await codexConversationSystemPromptFiles(cwd)
            : acpFields || museFields || primeLaunch
              ? []
              : kimiCodeFields
                ? await claudeSystemPromptFiles(cwd, 'kimi-code')
              : await claudeConversationSystemPromptFiles(cwd),
        model,
        ...(piFields ?? codexFields ?? acpFields ?? primeLaunch?.fields ?? kimiCodeFields ?? museFields ?? {
          resumeSessionId: resume ? claudeSessionId : undefined,
          sessionId: resume ? undefined : claudeSessionId,
        }),
        extraArgs: !piFields && !acpFields && !primeLaunch && !kimiCodeFields && !museFields ? `--effort "${launchEffort}"` : undefined,
        keepAlive: backend.name === 'tmux', // a sleep loop in a Herdr pane reads as a live harness (#3992)
        execConversationHarness: backend.name !== 'tmux',
        fileMode: 0o700,
        channelsBridgeMcpConfig,
        ...overdeckMcp,
        useSupervisor,
        supervisorScriptPath,
      }),
      { mode: 0o700 },
    );
    // PAN-3921 FR-2: the pane goes through the launch door with the live agent
    // name `conv-<name>` and the conversation's tokens. On tmux this is the
    // same createSession call as before (same session name, cwd, env, launcher).
    try {
      pane = await (launch.placePane ?? ((place) => place()))(async () => {
        await rename(launcherTmp, launcherScript);
        await closeCompanionTerminalForOwner(tmuxSession); // PAN-3974: a respawned owner gets a new generation
        await closeConversationPane(tmuxSession);
        console.log(`[claude-invoke] purpose=conversation-session | model=${model || 'default'} | source=conversations.ts:spawnConversationSession | session=${tmuxSession} | resume=${resume} | bareContext=${bareContext} | command="${runtimeCommand}" | backend=${backend.name}`);
        return launchAgentPane({
          ...(issueId ? { issueId } : {}),
          cwd,
          agentId: tmuxSession,
          argv: ['bash', launcherScript],
          // PAN-4311: a lane row launches as `lane` (read from the row, so a resume keeps it).
          cpuClass: cpuClassForConversation(getConversationByTmuxSession(tmuxSession)?.laneRole, role),
          env: {
            ...BLANKED_PROVIDER_ENV,
            ...(primeLaunch?.paneEnv ?? {}),
            TERM: 'xterm-256color',
          },
          tokens: {
            ...(issueId ? { issue: issueId } : {}),
            role,
            harness,
            model: model ?? 'default',
          },
        }, backend);
      });
    } catch (err) {
      await rm(launcherTmp, { force: true }); // still there when placePane refused
      const code = (err as { code?: string })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;
      if (backend.name === 'tmux' && code === 'ENOENT') {
        throw new Error(
          'tmux is not installed yet. Overdeck gets it by itself. Start the conversation again when Home shows that setup is done.',
        );
      }
      throw err;
    }
    if (useSupervisor) {
      await waitForPtySupervisorOrFallback(tmuxSession);
    }
    if (behavior.usesCodexHome && codexFields?.codexHome && codexTransport === 'tui') {
      const codexHomeDir = codexFields.codexHome;
      void (async () => {
        try {
          const { waitForCodexRollout, recordCodexRolloutSession } = await import('../runtimes/codex.js');
          const rollout = await waitForCodexRollout(codexHomeDir, 120_000);
          if (rollout) {
            const threadId = extractThreadIdFromRollout(rollout);
            if (threadId) recordCodexRolloutSession(tmuxSession, threadId, rollout);
          }
        } catch {
        }
      })();
    }
    if (kimiCodeFields && kimiExistingSessionsBefore) {
      // Genuinely awaited (not fire-and-forget) so the per-bucket lock below
      // stays held until this conversation's session directory is captured —
      // that's what makes the next queued launch's snapshot see it as
      // "existing" rather than racing to claim it too.
      //
      // PAN-1837 review fix (cycle 8): a null capture or a thrown error here
      // used to be silently absorbed, so the conversation was still reported
      // healthy with no kimi-session-id pointer — transcript/cost resolution
      // then falls back to the newest session in the shared cwd bucket, which
      // can render a DIFFERENT conversation's or agent's prompts/transcript
      // under this identity. Require a real captured id or fail the launch,
      // same fail-closed contract as spawnAgent/restartAgent/recoverAgent.
      const { waitForNewKimiSessionAsync, recordKimiSessionCapture } = await import('../runtimes/kimi-code.js');
      const sessionId = await waitForNewKimiSessionAsync(kimiHomeDefault(), cwd, kimiExistingSessionsBefore);
      if (!sessionId) {
        throw new Error(
          `kimi-code session capture timed out for ${tmuxSession} — no new session directory appeared under the workspace bucket`,
        );
      }
      recordKimiSessionCapture(tmuxSession, sessionId, cwd);
    }
  };

  if (kimiCodeFields) {
    const { withKimiSessionCaptureLock } = await import('../runtimes/kimi-code.js');
    await withKimiSessionCaptureLock(kimiHomeDefault(), cwd, launchTmuxAndCaptureSession);
  } else {
    await launchTmuxAndCaptureSession();
  }
  if (channelsBridgeMcpConfig) {
    void dismissDevChannelsDialog(tmuxSession).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[conversations] dismissDevChannelsDialog failed for ${tmuxSession}: ${msg}`);
    });
  }
  await keepTmuxSessionOpen(pane);
}
export { resolveRegisteredProject, resolveProjectCwd, type ResolvedRegisteredProject } from './conversation-create-input.js';
export interface ConversationCreateRequestBody { [key: string]: unknown }
export interface StartConversationRuntimeInput {
  conv: Conversation;
  tmuxSession: string;
  cwd: string;
  claudeSessionId: string;
  model?: string;
  effort?: string;
  issueId?: string;
  harness: RuntimeName;
  launchContext: ConversationLaunchContext;
  /** Initial prompt; empty sends nothing (kimi-code context rule unchanged). */
  message: string;
}
/** Test seam only: production callers use the module defaults (PAN-4223 WI-2). */
export interface StartConversationRuntimeDeps {
  spawn?: typeof spawnConversationSession;
  waitReady?: typeof waitForConversationRuntimeReady;
  deliver?: typeof deliverAgentMessage;
  stop?: typeof stopConversationRuntime;
  captureTurnBegin?: (conv: { tmuxSession: string; cwd: string }) => Promise<unknown>;
  recordFirstMessage?: typeof recordFirstMessageDelivery;
  /** Goes to the spawn as it is; the start driver checks under its lock that the start is still its own. */
  placePane?: PlacePane;
  /** PAN-8169: what a failed start leaves behind; default is `spawn_error` and an event for open pages. */
  recordFailure?: (name: string, reason: string) => void;
}
function recordStartFailure(name: string, reason: string): void {
  updateSpawnError(name, reason);
  getEventStore().emitOnly({ type: 'conversation.created', timestamp: new Date().toISOString(), payload: { conversationName: name } });
}
/** Who wrote a conversation's first message, by who started the conversation. */
const FIRST_MESSAGE_ORIGIN = { operator: 'typed', agent: 'agent', pipeline: 'system', unknown: 'system' } as const;
/**
 * PAN-4223 D16: the one launch path shared by `POST /api/conversations` and the
 * lane door. Spawn, wait for readiness, deliver the first message; on failure
 * tear down (harnesses that own a native identity) and record spawn_error.
 * Never throws.
 */
export async function startConversationRuntime(
  input: StartConversationRuntimeInput,
  deps: StartConversationRuntimeDeps = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { conv, tmuxSession, cwd, claudeSessionId, model, effort, issueId, harness, launchContext, message } = input;
  const name = conv.name;
  const spawn = deps.spawn ?? spawnConversationSession;
  const waitReady = deps.waitReady ?? waitForConversationRuntimeReady;
  const deliver = deps.deliver ?? deliverAgentMessage;
  const stop = deps.stop ?? stopConversationRuntime;
  const captureTurnBegin = deps.captureTurnBegin ?? ((c: { tmuxSession: string; cwd: string }) => captureTurnSnapshot(c, 'begin'));
  const caps = getHarnessBehavior(harness).capabilities;
  const contextInFirstMessage = caps.contextChannel === 'initial-message-envelope' && !launchContext.bareContext;
  // PAN-6891: a launch can wait minutes for a CLI update; the lifecycle poller must not end the row meanwhile.
  const respawn = markRespawnPending(tmuxSession);
  try {
    await spawn(tmuxSession, cwd, claudeSessionId, model, effort, issueId, false, harness, false, deps.placePane ? { ...launchContext, placePane: deps.placePane } : launchContext);
    console.log(`[conversations] tmux session ${tmuxSession} spawned, sessionId: ${claudeSessionId}`);
    await waitReady(tmuxSession, harness, 'spawn');
    if (message || contextInFirstMessage) {
      await captureTurnBegin({ tmuxSession, cwd }).catch(() => undefined); // PAN-6022: turn 1's begin snapshot; dashboard sends take theirs in conversation-message.ts.
      const method = resolveConversationDeliveryMethod(conv);
      const origin = FIRST_MESSAGE_ORIGIN[conv.startedBy]; // PAN-7204
      const delivery = contextInFirstMessage
        ? await deliver(
            tmuxSession,
            message,
            'conversation-message',
            method,
            { kimiContext: { workspace: cwd }, origin },
          )
        : await deliver(tmuxSession, message, 'conversation-message', method, { origin });
      await noteFirstMessageDelivery(tmuxSession, claudeSessionId, delivery, deps.recordFirstMessage); // PAN-7006: never thrown
      if (caps.initialPromptMustLand && !delivery.ok) {
        throw new Error(`${getHarnessBehavior(harness).displayName} initial prompt did not land: ${delivery.failure ?? 'unknown failure'}`);
      }
    }
    return { ok: true };
  } catch (spawnErr: unknown) {
    const msg = startFailureMessage(spawnErr); // PAN-7119 FR-8: a missing own chunk stores the cause and the fix.
    console.error(`[conversations] background spawn failed for ${tmuxSession}: ${msg}`);
    // PAN-1837: a failed capture must not leave a running session with no owned native identity.
    if (caps.stopRuntimeOnStartFailure) await stop(conv, name);
    (deps.recordFailure ?? recordStartFailure)(name, msg);
    return { ok: false, error: msg };
  } finally {
    respawn.done();
  }
}
export async function handleConversationCreate(
  body: ConversationCreateRequestBody,
  deps: { generateAiTitle: (name: string, message: string) => Promise<void>; startOrigin?: ConversationStartOrigin; /** Test seam: launches in place of the start driver (PAN-8169). */ startRuntime?: typeof startConversationRuntime },
): Promise<ReturnType<typeof jsonResponse>> {
  try {
    const draining = shutdownDrainingRefusal(); if (draining) return draining; // PAN-5342
    const message = typeof body['message'] === 'string' ? body['message'].trim() : '';
    const model = typeof body['model'] === 'string' ? launchModelId(body['model'].trim()) || undefined : undefined; // PAN-8044
    const effort = typeof body['effort'] === 'string' ? body['effort'].trim() || undefined : undefined;
    const harness = await resolveAllowedHarness(body['harness'], model, { deferReadiness: true }); // PAN-8169: a missing agent does not refuse the message
    const issueId = typeof body['issueId'] === 'string' ? body['issueId'] : undefined;
    const projectKey = typeof body['projectKey'] === 'string' ? body['projectKey'].trim() : undefined;
    const launchContext = parseConversationLaunchContext(body);
    if (issueId && !SAFE_ISSUE_ID_PATTERN.test(issueId)) return jsonResponse({ error: 'Invalid issueId' }, { status: 400 });
    if (model && !SAFE_MODEL_PATTERN.test(model)) return jsonResponse({ error: 'Invalid model' }, { status: 400 });
    if (effort && !isValidConversationEffort(effort, harness)) return jsonResponse({ error: 'Invalid effort' }, { status: 400 });
    const launchEffort = effort ? resolveConversationEffort({ effort, model, harness, issueId }) : undefined;
    const target = await resolveConversationCreateTarget({ projectKey, cwd: body['cwd'] }, getDefaultCwd()), canonicalProjectKey = target.projectKey;
    if (message && message.length > 50_000) {
      return jsonResponse({ error: 'message exceeds maximum length of 50000 characters' }, { status: 400 });
    }
    let name = generateConversationName();
    for (let i = 0; i < 5 && getConversationByName(name); i++) name = generateConversationName();
    const first = await prepareFirstMessage({ body, conversationName: name, harness, model, skillScope: { cwd: target.cwd, issueId, skillOverrides: launchContext.skillOverrides } }); if (!first.ok) return first.response; // PAN-6034
    const beganInSimpleView = body['homeView'] === 'simple' && (await readHomeViewState()).view === 'simple'; // PAN-8315: the caller claims it, the server checks it
    // PAN-8318: made after every check that can refuse, and taken away again when no row comes of it.
    const folder = canonicalProjectKey ? { cwd: target.cwd, made: false } : await startFolder({ simple: beganInSimpleView, text: first.titleText }), { cwd } = folder;
    const leave = async (error: unknown): Promise<never> => { await leaveStartFolder(folder); throw error; };
    const moved = await first.moveDraft?.().catch(leave); // before the row: a failed move leaves no row and the draft intact
    const tmuxSession = `conv-${name}`;
    const claudeSessionId = randomUUID();
    console.log(`[conversations] Creating conversation "${name}" with model=${model ?? 'default'} effort=${effort ?? 'default'} cwd=${cwd}`);
    const MAX_TITLE_LEN = 60;
    const { titleText } = first;
    const title = titleText ? titleText.slice(0, MAX_TITLE_LEN) + (titleText.length > MAX_TITLE_LEN ? '…' : '') : 'New conversation';
    let conv: ReturnType<typeof createKeptConversation>;
    try { conv = createKeptConversation({ name, tmuxSession, cwd, issueId, claudeSessionId, title, titleSource: titleText ? 'auto' : 'default', titleSeed: title, model, effort: launchEffort, harness, projectKey: canonicalProjectKey, ...launchContext, ...(deps.startOrigin ? { startOrigin: deps.startOrigin } : {}) }, first.message, beganInSimpleView); } catch (error) { return await leave(error); } // PAN-8169: stored first, launched second
    if (folder.made && moved) await copyFirstFiles(cwd, moved);
    getEventStore().emitOnly({ type: 'conversation.created', timestamp: new Date().toISOString(), payload: { conversationName: name } });
    if (deps.startRuntime) void deps.startRuntime({ conv, tmuxSession, cwd, claudeSessionId, model, effort: launchEffort, issueId, harness, launchContext, message: first.message });
    else wakeKeptStart(name);
    if (titleText) {
      void deps.generateAiTitle(name, titleText).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[TITLE-GEN-FAILED] AI title generation FAILED for "${name}" — NO RETRY, NO FALLBACK:`, msg);
      });
    }
    return jsonResponse({ ...conv, sessionAlive: false, startWait: readStartWait(getConversationByName(name) ?? conv), ...(moved ? { attachments: moved } : {}), ...(first.imagesDropped ? { imagesDropped: first.imagesDropped } : {}) }, { status: 201 });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] create conversation failed:', msg);
    return jsonResponse({ error: msg || 'Internal server error' }, { status: error instanceof UnknownModelError || error instanceof ConversationCreateInputError || error instanceof HarnessResolutionError ? 400 : 500 });
  }
}
export async function handleConversationStop(name: string, deps: { resolveSessionFileForCleanup?: (conv: Conversation) => string | null }): Promise<ReturnType<typeof jsonResponse>> {
  try {
    const requested = getConversationByName(name);
    if (!requested) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    // PAN-4485: a superseded /clear row owns no runtime; its chain head does.
    const conv = isSupersededConversation(requested) ? resolveClearChainHead(requested) : requested;
    if (conv !== requested && requested.status !== 'ended') markConversationEnded(requested.name);
    if (!conv) return jsonResponse({ success: true });
    recordConversationStop(conv.name); // PAN-5091: a deliberate stop, never offered for restart recovery
    await stopConversationRuntime(conv, conv.name);
    markConversationEnded(conv.name);
    void (async () => {
      await new Promise((r) => setTimeout(r, 500));
      if (getConversationByName(conv.name)?.awaitingStart) return; // PAN-8169: its kept messages still name these files
      await cleanupUnreferencedConversationAttachments({ name: conv.name, sessionFile: deps.resolveSessionFileForCleanup?.(conv) ?? null });
    })();
    return jsonResponse({ success: true, ...(conv !== requested ? { stoppedConversation: conv.name } : {}) });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] stop conversation failed:', msg);
    return jsonResponse({ error: 'Internal server error' }, { status: 500 });
  }
}
export async function handleConversationClearForkState(
  name: string,
  deps: {
    sessionExists?: (session: string) => Promise<boolean>;
    clearFailureState?: (conversation: string) => void;
  } = {},
): Promise<ReturnType<typeof jsonResponse>> {
  const conv = getConversationByName(name);
  if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
  if (!await (deps.sessionExists ?? tmuxSessionExists)(conv.tmuxSession)) {
    return jsonResponse({ error: 'Cannot clear failure state while the tmux session is not alive' }, { status: 409 });
  }
  (deps.clearFailureState ?? clearConversationFailureState)(name);
  return jsonResponse({ ...(getConversationByName(name) ?? conv), sessionAlive: true });
}
export async function handleConversationResume(
  name: string,
  body: Record<string, unknown>,
  // PAN-4242: deliverKickoff (deliverForkSeed) sends a held, never-delivered kickoff in place of the resume notice.
  deps: { resolveSessionFile: (conv: Conversation) => Promise<string | null>; resumeCause?: ResumeCause; deliverKickoff?: KickoffDeliverer },
): Promise<ReturnType<typeof jsonResponse>> {
  // PAN-8376: the harness runs seconds after a resume starts it, so a second resume waits and then finds it alive.
  // A cleared row shares its successor's terminal session, and so its turn.
  return conversationStarts.run(getConversationByName(name)?.tmuxSession ?? name, () => resumeConversation(name, body, deps));
}
async function resumeConversation(
  name: string,
  body: Record<string, unknown>,
  deps: Parameters<typeof handleConversationResume>[2],
): Promise<ReturnType<typeof jsonResponse>> {
  try {
    let conv = getConversationByName(name);
    if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    const refusal = conversationWriteRefusal(conv); if (refusal) return refusal;
    const draining = shutdownDrainingRefusal(); if (draining) return draining; // PAN-5342
    // PAN-4485: never respawn a superseded /clear row into the shared session — resume its chain head.
    const requestedName = name;
    if (isSupersededConversation(conv)) {
      const head = resolveClearChainHead(conv);
      if (!head) return jsonResponse({ error: 'Conversation was cleared and its continuation is unavailable', code: 'conversation-cleared' }, { status: 409 });
      conv = head; name = head.name;
    }
    if (conv.awaitingStart) { // PAN-8169 D-8: its driver launches it, so no second session starts beside the attempt
      const byPerson = deps.resumeCause !== 'system';
      if (byPerson) retryStart(name); // after a final failure only a person starts a new try
      wakeKeptStart(name, { retry: byPerson });
      return jsonResponse({ ...(getConversationByName(name) ?? conv), reattached: false, sessionAlive: false });
    }
    const chosen = chosenModelId(typeof body['model'] === 'string' ? body['model'].trim() : undefined, conv.model);
    const model = chosen && launchModelId(chosen); // PAN-8044: what runs, before the Gemini rule; `chosen` stays stored
    const claudeAlive = await conversationHarnessAlive(conv.tmuxSession);
    if (claudeAlive) {
      if (body['afterSignIn'] === true) return await (await import('./conversation-sign-in-resume.js')).resumeAfterSignIn(conv, { confirmed: true }); // PAN-7429
      updateLastAttached(name);
      markConversationActive(name);
      clearConversationStop(name); // PAN-5673: resumed, so no longer stopped on purpose
      return jsonResponse({ ...conv, status: 'active', reattached: true, ...(requestedName !== name ? { redirectedFrom: requestedName } : {}) });
    }
    const oldSessionId = conv.claudeSessionId, resumeCause = deps.resumeCause ?? (conv.status === 'ended' ? 'operator' : 'system'), sendResumeContract = body['sendResumeContract'] !== false && !conv.bareContext;
    const harness: RuntimeName = conv.harness ?? 'claude-code';
    const googleRefusal = model ? googleHarnessRefusal(harness, model) : null; // PAN-7431
    if (googleRefusal) return jsonResponse({ error: `${googleRefusal} This conversation ran on ${getHarnessBehavior(harness).displayName}. Hand it off to a new conversation on Antigravity to go on.` }, { status: 409 });
    const modelChanged = !!chosen && chosen !== conv.model;
    const refusedCwd = await cwdRefusal(conv.cwd);
    if (refusedCwd) return jsonResponse({ error: refusedCwd }, { status: 400 });
    if (model && modelChanged && !SAFE_MODEL_PATTERN.test(model)) return jsonResponse({ error: 'Invalid model' }, { status: 400 });
    const setup = await setupRefusal(harness); if (setup) return setup; // PAN-8132: after every refusal that no setup removes
    if (chosen && modelChanged) setConversationModel(name, chosen);
    const bodyEffort = typeof body['effort'] === 'string' && body['effort'].trim() ? body['effort'].trim() : undefined;
    if (bodyEffort && !isValidConversationEffort(bodyEffort, harness)) return jsonResponse({ error: 'Invalid effort' }, { status: 400 });
    if (bodyEffort) setConversationEffort(name, resolveConversationEffort({ effort: bodyEffort, model, harness, issueId: conv.issueId ?? undefined }));
    const effort = bodyEffort ?? conv.effort ?? undefined;
    let canResume = !!oldSessionId;
    if (oldSessionId) {
      const resumeFile = await deps.resolveSessionFile(conv);
      if (!resumeFile || !existsSync(resumeFile)) {
        canResume = false;
        console.error(`[conversations] SESSION-LOST ${name} harness=${harness} claudeSessionId=${oldSessionId} resolved=${resumeFile ?? 'null'} — resuming with a fresh session`);
      }
    }
    const respawn = markRespawnPending(conv.tmuxSession);
    const caps = getHarnessBehavior(harness).capabilities;
    try {
      await spawnConversationSession(conv.tmuxSession, conv.cwd, oldSessionId ?? randomUUID(), model, effort, conv.issueId ?? undefined, canResume, harness, false, conversationLaunchContext(conv));
      await waitForTmuxSession(conv.tmuxSession);
      await waitForConversationRuntimeReady(conv.tmuxSession, harness, 'respawn');
      const method = resolveConversationDeliveryMethod(conv);
      if (caps.contextChannel === 'initial-message-envelope' && !conv.bareContext) {
        await deliverMandatoryKimiResumeContext(conv.tmuxSession, conv.cwd, method);
      }
      // PAN-6224: delivery waits for the composer or a known dialog and never types into a dialog.
      const resumeContractResult = await deliverResumeNoticeOrKickoff(conv, {
        text: `CONVERSATION RESUME: ${buildResumeContract(resumeCause)}`, caller: 'conversation-resume', method, send: sendResumeContract,
      }, deps.deliverKickoff);
      if (caps.resumeContractMustLand) assertKimiResumeContractResult(resumeContractResult);
      markConversationActive(name);
      clearConversationStop(name); // PAN-5673
      return jsonResponse({ ...conv, status: 'active', model: chosen ?? conv.model, effort: getConversationByName(name)?.effort ?? conv.effort, harness, reattached: false, sessionAlive: true, resumeNotice: resumeContractResult, ...(requestedName !== name ? { redirectedFrom: requestedName } : {}) });
    } catch (error) {
      // PAN-1837: a failed capture must not leave a running session with no owned native identity.
      if (caps.stopRuntimeOnStartFailure) await stopConversationRuntime(conv, name);
      throw error;
    } finally {
      respawn.done();
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] resume conversation failed:', msg);
    return jsonResponse({ error: msg || 'Internal server error' }, { status: 500 });
  }
}
export async function handleConversationDelete(
  name: string,
  deps: { invalidateFavoritesCache: () => void },
): Promise<ReturnType<typeof jsonResponse>> {
  try {
    const conv = getConversationByName(name);
    if (!conv) return jsonResponse({ error: 'Conversation not found' }, { status: 404 });
    // PAN-4485: a superseded /clear row owns no runtime; deleting it must not
    // stop the chain head's shared session.
    if (!isSupersededConversation(conv)) await stopConversationRuntime(conv, name);
    if (conv.status !== 'ended') markConversationEnded(name);
    archiveConversation(name);
    removeFavorite('conversation', name);
    deps.invalidateFavoritesCache();
    await cleanupConversationAttachments(name);
    // PAN-5852 FR-9: a superseded /clear row shares the chain head's session, so its refs are the head's.
    if (!isSupersededConversation(conv)) {
      await deleteRewindSnapshots(conv.cwd, conv.tmuxSession).catch((error: unknown) => console.warn(`[conversations] rewind snapshot cleanup failed for ${name}:`, error));
      await deleteTurnSnapshots(conv.cwd, conv.tmuxSession).catch((error: unknown) => console.warn(`[conversations] turn snapshot cleanup failed for ${name}:`, error));
    }
    return jsonResponse({ success: true });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[conversations] delete conversation failed:', msg);
    return jsonResponse({ error: 'Internal server error' }, { status: 500 });
  }
}
