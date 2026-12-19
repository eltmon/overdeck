/** Cloister service: core monitoring for all running agents. */
import type { HealthState } from '../runtimes/types.js';
import type { CloisterConfig } from './config.js';
import type { AgentHealth } from './health.js';
import { getCloisterEventStore, type CloisterEventStore } from './event-store-provider.js';
import { loadCloisterConfigSync } from './config.js';
// PAN-378: initializeEnabledSpecialists removed — per-project ephemeral specialists
// are spawned on-demand, no global initialization needed.
import { getGlobalRegistry } from '../runtimes/index.js';
import { listRunningAgents, stopAgent, getAgentState, getAgentRuntimeStateSync, saveAgentRuntimeState } from '../agents.js';
import { listLiveAgentIds } from '../terminal-backends/inventory.js';
import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import {
  isCloisterSpawnsPaused,
  setCloisterSpawnsPaused,
  setDeaconGloballyPaused,
  setFlywheelGloballyPaused,
} from '../overdeck/control-settings.js';
import type { TriggerDetection } from './triggers.js';
import type { HandoffResult } from './handoff.js';
import type { CostAlert } from './cost-monitor.js';
import { getTodayCostSummary } from '../overdeck/cost-sync.js';
import type { SessionRotationResult } from './session-rotation.js';
// PAN-3917 W4: deacon.ts (~60 patrol routines, record-plane writes) is
// deleted. Its patrol loop is replaced by deacon-lite's four
// observe-and-nudge routines plus the host-hygiene scheduler, and the status
// surface shrinks to what deacon-lite actually knows: is the loop running,
// when did it last run, and did it error.
import {
  getDeaconLiteStatus,
  isDeaconLiteRunning,
  startDeaconLite,
  stopDeaconLite,
  type DeaconLiteStatus,
} from './deacon-lite.js';
import { startHygieneScheduler, stopHygieneScheduler } from './hygiene-scheduler.js';
import { OVERDECK_HOME } from '../paths.js';
import { existsSync, writeFileSync, unlinkSync, readFileSync, readdirSync } from 'fs';
import { rm } from 'fs/promises';
import { join } from 'path';
import { AGENTS_DIR } from '../paths.js';
import { Effect } from 'effect';
import { emitActivityEntry } from '../activity-logger.js';
import { handleCloisterDomainEvent, parseSpecialistAgentSession } from './service-reactive.js';
import {
  checkHandoffTriggers,
  checkCostAlerts,
  checkSpecialistRotations,
  mapHeartbeatSource,
  performHealthCheck,
  recordHealthEvent,
  type HealthEvent, type HealthHost,
} from './service-health.js';
import { checkForMassDeaths as checkForMassDeathsWithHost, handleAgentCrash as handleAgentCrashWithHost, killAgent as killAgentWithHost, pauseSpawns as pauseSpawnsWithHost, pokeAgent as pokeAgentWithHost, pokeAgentWithEscalation as pokeAgentWithEscalationWithHost, progressFingerprint as progressFingerprintWithHost, restartAgent as restartAgentWithHost, type CrashEvent, type CrashHost } from './service-crash.js';
import { getAllAgentHealth as getAllAgentHealthWithHost, getServiceAgentHealth, type CloisterStatus, type StatusHost } from './service-status.js';
export {
  handleCloisterDomainEvent,
  issueStateChangeFromDomainEvent,
  onIssueStateChange,
  parseSpecialistAgentSession,
  stateToRole,
} from './service-reactive.js';
export type { CloisterDomainEventLike, ReactiveIssueState } from './service-reactive.js';
export type { CloisterStatus } from './service-status.js';
export { nonRestartableReason } from './service-crash.js';

// State file for cross-process communication
const CLOISTER_STATE_FILE = join(OVERDECK_HOME, 'cloister.state');
const LEGACY_SPECIALISTS_DIR = join(OVERDECK_HOME, 'specialists');

async function cleanupLegacySpecialistsDirectory(): Promise<void> {
  await rm(LEGACY_SPECIALISTS_DIR, { recursive: true, force: true });
}

export { getCloisterEventStore, setCloisterEventStoreProvider } from './event-store-provider.js';

/**
 * Write Cloister running state to file for cross-process visibility
 */
function writeStateFile(running: boolean, pid?: number): void {
  try {
    if (running) {
      writeFileSync(CLOISTER_STATE_FILE, JSON.stringify({
        running: true,
        pid: pid || process.pid,
        startedAt: new Date().toISOString(),
      }));
    } else {
      if (existsSync(CLOISTER_STATE_FILE)) {
        unlinkSync(CLOISTER_STATE_FILE);
      }
    }
  } catch (error) {
    // Non-fatal - state file is for convenience
    console.warn('Failed to write Cloister state file:', error);
  }
}

/**
 * Read Cloister running state from file
 */
export function readCloisterStateFile(): { running: boolean; pid?: number; startedAt?: string } {
  try {
    if (existsSync(CLOISTER_STATE_FILE)) {
      const data = JSON.parse(readFileSync(CLOISTER_STATE_FILE, 'utf-8'));
      // Verify the process is still running
      if (data.pid) {
        try {
          process.kill(data.pid, 0); // Signal 0 checks if process exists
          return data;
        } catch {
          // Process doesn't exist - clean up stale state file
          unlinkSync(CLOISTER_STATE_FILE);
          return { running: false };
        }
      }
      return data;
    }
  } catch {
    // State file doesn't exist or is corrupted
  }
  return { running: false };
}

/**
 * Agent crash tracker for auto-restart
 */
interface AgentCrashTracker {
  agentId: string;
  crashCount: number;
  lastCrash: Date;
  nextRetryAt?: Date;
  gaveUp: boolean;
}

/**
 * Cloister service event
 */
export type CloisterEvent =
  | { type: 'started' }
  | { type: 'stopped' }
  | { type: 'health_check'; agentHealths: AgentHealth[] }
  | { type: 'agent_warning'; agentId: string; health: AgentHealth }
  | { type: 'agent_stuck'; agentId: string; health: AgentHealth }
  | { type: 'poked_agent'; agentId: string }
  | { type: 'killed_agent'; agentId: string }
  | { type: 'agent_crashed'; agentId: string; crashCount: number }
  | { type: 'agent_restarting'; agentId: string; crashCount: number; backoffSeconds: number }
  | { type: 'agent_restart_failed'; agentId: string; crashCount: number; error: string }
  | { type: 'agent_gave_up'; agentId: string; maxRetries: number }
  | { type: 'mass_death_detected'; deathCount: number; windowSeconds: number }
  | { type: 'spawn_paused'; reason: string }
  | { type: 'spawn_resumed' }
  | { type: 'cost_alert'; alert: CostAlert }
  | { type: 'session_rotated'; specialistName: string; result: SessionRotationResult }
  | { type: 'handoff_triggered'; agentId: string; trigger: TriggerDetection }
  | { type: 'handoff_completed'; agentId: string; result: HandoffResult }
  | { type: 'emergency_stop'; killedAgents: string[]; unconfirmedAgents: string[] }
  | { type: 'error'; error: Error };

/**
 * Cloister service event listener
 */
export type CloisterEventListener = (event: CloisterEvent) => void;

/**
 * Cloister Service
 *
 * Monitors agent health and performs auto-actions.
 */
export class CloisterService {
  private running: boolean = false;
  private starting: boolean = false;
  private checkInterval: NodeJS.Timeout | null = null;
  private lastCheck: Date | null = null;
  private config: CloisterConfig;
  private listeners: CloisterEventListener[] = [];
  private previousStates: Map<string, HealthState> = new Map();
  private crashTrackers: Map<string, AgentCrashTracker> = new Map();
  private previousRunningAgents: Set<string> = new Set();
  private deathTimestamps: Date[] = []; // Rolling window of agent death times
  private spawnsPaused: boolean = false;
  private healthCheckCount: number = 0;
  private lastPokeTimestamps: Map<string, number> = new Map(); // agentId → last poke timestamp (ms)
  // PAN-2452 (idle-alive): progress fingerprint at last poke → consecutive
  // ineffective-poke count. A poke that changes neither the workspace HEAD nor
  // the pane content did nothing; escalating beats poking forever.
  private pokeProgress: Map<string, { fingerprint: string; ineffective: number }> = new Map();
  private activeCostAlertKeys: Set<string> = new Set(); // cost-alert dedupe — see checkCostAlerts
  private domainEventUnsubscribe: (() => void) | null = null;
  private eventStore: CloisterEventStore | null = null;

  constructor(config?: CloisterConfig) {
    this.config = config || loadCloisterConfigSync();
  }

  private healthHost(): HealthHost {
    const service = this;
    return {
      get previousRunningAgents() { return service.previousRunningAgents; },
      set previousRunningAgents(value: Set<string>) { service.previousRunningAgents = value; },
      get config() { return service.config; },
      get healthCheckCount() { return service.healthCheckCount; },
      set healthCheckCount(value: number) { service.healthCheckCount = value; },
      get lastCheck() { return service.lastCheck; },
      set lastCheck(value: Date | null) { service.lastCheck = value; },
      get lastPokeTimestamps() { return service.lastPokeTimestamps; },
      get pokeProgress() { return service.pokeProgress; },
      get previousStates() { return service.previousStates; },
      get activeCostAlertKeys() { return service.activeCostAlertKeys; },
      handleAgentCrash: (agentId: string) => service.handleAgentCrash(agentId),
      recordHealthEvent: (health: AgentHealth) => service.recordHealthEvent(health),
      emit: (event: HealthEvent) => service.emit(event),
      pokeAgent: (agentId: string) => service.pokeAgent(agentId),
      killAgent: (agentId: string) => service.killAgent(agentId),
      checkHandoffTriggers: (agentHealths: AgentHealth[]) => service.checkHandoffTriggers(agentHealths),
      checkCostAlerts: (agentIds: string[]) => service.checkCostAlerts(agentIds),
      checkSpecialistRotations: () => service.checkSpecialistRotations(),
      mapHeartbeatSource: (source: string) => service.mapHeartbeatSource(source),
    };
  }

  private crashHost(): CrashHost {
    const service = this;
    return {
      get config() { return service.config; },
      get crashTrackers() { return service.crashTrackers; },
      get deathTimestamps() { return service.deathTimestamps; },
      set deathTimestamps(value: Date[]) { service.deathTimestamps = value; },
      get spawnsPaused() { return service.spawnsPaused; },
      set spawnsPaused(value: boolean) { service.spawnsPaused = value; },
      get pokeProgress() { return service.pokeProgress; },
      get eventStore() { return service.eventStore; },
      progressFingerprint: (agentId: string) => service.progressFingerprint(agentId),
      pokeAgentWithEscalation: (agentId: string) => service.pokeAgentWithEscalation(agentId),
      checkForMassDeaths: () => service.checkForMassDeaths(),
      pauseSpawns: (reason: string) => service.pauseSpawns(reason),
      emit: (event: CrashEvent) => service.emit(event),
    };
  }

  private statusHost(): StatusHost {
    const service = this;
    return {
      get lastCheck() { return service.lastCheck; },
      get config() { return service.config; },
      isRunning: () => service.isRunning(),
    };
  }

  private getDashboardApiUrl(): string {
    // Cloister always runs in-process with the dashboard, so it must talk to
    // its own loopback — never to a public DASHBOARD_URL like https://overdeck.localhost,
    // which would round-trip through Traefik+TLS and fail validation from inside
    // Node (PAN-845). Use 127.0.0.1 explicitly to avoid the IPv6-first /etc/hosts
    // trap (PAN-841): undici-based fetch connects to [::1] and hangs because the
    // dashboard listens on the IPv4 wildcard.
    return `http://127.0.0.1:${process.env.API_PORT || process.env.PORT || '3011'}`;
  }

  /**
   * Start the Cloister service
   */
  async start(): Promise<void> {
    if (this.running || this.starting) {
      console.warn('Cloister is already running');
      return;
    }
    this.starting = true;

    console.log('🔔 Starting Cloister agent watchdog...');

    try {
      await cleanupLegacySpecialistsDirectory();
      console.log('  ✓ Removed legacy ~/.overdeck/specialists directory');
    } catch (error) {
      console.error('  ✗ Failed to remove legacy specialists directory:', error);
    }

    // PAN-493 / PAN-511 (removed by PAN-3917): startup used to reset orphaned
    // in-flight verification rows and re-dispatch orphaned reviewing
    // issues. Both existed only because a crash
    // could leave a stored status describing work no process was doing. Nothing
    // stores those statuses now — a verification that died simply is not
    // running, and a review with no live reviewer is re-requested by `pan done`
    // or `pan review request`.

    // PAN-511: Clear stale currentIssue from specialist agents that are not actually running.
    // If Cloister dies while a specialist is between tasks or mid-run, the specialist's
    // runtime.json may retain currentIssue and state='active' even though the process is dead.
    // spawnEphemeralSpecialist checks these fields to decide whether
    // to dispatch — a stale 'active' state permanently blocks new dispatches.
    // On startup, clear currentIssue and reset state from any specialist agent that is:
    //   (a) idle — safe: idle means no active task, currentIssue is leftover
    //   (b) active but tmux session no longer running — state is stale from a crash
    let clearedSpecialistCount = 0;
    try {
      if (existsSync(AGENTS_DIR)) {
        const { isRunning: isSpecialistRunning } = await import('./specialists.js');
        const { specialistSessionState } = await import('./specialists-status.js');
        const entries = readdirSync(AGENTS_DIR, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const parsed = parseSpecialistAgentSession(entry.name);
          if (!parsed) continue;
          const runtimeState = getAgentRuntimeStateSync(entry.name);
          if (!runtimeState?.currentIssue) continue;

          if (runtimeState.state === 'idle') {
            saveAgentRuntimeState(entry.name, { currentIssue: undefined });
            console.log(`  ✓ Cleared stale currentIssue '${runtimeState.currentIssue}' from idle ${entry.name}`);
            clearedSpecialistCount++;
          } else if (runtimeState.state === 'active') {
            // Check if the process is actually alive — if not, the state is stale from a crash.
            // For issue-scoped specialists, check the exact session instead of the legacy
            // project/type singleton lookup, which cannot represent PAN-754 session identity.
            // PAN-5652: through the liveness oracle (tmux has-session misses Herdr agents);
            // only a confirmed stop resets the state.
            const stillRunning = parsed.issueId
              ? (await specialistSessionState(entry.name)) !== 'stopped'
              : await isSpecialistRunning(parsed.specialistType, parsed.projectKey);
            if (!stillRunning) {
              saveAgentRuntimeState(entry.name, {
                state: 'idle',
                lastActivity: new Date().toISOString(),
                currentIssue: undefined,
              });
              console.log(`  ✓ Cleared stale active state for crashed specialist ${entry.name} (was working on '${runtimeState.currentIssue}')`);
              clearedSpecialistCount++;
            }
          }
        }
      }
      if (clearedSpecialistCount > 0) {
        emitActivityEntry({ source: 'cloister', level: 'warn', audience: 'diagnostic', message: `Cleared ${clearedSpecialistCount} stale specialist state(s) on startup` });
      }
    } catch (error) {
      console.error('  ✗ Failed to clear stale specialist states:', error);
    }


    // PAN-378: Global specialists removed — per-project ephemeral specialists handle all work.
    // No initialization needed; specialists are spawned on-demand via spawnEphemeralSpecialist().
    console.log('  → Specialists: per-project ephemeral mode (no global pool)');

    // Start deacon-lite (patrol loop) and the host-hygiene scheduler
    try {
      console.log('  → Starting deacon-lite + hygiene scheduler...');
      startDeaconLite();
      startHygieneScheduler();
      console.log('  ✓ Deacon-lite started');
      emitActivityEntry({ source: 'cloister', level: 'info', audience: 'diagnostic', message: 'Deacon-lite and hygiene scheduler started' });
    } catch (error) {
      console.error('  ✗ Failed to start deacon-lite:', error);
      emitActivityEntry({ source: 'cloister', level: 'error', audience: 'feed', message: `Failed to start deacon-lite: ${error instanceof Error ? error.message : String(error)}` });
    }

    this.running = true;
    this.starting = false;
    writeStateFile(true);
    this.emit({ type: 'started' });
    emitActivityEntry({ source: 'cloister', level: 'info', audience: 'diagnostic', message: 'Cloister agent watchdog started' });

    await this.subscribeToDomainEvents();

    try {
      const { processLinearMcpAuthWake } = await import('../linear-mcp-auth.js');
      await processLinearMcpAuthWake();
      console.log('  ✓ Reconciled pending Linear MCP auth wakes');
    } catch (error) {
      console.error('  ✗ Failed to recover pending Linear MCP auth wakes:', error);
    }

    // Start monitoring loop
    this.startMonitoringLoop();
  }

  private async subscribeToDomainEvents(): Promise<void> {
    if (this.domainEventUnsubscribe) return;

    try {
      const injected = getCloisterEventStore();
      if (injected) {
        this.eventStore = injected;
        if (injected.subscribe) {
          this.domainEventUnsubscribe = injected.subscribe((event) => {
            void handleCloisterDomainEvent(event).catch((error) => {
              console.error('[cloister] Reactive lifecycle event handling failed:', error);
              emitActivityEntry({
                source: 'cloister',
                level: 'error',
                audience: 'feed',
                message: `Reactive lifecycle event handling failed: ${error instanceof Error ? error.message : String(error)}`,
              });
            });
          });
        }
        console.log('  ✓ Cloister event store provider installed');
        return;
      }

      const { initEventStore } = await import('../../dashboard/server/event-store.js');
      const store = await initEventStore();
      this.eventStore = store;
      this.domainEventUnsubscribe = store.subscribe((event) => {
        void handleCloisterDomainEvent(event).catch((error) => {
          console.error('[cloister] Reactive lifecycle event handling failed:', error);
          emitActivityEntry({
            source: 'cloister',
            level: 'error',
            audience: 'feed',
            message: `Reactive lifecycle event handling failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        });
      });
      console.log('  ✓ Cloister reactive lifecycle scheduler subscribed to domain events');
    } catch (error) {
      console.error('  ✗ Failed to subscribe Cloister reactive lifecycle scheduler:', error);
      emitActivityEntry({
        source: 'cloister',
        level: 'error',
        audience: 'feed',
        message: `Failed to subscribe reactive lifecycle scheduler: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /**
   * Stop the Cloister service
   *
   * Note: This stops monitoring but does NOT kill agents.
   * Use emergencyStop() to kill all agents.
   */
  stop(): void {
    if (!this.running) {
      console.warn('Cloister is not running');
      return;
    }

    console.log('🔔 Stopping Cloister agent watchdog...');
    this.running = false;
    writeStateFile(false);

    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }

    if (this.domainEventUnsubscribe) {
      this.domainEventUnsubscribe();
      this.domainEventUnsubscribe = null;
    }

    // Stop deacon-lite and the host-hygiene scheduler
    try {
      stopDeaconLite();
      stopHygieneScheduler();
      console.log('  ✓ Deacon-lite stopped');
    } catch (error) {
      console.error('Failed to stop deacon-lite:', error);
    }

    this.emit({ type: 'stopped' });
  }

  /**
   * Emergency stop - kill ALL agents immediately
   *
   * This is the nuclear option. Use with caution.
   */
  async emergencyStop(): Promise<{ killedAgents: string[]; unconfirmedAgents: string[] }> {
    console.log('🚨 EMERGENCY STOP - Killing all agents');

    // Freeze auto-resume FIRST, before killing — otherwise the deacon patrol or a
    // dashboard restart re-spawns the agents we are about to kill and the money
    // keeps burning. This persists in SQLite, so the freeze survives a restart;
    // the operator clears it explicitly (Deacon resume / flywheel resume) when
    // they are ready to let agents run again.
    try {
      setDeaconGloballyPaused(true);
      setFlywheelGloballyPaused(true);
      console.log('  ✓ Froze Deacon + flywheel auto-resume');
    } catch (error) {
      console.error('  ✗ Failed to set global pause flags:', error);
    }

    // Halt the health loop BEFORE stopping anything, so no health tick runs
    // mid-stop and reports the panes being closed as crashes (#4114 re-check).
    this.stop();

    // Emergency stop stops EVERYTHING (#4109 review): every registered agent the
    // selected backend's inventory lists PLUS every `running` row, deduplicated.
    // The inventory alone would miss legacy tmux agents on a Herdr host and any
    // agent whose probe failed; the rows alone would miss a live agent whose
    // state says stopped. The tmux-only `tmuxActive` flag is not consulted.
    // Stops go through the terminal backend, so they close Herdr panes too
    // (the claude-code runtime's own killAgent is tmux-only).
    const [agents, liveIds] = await Promise.all([
      Effect.runPromise(listRunningAgents()),
      listLiveAgentIds(),
    ]);
    const targets = agents.filter((agent) => agent.status === 'running' || liveIds?.has(agent.id) === true);
    const killedAgents: string[] = [];
    const unconfirmedAgents: string[] = [];

    for (const agent of targets) {
      try {
        await Effect.runPromise(stopAgent(agent.id));
      } catch (error) {
        console.error(`  ✗ Failed to kill ${agent.id}:`, error);
        continue;
      }
      // stopAgent writes stopped state even when the pane close fails (PAN-3966),
      // so confirm the harness is gone before calling it killed.
      const verdict = await isAlive(agent.id).catch(
        (): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' }),
      );
      if (isConfirmedDead(verdict)) {
        killedAgents.push(agent.id);
        console.log(`  ✓ Killed ${agent.id}`);
      } else {
        unconfirmedAgents.push(agent.id);
        console.warn(`  ⚠ Stop attempted for ${agent.id}, but its pane is still ${verdict.alive ? 'live' : 'unconfirmed'}`);
      }
    }

    this.emit({ type: 'emergency_stop', killedAgents, unconfirmedAgents });

    return { killedAgents, unconfirmedAgents };
  }

  /**
   * Start the monitoring loop
   */
  private startMonitoringLoop(): void {
    // Run initial check immediately
    this.performHealthCheck();

    // Schedule periodic checks
    const intervalMs = this.config.monitoring.check_interval * 1000;
    this.checkInterval = setInterval(() => {
      this.performHealthCheck();
    }, intervalMs);
  }

  /**
   * Perform a health check on all running agents
   */
  private async performHealthCheck(): Promise<void> {
    return performHealthCheck(this.healthHost());
  }

  /**
   * Poke an agent (send "are you stuck?" message).
   *
   * NOTE: runtime.sendMessage() is async — ClaudeCodeRuntimeSync.sendMessage()
   * is declared `async sendMessage(): Promise<void>`. A `throw` inside an
   * async function before any await still returns a rejected Promise, so the
   * surrounding try/catch CANNOT catch it. Without explicit `.catch()`, the
   * rejection becomes an UnhandledPromiseRejection and crashes the dashboard
   * server. We hit this in production when the deacon health-check polled a
   * dead agent (PAN-1189 wedge sweep #12-13).
   */
  private pokeAgent(agentId: string): void {
    return pokeAgentWithHost(this.crashHost(), agentId);
  }

  /** PAN-2452: fingerprint of observable progress — workspace HEAD, pane tail,
   * heartbeat. Unchanged across pokes = the poke did nothing; null = unknown (#4121). */
  private async progressFingerprint(agentId: string): Promise<string | null> {
    return progressFingerprintWithHost(this.crashHost(), agentId);
  }

  private async pokeAgentWithEscalation(agentId: string): Promise<void> {
    return pokeAgentWithEscalationWithHost(this.crashHost(), agentId);
  }

  /**
   * Kill an agent
   *
   * runtime.killAgent() is also async in some runtime implementations — apply
   * the same fire-and-forget guard as pokeAgent so async rejection cannot
   * crash the dashboard from a deacon health-check timer callback.
   */
  private killAgent(agentId: string): void {
    return killAgentWithHost(this.crashHost(), agentId);
  }

  /**
   * Handle agent crash with auto-restart logic
   */
  private async handleAgentCrash(agentId: string): Promise<void> {
    return handleAgentCrashWithHost(this.crashHost(), agentId);
  }

  /**
   * Restart an agent using its saved session
   */
  private async restartAgent(agentId: string): Promise<void> {
    return restartAgentWithHost(this.crashHost(), agentId);
  }

  /**
   * Check for mass death events
   *
   * Detects when 3+ agents die within 30 seconds and pauses spawns.
   */
  private checkForMassDeaths(): void {
    return checkForMassDeathsWithHost(this.crashHost());
  }

  /**
   * Pause new agent spawns
   */
  private pauseSpawns(reason: string): void {
    return pauseSpawnsWithHost(this.crashHost(), reason);
  }

  /**
   * Resume agent spawns
   *
   * Called manually after user acknowledges mass death alert.
   */
  resumeSpawns(): void {
    this.spawnsPaused = false;
    setCloisterSpawnsPaused(false);
    this.deathTimestamps = []; // Clear death window
    this.emit({ type: 'spawn_resumed' });
    console.log(`🔔 Agent spawns resumed`);
  }

  /**
   * Check if spawns are currently paused
   */
  isSpawnPaused(): boolean {
    return this.spawnsPaused || isCloisterSpawnsPaused();
  }

  /**
   * Check for cost limit alerts
   */
  private checkCostAlerts(agentIds: string[]): void {
    return checkCostAlerts(this.healthHost(), agentIds);
  }

  /**
   * Today's (UTC) cost summary, read from cost_events (PAN-4052).
   */
  getCostSummary() {
    return getTodayCostSummary();
  }

  /**
   * Check if any specialists need session rotation
   */
  private async checkSpecialistRotations(): Promise<void> {
    return checkSpecialistRotations(this.healthHost());
  }

  /**
   * Record health event to database
   *
   * Only writes events when state changes or on first check.
   */
  private recordHealthEvent(health: AgentHealth): void {
    return recordHealthEvent(this.healthHost(), health);
  }

  /**
   * Check for handoff triggers and execute handoffs (Phase 4)
   *
   * Checks all triggers for each agent and performs handoffs when triggered.
   */
  private async checkHandoffTriggers(agentHealths: AgentHealth[]): Promise<void> {
    return checkHandoffTriggers(this.healthHost(), agentHealths);
  }

  /**
   * Map heartbeat source to database source string
   */
  private mapHeartbeatSource(source: string): string {
    return mapHeartbeatSource(this.healthHost(), source);
  }

  /**
   * Get health for a specific agent
   */
  getAgentHealth(agentId: string): AgentHealth | null {
    return getServiceAgentHealth(this.statusHost(), agentId);
  }

  /**
   * Get health for all running agents
   */
  getAllAgentHealth(): Promise<AgentHealth[]> {
    return getAllAgentHealthWithHost(this.statusHost());
  }

  /** Deacon-lite loop status: running, interval, last run, last error. */
  getDeaconStatus(): DeaconLiteStatus {
    return getDeaconLiteStatus();
  }

  /** Check if the deacon-lite loop is running */
  isDeaconRunning(): boolean {
    return isDeaconLiteRunning();
  }

  /**
   * Reload configuration
   */
  reloadConfig(): void {
    this.config = loadCloisterConfigSync();

    // Restart monitoring loop with new interval if running
    if (this.running && this.checkInterval) {
      clearInterval(this.checkInterval);
      this.startMonitoringLoop();
    }
  }

  /**
   * Update configuration
   */
  updateConfig(config: CloisterConfig): void {
    this.config = config;

    // Restart monitoring loop with new interval if running
    if (this.running && this.checkInterval) {
      clearInterval(this.checkInterval);
      this.startMonitoringLoop();
    }
  }

  /**
   * Register an event listener
   */
  on(listener: CloisterEventListener): void {
    this.listeners.push(listener);
  }

  /**
   * Unregister an event listener
   */
  off(listener: CloisterEventListener): void {
    this.listeners = this.listeners.filter((l) => l !== listener);
  }

  /**
   * Emit an event to all listeners
   */
  private emit(event: CloisterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error('Cloister event listener error:', error);
      }
    }
  }

  /**
   * Check if service is running
   *
   * Checks both local instance state and cross-process state file.
   * This allows the CLI to detect if Cloister is running in the dashboard process.
   */
  isRunning(): boolean {
    // First check our own instance
    if (this.running) {
      return true;
    }
    // Check if another process has Cloister running
    const stateFile = readCloisterStateFile();
    return stateFile.running;
  }
}

/**
 * Global Cloister service instance
 */
let globalService: CloisterService | null = null;

/**
 * Get the global Cloister service instance
 *
 * Creates a new instance if one doesn't exist.
 */
export function getCloisterService(): CloisterService {
  if (!globalService) {
    globalService = new CloisterService();
  }
  return globalService;
}

/**
 * Set the global Cloister service instance
 *
 * Useful for testing or custom configurations.
 */
export function setCloisterService(service: CloisterService): void {
  globalService = service;
}
