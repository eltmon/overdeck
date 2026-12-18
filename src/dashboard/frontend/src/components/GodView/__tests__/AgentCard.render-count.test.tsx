import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const subscriptionMocks = vi.hoisted(() => ({
  useAgentOutputSubscription: vi.fn(),
}))

// AgentCard calls useAgentOutputSubscription once per render, so its calls
// count renders per agent id.
vi.mock('../../../hooks/useAgentOutputSubscription', () => subscriptionMocks)
vi.mock('../CanvasTerminal', () => ({ CanvasTerminal: () => <div data-testid="canvas-terminal" /> }))

import { AgentCard } from '../AgentCard'
import { useDashboardStore } from '../../../lib/store'
import type { Agent } from '../../../types'

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    issueId: id.replace('agent-', '').toUpperCase(),
    runtime: 'local',
    model: 'test-model',
    status: 'running',
    role: 'work',
    startedAt: '2026-12-12T00:00:00.000Z',
    lastActivity: '2026-12-12T00:05:00.000Z',
    consecutiveFailures: 0,
    killCount: 0,
    ...overrides,
  } as Agent
}

function rendersOf(id: string): number {
  return subscriptionMocks.useAgentOutputSubscription.mock.calls.filter(([agentId]) => agentId === id).length
}

const IDS = ['agent-pan-1', 'agent-pan-2', 'agent-pan-3', 'agent-pan-4', 'agent-pan-5']

describe('GodView AgentCard render scope (PAN-6446)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:10:00.000Z'))
    subscriptionMocks.useAgentOutputSubscription.mockClear()
    useDashboardStore.setState({
      agentsById: Object.fromEntries(IDS.map((id) => [id, agent(id)])),
      channelPermissionRequestsById: {},
    } as unknown as Parameters<typeof useDashboardStore.setState>[0])
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('shares one 1 s interval across every card uptime counter', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    render(<>{IDS.map((id) => <AgentCard key={id} agent={agent(id)} onClick={() => undefined} />)}</>)

    expect(setIntervalSpy.mock.calls.filter(([, ms]) => ms === 1000)).toHaveLength(1)
  })

  it("does not re-render agent A's card when agent B's status or permissions change", () => {
    render(<>{IDS.map((id) => <AgentCard key={id} agent={agent(id)} onClick={() => undefined} />)}</>)
    const before = rendersOf('agent-pan-1')

    act(() => {
      useDashboardStore.setState((state) => ({
        agentsById: { ...state.agentsById, 'agent-pan-2': { ...state.agentsById['agent-pan-2']!, status: 'stopped' } },
      }))
    })
    act(() => {
      useDashboardStore.setState({
        channelPermissionRequestsById: { 'req-1': { agentId: 'agent-pan-2' } },
      } as unknown as Parameters<typeof useDashboardStore.setState>[0])
    })

    expect(rendersOf('agent-pan-1')).toBe(before)
    expect(rendersOf('agent-pan-2')).toBeGreaterThan(1)
  })

  it('names the last-heard time on its own span and keeps id and role on the card', () => {
    render(<AgentCard agent={agent('agent-pan-1')} onClick={() => undefined} />)

    expect(screen.getByTitle('Last heard: 5m ago')).toBeInTheDocument()
    const card = document.querySelector('[data-agent-id="agent-pan-1"]')!
    expect(card.getAttribute('title')).toBe('PAN-1 · Role: work')
  })
})
