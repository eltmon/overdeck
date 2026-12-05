import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Effect } from 'effect'

vi.mock('../../../lib/agents.js', () => ({
  listRunningAgents: vi.fn(),
  listRunningAgentsSync: vi.fn(),
  getAgentDir: vi.fn(() => '/tmp/nonexistent'),
}))
const liveIds = new Set<string>()
vi.mock('../../../lib/agents/liveness.js', () => ({
  isAlive: vi.fn(async (id: string) => (liveIds.has(id)
    ? { alive: true, paneAlive: true }
    : { alive: false, reason: 'no-session' })),
}))
vi.mock('../../../lib/shadow-state.js', () => ({
  isShadowed: vi.fn(async () => false),
  getShadowState: vi.fn(async () => null),
}))
vi.mock('../../../lib/workspace/stack-health.js', () => ({
  collectDockerContainerLifecycleSnapshot: vi.fn(() => Effect.succeed([])),
  getWorkspaceStackHealth: vi.fn(() => Effect.succeed({ healthy: true, reasons: [], lastObserved: '2026-05-17T00:00:00.000Z' })),
  inferIssueIdFromStackContainerName: vi.fn(() => null),
}))
vi.mock('../../../lib/restart-status.js', () => ({
  readRestartStatus: vi.fn(async () => null),
  readRestartEvents: vi.fn(async () => []),
  detectConcurrentRestartWriters: vi.fn(() => []),
}))
vi.mock('../../../lib/restart-gate-client.js', () => ({
  readRestartGate: vi.fn(() => Promise.resolve(null)),
}))
vi.mock('../../../lib/cloister/gate-starvation.js', () => ({
  gateStarvationStatusLine: vi.fn(async () => null),
}))
// Pin the display currency/locale so formatDisplayCost's output is
// deterministic regardless of the environment's default Intl locale
// (e.g. de-DE renders "2,50 $" instead of "$2.50").
vi.mock('../../../lib/currency/display-config.js', () => ({
  readDisplayConfig: vi.fn(() => ({ currency: 'USD', locale: 'en-US' })),
  invalidateDisplayConfig: vi.fn(),
}))

// Keep the real applyAgentLiveFigures; stub only the figures lookup itself.
const { readAgentLiveFiguresMock } = vi.hoisted(() => ({ readAgentLiveFiguresMock: vi.fn() }))
vi.mock('../../../lib/agents/agent-live-figures.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/agents/agent-live-figures.js')>()
  return {
    ...actual,
    readAgentLiveFigures: readAgentLiveFiguresMock,
  }
})

import { statusCommand } from '../status.js'
import { listRunningAgentsSync } from '../../../lib/agents.js'

function baseAgent(id: string) {
  return {
    id,
    issueId: 'PAN-832',
    harness: 'claude-code',
    role: 'work',
    model: 'claude-sonnet-4-6',
    workspace: '/tmp/ws',
    startedAt: new Date().toISOString(),
    costSoFar: 0,
    tmuxActive: true,
  }
}

describe('pan status — live figures (PAN-832)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    liveIds.clear()
    readAgentLiveFiguresMock.mockReset()
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({}) })))
  })

  afterEach(() => {
    logSpy.mockRestore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('--json returns the resolved costSoFar/lastActivity instead of the stored placeholder', async () => {
    ;(listRunningAgentsSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue([baseAgent('agent-pan-832')])
    readAgentLiveFiguresMock.mockResolvedValue(
      new Map([['agent-pan-832', { costSoFar: 2.5, lastActivity: '2026-12-05T06:00:00.000Z' }]]),
    )

    await statusCommand({ json: true } as any)

    const printed = JSON.parse(logSpy.mock.calls.map((c) => String(c[0])).join(''))
    expect(printed[0]).toMatchObject({ costSoFar: 2.5, lastActivity: '2026-12-05T06:00:00.000Z' })
  })

  it('--json omits costSoFar and lastActivity keys when no figures resolve', async () => {
    ;(listRunningAgentsSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue([baseAgent('agent-pan-832')])
    readAgentLiveFiguresMock.mockResolvedValue(new Map())

    await statusCommand({ json: true } as any)

    const printed = JSON.parse(logSpy.mock.calls.map((c) => String(c[0])).join(''))
    expect('costSoFar' in printed[0]).toBe(false)
    expect('lastActivity' in printed[0]).toBe(false)
  })

  it('human view prints the formatted Spend: line when a figure resolves', async () => {
    ;(listRunningAgentsSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue([baseAgent('agent-pan-832')])
    readAgentLiveFiguresMock.mockResolvedValue(
      new Map([['agent-pan-832', { costSoFar: 2.5, lastActivity: '2026-12-05T06:00:00.000Z' }]]),
    )

    await statusCommand({} as any)

    const out = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(out).toMatch(/Spend:\s+\$2\.50/)
  })

  it('human view prints "Spend:    --" when no figure resolves', async () => {
    ;(listRunningAgentsSync as unknown as ReturnType<typeof vi.fn>).mockReturnValue([baseAgent('agent-pan-832')])
    readAgentLiveFiguresMock.mockResolvedValue(new Map())

    await statusCommand({} as any)

    const out = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(out).toMatch(/Spend:\s+--/)
  })
})
