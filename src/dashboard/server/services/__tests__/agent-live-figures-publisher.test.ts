/**
 * PAN-832 WI-8: the live-figures publisher diffs against its own last
 * emission (never the last observed value) and never rejects.
 */
import { Effect } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Schema } from 'effect'
import { DomainEvent, INITIAL_READ_MODEL_STATE, applyEvent } from '@overdeck/contracts'

import {
  createLiveFiguresPublisherState,
  publishAgentLiveFigures,
  type LiveFiguresPublisherState,
} from '../agent-live-figures-publisher.js'

const decodeDomainEvent = Schema.decodeUnknownSync(DomainEvent)

function agent(id: string, overrides: { startedAt?: string; harness?: string; costSoFar?: number; lastActivity?: string } = {}) {
  return { id, startedAt: '2026-12-05T00:00:00.000Z', harness: 'claude-code', ...overrides }
}

describe('publishAgentLiveFigures', () => {
  let emitOnly: ReturnType<typeof vi.fn>
  let state: LiveFiguresPublisherState

  beforeEach(() => {
    emitOnly = vi.fn()
    state = createLiveFiguresPublisherState()
  })

  it('emits one event per agent on the first call, with absolute values', async () => {
    const agents = [agent('agent-a'), agent('agent-b')]
    const readFigures = vi.fn(async () => new Map([
      ['agent-a', { costSoFar: 1.23, lastActivity: '2026-12-05T06:00:00.000Z' }],
      ['agent-b', {}],
    ]))

    await publishAgentLiveFigures(state, { emitOnly }, agents, { readFigures, now: () => 1000 })

    expect(emitOnly).toHaveBeenCalledTimes(2)
    const events = emitOnly.mock.calls.map(([event]) => event)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'agent.live_figures_changed',
      payload: { agentId: 'agent-a', costSoFar: 1.23, lastActivity: '2026-12-05T06:00:00.000Z' },
    }))
    expect(events).toContainEqual(expect.objectContaining({
      type: 'agent.live_figures_changed',
      payload: { agentId: 'agent-b', costSoFar: null, lastActivity: null },
    }))
  })

  it('round-trips through the real reducer: a figures {} event removes the stored costSoFar key', async () => {
    let readModel = applyEvent(INITIAL_READ_MODEL_STATE, decodeDomainEvent({
      type: 'agent.created',
      sequence: 1,
      timestamp: '2026-12-05T00:00:00.000Z',
      payload: {
        agentId: 'agent-a',
        issueId: 'PAN-832',
        agent: { id: 'agent-a', issueId: 'PAN-832', status: 'running', costSoFar: 0 },
      },
    }))

    const agents = [agent('agent-a')]
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map([['agent-a', { costSoFar: 2.5, lastActivity: '2026-12-05T06:00:00.000Z' }]]),
      now: () => 1000,
    })
    const firstEvent = emitOnly.mock.calls[0]![0]
    readModel = applyEvent(readModel, decodeDomainEvent({ ...firstEvent, sequence: -1 }))
    expect(readModel.agentsById['agent-a']).toMatchObject({ costSoFar: 2.5 })

    emitOnly.mockClear()
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map(),
      now: () => 1000 + 61_000,
    })
    const secondEvent = emitOnly.mock.calls[0]![0]
    readModel = applyEvent(readModel, decodeDomainEvent({ ...secondEvent, sequence: -1 }))
    expect('costSoFar' in readModel.agentsById['agent-a']!).toBe(false)
  })

  it('does not emit for a sub-cent cost move and a sub-30s activity move, but emits once either crosses its threshold', async () => {
    const agents = [agent('agent-a')]
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map([['agent-a', { costSoFar: 1.000, lastActivity: '2026-12-05T06:00:00.000Z' }]]),
      now: () => 0,
    })
    emitOnly.mockClear()

    // +$0.004 and +10s at now+10s: below both thresholds, no previous-emission heartbeat either.
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map([['agent-a', { costSoFar: 1.004, lastActivity: '2026-12-05T06:00:10.000Z' }]]),
      now: () => 10_000,
    })
    expect(emitOnly).not.toHaveBeenCalled()

    // +$0.02 crosses a full cent: emits.
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map([['agent-a', { costSoFar: 1.02, lastActivity: '2026-12-05T06:00:10.000Z' }]]),
      now: () => 11_000,
    })
    expect(emitOnly).toHaveBeenCalledTimes(1)
    emitOnly.mockClear()

    // Reset, then check the lastActivity-advance threshold alone.
    state = createLiveFiguresPublisherState()
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map([['agent-a', { costSoFar: 1, lastActivity: '2026-12-05T06:00:00.000Z' }]]),
      now: () => 0,
    })
    emitOnly.mockClear()
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map([['agent-a', { costSoFar: 1, lastActivity: '2026-12-05T06:00:31.000Z' }]]),
      now: () => 31_000,
    })
    expect(emitOnly).toHaveBeenCalledTimes(1)
  })

  it('emits the real sub-cent value, never a rounded-to-zero false absence (D-4)', async () => {
    const agents = [agent('agent-a')]
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map([['agent-a', { costSoFar: 0.003 }]]),
      now: () => 0,
    })

    expect(emitOnly).toHaveBeenCalledTimes(1)
    const event = emitOnly.mock.calls[0]![0] as { payload: { costSoFar: number | null } }
    expect(event.payload.costSoFar).toBe(0.003)
  })

  it('re-emits unchanged figures once 60s have passed since the last emission', async () => {
    const agents = [agent('agent-a')]
    const figures = async () => new Map([['agent-a', { costSoFar: 1, lastActivity: '2026-12-05T06:00:00.000Z' }]])

    await publishAgentLiveFigures(state, { emitOnly }, agents, { readFigures: figures, now: () => 0 })
    emitOnly.mockClear()

    await publishAgentLiveFigures(state, { emitOnly }, agents, { readFigures: figures, now: () => 61_000 })

    expect(emitOnly).toHaveBeenCalledTimes(1)
  })

  it('forgets an agent missing from a later call, and emits again when it reappears', async () => {
    const agents = [agent('agent-a'), agent('agent-b')]
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map([
        ['agent-a', { costSoFar: 1 }],
        ['agent-b', { costSoFar: 1 }],
      ]),
      now: () => 0,
    })
    expect(state.has('agent-b')).toBe(true)
    emitOnly.mockClear()

    // agent-b drops out of the agents list (its pane went away).
    await publishAgentLiveFigures(state, { emitOnly }, [agents[0]!], {
      readFigures: async () => new Map([['agent-a', { costSoFar: 1 }]]),
      now: () => 1_000,
    })
    expect(state.has('agent-b')).toBe(false)
    expect(emitOnly).not.toHaveBeenCalled()

    // agent-b reappears with the SAME figures it had before being forgotten;
    // if it were not forgotten this would be a no-op, not a fresh emission.
    await publishAgentLiveFigures(state, { emitOnly }, agents, {
      readFigures: async () => new Map([
        ['agent-a', { costSoFar: 1 }],
        ['agent-b', { costSoFar: 1 }],
      ]),
      now: () => 2_000,
    })
    const reemitted = emitOnly.mock.calls.map(([event]) => (event as { payload: { agentId: string } }).payload.agentId)
    expect(reemitted).toContain('agent-b')
  })

  it('resolves without throwing and emits nothing when readFigures rejects', async () => {
    const agents = [agent('agent-a')]

    await expect(
      publishAgentLiveFigures(state, { emitOnly }, agents, {
        readFigures: async () => { throw new Error('ledger down') },
        now: () => 0,
      }),
    ).resolves.toBeUndefined()

    expect(emitOnly).not.toHaveBeenCalled()
  })
})

// AC5: the enrichment poller's agent.created payload must not carry the
// legacy costSoFar placeholder for a non-codex harness, and must still carry
// a codex agent's stored value (the host writes it, the ledger sweep lags).
const pollerMocks = vi.hoisted(() => ({
  listRunningAgents: vi.fn(),
  computeAgentEnrichment: vi.fn(),
  getAgentJsonlMtime: vi.fn(),
  getBackendPanes: vi.fn(),
  isBackendInventoryDegraded: vi.fn(),
  readTmuxSessions: vi.fn(),
  saveAgentStateAndEmitEvent: vi.fn(),
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
  store: {
    append: vi.fn(() => 1),
    appendAsync: vi.fn(async () => 1),
    emitOnly: vi.fn(),
  },
}))

vi.mock('../../../../lib/agents.js', () => ({ listRunningAgents: pollerMocks.listRunningAgents }))
vi.mock('../../../../lib/agent-enrichment.js', () => ({
  computeAgentEnrichment: pollerMocks.computeAgentEnrichment,
  getAgentJsonlMtime: pollerMocks.getAgentJsonlMtime,
}))
vi.mock('../backend-inventory.js', () => ({
  getBackendPanes: pollerMocks.getBackendPanes,
  isBackendInventoryDegraded: pollerMocks.isBackendInventoryDegraded,
}))
vi.mock('../../../../lib/terminal-backends/select.js', () => ({ hostTerminalBackendName: async () => 'herdr' }))
vi.mock('../../../../lib/tmux-session-snapshot.js', () => ({ readTmuxSessions: pollerMocks.readTmuxSessions }))
vi.mock('../../event-store.js', () => ({ getEventStore: () => pollerMocks.store }))
vi.mock('../agent-projection.js', () => ({ saveAgentStateAndEmitEvent: pollerMocks.saveAgentStateAndEmitEvent }))
vi.mock('../../../../lib/activity-logger.js', () => ({
  emitActivityEntry: pollerMocks.emitActivityEntry,
  emitActivityTts: pollerMocks.emitActivityTts,
}))
vi.mock('../../read-model.js', () => ({
  toAgentStatus: (status: string) => status,
  toRole: (role: string | undefined) => role,
  toAgentResolution: () => undefined,
}))
// Keep the real publisher wired into the poller, but stub its one ledger/
// runtime read so this AC5 test never touches the database or the network.
vi.mock('../../../../lib/agents/agent-live-figures.js', () => ({
  readAgentLiveFigures: vi.fn(async () => new Map()),
}))

function pollerAgent(id: string, harness: string, costSoFar: number) {
  return {
    id, issueId: 'PAN-832', role: 'work', harness, status: 'running',
    startedAt: '2026-12-05T00:00:00.000Z', workspace: '/tmp/ws', tmuxActive: true, costSoFar,
  }
}

function pollerPane(agentId: string, index: number) {
  return {
    id: `wKZ:p${index}`, terminalId: `term_${index}`, agentId,
    issue: 'PAN-832', role: 'work', state: 'working' as const, harness: 'claude-code', model: 'unknown',
  }
}

function createdPayload(agentId: string): { costSoFar?: number } | undefined {
  return pollerMocks.saveAgentStateAndEmitEvent.mock.calls
    .map(([, event]) => event as { type: string; payload: { agentId: string; agent: { costSoFar?: number } } })
    .find((event) => event.type === 'agent.created' && event.payload.agentId === agentId)
    ?.payload.agent
}

describe('agent enrichment service — agent.created costSoFar (PAN-832 AC5)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    pollerMocks.readTmuxSessions.mockResolvedValue({ available: false, names: new Set() })
    pollerMocks.isBackendInventoryDegraded.mockReturnValue(false)
    pollerMocks.getAgentJsonlMtime.mockResolvedValue(null)
    pollerMocks.computeAgentEnrichment.mockResolvedValue({
      role: 'work', hasPendingQuestion: false, pendingQuestionCount: 0,
      pendingInputCount: 0, pendingInputKinds: [], resolution: 'working', resolutionCount: 0,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('omits costSoFar for a claude-code agent but carries it for a codex agent', async () => {
    pollerMocks.listRunningAgents.mockImplementation(() => Effect.succeed([
      pollerAgent('agent-claude', 'claude-code', 0),
      pollerAgent('agent-codex', 'codex', 3.5),
    ]))
    pollerMocks.getBackendPanes.mockResolvedValue([
      pollerPane('agent-claude', 1),
      pollerPane('agent-codex', 2),
    ])

    const { startAgentEnrichmentService, stopAgentEnrichmentService } = await import('../agent-enrichment-service.js')
    startAgentEnrichmentService()
    await vi.advanceTimersByTimeAsync(10_000)
    stopAgentEnrichmentService()

    expect(createdPayload('agent-claude')?.costSoFar).toBeUndefined()
    expect(createdPayload('agent-codex')?.costSoFar).toBe(3.5)
  })
})
