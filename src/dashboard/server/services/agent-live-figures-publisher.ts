/**
 * PAN-832: publishes each live agent's resolved cost/activity figures to the
 * read model through `agent.live_figures_changed` (`emitOnly` — never
 * persisted, never replayed). Diffs against its own last EMISSION, never the
 * last observed value, so a run of small changes below the thresholds never
 * accumulates into a false trigger.
 */
import type { AgentState } from '../../../lib/agents/agent-state-read.js'
import { readAgentLiveFigures, type AgentLiveFigures } from '../../../lib/agents/agent-live-figures.js'
import type { EventStore } from '../event-store.js'
import type { AgentLiveFiguresChangedEvent } from '@overdeck/contracts'

const LAST_ACTIVITY_ADVANCE_THRESHOLD_MS = 30_000
const HEARTBEAT_INTERVAL_MS = 60_000

interface LastEmission {
  costCents: number | null
  lastActivityMs: number | null
  emittedAtMs: number
}

export type LiveFiguresPublisherState = Map<string, LastEmission>

export function createLiveFiguresPublisherState(): LiveFiguresPublisherState {
  return new Map()
}

type PublishAgent = Pick<AgentState, 'id' | 'startedAt' | 'harness' | 'costSoFar' | 'lastActivity'>

interface PublishDeps {
  readFigures?: (agents: ReadonlyArray<PublishAgent>) => Promise<Map<string, AgentLiveFigures>>
  now?: () => number
}

function toCostCents(costSoFar: number | undefined): number | null {
  return costSoFar !== undefined ? Math.round(costSoFar * 100) : null
}

function toActivityMs(lastActivity: string | undefined): number | null {
  if (lastActivity === undefined) return null
  const parsed = Date.parse(lastActivity)
  return Number.isFinite(parsed) ? parsed : null
}

function shouldEmit(prev: LastEmission | undefined, costCents: number | null, lastActivityMs: number | null, nowMs: number): boolean {
  if (!prev) return true
  if ((prev.costCents === null) !== (costCents === null)) return true
  if (prev.costCents !== null && costCents !== null && prev.costCents !== costCents) return true
  if ((prev.lastActivityMs === null) !== (lastActivityMs === null)) return true
  if (
    prev.lastActivityMs !== null && lastActivityMs !== null &&
    lastActivityMs - prev.lastActivityMs >= LAST_ACTIVITY_ADVANCE_THRESHOLD_MS
  ) return true
  if (nowMs - prev.emittedAtMs >= HEARTBEAT_INTERVAL_MS) return true
  return false
}

/** One `readFigures` call for every agent; never rejects. */
export async function publishAgentLiveFigures(
  state: LiveFiguresPublisherState,
  eventStore: Pick<EventStore, 'emitOnly'>,
  agents: ReadonlyArray<PublishAgent>,
  deps: PublishDeps = {},
): Promise<void> {
  try {
    await publishAgentLiveFiguresUnsafe(state, eventStore, agents, deps)
  } catch {
    // Never rejects — a derived, best-effort broadcast must not break the poller.
  }
}

async function publishAgentLiveFiguresUnsafe(
  state: LiveFiguresPublisherState,
  eventStore: Pick<EventStore, 'emitOnly'>,
  agents: ReadonlyArray<PublishAgent>,
  deps: PublishDeps,
): Promise<void> {
  const nowMs = deps.now?.() ?? Date.now()
  let figuresByAgentId: Map<string, AgentLiveFigures>
  try {
    figuresByAgentId = await (deps.readFigures ?? readAgentLiveFigures)(agents)
  } catch {
    // The read itself failed (not "no figures for any agent") — emit nothing
    // this call rather than publishing a false all-absent reading.
    return
  }

  for (const agent of agents) {
    const figures = figuresByAgentId.get(agent.id) ?? {}
    const costCents = toCostCents(figures.costSoFar)
    const lastActivityMs = toActivityMs(figures.lastActivity)
    const prev = state.get(agent.id)

    if (!shouldEmit(prev, costCents, lastActivityMs, nowMs)) continue

    // Emit the raw resolved value, not costCents / 100 — a run cost under
    // half a cent rounds to 0 cents, and D-4 says absent, never zero.
    const event: Omit<AgentLiveFiguresChangedEvent, 'sequence'> = {
      type: 'agent.live_figures_changed',
      timestamp: new Date(nowMs).toISOString(),
      payload: {
        agentId: agent.id,
        costSoFar: figures.costSoFar ?? null,
        lastActivity: figures.lastActivity ?? null,
      },
    }
    eventStore.emitOnly(event as never)
    state.set(agent.id, { costCents, lastActivityMs, emittedAtMs: nowMs })
  }

  const presentIds = new Set(agents.map((agent) => agent.id))
  for (const id of state.keys()) {
    if (!presentIds.has(id)) state.delete(id)
  }
}
