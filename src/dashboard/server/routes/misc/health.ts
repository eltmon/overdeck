import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  AgentRuntimeSnapshot,
  AgentSnapshot,
  SystemHealthSnapshot,
  type AgentHealthSnapshot,
  type SpecialistLifecycle,
  type SystemHealthSnapshot as SystemHealthSnapshotType,
} from '@overdeck/contracts';
import { Data, Effect, Layer, Schema } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import {
  classifyAgentHealth,
  type AgentHealthObservations,
  type AgentHealthRuntimeState,
} from '../../../../lib/agents/health.js';
import { isNeverStarted } from '../../../../lib/agents/never-started.js';
import { getOverdeckHome } from '../../../../lib/paths.js';
import { getRuntimeCensusSnapshot } from '../../../../lib/runtime-census.js';
import { listLiveAgentIds } from '../../../../lib/terminal-backends/inventory.js';
import { checkAgentHealth } from '../../../lib/health-filtering.js';
import { ReadModelService } from '../../read-model.js';
import { servedPageAnswer } from '../../services/page-status-wake.js';
import {
  getAcceptedSystemHealthSnapshot,
  getDeployStaleness,
} from '../../services/system-health-service.js';
import { jsonResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';

// ─── Routes: accepted system health ──────────────────────────────────────────

interface SystemHealthRouteDependencies {
  snapshot: Effect.Effect<unknown, unknown>;
}

export function readHealthSessionNames(
  readSnapshot: () => { sessionNames: ReadonlySet<string> } | null = getRuntimeCensusSnapshot,
): readonly string[] {
  const census = readSnapshot();
  if (!census) throw new Error('Runtime census snapshot is warming');
  return [...census.sessionNames];
}

/**
 * Agents with a live pane (#4109): the selected backend's inventory plus the
 * tmux census, which still covers agents launched in tmux before the host moved
 * to Herdr. The census alone reads every Herdr agent as dead. An unreadable
 * inventory throws, so the route answers unavailable instead.
 */
export async function readHealthLiveAgentIds(
  readSnapshot: () => { sessionNames: ReadonlySet<string> } | null = getRuntimeCensusSnapshot,
  listLive: () => Promise<ReadonlySet<string> | null> = listLiveAgentIds,
): Promise<readonly string[]> {
  const census = readHealthSessionNames(readSnapshot);
  const live = await listLive();
  if (live === null) throw new Error('Terminal backend inventory is unreadable');
  return [...new Set([...census, ...live])];
}

/** The live-pane read failed, so /api/health/agents answers unavailable (#4109). */
class HealthLiveAgentsUnavailable extends Data.TaggedError('HealthLiveAgentsUnavailable')<{
  readonly cause: unknown;
}> {}

function unavailableSystemHealthResponse() {
  return jsonResponse({
    status: 'unavailable',
    reasons: [{
      code: 'system.health_snapshot.unavailable',
      domain: 'host',
      severity: 'critical',
      message: 'The accepted system health snapshot could not be produced or decoded.',
    }],
  }, { status: 503 });
}

function decodeAcceptedSystemHealth(value: unknown): SystemHealthSnapshotType {
  const decoded = Schema.decodeUnknownResult(SystemHealthSnapshot)(value);
  if (decoded._tag === 'Failure') {
    throw new Error('The accepted system health snapshot failed shared-contract decoding.');
  }
  return decoded.success;
}

export function buildSystemHealthResponse(
  dependencies: SystemHealthRouteDependencies,
) {
  return dependencies.snapshot.pipe(
    Effect.map((snapshot) => jsonResponse(decodeAcceptedSystemHealth(snapshot))),
    Effect.catchCause(() => Effect.succeed(unavailableSystemHealthResponse())),
  );
}

export function buildGodviewSystemHealthResponse(
  dependencies: SystemHealthRouteDependencies,
) {
  return dependencies.snapshot.pipe(
    Effect.map((snapshot) => {
      const health = decodeAcceptedSystemHealth(snapshot);
      return jsonResponse({
        ...health,
        cpu: health.summary.cpuPercent,
        // PAN-7076: null when unknown; the summary would say 0, an empty host.
        memPercent: health.host.metrics.memoryUsedPercent,
        memUsed: health.summary.usedMemoryBytes,
        memTotal: health.summary.totalMemoryBytes,
        updatedAt: health.updatedAt,
      });
    }),
    Effect.catchCause(() => Effect.succeed(unavailableSystemHealthResponse())),
  );
}

const getSystemHealthRoute = HttpRouter.add(
  'GET',
  '/api/system/health',
  httpHandler(buildSystemHealthResponse({
    snapshot: Effect.promise(async () => {
      const at = Date.now();
      const snapshot = await getAcceptedSystemHealthSnapshot();
      servedPageAnswer('systemHealth', () => snapshot, at);
      return snapshot;
    }),
  })),
);

const getGodviewSystemHealthRoute = HttpRouter.add(
  'GET',
  '/api/godview/system-health',
  httpHandler(buildGodviewSystemHealthResponse({
    snapshot: Effect.promise(() => getAcceptedSystemHealthSnapshot()),
  })),
);

const getDeployStalenessRoute = HttpRouter.add(
  'GET',
  '/api/deploy/staleness',
  Effect.promise(async () => jsonResponse(await getDeployStaleness())),
);

// ─── Route: GET /api/health/agents ───────────────────────────────────────────

type HealthAgentsRouteSnapshot = {
  agents: readonly unknown[];
  agentRuntimeById?: unknown;
};

interface HealthAgentsRouteDependencies {
  snapshot: Effect.Effect<unknown, unknown>;
  sessionNames: Effect.Effect<readonly string[], unknown>;
  readObservations?: (agentId: string) => Promise<AgentHealthObservations>;
  /** PAN-6792: asked only for a live `starting` work or strike agent. */
  readNeverStarted?: (agentId: string, nowMs: number) => Promise<boolean>;
  nowMs?: number;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

async function readAgentHealthObservations(
  agentId: string,
): Promise<AgentHealthObservations> {
  if (!/^[A-Za-z0-9._-]+$/.test(agentId) || agentId.includes('..')) return {};

  const agentDir = join(getOverdeckHome(), 'agents', agentId);
  const observations: AgentHealthObservations = {};
  try {
    const stored: unknown = JSON.parse(await readFile(join(agentDir, 'health.json'), 'utf-8'));
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      const record = stored as Record<string, unknown>;
      const consecutiveFailures = finiteNumber(record['consecutiveFailures']);
      const killCount = finiteNumber(record['killCount']);
      if (consecutiveFailures !== undefined) observations.consecutiveFailures = consecutiveFailures;
      if (killCount !== undefined) observations.killCount = killCount;
    }
  } catch {}

  try {
    const raw = (await readFile(join(agentDir, 'context-pct'), 'utf-8')).trim();
    const contextPercent = raw === '' ? Number.NaN : Number(raw);
    if (Number.isFinite(contextPercent)) observations.contextPercent = contextPercent;
  } catch {}

  return observations;
}

/**
 * PAN-6792: the never-started verdict needs `kickoffDelivered`, which the read
 * model's agent snapshot does not carry, so read it from `state.json`.
 */
async function readAgentNeverStarted(agentId: string, nowMs: number): Promise<boolean> {
  if (!/^[A-Za-z0-9._-]+$/.test(agentId) || agentId.includes('..')) return false;
  try {
    const stored: unknown = JSON.parse(await readFile(join(getOverdeckHome(), 'agents', agentId, 'state.json'), 'utf-8'));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false;
    const state = stored as Record<string, unknown>;
    if (typeof state['workspace'] !== 'string') return false;
    const text = (key: string) => (typeof state[key] === 'string' ? state[key] as string : undefined);
    return await isNeverStarted({
      id: agentId,
      workspace: state['workspace'],
      role: text('role'),
      status: text('status'),
      kickoffDelivered: typeof state['kickoffDelivered'] === 'boolean' ? state['kickoffDelivered'] : undefined,
      startedAt: text('startedAt'),
      launchStartedAt: text('launchStartedAt'),
      lastResumeAt: text('lastResumeAt'),
    }, nowMs);
  } catch {
    return false;
  }
}

function runtimeHealthState(
  runtime: typeof AgentRuntimeSnapshot.Type | null,
): AgentHealthRuntimeState | null {
  if (!runtime) return null;
  switch (runtime.activity) {
    case 'working':
    case 'thinking':
      return {
        state: 'active',
        lastActivity: runtime.lastActivity,
        contextSaturatedAt: runtime.contextSaturatedAt,
      };
    case 'waiting':
      return {
        state: 'waiting-on-human',
        lastActivity: runtime.lastActivity,
        contextSaturatedAt: runtime.contextSaturatedAt,
      };
    case 'idle':
      return {
        state: 'idle',
        lastActivity: runtime.lastActivity,
        contextSaturatedAt: runtime.contextSaturatedAt,
      };
    case 'stopped':
      return {
        state: 'stopped',
        lastActivity: runtime.lastActivity,
        contextSaturatedAt: runtime.contextSaturatedAt,
      };
  }
}

// PAN-3917: the warm-vs-orphaned specialist classification read a verdict off
// the review-status row to decide whether an idle reviewer session was
// legitimately parked or abandoned. With the row gone there is no such
// distinction to draw: the terminal backend reports whether the pane is live,
// and that is the whole answer (FR-11).

function snapshotSource(value: unknown): HealthAgentsRouteSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('The canonical read model did not return an object.');
  }
  const candidate = value as Record<string, unknown>;
  if (!Array.isArray(candidate['agents'])) {
    throw new Error('The canonical read model did not return an agent array.');
  }
  return {
    agents: candidate['agents'],
    agentRuntimeById: candidate['agentRuntimeById'],
  };
}

function runtimeRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function projectAgentHealth(
  snapshotValue: unknown,
  sessionNames: readonly string[],
  readObservations: (agentId: string) => Promise<AgentHealthObservations>,
  nowMs: number,
  readNeverStarted: (agentId: string, nowMs: number) => Promise<boolean> = readAgentNeverStarted,
): Promise<AgentHealthSnapshot[]> {
  const snapshot = snapshotSource(snapshotValue);
  const liveSessions = new Set(sessionNames);
  const runtimes = runtimeRecord(snapshot.agentRuntimeById);
  return Promise.all(snapshot.agents.map(async (candidate, index) => {
    const decoded = Schema.decodeUnknownResult(AgentSnapshot)(candidate);
    if (decoded._tag === 'Failure') {
      const candidateId = candidate && typeof candidate === 'object' && !Array.isArray(candidate)
        ? (candidate as Record<string, unknown>)['id']
        : undefined;
      return classifyAgentHealth({
        agentId: typeof candidateId === 'string' ? candidateId : `unavailable-agent-${index + 1}`,
        persisted: {
          status: 'unavailable',
          reason: 'The canonical agent snapshot could not be decoded.',
        },
        runtime: null,
        liveSessions,
        nowMs,
      });
    }

    const agent = decoded.success;
    const runtimeCandidate = Schema.decodeUnknownResult(AgentRuntimeSnapshot)(runtimes[agent.id]);
    const runtime = runtimeCandidate._tag === 'Success' ? runtimeCandidate.success : null;
    const observations = await readObservations(agent.id).catch(() => ({}));
    const neverStarted = (agent.role === 'work' || agent.role === 'strike')
      && agent.status === 'starting'
      && liveSessions.has(agent.id)
      && await readNeverStarted(agent.id, nowMs).catch(() => false);
    return classifyAgentHealth({
      agentId: agent.id,
      persisted: {
        status: 'available',
        value: {
          id: agent.id,
          issueId: agent.issueId,
          role: agent.role,
          status: agent.status,
          startedAt: agent.startedAt,
          lastActivity: agent.lastActivity,
          paused: agent.paused,
          stoppedByUser: agent.stoppedByUser,
          consecutiveFailures: agent.consecutiveFailures,
        },
      },
      runtime: runtimeHealthState(runtime),
      liveSessions,
      observations,
      ...(neverStarted ? { neverStarted } : {}),
      nowMs,
    });
  }));
}

export function buildHealthAgentsResponse(
  dependencies: HealthAgentsRouteDependencies,
) {
  return Effect.all({
    snapshot: dependencies.snapshot,
    sessionNames: dependencies.sessionNames,
  }).pipe(
    Effect.flatMap(({ snapshot, sessionNames }) => Effect.promise(async () =>
      jsonResponse(await projectAgentHealth(
        snapshot,
        sessionNames,
        dependencies.readObservations ?? readAgentHealthObservations,
        dependencies.nowMs ?? Date.now(),
        dependencies.readNeverStarted,
      ))
    )),
    Effect.catchCause(() => Effect.succeed(jsonResponse({
      status: 'unavailable',
      reasons: [{
        code: 'agent.health_snapshot.unavailable',
        domain: 'agent',
        severity: 'critical',
        message: 'The canonical agent health snapshot could not be loaded.',
      }],
    }, { status: 503 }))),
  );
}

const getHealthAgentsRoute = HttpRouter.add(
  'GET',
  '/api/health/agents',
  Effect.gen(function* () {
    const readModel = yield* ReadModelService;
    return yield* buildHealthAgentsResponse({
      snapshot: readModel.getSnapshot,
      sessionNames: Effect.tryPromise({
        try: () => readHealthLiveAgentIds(),
        catch: (cause) => new HealthLiveAgentsUnavailable({ cause }),
      }),
    });
  }),
);

// ─── Route: POST /api/health/agents/:id/ping ─────────────────────────────────

const postHealthAgentPingRoute = HttpRouter.add(
  'POST',
  '/api/health/agents/:id/ping',
  Effect.gen(function* () {
    // PAN-6231: the id is the router's matched param, never re-parsed from the raw path.
    const id = (yield* HttpRouter.params)['id'] ?? '';

    return yield* Effect.promise(async () => {
    try {
        const health = await Effect.runPromise(checkAgentHealth(id));

        if (!health.alive) {
          return jsonResponse({ success: false, status: 'dead' });
        }

        return jsonResponse({
          success: true,
          status: 'healthy',
          hasOutput: 'lastOutput' in health && Boolean(health.lastOutput),
        });
      }    catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return jsonResponse({ error: 'Failed to ping agent: ' + msg }, { status: 500 });
        }})
  }),
);

export const healthRouteLayer = Layer.mergeAll(
  getSystemHealthRoute,
  getGodviewSystemHealthRoute,
  getDeployStalenessRoute,
  getHealthAgentsRoute,
  postHealthAgentPingRoute,
);
