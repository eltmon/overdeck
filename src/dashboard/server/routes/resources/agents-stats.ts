import { Effect } from 'effect';
import { isAgentPane } from '@overdeck/contracts';

import { getBackendPanes } from '../../services/backend-inventory.js';
import type { CostEvent } from '../../../../lib/costs/events.js';
import type { AgentCostStats } from '../../../../lib/overdeck/cost-sync.js';
import { getAgentCostStatsSnapshot } from '../../services/dashboard-poll-snapshots.js';
import { getRuntimeCensus, panePidsForSession } from '../../../../lib/runtime-census.js';
const BURN_WINDOW_MS = 30 * 60 * 1000;

export interface AgentProcessRecord {
  pid: number;
  ppid: number;
  cpuPercent: number;
  rssBytes: number;
}

export interface AgentSessionRoot {
  agentId: string;
  rootPid: number;
}

export interface AgentCostEvent extends CostEvent {
  subscriptionCovered?: boolean;
  hypotheticalCost?: number;
}

export interface AgentStatsOptions {
  agents: MinimalAgentState[];
  sessionRoots: AgentSessionRoot[];
  processes: AgentProcessRecord[];
  costEventsByAgent?: Map<string, AgentCostEvent[]>;
  costStatsByAgent?: Map<string, AgentCostStats>;
  nowMs?: number;
}

export interface AgentStatsSnapshotDeps {
  listAgents?: () => Promise<MinimalAgentState[]>;
  listSessionNames?: () => Effect.Effect<readonly string[], unknown, never>;
  listPanePids?: (sessionName: string) => Effect.Effect<readonly number[], unknown, never>;
  readProcessTable?: () => Promise<AgentProcessRecord[]>;
  queryCostEvents?: (options: { agentId: string; startTs?: string }) => AgentCostEvent[];
  readCostStats?: (agentIds: string[]) => Promise<Array<[string, AgentCostStats]>>;
  nowMs?: number;
}

/**
 * PAN-3917 FR-12: an agent row is a live backend pane, not a row in an agent
 * mirror. `status` carries the backend's own agent state.
 */
export interface MinimalAgentState {
  id: string;
  issueId: string;
  status: string;
  role: string;
  model: string;
  startedAt?: string;
  lastActivity?: string;
}

/** The live inventory's agent panes, in the shape the stats snapshot reads (PAN-5842: no bare shells). */
export async function listAgentPanes(): Promise<MinimalAgentState[]> {
  return (await getBackendPanes())
    .filter((pane) => pane.state !== 'exited' && isAgentPane(pane))
    .map((pane) => {
      const since = pane.stateSince === undefined ? undefined : new Date(pane.stateSince).toISOString();
      return {
        id: pane.id,
        issueId: pane.issue ?? '',
        status: pane.state,
        role: pane.role ?? 'terminal',
        model: pane.model,
        ...(since ? { startedAt: since, lastActivity: since } : {}),
      };
    });
}

export interface AgentResourceRow {
  id: string;
  issueId: string;
  role: string;
  model: string;
  status: string;
  statusChip: {
    state: 'working' | 'idle';
    idleMinutes: number;
    fanOut: boolean;
  };
  rootPid: number | null;
  processCount: number;
  cpuPercent: number;
  memoryBytes: number;
  burnUsdPerHour: number;
  hypotheticalUsdPerHour?: number;
  totalUsd: number;
}

export interface AgentFleetVitals {
  burnUsdPerHour: number;
  hypotheticalUsdPerHour: number;
  totalUsd: number;
}

export interface AgentStatsSnapshot {
  agents: AgentResourceRow[];
  hostVitals: {
    agents: AgentFleetVitals;
  };
}

export function buildAgentStatsSnapshot(options: AgentStatsOptions): AgentStatsSnapshot {
  const nowMs = options.nowMs ?? Date.now();
  const processTotalsByRoot = buildProcessTotalsByRoot(options.sessionRoots, options.processes);
  const rows = options.agents
    .filter((agent) => agent.status !== 'exited')
    .map((agent): AgentResourceRow => {
      const root = options.sessionRoots.find((sessionRoot) => sessionRoot.agentId === agent.id);
      const processTotals = root ? processTotalsByRoot.get(root.rootPid) : undefined;
      const costStats = options.costStatsByAgent?.get(agent.id) ?? computeAgentCostStats(
        options.costEventsByAgent?.get(agent.id) ?? [],
        nowMs,
      );
      const idleMinutes = getIdleMinutes(agent.lastActivity ?? agent.startedAt, nowMs);

      return {
        id: agent.id,
        issueId: agent.issueId,
        role: agent.role,
        model: agent.model,
        status: agent.status,
        statusChip: {
          state: idleMinutes > 5 ? 'idle' : 'working',
          idleMinutes,
          fanOut: (processTotals?.processCount ?? 0) >= 8,
        },
        rootPid: root?.rootPid ?? null,
        processCount: processTotals?.processCount ?? 0,
        cpuPercent: processTotals?.cpuPercent ?? 0,
        memoryBytes: processTotals?.memoryBytes ?? 0,
        burnUsdPerHour: costStats.burnUsdPerHour,
        ...(costStats.hypotheticalUsdPerHour > 0
          ? { hypotheticalUsdPerHour: costStats.hypotheticalUsdPerHour }
          : {}),
        totalUsd: costStats.totalUsd,
      };
    });

  return {
    agents: rows,
    hostVitals: {
      agents: {
        burnUsdPerHour: roundCurrency(rows.reduce((sum, row) => sum + row.burnUsdPerHour, 0)),
        hypotheticalUsdPerHour: roundCurrency(
          rows.reduce((sum, row) => sum + (row.hypotheticalUsdPerHour ?? 0), 0),
        ),
        totalUsd: roundCurrency(rows.reduce((sum, row) => sum + row.totalUsd, 0)),
      },
    },
  };
}

export function getAgentStatsSnapshotEffect(
  deps: AgentStatsSnapshotDeps = {},
): Effect.Effect<AgentStatsSnapshot, never, never> {
  return Effect.gen(function* () {
    const nowMs = deps.nowMs ?? Date.now();
    const agents = (yield* Effect.promise(() => (deps.listAgents ?? listAgentPanes)()))
      .filter((agent) => agent.status !== 'exited');
    if (agents.length === 0) {
      return buildAgentStatsSnapshot({ agents, sessionRoots: [], processes: [], nowMs });
    }
    const sessionNames = yield* (deps.listSessionNames ?? defaultListSessionNames)().pipe(
      Effect.catch(() => Effect.succeed([] as readonly string[])),
    );
    const liveSessionNames = new Set(sessionNames);
    const sessionRoots: AgentSessionRoot[] = [];

    for (const agent of agents) {
      if (!liveSessionNames.has(agent.id)) continue;
      const panePids = yield* (deps.listPanePids ?? defaultListPanePids)(agent.id).pipe(
        Effect.catch(() => Effect.succeed([] as readonly number[])),
      );
      const rootPid = panePids[0];
      if (rootPid) sessionRoots.push({ agentId: agent.id, rootPid });
    }

    const processes = sessionRoots.length > 0
      ? yield* Effect.promise(() => (deps.readProcessTable ?? readBatchedProcessTable)()).pipe(
          Effect.catch(() => Effect.succeed([])),
        )
      : [];
    // Keep injected event readers compatible; production reads only grouped
    // totals from the worker, never a synchronous event list for each agent.
    const queryCostEvents = deps.queryCostEvents;
    const costStatsByAgent = queryCostEvents
      ? new Map(agents.map(agent => [agent.id, computeAgentCostStats(queryCostEvents({ agentId: agent.id }), nowMs)]))
      : new Map(yield* Effect.promise(() => (deps.readCostStats ?? getAgentCostStatsSnapshot)(agents.map(agent => agent.id))));

    return buildAgentStatsSnapshot({
      agents,
      sessionRoots,
      processes,
      costStatsByAgent,
      nowMs,
    });
  });
}

/** Compatibility parser retained for route consumers and focused tests. */
export function parseProcessTable(psTable: string): AgentProcessRecord[] {
  return psTable
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      const match = line.match(/^(\d+)\s+(\d+)\s+([0-9.]+)\s+(\d+)$/);
      if (!match) return [];
      return [{
        pid: Number(match[1]),
        ppid: Number(match[2]),
        cpuPercent: Number(match[3]),
        rssBytes: Number(match[4]) * 1024,
      }];
    });
}

async function readBatchedProcessTable(): Promise<AgentProcessRecord[]> {
  const census = await getRuntimeCensus();
  return [...census.processesByPid.values()].map((process) => ({
    pid: process.pid,
    ppid: process.ppid,
    cpuPercent: process.cpuPercent,
    rssBytes: process.rssBytes,
  }));
}

function defaultListSessionNames(): Effect.Effect<readonly string[], unknown, never> {
  return Effect.promise(async () => [...(await getRuntimeCensus()).sessionNames]);
}

function defaultListPanePids(sessionName: string): Effect.Effect<readonly number[], unknown, never> {
  return Effect.promise(async () => panePidsForSession(await getRuntimeCensus(), sessionName));
}

function buildProcessTotalsByRoot(
  roots: AgentSessionRoot[],
  processes: AgentProcessRecord[],
): Map<number, { processCount: number; cpuPercent: number; memoryBytes: number }> {
  const processByPid = new Map(processes.map((process) => [process.pid, process]));
  const childrenByPpid = new Map<number, AgentProcessRecord[]>();
  const totals = new Map<number, { processCount: number; cpuPercent: number; memoryBytes: number }>();

  for (const process of processes) {
    const siblings = childrenByPpid.get(process.ppid);
    if (siblings) siblings.push(process);
    else childrenByPpid.set(process.ppid, [process]);
  }

  for (const root of roots) {
    const queue = [root.rootPid];
    const seen = new Set<number>();
    let cpuPercent = 0;
    let memoryBytes = 0;

    while (queue.length > 0) {
      const pid = queue.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);

      const process = processByPid.get(pid);
      if (process) {
        cpuPercent += process.cpuPercent;
        memoryBytes += process.rssBytes;
      }

      for (const child of childrenByPpid.get(pid) ?? []) {
        queue.push(child.pid);
      }
    }

    totals.set(root.rootPid, {
      processCount: seen.size,
      cpuPercent: roundOneDecimal(cpuPercent),
      memoryBytes,
    });
  }

  return totals;
}

function computeAgentCostStats(
  events: AgentCostEvent[],
  nowMs: number,
): { burnUsdPerHour: number; hypotheticalUsdPerHour: number; totalUsd: number } {
  const burnStartMs = nowMs - BURN_WINDOW_MS;
  let recentBillable = 0;
  let recentHypothetical = 0;
  let totalUsd = 0;

  for (const event of events) {
    const eventCost = event.hypotheticalCost ?? event.cost;
    if (isSubscriptionCovered(event)) {
      recentHypothetical += Date.parse(event.ts) >= burnStartMs ? eventCost : 0;
    } else {
      totalUsd += event.cost;
      recentBillable += Date.parse(event.ts) >= burnStartMs ? event.cost : 0;
    }
  }

  return {
    burnUsdPerHour: roundCurrency(recentBillable * 2),
    hypotheticalUsdPerHour: roundCurrency(recentHypothetical * 2),
    totalUsd: roundCurrency(totalUsd),
  };
}

function isSubscriptionCovered(event: AgentCostEvent): boolean {
  return event.subscriptionCovered === true || event.source === 'subscription-covered';
}

function getIdleMinutes(lastActivity: string | undefined, nowMs: number): number {
  if (!lastActivity) return 0;
  const lastActivityMs = Date.parse(lastActivity);
  if (!Number.isFinite(lastActivityMs)) return 0;
  return Math.max(0, Math.floor((nowMs - lastActivityMs) / 60_000));
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}
