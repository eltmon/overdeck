/**
 * Health Monitoring System (Deacon Pattern)
 *
 * Implements stuck detection and auto-recovery with cooldown:
 * - Default ping timeout: 30 seconds
 * - Default consecutive failures: 3
 * - Default cooldown: 5 minutes
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Effect, Data } from 'effect';
import { AGENTS_DIR } from './paths.js';
import { recoverAgent, stopAgent, getAgentState, getAgentRuntimeStateSync } from './agents.js';
import { listSessionNames } from './tmux.js';
import { getAgentEffectiveLastActivityMs, isAlive, isConfirmedDead, type LivenessVerdict } from './agents/liveness.js';
import { isNeverStarted, neverStartedReason } from './agents/never-started.js';
// PAN-4595: loading the runtime registry registers the transcript-heartbeat
// lookup with liveness.ts (which cannot import the registry itself — that
// closes a cycle). Without it a CLI process sees no activity for a Herdr
// agent (empty runtime mirror, no tmux window_activity) and calls it stuck.
import './runtimes/index.js';

/** A health-monitor operation (ping, classify, recover) failed unexpectedly. */
class HealthError extends Data.TaggedError('HealthError')<{
  readonly agentId: string;
  readonly operation: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

// Deacon pattern defaults
export const DEFAULT_PING_TIMEOUT_MS = 30 * 1000; // 30 seconds
export const DEFAULT_CONSECUTIVE_FAILURES = 3;
export const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_CHECK_INTERVAL_MS = 30 * 1000; // 30 seconds

export interface AgentHealth {
  agentId: string;
  /** `never-started` (PAN-6792): pane up, kickoff never delivered; the deacon resubmits it, so it never counts as a failure. */
  status: 'healthy' | 'warning' | 'stuck' | 'dead' | 'stopped' | 'absent' | 'never-started';
  lastActivity?: string;
  lastPing?: string;
  lastPingResponse?: string;
  consecutiveFailures: number;
  lastForceKill?: string;
  forceKillCount: number;
  recoveryCount: number;
  inCooldown: boolean;
  reason?: string;
}

export interface HealthConfig {
  pingTimeoutMs: number;
  consecutiveFailures: number;
  cooldownMs: number;
  checkIntervalMs: number;
}

function getHealthFile(agentId: string): string {
  return join(AGENTS_DIR, agentId, 'health.json');
}

/**
 * Get or create health record for an agent
 */
function defaultAgentHealth(agentId: string): AgentHealth {
  return {
    agentId,
    status: 'healthy',
    consecutiveFailures: 0,
    forceKillCount: 0,
    recoveryCount: 0,
    inCooldown: false,
  };
}

export function getAgentHealth(agentId: string): AgentHealth {
  const healthFile = getHealthFile(agentId);

  const defaultHealth = defaultAgentHealth(agentId);

  if (existsSync(healthFile)) {
    try {
      const stored = JSON.parse(readFileSync(healthFile, 'utf-8'));
      return { ...defaultHealth, ...stored };
    } catch {}
  }

  return defaultHealth;
}

/**
 * Save health record for an agent
 */
function saveAgentHealth(health: AgentHealth): void {
  const dir = join(AGENTS_DIR, health.agentId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(getHealthFile(health.agentId), JSON.stringify(health, null, 2));
}

/**
 * Backend-aware liveness (#4109): `true` alive, `false` confirmed dead, `null`
 * unknown (the probe could not answer). A bare tmux `has-session` read every
 * Herdr agent as dead, and three dead pings force-kill and respawn an agent.
 * Never rejects.
 */
async function isAgentAlive(agentId: string): Promise<{ alive: boolean | null; verdict: LivenessVerdict }> {
  const verdict = await isAlive(agentId).catch(
    (): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' }),
  );
  if (verdict.alive) return { alive: true, verdict };
  return { alive: isConfirmedDead(verdict) ? false : null, verdict };
}

async function pingAgentBody(
  agentId: string,
  config: HealthConfig = {
    pingTimeoutMs: DEFAULT_PING_TIMEOUT_MS,
    consecutiveFailures: DEFAULT_CONSECUTIVE_FAILURES,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    checkIntervalMs: DEFAULT_CHECK_INTERVAL_MS,
  }
): Promise<AgentHealth> {
  const state = getAgentState(agentId);
  const runtime = getAgentRuntimeStateSync(agentId);
  // #6414: a record-less agent id (never started, or already cleaned up) has
  // no health.json of its own to read or write — getAgentHealth would read
  // (or leave behind) a phantom file for a work agent that doesn't exist yet.
  const hasRecord = state !== null || runtime !== null;
  const health = hasRecord ? getAgentHealth(agentId) : defaultAgentHealth(agentId);
  const now = new Date();
  health.lastPing = now.toISOString();

  const { alive, verdict } = await isAgentAlive(agentId);

  if (!hasRecord && alive !== true) {
    health.status = 'absent';
    health.reason = 'No agent state: never started, or already cleaned up';
    console.log(`[health] ${agentId} classified as absent`);
    return health;
  }

  const runtimeLastActivity = runtime?.lastActivity ? new Date(runtime.lastActivity) : null;
  const stateLastActivity = state?.lastActivity ? new Date(state.lastActivity) : null;
  // PAN-3546: prefer the effective activity resolver (runtime mirror + tmux
  // window_activity + runtime heartbeat) — the same oracle the deacon's
  // stuck-remediation uses. The raw runtime/state lastActivity fields refresh
  // only through activity-hook paths that textless transcripts (GPT via
  // CLIProxy emit thinking/tool_use blocks only) never fire, so the weak read
  // froze at spawn and classified a hard-at-work agent stuck (agent-pan-3511,
  // 2026-08-04: 213 min "no activity" while its transcript grew 8MB).
  const effectiveLastActivityMs = getAgentEffectiveLastActivityMs(agentId);
  const lastActivity = effectiveLastActivityMs !== null
    ? new Date(effectiveLastActivityMs)
    : (runtimeLastActivity ?? stateLastActivity);
  health.lastActivity = lastActivity?.toISOString();
  health.reason = undefined;

  if (state?.status === 'stopped' || runtime?.state === 'stopped') {
    health.status = 'stopped';
    health.consecutiveFailures = 0;
    health.reason = 'Agent was intentionally stopped';
  } else if (alive === null) {
    // Unknown is not dead: never count it toward the force-kill threshold.
    health.status = 'warning';
    health.reason = 'Liveness unknown (terminal backend did not answer)';
  } else if (!alive && state?.status === 'starting' && !state?.paneId && !verdict.alive && verdict.reason === 'no-session') {
    // spawnClaimedAgent saves a starting record before launchAgentPane runs,
    // so a no-session verdict with no pane recorded yet is a launch in
    // flight, not a dead agent. Once a pane exists (state.paneId is set),
    // launchWorkSession has run: a dead verdict from here on is a real
    // failure (e.g. the pane exited, 'pane-dead') and must still count
    // toward the force-kill threshold — status stays stuck at 'starting'
    // until spawn finishes, and the deacon's dead-agent settle would
    // otherwise never see it.
    health.status = 'warning';
    health.reason = 'Launch pending: the agent is starting and has no session yet';
  } else if (!alive) {
    health.status = 'dead';
    health.consecutiveFailures++;
    health.reason = 'agent terminal session is not running';
  } else if (runtime?.state === 'waiting-on-human') {
    health.status = 'warning';
    health.consecutiveFailures = 0;
    health.reason = runtime.waitingNotification || runtime.waitingReason || 'Waiting for human input';
    health.lastPingResponse = now.toISOString();
  } else if (state && await isNeverStarted(state, now.getTime())) {
    // PAN-6792: before the activity checks — pane activity at spawn is not a turn.
    health.status = 'never-started';
    health.consecutiveFailures = 0;
    health.reason = neverStartedReason(state, now.getTime());
    health.lastPingResponse = now.toISOString();
  } else if (lastActivity) {
    const ageMs = now.getTime() - lastActivity.getTime();
    const ageMinutes = ageMs / (1000 * 60);

    if (ageMinutes > 30) {
      health.status = 'stuck';
      health.consecutiveFailures++;
      health.reason = `No activity for ${Math.round(ageMinutes)} minutes`;
    } else if (ageMinutes > 15) {
      health.status = 'warning';
      health.reason = `Low activity for ${Math.round(ageMinutes)} minutes`;
    } else {
      health.status = 'healthy';
      health.consecutiveFailures = 0;
      health.reason = undefined;
    }

    health.lastPingResponse = now.toISOString();
  } else {
    health.status = 'healthy';
    health.consecutiveFailures = 0;
    health.reason = alive ? 'Session alive, no activity timestamp available' : undefined;
    if (alive) {
      health.lastPingResponse = now.toISOString();
    }
  }

  console.log(
    `[health] ${agentId} classified as ${health.status}`
      + ` alive=${alive}`
      + ` state=${state?.status ?? 'none'}`
      + ` runtime=${runtime?.state ?? 'none'}`
      + ` lastActivity=${health.lastActivity ?? 'none'}`
      + (health.reason ? ` reason=${health.reason}` : '')
  );

  if (health.lastForceKill) {
    const timeSinceKill = Date.now() - new Date(health.lastForceKill).getTime();
    health.inCooldown = timeSinceKill < config.cooldownMs;
  } else {
    health.inCooldown = false;
  }

  if (hasRecord) saveAgentHealth(health);
  return health;
}

async function handleStuckAgentBody(
  agentId: string,
  config: HealthConfig = {
    pingTimeoutMs: DEFAULT_PING_TIMEOUT_MS,
    consecutiveFailures: DEFAULT_CONSECUTIVE_FAILURES,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    checkIntervalMs: DEFAULT_CHECK_INTERVAL_MS,
  }
): Promise<{ action: 'recovered' | 'cooldown' | 'skipped'; reason: string }> {
  const health = getAgentHealth(agentId);

  // Check if failures meet threshold
  if (health.consecutiveFailures < config.consecutiveFailures) {
    return {
      action: 'skipped',
      reason: `Only ${health.consecutiveFailures} failures (need ${config.consecutiveFailures})`,
    };
  }

  // Check cooldown
  if (health.lastForceKill) {
    const timeSinceKill = Date.now() - new Date(health.lastForceKill).getTime();
    if (timeSinceKill < config.cooldownMs) {
      const remainingMs = config.cooldownMs - timeSinceKill;
      const remainingMin = Math.ceil(remainingMs / (1000 * 60));
      return {
        action: 'cooldown',
        reason: `In cooldown (${remainingMin}m remaining)`,
      };
    }
  }

  // Force kill the agent
  try {
    await Effect.runPromise(stopAgent(agentId));
  } catch {}

  // Record the force kill
  health.lastForceKill = new Date().toISOString();
  health.forceKillCount++;
  health.consecutiveFailures = 0;
  health.status = 'dead';
  health.inCooldown = true;
  saveAgentHealth(health);

  // Attempt recovery
  try {
    const recovered = await recoverAgent(agentId);
    if (recovered) {
      health.status = 'healthy';
      health.recoveryCount++;
      saveAgentHealth(health);
      return { action: 'recovered', reason: 'Force killed and respawned' };
    }
  } catch {}

  return { action: 'recovered', reason: 'Force killed (respawn failed)' };
}

async function runHealthCheckBody(
  config: HealthConfig = {
    pingTimeoutMs: DEFAULT_PING_TIMEOUT_MS,
    consecutiveFailures: DEFAULT_CONSECUTIVE_FAILURES,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    checkIntervalMs: DEFAULT_CHECK_INTERVAL_MS,
  }
): Promise<{
  checked: number;
  healthy: number;
  warning: number;
  stuck: number;
  dead: number;
  recovered: string[];
}> {
  const results = {
    checked: 0,
    healthy: 0,
    warning: 0,
    stuck: 0,
    dead: 0,
    recovered: [] as string[],
  };

  // Get all agent sessions
  let sessions: string[] = [];
  try {
    sessions = (await Effect.runPromise(listSessionNames()))
      .filter((s) => s.startsWith('agent-'));
  } catch {}

  // Also check agents dir for crashed agents
  if (existsSync(AGENTS_DIR)) {
    const { readdirSync } = await import('fs');
    const dirs = readdirSync(AGENTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('agent-'))
      .map((d) => d.name);

    for (const dir of dirs) {
      if (!sessions.includes(dir)) {
        sessions.push(dir);
      }
    }
  }

  // Check each agent
  for (const agentId of sessions) {
    results.checked++;

    const health = await Effect.runPromise(pingAgent(agentId, config));

    switch (health.status) {
      case 'healthy':
        results.healthy++;
        break;
      case 'warning':
        results.warning++;
        break;
      case 'stuck':
        results.stuck++;
        // Handle stuck agent
        const result = await Effect.runPromise(handleStuckAgent(agentId, config));
        if (result.action === 'recovered') {
          results.recovered.push(agentId);
        }
        break;
      case 'dead':
        results.dead++;
        // Handle dead agent
        const deadResult = await Effect.runPromise(handleStuckAgent(agentId, config));
        if (deadResult.action === 'recovered') {
          results.recovered.push(agentId);
        }
        break;
      case 'never-started':
        // PAN-6792: the deacon's recoverNeverStartedWorkAgents resubmits the kickoff; a stop here would race it.
        results.warning++;
        break;
      case 'stopped':
        break;
      case 'absent':
        break;
    }
  }

  return results;
}

/**
 * Start the health monitoring daemon
 * Returns a stop function
 */
export function startHealthDaemon(
  config: HealthConfig = {
    pingTimeoutMs: DEFAULT_PING_TIMEOUT_MS,
    consecutiveFailures: DEFAULT_CONSECUTIVE_FAILURES,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    checkIntervalMs: DEFAULT_CHECK_INTERVAL_MS,
  },
  onCheck?: (results: Awaited<ReturnType<typeof runHealthCheckBody>>) => void
): () => void {
  let running = true;

  const runLoop = async () => {
    while (running) {
      try {
        const results = await Effect.runPromise(runHealthCheck(config));
        if (onCheck) {
          onCheck(results);
        }
      } catch (error) {
        console.error('Health check error:', error);
      }

      // Wait for next interval
      await new Promise((resolve) => setTimeout(resolve, config.checkIntervalMs));
    }
  };

  // Start the loop
  runLoop();

  // Return stop function
  return () => {
    running = false;
  };
}

/**
 * Format health status for display
 */
export function formatHealthStatus(health: AgentHealth): string {
  const statusIcons: Record<AgentHealth['status'], string> = {
    healthy: '\u2705',
    warning: '\u26a0\ufe0f',
    stuck: '\u{1f7e0}',
    dead: '\u274c',
    stopped: '\u23f9\ufe0f',
    absent: '\u2796',
    'never-started': '\u{1f534}',
  };

  const lines: string[] = [
    `${statusIcons[health.status]} ${health.agentId}: ${health.status.toUpperCase()}`,
  ];

  if (health.lastActivity) {
    lines.push(`  Last activity: ${health.lastActivity}`);
  }

  if (health.lastPing) {
    lines.push(`  Last ping: ${health.lastPing}`);
  }

  if (health.reason) {
    lines.push(`  Reason: ${health.reason}`);
  }

  if (health.consecutiveFailures > 0) {
    lines.push(`  Consecutive failures: ${health.consecutiveFailures}`);
  }

  if (health.forceKillCount > 0) {
    lines.push(`  Force kills: ${health.forceKillCount}`);
  }

  if (health.recoveryCount > 0) {
    lines.push(`  Recoveries: ${health.recoveryCount}`);
  }

  if (health.inCooldown) {
    lines.push(`  Status: IN COOLDOWN`);
  }

  return lines.join('\n');
}

// ─── Effect API ───────────────────────────────────────────────────────────────

const healthCatch = (agentId: string, operation: string) => (cause: unknown) =>
  new HealthError({
    agentId,
    operation,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

/**
 * Effect-native pingAgent — full classify + persist cycle.
 * Fails with HealthError if classification throws (e.g. tmux capture-pane fails
 * outside the swallowed branches).
 */
export const pingAgent = (
  agentId: string,
  config?: HealthConfig,
): Effect.Effect<AgentHealth, HealthError> =>
  Effect.tryPromise({
    try: () => (config ? pingAgentBody(agentId, config) : pingAgentBody(agentId)),
    catch: healthCatch(agentId, 'pingAgent'),
  });

/** Effect-native handleStuckAgent — stop + recover with cooldown gates. */
export const handleStuckAgent = (
  agentId: string,
  config?: HealthConfig,
): Effect.Effect<{ action: 'recovered' | 'cooldown' | 'skipped'; reason: string }, HealthError> =>
  Effect.tryPromise({
    try: () => (config ? handleStuckAgentBody(agentId, config) : handleStuckAgentBody(agentId)),
    catch: healthCatch(agentId, 'handleStuckAgent'),
  });

/** Effect-native runHealthCheck — single sweep of all agents. */
export const runHealthCheck = (
  config?: HealthConfig,
): Effect.Effect<
  {
    checked: number;
    healthy: number;
    warning: number;
    stuck: number;
    dead: number;
    recovered: string[];
  },
  HealthError
> =>
  Effect.tryPromise({
    try: () => (config ? runHealthCheckBody(config) : runHealthCheckBody()),
    catch: healthCatch('*', 'runHealthCheck'),
  });
