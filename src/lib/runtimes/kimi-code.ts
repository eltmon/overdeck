/**
 * Kimi Code CLI runtime adapter (PAN-1837).
 *
 * Native TUI — not ACP. Kimi writes its own session tree at
 * `<kimiHome>/sessions/<workDirKey>/<sessionId>/agents/main/wire.jsonl`,
 * where `workDirKey = wd_<basename(workDir)>_<sha256(workDir).hex[:12]>`
 * (verified empirically against installed kimi 0.29.2, wi-fixture/D2 — Kimi
 * does not expose this derivation directly). Kimi generates its own session
 * id; it cannot be preset via a launch flag (D2/erratum E1: no --session, no
 * --work-dir). The id is captured post-launch as the session directory that
 * newly appears under the workspace's bucket, then persisted at
 * `~/.overdeck/agents/<id>/kimi-session-id` (mirrors codex's thread-id file)
 * so later introspection calls avoid re-walking the bucket.
 *
 * Delivery: PTY supervisor is primary (KIMI_CODE_BEHAVIOR.supportsPtySupervisor
 * is true, same as claude-code). sendMessage delegates to the existing generic
 * deliverAgentMessage() cascade (supervisor -> channels -> async tmux paste)
 * rather than re-implementing that tiering here — deliverAgentMessage already
 * dispatches on socket existence, not a hardcoded harness list, so kimi-code
 * flows through it for free once its PTY supervisor socket exists.
 *
 * getTokenUsage/getSessionCost delegate to wi8b's parseKimiSessionSync,
 * which sums every usage.record in the wire.jsonl — Kimi's own server-side
 * context cache accounting.
 */

import { exec } from 'node:child_process';
import { runtimeLaunchIsolation } from '../agent-isolation/runtime-launch.js';
import { relaunchGitGuardMode } from '../agents/worker/git-guard-mode.js';
import { getManagedTmuxSocketName } from '../tmux.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir as mkdirAsync, readdir as readdirAsync, readFile as readFileAsync, rename as renameAsync, rm as rmAsync, stat as statAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import type { AgentState } from '../agents/agent-state.js';
import { getAgentState, saveAgentStateSync } from '../agents/agent-state.js';
import { listAgentStates } from '../agents/queries.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import { isRuntimeAgentAlive } from './runtime-liveness.js';
import { resolvePtySupervisorScriptPath } from '../channels/pty-supervisor-locate.js';
import { writePtyToken } from '../pty-token.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { launchWorkspaceEnv } from '../fleet/owner-restrict.js';
import { prepareHarnessLaunch } from '../harness-binary.js';
import { claudeSystemPromptFiles } from '../agents/runtime-command.js';
import { writeLauncherScriptAtomic } from '../agents/launcher-write.js';
import { markKimiContextDelivered, prepareKimiMessage } from './kimi-context-envelope.js';
import { findKimiWirePath, kimiHomeDefault, kimiSessionsRoot, kimiWirePath } from './storage/kimi-code.js';
import { parseKimiSession } from '../cost-parsers/kimi-parser.js';
import { appendSessionIdToHistory } from '../session-history.js';
import { getOverdeckHome } from '../paths.js';
import { isPidDead } from '../pan-dir/fs-lock.js';
import { getRuntimeBehavior } from './behavior.js';
import { tmuxKillSession, tmuxSessionExists } from './tmux-cli.js';
import { closeBackendPane, resolveLaunchBackend } from '../terminal-backends/launch.js';
import type { AgentPaneRef, TerminalBackend } from '../terminal-backends/types.js';
import { launchRuntimePane, runtimeUsesSupervisor } from './runtime-pane-launch.js';
import { resolveEffort } from '../agents/resolve-effort.js';
import type {
  Agent,
  AgentRuntimeSync,
  CostBreakdown,
  HarnessBehavior,
  Heartbeat,
  Session,
  SpawnConfig,
  TokenUsage,
} from './types.js';

const execAsync = promisify(exec);
const SPAWN_READY_TIMEOUT_MS = 60_000; // matches KIMI_CODE_BEHAVIOR.readyTimeoutSeconds
const POLL_INTERVAL_MS = 250;

export class KimiCodeSpawnTimeout extends Error {
  readonly code = 'KIMI_CODE_SPAWN_TIMEOUT' as const;
  constructor(agentId: string) {
    super(`Kimi Code agent ${agentId} did not write a new session under its workDirKey bucket within ${SPAWN_READY_TIMEOUT_MS}ms`);
    this.name = 'KimiCodeSpawnTimeout';
  }
}

/**
 * Poll a workspace's Kimi session bucket for a directory that did not exist
 * in `existingBefore`, returning the newest such directory's name (the
 * session id) once one appears. Standalone so both KimiCodeRuntimeSync.spawnAgent
 * and the production `pan start` spawn path (spawn-prep.ts, which builds its
 * own launcher/tmux session rather than delegating to this class) can capture
 * the session id the same way — mirroring codex's standalone
 * waitForCodexRollout/extractThreadIdFromRollout pair.
 */
async function waitForNewKimiSession(
  kimiHome: string,
  workspace: string,
  existingBefore: Set<string>,
  timeoutMs: number = SPAWN_READY_TIMEOUT_MS,
): Promise<string | null> {
  const bucketDir = kimiSessionsRoot(kimiHome, workspace);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let entries: string[] = [];
    try {
      entries = readdirSync(bucketDir);
    } catch {
      entries = [];
    }
    const fresh = entries.filter((entry) => !existingBefore.has(entry));
    if (fresh.length > 0) {
      let newest: { name: string; mtimeMs: number } | null = null;
      for (const name of fresh) {
        let mtimeMs: number;
        try {
          mtimeMs = statSync(join(bucketDir, name)).mtimeMs;
        } catch {
          continue;
        }
        if (!newest || mtimeMs > newest.mtimeMs) newest = { name, mtimeMs };
      }
      if (newest) return newest.name;
    }
    await delay(POLL_INTERVAL_MS);
  }
  return null;
}

/**
 * Async twin of {@link waitForNewKimiSession} (PAN-1837 review fix, P2). The
 * conversation-spawn capture task runs on the dashboard event loop, so its
 * 250ms poll loop must not block on readdirSync/statSync — runtime-side sync
 * callers (kill/spawn lifecycle) keep the sync version above.
 */
export async function waitForNewKimiSessionAsync(
  kimiHome: string,
  workspace: string,
  existingBefore: Set<string>,
  timeoutMs: number = SPAWN_READY_TIMEOUT_MS,
): Promise<string | null> {
  const bucketDir = kimiSessionsRoot(kimiHome, workspace);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let entries: string[] = [];
    try {
      entries = await readdirAsync(bucketDir);
    } catch {
      entries = [];
    }
    const fresh = entries.filter((entry) => !existingBefore.has(entry));
    if (fresh.length > 0) {
      let newest: { name: string; mtimeMs: number } | null = null;
      for (const name of fresh) {
        let mtimeMs: number;
        try {
          mtimeMs = (await statAsync(join(bucketDir, name))).mtimeMs;
        } catch {
          continue;
        }
        if (!newest || mtimeMs > newest.mtimeMs) newest = { name, mtimeMs };
      }
      if (newest) return newest.name;
    }
    await delay(POLL_INTERVAL_MS);
  }
  return null;
}

/** Persist the captured session id to `<overdeckHome>/agents/<id>/kimi-session-id` (mirrors codex's thread-id file). */
export function writeKimiSessionId(agentId: string, sessionId: string, overdeckHome: string = getOverdeckHome()): void {
  writeFileSync(join(overdeckHome, 'agents', agentId, 'kimi-session-id'), sessionId, 'utf-8');
}

/** Persist the captured session id and record its wire.jsonl path in the session index. */
export function recordKimiSessionCapture(
  agentId: string,
  sessionId: string,
  workspace: string,
  opts: { kimiHome?: string; overdeckHome?: string } = {},
): void {
  const kimiHome = opts.kimiHome ?? kimiHomeDefault();
  writeKimiSessionId(agentId, sessionId, opts.overdeckHome);
  appendSessionIdToHistory(agentId, sessionId, 'capture', {
    harness: 'kimi-code',
    path: kimiWirePath(kimiHome, workspace, sessionId),
  });
}

/**
 * Cross-process per-bucket mutex (PAN-1837 review fix, cycle 7). Two Kimi
 * launches sharing a cwd both snapshot the same "existing sessions" set,
 * then both independently see both new session directories as fresh and
 * pick the same newest one — silently persisting the SAME kimi-session-id
 * for two different Overdeck identities. Serializing the whole
 * snapshot -> launch -> capture sequence per workDirKey bucket makes each
 * launch's "existing" snapshot include every prior launch's
 * already-captured directory, so only the true newcomer is ever fresh.
 *
 * This MUST be a filesystem lock, not an in-memory Map: the four Kimi launch
 * owners run in separate Node processes that share no module state —
 * `pan start`/`pan strike` spawn in the short-lived CLI process, dashboard
 * conversations launch in the dashboard server process, and Deacon
 * recovery/restart can launch in its own child process. An in-memory lock
 * only serializes callers inside the ONE process that happens to hold it; it
 * is silently absent for every other process, which is exactly the
 * cross-process race this lock exists to close. Modeled on the cross-process
 * per-issue record lock in pan-dir/fs-lock.ts (mkdir-based atomic acquire +
 * PID-liveness stale-lock recovery), but with a much longer retry budget:
 * a Kimi capture can legitimately hold the lock for up to
 * SPAWN_READY_TIMEOUT_MS (60s) while it polls for the new session directory,
 * so the record-lock's ~1s retry budget would starve a second launch on the
 * same bucket almost immediately.
 */
const KIMI_CAPTURE_LOCK_POLL_MS = 250;
const KIMI_CAPTURE_LOCK_MAX_WAIT_MS = 90_000; // > SPAWN_READY_TIMEOUT_MS, so a single holder's worst case never starves a waiter
// PAN-1837 review fix (cycle 8): bounded age fallback for an ownerless lock
// (owner.json missing, corrupt, or never durably written — e.g. the holder
// died between mkdir succeeding and the write/rename completing). isPidDead
// deliberately returns false for an unreadable pid, so without this fallback
// such a lock is NEVER reclaimed and every future launch for that bucket
// waits out the full budget and fails, forever. 75s comfortably exceeds the
// legitimate worst-case single hold (~60-65s: snapshot + createSession +
// SPAWN_READY_TIMEOUT_MS capture poll + persist) while staying under
// KIMI_CAPTURE_LOCK_MAX_WAIT_MS so a waiter's own budget doesn't expire
// first. This age check applies ONLY when a live PID could not be
// determined — a lock whose owner.json names a confirmed-alive PID is never
// reclaimed by age, preserving the "never delete a lock held by a live
// process" invariant.
const KIMI_CAPTURE_LOCK_STALE_AGE_MS = 75_000;

interface KimiCaptureLockOwner {
  pid: number;
  acquiredAt: string;
}

class KimiCaptureLockTimeoutError extends Error {
  constructor(lockPath: string, waitedMs: number) {
    super(`Timed out after ${waitedMs}ms waiting for the Kimi session-capture lock at ${lockPath} — another process is still holding it.`);
    this.name = 'KimiCaptureLockTimeoutError';
  }
}

/** Deterministic, filesystem-safe lock path for a Kimi session bucket. */
export function kimiCaptureLockPath(bucketKey: string, overdeckHome = getOverdeckHome()): string {
  const hash = createHash('sha256').update(bucketKey).digest('hex').slice(0, 24);
  return join(overdeckHome, 'locks', 'kimi-capture', `${hash}.lock`);
}

async function readKimiCaptureLockOwner(lockPath: string): Promise<Partial<KimiCaptureLockOwner>> {
  try {
    const parsed = JSON.parse(await readFileAsync(join(lockPath, 'owner.json'), 'utf8')) as Partial<KimiCaptureLockOwner>;
    // A corrupt/partial write can still parse as valid JSON missing pid, or
    // with a pid of the wrong type — treat anything that isn't a genuine
    // positive integer pid as "no usable owner", same as a read failure.
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return {};
    return parsed;
  } catch {
    return {};
  }
}

/**
 * True once the lock directory itself (not owner.json) is older than the
 * stale-age bound. mkdir sets this directory's mtime at creation, and it is
 * never touched again once owner.json (a fresh directory entry) — if ever
 * written — settles, so this is trustworthy even when owner.json itself
 * never made it to disk.
 */
async function isKimiCaptureLockDirStale(lockPath: string): Promise<boolean> {
  try {
    const dirStat = await statAsync(lockPath);
    return Date.now() - dirStat.mtimeMs > KIMI_CAPTURE_LOCK_STALE_AGE_MS;
  } catch {
    // The lock directory vanished between our failed mkdir and this stat —
    // the holder already released it; the next acquire attempt will succeed.
    return true;
  }
}

async function acquireKimiCaptureLock(lockPath: string): Promise<void> {
  await mkdirAsync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + KIMI_CAPTURE_LOCK_MAX_WAIT_MS;

  for (;;) {
    try {
      await mkdirAsync(lockPath, { mode: 0o700 });
      const owner: KimiCaptureLockOwner = { pid: process.pid, acquiredAt: new Date().toISOString() };
      // Atomic write: write to a per-process temp file, then rename into
      // place. rename() is atomic on POSIX, so owner.json is either fully
      // absent or fully valid — never a partial write left behind by a
      // process that died mid-write.
      const tmpPath = join(lockPath, `owner.${process.pid}.${Date.now()}.tmp`);
      try {
        await writeFileAsync(tmpPath, JSON.stringify(owner, null, 2), 'utf8');
        await renameAsync(tmpPath, join(lockPath, 'owner.json'));
      } catch (error) {
        try { await rmAsync(tmpPath, { force: true }); } catch { /* best effort */ }
        try { await rmAsync(lockPath, { recursive: true, force: true }); } catch { /* best effort */ }
        throw error;
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = await readKimiCaptureLockOwner(lockPath);
      if (owner.pid !== undefined) {
        if (isPidDead(owner.pid)) {
          // The process that held this lock is gone (crashed CLI invocation,
          // killed Deacon child, …) — reclaim rather than wait out the full
          // budget for a holder that will never release it.
          await rmAsync(lockPath, { recursive: true, force: true });
          continue;
        }
        // A confirmed-alive pid holds this lock — keep waiting; never
        // reclaim by age when liveness is actually known.
      } else if (await isKimiCaptureLockDirStale(lockPath)) {
        // No usable owner record (missing/corrupt/never durably written) and
        // the lock directory itself is old enough that no legitimate holder
        // could still be mid-capture — reclaim.
        await rmAsync(lockPath, { recursive: true, force: true });
        continue;
      }
    }

    if (Date.now() >= deadline) {
      throw new KimiCaptureLockTimeoutError(lockPath, KIMI_CAPTURE_LOCK_MAX_WAIT_MS);
    }
    await delay(KIMI_CAPTURE_LOCK_POLL_MS);
  }
}

async function releaseKimiCaptureLock(lockPath: string): Promise<void> {
  await rmAsync(lockPath, { recursive: true, force: true });
}

export async function withKimiSessionCaptureLock<T>(
  kimiHome: string,
  workspace: string,
  fn: () => Promise<T>,
  overdeckHome?: string,
): Promise<T> {
  const bucketKey = kimiSessionsRoot(kimiHome, workspace);
  const lockPath = kimiCaptureLockPath(bucketKey, overdeckHome);
  await acquireKimiCaptureLock(lockPath);
  try {
    return await fn();
  } finally {
    await releaseKimiCaptureLock(lockPath);
  }
}

/**
 * Launch one managed native Kimi session and persist the identity required by
 * the first-message context guard before any caller can deliver a prompt.
 * Fresh launches snapshot and capture a newly-created native session under the
 * per-workspace lock. Resumes pass `-S` at launcher construction time, reuse
 * that exact identity, and therefore do not wait for a new directory.
 */
export async function launchAndCaptureManagedKimiSession(options: {
  agentId: string;
  workspace: string;
  launch: () => Promise<void>;
  resumeSessionId?: string;
  kimiHome?: string;
  overdeckHome?: string;
  timeoutMs?: number;
}): Promise<string> {
  const kimiHome = options.kimiHome ?? kimiHomeDefault();
  return withKimiSessionCaptureLock(kimiHome, options.workspace, async () => {
    if (options.resumeSessionId) {
      await options.launch();
      recordKimiSessionCapture(options.agentId, options.resumeSessionId, options.workspace, options);
      return options.resumeSessionId;
    }

    let existingBefore = new Set<string>();
    try {
      existingBefore = new Set(await readdirAsync(kimiSessionsRoot(kimiHome, options.workspace)));
    } catch { /* fresh workspace bucket */ }

    await options.launch();
    const sessionId = await waitForNewKimiSessionAsync(
      kimiHome,
      options.workspace,
      existingBefore,
      options.timeoutMs,
    );
    if (!sessionId) throw new KimiCodeSpawnTimeout(options.agentId);
    recordKimiSessionCapture(options.agentId, sessionId, options.workspace, options);
    return sessionId;
  }, options.overdeckHome);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function pollUntilSessionGone(agentId: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await tmuxSessionExists(agentId))) return true;
    await delay(POLL_INTERVAL_MS);
  }
  return false;
}

export interface KimiCodeRuntimeOptions {
  readonly overdeckHome?: string;
  readonly kimiHome?: string;
  readonly execCommand?: (command: string) => Promise<{ readonly stdout: string }>;
  readonly prepareLaunch?: (model?: string) => Promise<{ readonly binaryPath: string; readonly pathExport: string }>;
  readonly listAgentStates?: () => AgentState[];
  readonly deliverMessage?: (
    agentId: string,
    message: string,
    preparedKimiContext?: import('./kimi-context-envelope.js').PreparedKimiMessage,
  ) => Promise<{ readonly ok: boolean; readonly failure?: string }>;
  /** Resolves the PTY supervisor script path. Defaults to resolvePtySupervisorScriptPath(). */
  readonly resolveSupervisorScriptPath?: () => string;
  /** Writes the PTY supervisor's auth token for an agent. Defaults to the real writePtyToken(). */
  readonly writePtyTokenFor?: (agentId: string) => Promise<string>;
  /** The backend a spawn launches into. Defaults to the host's (`resolveLaunchBackend`). */
  readonly resolveBackend?: () => Promise<TerminalBackend>;
}

export class KimiCodeRuntimeSync implements AgentRuntimeSync {
  readonly name = 'kimi-code' as const;
  private readonly overdeckHomeOverride: string | undefined;
  private readonly kimiHomeOverride: string | undefined;
  private readonly execCommand: (command: string) => Promise<{ readonly stdout: string }>;
  private readonly prepareLaunch: (model?: string) => Promise<{ readonly binaryPath: string; readonly pathExport: string }>;
  private readonly resolveAgentStates: () => AgentState[];
  private readonly deliverMessage: (
    agentId: string,
    message: string,
    preparedKimiContext?: import('./kimi-context-envelope.js').PreparedKimiMessage,
  ) => Promise<{ readonly ok: boolean; readonly failure?: string }>;
  private readonly resolveSupervisorScriptPath: () => string;
  private readonly writePtyTokenFor: (agentId: string) => Promise<string>;
  private readonly resolveBackend: () => Promise<TerminalBackend>;

  constructor(options: KimiCodeRuntimeOptions = {}) {
    this.overdeckHomeOverride = options.overdeckHome;
    this.kimiHomeOverride = options.kimiHome;
    this.execCommand = options.execCommand ?? (async (command) => execAsync(command));
    this.prepareLaunch = options.prepareLaunch ?? ((model) => prepareHarnessLaunch('kimi-code', { model }));
    this.resolveAgentStates = options.listAgentStates ?? (() => listAgentStates());
    this.deliverMessage = options.deliverMessage ?? ((agentId, message, preparedKimiContext) => (
      deliverAgentMessage(agentId, message, 'runtime:kimi-code', undefined, { preparedKimiContext })
    ));
    this.resolveSupervisorScriptPath = options.resolveSupervisorScriptPath ?? resolvePtySupervisorScriptPath;
    this.writePtyTokenFor = options.writePtyTokenFor ?? writePtyToken;
    this.resolveBackend = options.resolveBackend ?? resolveLaunchBackend;
  }

  getHarnessBehavior(): HarnessBehavior {
    return getRuntimeBehavior('kimi-code');
  }

  getSessionPath(agentId: string): string | null {
    const workspace = this.workspaceFor(agentId);
    if (!workspace) return null;
    return findKimiWirePath(this.kimiHome(), workspace, this.readSessionId(agentId));
  }

  getLastActivity(agentId: string): Date | null {
    const path = this.getSessionPath(agentId);
    if (!path) return null;
    try {
      return statSync(path).mtime;
    } catch {
      return null;
    }
  }

  getHeartbeat(agentId: string): Heartbeat | null {
    const lastActivity = this.getLastActivity(agentId);
    if (!lastActivity) return null;
    return {
      timestamp: lastActivity,
      agentId,
      source: 'jsonl',
      confidence: 'medium',
    };
  }

  getTokenUsage(agentId: string): TokenUsage | null {
    const path = this.getSessionPath(agentId);
    if (!path) return null;
    return parseKimiSession(path)?.usage ?? null;
  }

  getSessionCost(agentId: string): CostBreakdown | null {
    const path = this.getSessionPath(agentId);
    if (!path) return null;
    const parsed = parseKimiSession(path);
    if (!parsed) return null;
    return {
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      totalCost: parsed.cost_v2 ?? parsed.cost ?? 0,
      currency: 'USD',
    };
  }

  async sendMessage(agentId: string, message: string): Promise<void> {
    const result = await this.deliverMessage(agentId, message);
    if (!result.ok) {
      throw new Error(`Kimi Code agent ${agentId}: message delivery failed${result.failure ? ` (${result.failure})` : ''}`);
    }
  }

  async killAgent(agentId: string): Promise<void> {
    // Step 1: Ctrl-C the interactive TUI so it can wind down cleanly.
    try {
      await this.execCommand(`tmux -L ${shellQuote(getManagedTmuxSocketName())} send-keys -t ${shellQuote(agentId)} C-c 2>/dev/null || true`);
    } catch {
      // Best effort: the SIGTERM/SIGKILL ladder below still tears down the session.
    }
    if (await pollUntilSessionGone(agentId, 2_000)) return;

    // Step 2: SIGTERM the pane's process group.
    let panePid: string | null = null;
    try {
      const { stdout } = await this.execCommand(
        `tmux -L ${shellQuote(getManagedTmuxSocketName())} list-panes -t ${shellQuote(agentId)} -F '#{pane_pid}' 2>/dev/null`,
      );
      panePid = stdout.trim() || null;
      if (panePid) {
        await this.execCommand(`kill -TERM -- -${panePid} 2>/dev/null || kill -TERM ${panePid} 2>/dev/null || true`);
      }
    } catch {
      // Best effort: the remaining kill ladder still tears down the tmux session.
    }
    if (await pollUntilSessionGone(agentId, 5_000)) return;

    // Step 3: SIGKILL, then fall back to tmux kill-session outright.
    if (panePid) {
      try {
        await this.execCommand(`kill -KILL -- -${panePid} 2>/dev/null || kill -KILL ${panePid} 2>/dev/null || true`);
      } catch {
        // Best effort: tmuxKillSession below removes any remaining session.
      }
    }
    if (await tmuxSessionExists(agentId)) await tmuxKillSession(agentId);
  }

  async spawnAgent(config: SpawnConfig): Promise<Agent> {
    const { pathExport } = await this.prepareLaunch(config.model);
    const model = config.model ?? '';

    const bucketDir = kimiSessionsRoot(this.kimiHome(), config.workspace);
    let existingBefore = new Set<string>();
    try {
      existingBefore = new Set(readdirSync(bucketDir));
    } catch {
      // Bucket doesn't exist yet — every session dir that appears is new.
    }

    // PAN-3936: the PTY supervisor is kimi's delivery path on tmux and on Herdr,
    // where the pane is pane-bound and `agent.prompt` cannot reach it. Its tier
    // of deliverAgentMessage requires BOTH the pty-<id>.sock (created when the
    // supervisor process binds it) AND a readable pty-token it authenticates
    // requests against — write the token and resolve the real,
    // package/desktop-safe script path (not a hardcoded dist/ literal, which
    // silently breaks under desktop packaging or a mid-reload generation,
    // PAN-3172) before the pane exists.
    mkdirSync(join(this.home(), 'agents', config.agentId), { recursive: true });
    const backend = await this.resolveBackend();
    const useSupervisor = runtimeUsesSupervisor('kimi-code', backend);
    const supervisorScriptPath = useSupervisor ? this.resolveSupervisorScriptPath() : undefined;
    if (useSupervisor) await this.writePtyTokenFor(config.agentId);

    const launcherContent = generateLauncherScript({
      ...(await runtimeLaunchIsolation(config, 'kimi-code')), // PAN-5754 WI-29
      role: 'work',
      workingDir: config.workspace, workspaceEnv: await launchWorkspaceEnv(config.workspace),
      harness: 'kimi-code',
      kimiCodeModel: model,
      kimiCodeEffort: resolveEffort({ explicit: config.effort, model, harness: 'kimi-code' }).effort,
      kimiCodeYolo: true,
      extraEnvExports: [pathExport],
      overdeckEnv: { agentId: config.agentId },
      gitGuardMode: relaunchGitGuardMode(config.agentId),
      setTerminalEnv: true,
      useSupervisor,
      supervisorScriptPath,
      unsetProviderEnv: true,
      kimiContextDelivery: 'initial-message',
      appendSystemPromptFiles: await claudeSystemPromptFiles(config.workspace, 'kimi-code'),
    });
    const launcherScript = this.agentPath(config.agentId, 'launcher.sh');
    await writeLauncherScriptAtomic(launcherScript, launcherContent); // PAN-5720: a fresh 0700 temp file renamed into place; never new content under an old mode.

    let pane: AgentPaneRef | null = null;
    try {
      // Readiness is the new session directory under the kimi home, not the
      // pane's text, so it holds on Herdr, where a full-screen TUI reads empty.
      pane = await launchRuntimePane({
        agentId: config.agentId,
        workspace: config.workspace,
        harness: 'kimi-code',
        model,
        launcherScript,
        env: config.env,
        backend,
        state: getAgentState(config.agentId),
        saveState: saveAgentStateSync,
      });
      const sessionId = await this.waitForNewSessionId(config.workspace, existingBefore);
      if (!sessionId) throw new KimiCodeSpawnTimeout(config.agentId);
      this.writeSessionId(config.agentId, sessionId);
      this.markSupervisorEnabled(config.agentId, useSupervisor);

      const initialMessage = await prepareKimiMessage(
        config.agentId,
        config.workspace,
        config.prompt ?? '',
        { sessionId, overdeckHome: this.home() },
      );
      const delivery = await this.deliverMessage(config.agentId, initialMessage.message, initialMessage);
      if (!delivery.ok) {
        throw new Error(
          `Kimi Code agent ${config.agentId}: initial context delivery failed`
          + (delivery.failure ? ` (${delivery.failure})` : ''),
        );
      }
      markKimiContextDelivered(config.agentId, initialMessage);

      return {
        id: config.agentId,
        sessionId,
        runtime: 'kimi-code',
        model,
        workspace: config.workspace,
        startedAt: new Date(),
      };
    } catch (error) {
      await closeBackendPane(pane);
      if (await tmuxSessionExists(config.agentId)) await tmuxKillSession(config.agentId);
      throw error;
    }
  }

  listSessions(workspace?: string): Session[] {
    const sessions: Session[] = [];
    for (const state of this.resolveAgentStates()) {
      if (state.harness !== 'kimi-code') continue;
      if (workspace && state.workspace !== workspace) continue;

      const sessionId = this.readSessionId(state.id);
      if (!sessionId) continue;

      const sessionPath = findKimiWirePath(this.kimiHome(), state.workspace, sessionId);
      let lastActivity: Date;
      try {
        lastActivity = statSync(sessionPath ?? '').mtime;
      } catch {
        continue;
      }

      sessions.push({
        id: sessionId,
        agentId: state.id,
        workspace: state.workspace,
        model: state.model ?? '',
        startedAt: new Date(state.startedAt),
        lastActivity,
        tokenUsage: { inputTokens: 0, outputTokens: 0 },
      });
    }
    return sessions;
  }

  async isRunning(agentId: string): Promise<boolean> {
    return isRuntimeAgentAlive(agentId, this.name);
  }

  private home(): string {
    return this.overdeckHomeOverride ?? getOverdeckHome();
  }

  private kimiHome(): string {
    return this.kimiHomeOverride ?? kimiHomeDefault();
  }

  private agentPath(agentId: string, file: string): string {
    return join(this.home(), 'agents', agentId, file);
  }

  private workspaceFor(agentId: string): string | null {
    return getAgentState(agentId)?.workspace ?? null;
  }

  private readSessionId(agentId: string): string | null {
    try {
      return readFileSync(this.agentPath(agentId, 'kimi-session-id'), 'utf-8').trim() || null;
    } catch {
      return null;
    }
  }

  private writeSessionId(agentId: string, sessionId: string): void {
    const workspace = this.workspaceFor(agentId);
    if (!workspace) {
      writeKimiSessionId(agentId, sessionId, this.home());
      return;
    }
    recordKimiSessionCapture(agentId, sessionId, workspace, { kimiHome: this.kimiHome(), overdeckHome: this.home() });
  }

  /**
   * Best-effort: record on the persisted agent state whether this launch is
   * supervised, so the delivery tiers and prepareSupervisorForRelaunch
   * (supervisor-channels.ts) match what actually runs. A no-op when no state
   * has been saved for this agent yet (some callers of this adapter's
   * spawnAgent create state afterward).
   */
  private markSupervisorEnabled(agentId: string, enabled: boolean): void {
    const state = getAgentState(agentId);
    if (!state) return;
    if (enabled) state.supervisorEnabled = true;
    else if (state.supervisorEnabled === undefined) return;
    else delete state.supervisorEnabled;
    saveAgentStateSync(state);
  }

  private async waitForNewSessionId(workspace: string, existingBefore: Set<string>): Promise<string | null> {
    return waitForNewKimiSession(this.kimiHome(), workspace, existingBefore);
  }
}

export function createKimiCodeRuntime(options: KimiCodeRuntimeOptions = {}): KimiCodeRuntimeSync {
  return new KimiCodeRuntimeSync(options);
}
