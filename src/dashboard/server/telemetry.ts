import { Effect } from 'effect';
import type { ServerBootProperties, TelemetryCountBucket } from '@overdeck/contracts';
import { listRunningAgents } from '../../lib/agents.js';
import { listProjectsSync } from '../../lib/projects.js';
import { isListedOrRunning, listLiveAgentIds } from '../../lib/terminal-backends/inventory.js';
import { emitActivityEntry } from '../../lib/activity-logger.js';
import { recordCrash } from './crash-record.js';
import { writeDashboardLogSync } from './server-log-file.js';
import { getAnalyticsService } from '../../lib/telemetry/service.js';
import { maybeSendInstanceHeartbeat } from '../../lib/telemetry/instance-heartbeat.js';

interface ServerBootTelemetryDeps {
  analytics: {
    capture: (event: 'server_boot', properties: ServerBootProperties) => void;
  };
  listProjects: () => readonly unknown[];
  /** Agent rows marked with whether they have a live pane on the selected backend (Herdr or tmux). */
  listAgents: () => Promise<ReadonlyArray<{ hasLivePane: boolean }>>;
}

const serverAnalytics = getAnalyticsService('server');

/** At most one feed row in this time, so a client that reconnects in a loop cannot flood the feed; the log has every one. */
export const DROPPED_CONNECTION_FEED_INTERVAL_MS = 10 * 60_000;
let lastDroppedConnectionRowAt: number | null = null;

/** PAN-7249: the feed row for a dropped connection that only the last net caught. */
export function reportDroppedConnection(error: NodeJS.ErrnoException, now: number = Date.now()): void {
  if (lastDroppedConnectionRowAt !== null && now - lastDroppedConnectionRowAt < DROPPED_CONNECTION_FEED_INTERVAL_MS) return;
  lastDroppedConnectionRowAt = now;
  emitActivityEntry({
    source: 'dashboard',
    level: 'error',
    audience: 'feed',
    message: `The dashboard caught a dropped connection (${error.code}) that nothing handled, and kept running. This is an Overdeck bug: dashboard.log names the socket under [connection-net].`,
  });
}

/** PAN-7249: from here a dropped connection cannot end the dashboard process, and any other fatal error leaves a crash record. Call it before anything opens a socket. */
export function installDashboardExceptionHandlers(): void {
  serverAnalytics.installProcessExceptionHandlers({
    onDroppedConnection: reportDroppedConnection,
    onFatal: (report) => {
      writeDashboardLogSync();
      // The desktop app closes these pipes when it quits, while the server still shuts down.
      if (!report.outputClosed) recordCrash(report);
    },
  });
}

/**
 * Live = in the selected backend's inventory, not the tmux-only tmuxActive
 * flag (#4109); an unreadable inventory counts the running rows.
 */
export async function listBootTelemetryAgents(): Promise<Array<{ hasLivePane: boolean }>> {
  const [agents, liveIds] = await Promise.all([Effect.runPromise(listRunningAgents()), listLiveAgentIds()]);
  return agents.map((agent) => ({ hasLivePane: isListedOrRunning(agent, liveIds) }));
}

const defaultDeps: ServerBootTelemetryDeps = {
  analytics: serverAnalytics,
  listProjects: listProjectsSync,
  listAgents: listBootTelemetryAgents,
};

export function bucketServerCount(value: number): TelemetryCountBucket {
  if (value <= 0) return '0';
  if (value <= 2) return '1-2';
  if (value <= 5) return '3-5';
  if (value <= 10) return '6-10';
  return '11+';
}

export async function captureServerBootTelemetry(
  deps: ServerBootTelemetryDeps = defaultDeps,
): Promise<void> {
  try {
    const [projects, agents] = await Promise.all([
      Promise.resolve(deps.listProjects()),
      deps.listAgents(),
    ]);
    deps.analytics.capture('server_boot', {
      project_count: bucketServerCount(projects.length),
      active_agent_count: bucketServerCount(
        agents.filter((agent) => agent.hasLivePane).length,
      ),
    });
  } catch {
    // Telemetry must never delay or fail dashboard boot.
  }
}

export function startServerBootTelemetry(
  deps: ServerBootTelemetryDeps = defaultDeps,
): void {
  void captureServerBootTelemetry(deps);
  startInstanceHeartbeat();
}

/** PAN-4264: hourly check for the daily instance_heartbeat. */
export const INSTANCE_HEARTBEAT_CHECK_MS = 60 * 60_000;

/**
 * PAN-4264: check the daily `instance_heartbeat` at boot and then hourly
 * (`dashboard_running: true`). Returns the stop function.
 */
export function startInstanceHeartbeat(
  send: () => Promise<unknown> = () => maybeSendInstanceHeartbeat({
    dashboardRunning: true,
    listProjects: listProjectsSync,
    listAgents: listBootTelemetryAgents,
    analytics: serverAnalytics,
  }),
): () => void {
  void send();
  const timer = setInterval(() => void send(), INSTANCE_HEARTBEAT_CHECK_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
