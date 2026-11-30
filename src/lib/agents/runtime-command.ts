import { existsSync, mkdirSync, readFileSync, statfsSync, statSync, writeFileSync } from 'fs';
import { mkdir, rename as renameAsync, rm, stat as statAsync, writeFile } from 'fs/promises';
import { exec } from 'child_process';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'crypto';
import { homedir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { promisify } from 'util';
import { parse as parseYaml } from 'yaml';
import { Effect } from 'effect';
import type { MemoryIdentity } from '@overdeck/contracts';
import { isEffortLevel } from '@overdeck/contracts';
import { getClaudePermissionFlagsString } from '../claude-permissions.js';
import { loadConfigSync as loadYamlConfig, type RoleEffort } from '../config-yaml.js';
import { ensureAutoApproveHookReady } from './hook-readiness.js';
import { resolveEffort } from './resolve-effort.js';
import { getClaudeAuthStatus } from '../claude-auth.js';
import { materializeAcpContextFile } from '../acp/context.js';
import { overdeckMcpEnabledFor } from '../mcp/overdeck-mcp-gate.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { hostLabel, hostLaunchErrorFile, hostSessionIdFile, hostSocketPath, hostTokenFile, type HostTransport } from '../runtimes/host-transport.js';
import { initCodexHome, type CodexMcpServerDef } from '../runtimes/codex.js';
import { createOhmypiFifo, ohmypiFifoPaths, OhmypiNotReady, writeOhmypiCommandSync } from '../runtimes/ohmypi-fifo.js';
import { piFifoPaths, PiNotReady, writePiCommand } from '../runtimes/pi-fifo.js';
import type { RuntimeName } from '../runtimes/types.js';
import { requireModelOverride, shellQuoteModelId } from '../model-validation.js';
import { getOpenAIAuthStatus } from '../openai-auth.js';
import { getOverdeckHome, packageRoot } from '../paths.js';
import { getPiFamilyProfile, type PiFamilyHarness } from '../runtimes/pi-family.js';
import { getProviderForModel, resolveKimiCodeModelAlias } from '../providers.js';
import type { AuthMode } from '../subscription-types.js';
import { capturePane, sessionExists } from '../tmux.js';
import { getAgentDir, getAgentState, type Role } from './agent-state.js';
import { waitForReadySignal } from './identity.js';
import { CLI_PROXY_MODEL_ALIASES } from './provider-env.js';
import { getClaudeCodeLaunchModel } from '../kimi-claude-routing.js';
import { codexSessionsRoot } from '../runtimes/storage/codex.js';
import { OVERDECK_MCP_SERVER_NAME } from '../mcp/overdeck-mcp-args.js';

const execAsync = promisify(exec);
const missingRoleDefinitionWarnings = new Set<string>();

export interface RoleMcpServerDef {
  type?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

/** Parse and flatten a role definition's mcpServers frontmatter. */
export function parseRoleMcpServers(definitionPath: string): Record<string, RoleMcpServerDef> {
  const abs = resolve(definitionPath);
  if (!existsSync(abs)) return {};

  const raw = readFileSync(abs, 'utf8');
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!fm) return {};

  try {
    const frontmatter = parseYaml(fm[1]);
    if (!frontmatter || typeof frontmatter !== 'object') return {};
    const entries = (frontmatter as Record<string, unknown>).mcpServers;
    if (!Array.isArray(entries)) return {};

    const servers: Record<string, RoleMcpServerDef> = {};
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      for (const [name, definition] of Object.entries(entry as Record<string, unknown>)) {
        if (definition && typeof definition === 'object') {
          servers[name] = definition as RoleMcpServerDef;
        }
      }
    }
    return servers;
  } catch {
    return {};
  }
}

/**
 * Write an agent launcher script atomically. Every agent shares a fixed
 * `launcher.sh` path inside its agent dir, and spawn/resume/restart paths can
 * overlap (e.g. a Deacon recovery racing a manual restart). Writing in place
 * lets one path read a half-written script; write to a unique temp file then
 * rename (atomic on the same filesystem).
 */
export async function writeLauncherScriptAtomic(launcherScript: string, content: string): Promise<void> {
  const tmp = `${launcherScript}.${randomUUID()}.tmp`;
  await writeFile(tmp, content, { mode: 0o700 }); // PAN-5720: launchers can hold provider keys; owner only
  await renameAsync(tmp, launcherScript);
}

export { claudeSystemPromptFiles } from '../context-layers/launch-sources.js';

function isNodeNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/**
 * Launcher fields for a pi-family work agent: pi (PAN-5212) or oh-my-pi.
 * Both use the same FIFO and agent dir; the extension bundle comes from the
 * harness's pi-family profile. `harness` is required: the returned `harness`
 * field overrides the launcher config, so a missing one would launch omp.
 */
export async function getOhmypiLauncherFields(agentId: string, model: string, effort: string | undefined, harness: string): Promise<{
  harness: PiFamilyHarness;
  piEffort: string;
  piExtensionPath: string;
  piFifoPath: string;
  piSessionDir: string;
  model: string;
}> {
  const profile = getPiFamilyProfile(harness);
  const paths = ohmypiFifoPaths(agentId);
  await mkdir(paths.agentDir, { recursive: true, mode: 0o700 });
  const extensionPath = profile.resolveExtensionPath();
  if (!extensionPath) {
    throw new Error(
      `${profile.harness} extension not built. Run: npm run build\n(looked for ${profile.extensionCandidates().join(', ')})`
    );
  }
  return {
    harness: profile.harness,
    piEffort: resolveEffort({ explicit: effort, model, harness: profile.harness }).effort,
    piExtensionPath: extensionPath,
    piFifoPath: await Effect.runPromise(createOhmypiFifo(agentId)),
    piSessionDir: paths.agentDir,
    model,
  };
}

export async function getAcpLauncherFields(
  agentId: string,
  model: string,
  workspace: string,
  binaryPath: string,
  role?: Role,
  effort?: string,
  requestedHarness?: RuntimeName,
): Promise<{
  harness: 'acp' | 'opencode' | 'grok' | 'antigravity';
  acpAgentId: string;
  acpProvider: string;
  acpWorkspace: string;
  acpBinaryPath: string;
  acpContextFile: string;
  acpEffort: string;
  model: string;
  unsetProviderEnv: true;
}> {
  // Antigravity runs bare Google ids, so its harness comes from the caller (PAN-5587 D2).
  // A previous launch's error (e.g. a missing Antigravity credential) must not fail this launch's readiness poll.
  await rm(join(getAgentDir(agentId), hostLaunchErrorFile('acp')), { force: true }); // PAN-3357: not a dir removal
  const harness = requestedHarness === 'antigravity' ? 'antigravity' : model.startsWith('grok/') ? 'grok' : model.startsWith('opencode/') || model.startsWith('opencode-go/') ? 'opencode' : 'acp';
  return {
    harness,
    acpAgentId: agentId,
    acpProvider: harness === 'antigravity' ? 'antigravity' : getProviderForModel(model).name,
    acpWorkspace: workspace,
    acpBinaryPath: binaryPath,
    acpContextFile: materializeAcpContextFile(getAgentDir(agentId), workspace, harness, { overdeckMcp: await overdeckMcpEnabledFor(harness).catch(() => false) }),
    acpEffort: harness === 'opencode' && effort && !isEffortLevel(effort) ? effort : resolveEffort({ explicit: effort, role, model, harness }).effort,
    model,
    unsetProviderEnv: true,
  };
}

export function getKimiCodeLauncherFields(model: string, effort?: string): {
  harness: 'kimi-code';
  kimiCodeModel: string;
  kimiCodeYolo: true;
  kimiCodeEffort: string;
  model: string;
  unsetProviderEnv: true;
  kimiContextDelivery: 'initial-message';
} {
  const kimiCodeModel = resolveKimiCodeModelAlias(model);
  return {
    harness: 'kimi-code',
    kimiCodeModel,
    kimiCodeYolo: true,
    kimiCodeEffort: resolveEffort({ explicit: effort, model: kimiCodeModel, harness: 'kimi-code' }).effort,
    model,
    unsetProviderEnv: true,
    kimiContextDelivery: 'initial-message',
  };
}

export function getCodexLauncherFields(agentId: string, model: string, workspacePath?: string, role?: Role, effort?: string, overdeckMcpServers: Record<string, CodexMcpServerDef> = {}): {
  harness: 'codex';
  codexMode: 'app-server' | 'work-tui';
  codexEffort: string;
  codexHome: string;
  codexSessionDir: string;
  model: string;
} {
  const codexHome = join(homedir(), '.overdeck', 'agents', agentId, 'codex-home-v2');
  const codexConfig = loadYamlConfig().config.codex;
  // Match conversation permissions and pre-trust the workspace to avoid onboarding prompts.
  const codexPermMode = codexConfig?.permissionMode ?? 'workspace';
  const approvalPolicy = codexPermMode === 'full-access' ? 'never' : 'on-request';
  const sandboxMode =
    codexPermMode === 'full-access' ? 'danger-full-access'
    : codexPermMode === 'read-only' ? 'read-only'
    : 'workspace-write';
  const approvalsReviewer = codexPermMode === 'auto-review' ? 'auto_review' : undefined;
  const codexEffort = resolveEffort({ explicit: effort, role, model, harness: 'codex' }).effort;
  initCodexHome(codexHome, {
    trustedDir: workspacePath,
    model,
    effort: codexEffort,
    approvalPolicy,
    sandboxMode,
    approvalsReviewer,
    mcpServers: { ...(role ? parseRoleMcpServers(roleAgentDefinitionPath(role)) : {}), ...overdeckMcpServers },
  });
  return {
    harness: 'codex',
    codexMode: codexConfig?.transport === 'tui' ? 'work-tui' : 'app-server',
    codexEffort,
    codexHome,
    codexSessionDir: codexSessionsRoot(codexHome),
    model,
  };
}

/**
 * Wait for the Pi work-agent ready marker (`ready.json`) to appear.
 * Pi does not produce the Claude SessionStart hook signal, so resume/restart
 * paths must use this instead of `waitForReadySignal()`.
 */
async function waitForPiAgentReady(agentId: string, timeoutSec = 30): Promise<boolean> {
  const { readyPath } = piFifoPaths(agentId);
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (existsSync(readyPath)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

export const OHMYPI_AGENT_READY_TIMEOUT_SECONDS = 120;

async function waitForOhmypiAgentReady(agentId: string, timeoutSec = OHMYPI_AGENT_READY_TIMEOUT_SECONDS): Promise<boolean> {
  const { readyPath } = ohmypiFifoPaths(agentId);
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (existsSync(readyPath)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * PAN-2100: build a diagnostic suffix for an ohmypi readiness failure.
 *
 * An ENOSPC (disk-full) omp crash surfaces as an opaque "did not become ready"
 * timeout — omp cannot write `ready.json` when the disk is full. That exact
 * condition crashed flywheel-orchestrator (RUN-20) and the only record of it sat
 * unread in output.log for hours, sending the flywheel down a wrong "kimi→ohmypi
 * misroute" diagnosis. Surface the real signals at throw time: free disk on the
 * Overdeck-home filesystem and the tail of the agent's output.log. Best-effort:
 * every probe is independently guarded so diagnostics never mask the real error.
 */
export function describeOhmypiSpawnFailure(agentId: string): string {
  const parts: string[] = [];
  try {
    const { bavail, bsize } = statfsSync(getOverdeckHome());
    const freeMb = Math.round((bavail * bsize) / (1024 * 1024));
    parts.push(`freeDisk=${freeMb}MiB`);
    if (freeMb < 512) parts.push('(DISK NEARLY FULL — likely ENOSPC crash)');
  } catch { /* statfs best-effort */ }
  try {
    const logPath = join(getAgentDir(agentId), 'output.log');
    if (existsSync(logPath)) {
      const tail = readFileSync(logPath, 'utf8').slice(-1500).trim().split('\n').slice(-8).join('\n');
      if (tail) parts.push(`output.log tail:\n${tail}`);
    }
  } catch { /* best-effort */ }
  return parts.length ? ` [${parts.join(' ')}]` : '';
}

/**
 * PAN-1837: readinessKind 'kimi-session-signal' has no consumer of its own —
 * without this branch, waitForPromptReady's default case waits for Claude
 * Code's ready-signal file, which the native kimi binary never writes, so
 * every kimi-code spawn times out after 30s (confirmed live: wi14 e2e run).
 * Ready is defined the same way as the codex TUI branch above: the pane must
 * show both the input box (a `>` inside its box-drawn border) and the bottom
 * status line (verified live against installed kimi 0.29.2 — the status line
 * always renders `context: N% (…)` regardless of --yolo/model).
 */
async function waitForKimiCodeTuiReady(agentId: string, timeoutSec = 30): Promise<boolean> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const pane = await readTuiPane(agentId);
      if (pane === null) return false;
      const hasInputPrompt = /[│|]\s*>\s*[│|]?/.test(pane);
      const hasStatusLine = /context:\s*\d+%/.test(pane);
      if (hasInputPrompt && hasStatusLine) {
        return true;
      }
    } catch {
      // The pane may not exist yet immediately after tmux session creation.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * The TUI waiters' pane read, on the host's terminal backend (review of #3992,
 * L1): null once the agent's pane is gone. A tmux-only probe answered "gone"
 * for every Herdr pane, so a restart or recovery that now lands on Herdr
 * never became ready. A probe that could not tell (a Herdr socket timeout)
 * THROWS instead of answering "gone", so the waiter keeps polling until its
 * own deadline (review of #4018, L4).
 */
async function readTuiPane(agentId: string): Promise<string | null> {
  const { probeAgentPane, readAgentPaneText } = await import('../terminal-backends/agent-pane-io.js');
  const presence = await probeAgentPane(agentId);
  if (presence === 'gone') return null;
  if (presence === 'unknown') throw new Error(`could not tell whether ${agentId}'s pane is still there`);
  return await readAgentPaneText(agentId, 80, undefined, 'visible');
}

async function waitForCodexTuiReady(agentId: string, timeoutSec = 30): Promise<boolean> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const pane = await readTuiPane(agentId);
      if (pane === null) return false;
      // The codex TUI is ready when its input prompt (a line starting with the
      // `›` glyph) AND its status line (`<model> ... · <cwd>`) are both on
      // screen. PAN-1803: the previous check keyed off the first-run
      // trust-wizard markers ("press enter to continue") — but pre-trusting the
      // workspace (correctly) skips that wizard, so those markers never appear
      // and the kickoff never fired. Detect the actual ready prompt instead.
      const hasInputPrompt = /^\s*[›>]\s/m.test(pane);
      const hasStatusLine = /·\s+[~/]/.test(pane);
      if (hasInputPrompt && hasStatusLine) {
        return true;
      }
      // Fallback: if pre-trust ever fails and the wizard does appear, treat its
      // markers as ready (the kickoff paste will dismiss + drive it).
      if (/press enter to continue/i.test(pane) || /ctrl[+-][cj]/i.test(pane)) {
        return true;
      }
    } catch {
      // The pane may not exist yet immediately after tmux session creation.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

export interface CodexAppServerStatus {
  state?: string;
}

interface CodexAppServerReadyDeps {
  sessionExists?: (agentId: string) => Promise<boolean>;
  readStatus?: (agentId: string) => Promise<CodexAppServerStatus>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function readAppServerToken(agentId: string): string | null {
  const tokenPath = join(getAgentDir(agentId), 'appserver-token');
  if (!existsSync(tokenPath)) return null;
  try {
    return readFileSync(tokenPath, 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

export async function getCodexAppServerStatus(agentId: string): Promise<CodexAppServerStatus> {
  const socketPath = join(getOverdeckHome(), 'sockets', `appserver-${agentId}.sock`);
  const token = readAppServerToken(agentId);
  if (!existsSync(socketPath)) throw new Error(`app-server socket missing for ${agentId}`);
  if (!token) throw new Error(`app-server token missing for ${agentId}`);
  const payload = JSON.stringify({ op: 'status' });

  return new Promise((resolveStatus, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`app-server status op timed out after 2000ms`));
      reject(new Error(`app-server status op timed out after 2000ms`));
    }, 2_000);
    const finishErr = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    };
    const finishOk = (status: CodexAppServerStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolveStatus(status);
    };
    const req = httpRequest(
      {
        socketPath,
        path: '/',
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'X-Overdeck-Bridge-Token': token,
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            finishErr(new Error(`app-server status op returned HTTP ${status}`));
            return;
          }
          try {
            finishOk(JSON.parse(body) as CodexAppServerStatus);
          } catch (error) {
            finishErr(new Error(`app-server status op returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`));
          }
        });
      },
    );
    req.on('error', finishErr);
    req.write(payload);
    req.end();
  });
}

export async function waitForCodexAppServerReady(
  agentId: string,
  timeoutSec = 30,
  deps: CodexAppServerReadyDeps = {},
): Promise<void> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  // PAN-3917: existence must come from the selected terminal backend. On a
  // Herdr host a codex/ACP agent is pane-bound (no tmux session), so the tmux
  // probe declared it "exited before readiness" while its host was starting.
  const sessionExistsForAgent = deps.sessionExists
    ?? (async (id: string) => (await import('../terminal-backends/launch.js')).agentPaneExists(id));
  const readStatus = deps.readStatus ?? getCodexAppServerStatus;
  const deadline = now() + timeoutSec * 1000;
  let lastState = 'unknown';
  let lastError = '';

  while (now() < deadline) {
    if (!(await sessionExistsForAgent(agentId))) {
      throw new Error(`Codex app-server session ${agentId} exited before readiness.`);
    }
    try {
      const status = await readStatus(agentId);
      lastState = status.state ?? 'unknown';
      if (lastState === 'ready') return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
  }

  const detail = lastError ? ` Last status error: ${lastError}` : ` Last state: ${lastState}.`;
  throw new Error(`Timed out waiting for Codex app-server readiness for ${agentId}.${detail}`);
}

export interface HostReadyDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  sessionExists?: (agentId: string) => Promise<boolean>;
  readText?: (path: string) => string;
  pathExists?: (path: string) => boolean;
}

/**
 * Wait until a host-backed agent (ACP/OpenCode or Prime Agent, PAN-3668 D5) has
 * written its session id and token and bound its control socket.
 */
export async function waitForHostReady(
  agentId: string,
  transport: HostTransport,
  timeoutSec = 30,
  deps: HostReadyDeps = {},
): Promise<void> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  // PAN-3917: existence must come from the selected terminal backend. On a
  // Herdr host a codex/ACP agent is pane-bound (no tmux session), so the tmux
  // probe declared it "exited before readiness" while its host was starting.
  const sessionExistsForAgent = deps.sessionExists
    ?? (async (id: string) => (await import('../terminal-backends/launch.js')).agentPaneExists(id));
  const readText = deps.readText ?? ((path: string) => readFileSync(path, 'utf8'));
  const pathExists = deps.pathExists ?? existsSync;
  const agentDir = getAgentDir(agentId);
  const sessionIdPath = join(agentDir, hostSessionIdFile(transport));
  const errorPath = join(agentDir, hostLaunchErrorFile(transport));
  const tokenPath = join(agentDir, hostTokenFile(transport));
  const socketPath = hostSocketPath(agentId, transport);
  const label = hostLabel(transport);
  const deadline = now() + timeoutSec * 1000;

  while (now() < deadline) {
    if (pathExists(errorPath)) {
      const launchError = readText(errorPath).trim();
      if (launchError) throw new Error(`${label} ${agentId} failed to start: ${launchError}`);
    }
    if (!(await sessionExistsForAgent(agentId))) {
      throw new Error(`${label} session ${agentId} exited before readiness.`);
    }

    try {
      const sessionId = readText(sessionIdPath).trim();
      const token = readText(tokenPath).trim();
      if (sessionId && token && pathExists(socketPath)) return;
    } catch (error) {
      if (!isNodeNotFound(error)) throw error;
    }

    await sleep(500);
  }

  throw new Error(`Timed out waiting for ${label} readiness for ${agentId}.`);
}

export async function waitForPromptReady(agentId: string, harness: RuntimeName | undefined, timeoutSec = 30): Promise<boolean> {
  const readinessKind =
    harness === 'codex' && loadYamlConfig().config.codex?.transport !== 'tui'
      ? 'codex-app-server-ready'
      : getHarnessBehavior(harness).readinessKind;
  if (readinessKind === 'codex-app-server-ready') {
    await waitForCodexAppServerReady(agentId, timeoutSec);
    return true;
  }
  if (readinessKind === 'acp-host-ready' || readinessKind === 'prime-agent-host-ready') {
    await waitForHostReady(agentId, readinessKind === 'acp-host-ready' ? 'acp' : 'prime-agent', timeoutSec);
    return true;
  }
  if (readinessKind === 'codex-tui-prompt') return waitForCodexTuiReady(agentId, timeoutSec);
  if (readinessKind === 'muse-tui-prompt') return waitForMuseTuiReady(agentId, timeoutSec);
  if (readinessKind === 'kimi-session-signal') return waitForKimiCodeTuiReady(agentId, timeoutSec);
  return waitForReadySignal(agentId, timeoutSec);
}

export function inferMemoryProjectId(workspacePath: string): string {
  const workspaceName = basename(workspacePath);
  if (workspaceName.startsWith('feature-')) return basename(dirname(dirname(workspacePath)));
  return workspaceName;
}

/**
 * Inject prompt-time memory context into a Pi prompt (PAN-1546).
 * Mirrors Claude Code's UserPromptSubmit hook behaviour: every follow-up
 * prompt gets relevant memory surfaced via RAG.
 */
async function injectPiPromptTimeMemory(agentId: string, prompt: string): Promise<string> {
  if (!prompt.trim()) return prompt;

  const agentState = getAgentState(agentId);
  if (!agentState || !agentState.workspace || !agentState.issueId) {
    return prompt;
  }

  try {
    const identity: MemoryIdentity = {
      projectId: inferMemoryProjectId(agentState.workspace),
      workspaceId: basename(agentState.workspace),
      issueId: agentState.issueId,
      runId: agentId,
      sessionId: agentId,
      agentRole: agentState.role ?? 'work',
      agentHarness: agentState.harness ?? 'claude-code',
    };
    const { injectPromptTimeMemory } = await import('../memory/injection.js');
    const result = await injectPromptTimeMemory({ prompt, identity, surface: 'user-prompt' });
    if (result.context) {
      return `${result.context}\n\n---\n\n${prompt}`;
    }
  } catch (error) {
    console.warn(`[agents] Prompt-time memory injection failed for ${agentId}:`, error instanceof Error ? error.message : String(error));
  }
  return prompt;
}

/**
 * Prompt-time memory injection for a Pi CONVERSATION follow-up (PAN-1546).
 *
 * The rpc/work-agent path (injectPiPromptTimeMemory) reads agent-state.json,
 * which conversations do not have — they deliver follow-ups via tmux
 * paste-buffer, not the FIFO. This builds the memory identity from the
 * conversation's cwd + issueId instead. Only issue-linked conversations have
 * memory to surface; everything else (and any failure) passes through
 * unchanged so a memory hiccup can never block a message.
 */
export async function injectPiConversationMemory(
  opts: { cwd: string; issueId?: string | null; conversationName: string; harness?: RuntimeName },
  prompt: string,
): Promise<string> {
  if (!prompt.trim() || !opts.issueId || !opts.cwd) return prompt;
  try {
    const identity: MemoryIdentity = {
      projectId: inferMemoryProjectId(opts.cwd),
      workspaceId: basename(opts.cwd),
      issueId: opts.issueId,
      runId: opts.conversationName,
      sessionId: opts.conversationName,
      agentRole: 'work',
      agentHarness: opts.harness ?? 'ohmypi',
    };
    const { injectPromptTimeMemory } = await import('../memory/injection.js');
    const result = await injectPromptTimeMemory({ prompt, identity, surface: 'user-prompt' });
    if (result.context) {
      return `${result.context}\n\n---\n\n${prompt}`;
    }
  } catch (error) {
    console.warn(`[agents] Conversation memory injection failed for ${opts.conversationName}:`, error instanceof Error ? error.message : String(error));
  }
  return prompt;
}

/**
 * Deliver a prompt to a Pi work agent through the FIFO JSONL command protocol.
 * Pi never reads tmux input — pasting prompts there is a no-op as far as the
 * model is concerned. Throws if Pi never reached readiness within the timeout.
 */
export async function writePiAgentPrompt(agentId: string, prompt: string, timeoutSec = 30): Promise<void> {
  const augmentedPrompt = await injectPiPromptTimeMemory(agentId, prompt);
  const ready = await waitForPiAgentReady(agentId, timeoutSec);
  if (!ready) {
    throw new Error(`Pi agent ${agentId} did not become ready within ${timeoutSec}s`);
  }
  try {
    // steer: Pi delivers immediately when idle and queues mid-turn; a bare
    // prompt is rejected with AgentBusyError while a run is active.
    writePiCommand(agentId, { id: randomUUID(), type: 'prompt', message: augmentedPrompt, streamingBehavior: 'steer' });
  } catch (err) {
    if (err instanceof PiNotReady) {
      throw new Error(`Pi agent ${agentId} reader gone before prompt could be delivered: ${err.message}`);
    }
    throw err;
  }
}

export async function writeOhmypiAgentPrompt(agentId: string, prompt: string, timeoutSec = OHMYPI_AGENT_READY_TIMEOUT_SECONDS): Promise<void> {
  const augmentedPrompt = await injectPiPromptTimeMemory(agentId, prompt);
  const ready = await waitForOhmypiAgentReady(agentId, timeoutSec);
  if (!ready) {
    throw new Error(`ohmypi agent ${agentId} did not become ready within ${timeoutSec}s${describeOhmypiSpawnFailure(agentId)}`);
  }
  try {
    // steer: omp delivers immediately when idle and queues mid-turn; a bare
    // prompt is rejected with AgentBusyError while a run is active.
    writeOhmypiCommandSync(agentId, { id: randomUUID(), type: 'prompt', message: augmentedPrompt, streamingBehavior: 'steer' });
  } catch (err) {
    if (err instanceof OhmypiNotReady) {
      throw new Error(`ohmypi agent ${agentId} reader gone before prompt could be delivered: ${err.message}`);
    }
    throw err;
  }
}

export async function getProviderAuthMode(model: string): Promise<AuthMode | undefined> {
  const provider = getProviderForModel(model);
  if (provider.name === 'anthropic') {
    const authStatus = await Effect.runPromise(getClaudeAuthStatus());
    if (authStatus.hasAnthropicApiKey) return 'api-key';
    return authStatus.loggedIn ? 'subscription' : undefined;
  }

  if (provider.name === 'openai') {
    const { config } = loadYamlConfig();
    const authStatus = await getOpenAIAuthStatus();
    return authStatus.loggedIn
      ? 'subscription'
      : (config.providerAuth?.openai ?? 'api-key');
  }

  if (provider.name === 'google') {
    const { config } = loadYamlConfig();
    return config.providerAuth?.google;
  }

  return undefined;
}

/**
 * Build the base command that the launcher will exec for an agent.
 *
 * The `harness` parameter (PAN-636) selects between Claude Code (default)
 * and ohmypi/Pi. When the harness uses the ohmypi RPC command, the function
 * returns `omp --mode rpc --model <model>`; the launcher generator then layers
 * --session-dir, --extension, --no-context-files, and the stdin-from-fifo
 * redirect on top via generateLauncherScriptSync. The `agentName` (PAN-982:
 * --name) and `agentDefinition` (PAN-982: --agent) parameters only apply to the
 * Claude Code path — ohmypi has no agent-definition system.
 */
export async function getAgentRuntimeBaseCommand(
  model: string,
  agentName?: string,
  agentDefinition?: string,
  harness: RuntimeName = 'claude-code',
  effort?: RoleEffort,
): Promise<string> {
  const validatedModel = requireModelOverride(model);
  const quotedModel = shellQuoteModelId(harness === 'claude-code' ? getClaudeCodeLaunchModel(validatedModel) : validatedModel);
  const behavior = getHarnessBehavior(harness);
  if (behavior.launchCommandKind === 'ohmypi-rpc') {
    return `${getPiFamilyProfile(harness).binary} --mode rpc --model ${quotedModel}`;
  }
  if (behavior.launchCommandKind === 'codex-work-tui') {
    // buildCodexCommand in launcher-generator builds the full Codex command;
    // return a stub base command so the launcher generator can short-circuit.
    return `codex`;
  }
  if (behavior.launchCommandKind === 'acp-host') {
    return 'acp-host';
  }
  if (behavior.launchCommandKind === 'prime-agent-host') return 'prime-agent-host';
  if (behavior.launchCommandKind === 'muse-tui') return 'muse';
  if (behavior.launchCommandKind === 'kimi-code-tui') {
    // buildKimiCodeCommand in launcher-generator builds the full `kimi -m ... --yolo`
    // command; return a stub base command so the launcher generator can short-circuit.
    return 'kimi-code';
  }

  // Integration tests can inject a harmless harness command so a leaked or
  // intentionally-real tmux session never runs the production `claude` binary.
  if (process.env.OVERDECK_TEST_HARNESS_COMMAND) {
    return process.env.OVERDECK_TEST_HARNESS_COMMAND;
  }

  const provider = getProviderForModel(validatedModel);
  // PAN-982: --name <agentId> creates a human-readable Claude session name discoverable via
  // `claude --resume`.
  const nameFlag = agentName ? ` --name ${agentName}` : '';

  // Classify agentDefinition. A registered agent NAME (e.g. pan-review-agent,
  // resolved from ~/.claude/agents/*.md) still launches via `--agent <name>` —
  // Claude Code 2.1.195 resolves names natively, and its frontmatter owns
  // permissionMode/tools/effort. A role definition FILE (roles/<role>.md) can no
  // longer be passed to --agent (PAN-2087: 2.1.195 dropped --agent file support),
  // so its frontmatter-stripped body is injected as an appended system prompt.
  const defIsRoleFile = !!agentDefinition
    && existsSync(resolve(agentDefinition))
    && statSync(resolve(agentDefinition)).isFile();

  if (agentDefinition && !defIsRoleFile) {
    // Registered agent NAME — unchanged. --model still wins over any frontmatter
    // default model; permissionMode/effort come from the named agent's frontmatter.
    const agentFlag = ` --agent ${agentDefinition}`;
    const effortFlag = effort ? ` --effort ${effort}` : '';
    if (provider.name === 'openai' && (await getProviderAuthMode(validatedModel)) === 'subscription') {
      const resolvedModel = CLI_PROXY_MODEL_ALIASES[validatedModel] ?? validatedModel;
      return `claude${agentFlag} --model ${shellQuoteModelId(resolvedModel)}${effortFlag}${nameFlag}`;
    }
    return `claude${agentFlag} --model ${quotedModel}${effortFlag}${nameFlag}`;
  }

  // PAN-2087: role FILE (inject body + effort) or no definition. permissionMode
  // comes from the global permission flags; the role's hooks fire globally via
  // ~/.claude/settings.json. roleInject folds in effort when a role file is
  // present; otherwise --effort is passed directly.
  await ensureAutoApproveHookReady(); // PAN-5151
  const permissionFlags = getClaudePermissionFlagsString();
  const roleInject = defIsRoleFile ? roleSystemPromptInjection(agentDefinition as string, effort) : '';
  const effortFlag = (!defIsRoleFile && effort) ? ` --effort ${effort}` : '';

  // OpenAI subscription → local CLIProxyAPI sidecar exposes an
  // Anthropic-compatible /v1/messages endpoint, so Claude Code can drive
  // gpt-* models directly via ANTHROPIC_BASE_URL (no wrapper process).
  // The provider env vars are injected separately by getProviderEnvForModel.
  if (provider.name === 'openai' && (await getProviderAuthMode(validatedModel)) === 'subscription') {
    // CLIProxy supports gpt-5.x but not the -pro variant; map aliases to real names.
    const resolvedModel = CLI_PROXY_MODEL_ALIASES[validatedModel] ?? validatedModel;
    return `claude ${permissionFlags}${roleInject} --model ${shellQuoteModelId(resolvedModel)}${effortFlag}${nameFlag}`;
  }

  return `claude ${permissionFlags}${roleInject} --model ${quotedModel}${effortFlag}${nameFlag}`;
}

/**
 * Resolve the role's Claude-harness agent-definition path.
 *
 * Returns the file Claude Code's `--agent` flag should load to seed the run
 * with the role's frontmatter (permissions, tools, hooks, default model).
 * Returns `null` when the role does not have a Claude agent definition — for
 * example, the review convoy sub-roles, whose prompts are harness-agnostic
 * templates the orchestrator inlines into the spawn message (see
 * `buildConvoyPrompt` in `src/lib/cloister/review-agent.ts`). Sub-role
 * templates live in `roles/review-<subRole>.md`; they are deliberately not
 * loaded via `--agent` so the same content drives Claude Code, Pi, and
 * future harnesses uniformly and never auto-discovers as an ambient Claude
 * subagent inside a work agent's session.
 *
 * Without a sub-role the return is always the top-level role file; callers
 * can rely on the overload to avoid null-handling on that path.
 */
export function roleAgentDefinitionPath(role: Role): string;
export function roleAgentDefinitionPath(role: Role, subRole: string | undefined): string | null;
export function roleAgentDefinitionPath(role: Role, subRole?: string): string | null {
  if (role === 'review' && subRole) {
    return null;
  }
  return join(packageRoot, 'roles', `${role}.md`);
}

/**
 * PAN-2087: Claude Code 2.1.195 removed support for passing an agent DEFINITION
 * FILE to `--agent` — it now resolves only registered agent NAMES (from
 * `~/.claude/agents/*.md`). Role definitions live as files (`roles/<role>.md`),
 * so `claude --agent roles/<role>.md` started failing with "agent not found" and
 * the agent exited on launch. Instead of `--agent`, inject the role's BODY as an
 * appended system prompt and translate its `effort:` frontmatter to `--effort`.
 *
 * Everything the role frontmatter used to supply via `--agent` is reconstituted
 * as flags:
 *   - body        → `--append-system-prompt-file` (frontmatter stripped)
 *   - `effort:`   → `--effort`
 *   - `mcpServers:` → a generated `--mcp-config` JSON (PAN-2090)
 *   - `tools:`    → `--allowedTools` (PAN-2090), with each declared MCP server
 *     appended as `mcp__<name>` so the role can still call its own MCP tools —
 *     otherwise the strict allow-list would block e.g. playwright for `test`.
 *     The allow-list always names `mcp__overdeck` too (PAN-4932 D-8).
 *
 * The role frontmatter's hooks are deliberately NOT reconstituted: they are
 * installed globally in `~/.claude/settings.json` and fire for every claude
 * session, and per the PAN-1402 note Claude Code never honored path-form
 * `--agent` frontmatter hooks anyway. permissionMode is covered by the
 * launcher's permission flags. Generated artifacts are cached under
 * `~/.overdeck/role-prompts/` and referenced by absolute path, so they do not
 * depend on `roles/` existing in the agent's cwd.
 *
 * Returns the flags (with a leading space) to splice in place of the old
 * `--agent <file>` flag, or '' when the definition file is missing.
 */
export function roleSystemPromptInjection(definitionPath: string, explicitEffort?: RoleEffort): string {
  const abs = resolve(definitionPath);
  if (!existsSync(abs)) return '';
  const raw = readFileSync(abs, 'utf8');
  let body = raw;
  let frontmatter: Record<string, unknown> = {};
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm) {
    body = raw.slice(fm[0].length);
    try {
      const parsed = parseYaml(fm[1]);
      if (parsed && typeof parsed === 'object') frontmatter = parsed as Record<string, unknown>;
    } catch {
      // Malformed frontmatter — fall back to body-only injection.
    }
  }

  const dir = join(getOverdeckHome(), 'role-prompts');
  mkdirSync(dir, { recursive: true });
  const stem = basename(definitionPath).replace(/\.md$/, '');
  const outPath = join(dir, `${stem}.md`);
  writeFileSync(outPath, `Source: ${abs}\n\n${body}`);

  const flags: string[] = [` --append-system-prompt-file '${outPath}'`];

  const effort = explicitEffort ?? (typeof frontmatter.effort === 'string' ? (frontmatter.effort as RoleEffort) : undefined);
  if (effort) flags.push(` --effort ${effort}`);

  // mcpServers: a YAML list of single-key maps ({ playwright: { … } }). Flatten
  // into one { mcpServers: { name: def } } config loaded via --mcp-config. It is
  // additive (the launcher's channels --mcp-config still applies; no
  // --strict-mcp-config), so the role keeps any project/global MCP servers too.
  const servers = parseRoleMcpServers(definitionPath);
  const mcpNames = Object.keys(servers);
  if (mcpNames.length > 0) {
    const mcpPath = join(dir, `${stem}.mcp.json`);
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: servers }, null, 2));
    flags.push(` --mcp-config '${mcpPath}'`);
  }

  // tools: allow-list → --allowedTools (comma-joined single arg so the variadic
  // never swallows later flags). Append `mcp__<server>` for each declared MCP
  // server so its tools survive the strict allow-list.
  if (Array.isArray(frontmatter.tools)) {
    const toolNames = frontmatter.tools.filter((t): t is string => typeof t === 'string');
    if (toolNames.length > 0) {
      const allowed = [...toolNames, ...mcpNames.map((n) => `mcp__${n}`), `mcp__${OVERDECK_MCP_SERVER_NAME}`];
      flags.push(` --allowedTools '${allowed.join(',')}'`);
    }
  }

  return flags.join('');
}

/** Build a Claude/ohmypi base command for role-based runs. */
export async function getRoleRuntimeBaseCommand(
  model: string,
  agentName: string,
  role: Role,
  harness: RuntimeName = 'claude-code',
  subRole?: string,
  effort?: RoleEffort,
): Promise<string> {
  const validatedModel = requireModelOverride(model);
  const quotedModel = shellQuoteModelId(harness === 'claude-code' ? getClaudeCodeLaunchModel(validatedModel) : validatedModel);
  const behavior = getHarnessBehavior(harness);
  if (behavior.launchCommandKind === 'ohmypi-rpc') {
    const mcpNames = Object.keys(parseRoleMcpServers(roleAgentDefinitionPath(role)));
    if (mcpNames.length > 0) {
      console.warn(`[spawn] role '${role}' declares MCP servers (${mcpNames.join(', ')}) but harness '${harness}' does not provision MCP — those tools will be unavailable`);
    }
    return `${getPiFamilyProfile(harness).binary} --mode rpc --model ${quotedModel}`;
  }
  if (behavior.launchCommandKind === 'codex-work-tui') {
    return `codex`;
  }
  if (behavior.launchCommandKind === 'acp-host') {
    return 'acp-host';
  }
  if (behavior.launchCommandKind === 'prime-agent-host') return 'prime-agent-host';
  if (behavior.launchCommandKind === 'muse-tui') return 'muse';
  if (behavior.launchCommandKind === 'kimi-code-tui') {
    // buildKimiCodeCommand in launcher-generator builds the full `kimi -m ... --yolo`
    // command; return a stub base command so the launcher generator can short-circuit.
    return 'kimi-code';
  }

  // Integration tests can inject a harmless harness command so a leaked or
  // intentionally-real tmux session never runs the production `claude` binary.
  if (process.env.OVERDECK_TEST_HARNESS_COMMAND) {
    return process.env.OVERDECK_TEST_HARNESS_COMMAND;
  }

  const provider = getProviderForModel(validatedModel);
  const requestedDefinitionPath = roleAgentDefinitionPath(role, subRole);
  const definitionPath = requestedDefinitionPath && existsSync(resolve(requestedDefinitionPath))
    ? requestedDefinitionPath
    : null;
  if (requestedDefinitionPath && !definitionPath && !missingRoleDefinitionWarnings.has(requestedDefinitionPath)) {
    missingRoleDefinitionWarnings.add(requestedDefinitionPath);
    console.warn(
      `[agents] Role definition ${resolve(requestedDefinitionPath)} does not exist; launching ${role} without its role system prompt`,
    );
  }
  // PAN-2087: inject the role body (+ effort frontmatter) as an appended system
  // prompt instead of `--agent <file>` (Claude Code dropped --agent file support).
  const roleInject = definitionPath ? roleSystemPromptInjection(definitionPath, effort) : '';
  const nameFlag = ` --name ${agentName}`;
  // PAN-3077: never omit --effort on definition-less runs (review sub-roles,
  // standing supervisor). Omission hands the choice to the harness default —
  // xhigh on Opus 5 — violating the effort-defaults-to-high policy. The
  // resolver supplies the default when nothing else set it; role-file runs
  // get effort from frontmatter via roleSystemPromptInjectionSync instead.
  const effortFlag = !definitionPath ? ` --effort ${resolveEffort({ explicit: effort, role, subRole, model: validatedModel, harness }).effort}` : '';
  // permissionMode now comes from the global permission flags for EVERY role
  // (the old --agent path relied on role frontmatter, which Claude Code no longer
  // applies). This honors the user's bypass/auto setting uniformly.
  await ensureAutoApproveHookReady(); // PAN-5151
  const permissionFlags = ` ${getClaudePermissionFlagsString()}`;

  // PAN-1557: convoy sub-reviewers now run as interactive, attachable sessions
  // (prompt delivered via tmux, completion signalled by the Stop-hook) instead
  // of headless `claude --print`. No role uses --print anymore.
  const printFlag = '';

  if (provider.name === 'openai' && (await getProviderAuthMode(validatedModel)) === 'subscription') {
    const resolvedModel = CLI_PROXY_MODEL_ALIASES[validatedModel] ?? validatedModel;
    return `claude${printFlag}${roleInject}${permissionFlags} --model ${shellQuoteModelId(resolvedModel)}${effortFlag}${nameFlag}`;
  }

  return `claude${printFlag}${roleInject}${permissionFlags} --model ${quotedModel}${effortFlag}${nameFlag}`;
}

async function waitForMuseTuiReady(agentId: string, timeoutSec: number): Promise<boolean> {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    try {
      const pane = await readTuiPane(agentId);
      if (pane === null) return false;
      if (/^\s*⟩\s/m.test(pane) && /(?:muse-spark|Muse Code)/.test(pane)) return true;
    } catch {
      // A probe or read that could not answer is not an exit; keep waiting.
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}
