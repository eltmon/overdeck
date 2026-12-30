/**
 * POST /api/agents/restart-with-current-config keeps the results it already has
 * when one agent's restart rejects, and goes on with the next agents (PAN-7972).
 */
import { Effect, Fiber } from 'effect'
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { eventually } from '../../../../../tests/helpers/eventually.js'
import { EventStoreService } from '../../services/domain-services.js'

const mocks = vi.hoisted(() => ({
  listRunningAgents: vi.fn(),
  getAgentState: vi.fn(),
  restartAgent: vi.fn(),
  listLiveAgentIds: vi.fn(),
  readWorkspacePlanSync: vi.fn(),
}))

vi.mock('../../../../lib/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/agents.js')>()
  return {
    ...actual,
    listRunningAgents: () => Effect.sync(() => mocks.listRunningAgents()),
    getAgentState: mocks.getAgentState,
    restartAgent: mocks.restartAgent,
  }
})

vi.mock('../../../../lib/terminal-backends/inventory.js', () => ({
  listLiveAgentIds: mocks.listLiveAgentIds,
}))

vi.mock('../../../../lib/xbrief/io.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/xbrief/io.js')>()),
  readWorkspacePlanSync: mocks.readWorkspacePlanSync,
  readTierOverrides: () => undefined,
}))

vi.mock('../../../../lib/xbrief/dag.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/xbrief/dag.js')>()),
  getDispatchableItems: () => [{ id: 'item-1' }],
}))

vi.mock('../../../../lib/orders/release-dispatch-evidence.js', () => ({
  pinnedReleaseEvidence: () => undefined,
}))

vi.mock('../../../../lib/agents/staffing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/agents/staffing.js')>()),
  resolveStaffing: () => ({ model: 'claude-new', harness: 'claude-code' }),
}))

vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/config-yaml.js')>()),
  loadConfigSync: () => ({ config: { tieredExecution: { enabled: false } } }),
}))

import { postAgentsRestartWithConfigRoute } from '../agents/lifecycle-restart.js'

const agent = (n: number) => ({
  id: `agent-pan-${n}`,
  issueId: `PAN-${n}`,
  model: 'claude-old',
  role: 'work',
  status: 'running',
  workspace: `/workspaces/pan-${n}`,
})

function restartEffect(agentIds: string[]) {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/agents/restart-with-current-config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentIds }),
  }))
  return Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(postAgentsRestartWithConfigRoute), (app) =>
      Effect.provideService(
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
        EventStoreService,
        { appendAsync: () => Effect.succeed(1) } as any,
      ),
    ),
  )
}

async function restartWithConfig(agentIds: string[]): Promise<{ status: number; body: any }> {
  const response = await Effect.runPromise(restartEffect(agentIds))
  const web = HttpServerResponse.toWeb(response)
  return { status: web.status, body: await web.json() }
}

const statuses = (body: any) => body.results.map((result: any) => [result.id, result.status])
const restartedIds = () => mocks.restartAgent.mock.calls.map(([id]) => id)

function runningAgents(...numbers: number[]) {
  const agents = numbers.map(agent)
  mocks.listRunningAgents.mockReturnValue(agents)
  mocks.listLiveAgentIds.mockResolvedValue(new Set(agents.map((row) => row.id)))
  mocks.getAgentState.mockImplementation((id: string) => agents.find((row) => row.id === id) ?? null)
  return agents.map((row) => row.id)
}

describe('POST /api/agents/restart-with-current-config', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.readWorkspacePlanSync.mockReturnValue({ plan: { items: [{ id: 'item-1' }] } })
    mocks.restartAgent.mockResolvedValue({ success: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps earlier results and goes on when one restart rejects', async () => {
    const ids = runningAgents(1, 2, 3)
    mocks.restartAgent
      .mockResolvedValueOnce({ success: true })
      .mockRejectedValueOnce(new Error('pane spawn failed'))
      .mockResolvedValueOnce({ success: true })

    const { status, body } = await restartWithConfig(ids)

    expect(status).toBe(200)
    expect(statuses(body)).toEqual([[ids[0], 'restarted'], [ids[1], 'error'], [ids[2], 'restarted']])
    expect(body.results[1].error).toBe('pane spawn failed')
    expect(body.restarted).toBe(2)
    expect(body.total).toBe(3)
    expect(restartedIds()).toEqual(ids)
    expect(console.error).toHaveBeenCalledTimes(1)
  })

  it("a synchronous throw while reading an agent is that agent's error", async () => {
    const ids = runningAgents(1, 2, 3)
    const read = mocks.getAgentState.getMockImplementation()!
    mocks.getAgentState.mockImplementation((id: string) => {
      if (id === ids[1]) throw new Error('state file unreadable')
      return read(id)
    })

    const { status, body } = await restartWithConfig(ids)

    expect(status).toBe(200)
    expect(statuses(body)).toEqual([[ids[0], 'restarted'], [ids[1], 'error'], [ids[2], 'restarted']])
    expect(body.results[1].error).toBe('state file unreadable')
    expect(restartedIds()).toEqual([ids[0], ids[2]])
  })

  it('keeps the status of returned failures', async () => {
    const ids = runningAgents(1, 2, 3, 4)
    mocks.restartAgent.mockImplementation(async (id: string) =>
      id === ids[0]
        ? { success: false, error: 'launch refused' }
        : { success: false, error: 'decision pending', code: 'pending-operator-decision' },
    )
    // The plan is read for the eligible list first: only the loop's read fails.
    let readsOfThird = 0
    mocks.readWorkspacePlanSync.mockImplementation((workspace: string) => {
      if (workspace === '/workspaces/pan-3' && ++readsOfThird > 1) return null
      return { plan: { items: [{ id: 'item-1' }] } }
    })
    const read = mocks.getAgentState.getMockImplementation()!
    mocks.getAgentState.mockImplementation((id: string) => (id === ids[3] ? null : read(id)))

    const { status, body } = await restartWithConfig([...ids, 'agent-pan-9'])

    expect(status).toBe(200)
    expect(statuses(body)).toEqual([
      [ids[0], 'failed'],
      [ids[1], 'skipped'],
      [ids[2], 'staffing_error'],
      [ids[3], 'not_found'],
      ['agent-pan-9', 'ineligible'],
    ])
    expect(body.restarted).toBe(0)
  })

  it('an interrupted request restarts no further agent', async () => {
    const ids = runningAgents(1, 2)
    let rejectRestart: (error: Error) => void = () => {}
    mocks.restartAgent.mockImplementation(
      () => new Promise((_resolve, reject) => { rejectRestart = reject }),
    )

    const fiber = Effect.runFork(restartEffect(ids))
    await eventually(() => expect(mocks.restartAgent).toHaveBeenCalledTimes(1))
    await Effect.runPromise(Fiber.interrupt(fiber))
    rejectRestart(new Error('too late'))
    await new Promise((resolve) => setImmediate(resolve))

    expect(restartedIds()).toEqual([ids[0]])
    expect(console.error).not.toHaveBeenCalled()
  })
})
