import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Effect } from 'effect'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { computeAgentEnrichment, EMPTY_PENDING_INPUTS_SCAN } from '../agent-enrichment.js'
import * as agentState from '../agents/agent-state.js'
import * as runtimeState from '../agents/runtime-state.js'
import * as agentInputDetection from '../agent-input-detection.js'
import * as plannerHandoff from '../planning/planner-handoff.js'

vi.mock('../pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }))
vi.mock('../deft/pending.js', () => ({
  deftEscalationQuestions: vi.fn(async () => ({ questions: [], externalCount: 0 })),
  deftMenuQuestion: vi.fn(async () => null),
}))

vi.mock('../agents/agent-state.js', async (importOriginal) => {
  const original = await importOriginal<typeof agentState>()
  return {
    ...original,
    getAgentDir: vi.fn(),
    getAgentState: vi.fn(),
  }
})

vi.mock('../agents/runtime-state.js', async (importOriginal) => {
  const original = await importOriginal<typeof runtimeState>()
  return {
    ...original,
    getAgentRuntimeState: vi.fn(),
  }
})

vi.mock('../agent-input-detection.js', async (importOriginal) => {
  const original = await importOriginal<typeof agentInputDetection>()
  return {
    ...original,
    detectAwaitingInputForAgent: vi.fn(),
  }
})

vi.mock('../planning/planner-handoff.js', () => ({
  plannerHasHandedOff: vi.fn(),
}))

function makeAgentDir(role: string) {
  const dir = mkdtempSync(join(tmpdir(), 'pan-enrichment-handoff-test-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ role }))
  return dir
}

const PLANNER_STATE = {
  id: 'planning-pan-9001',
  role: 'plan',
  issueId: 'PAN-9001',
  workspace: '/w',
  startedAt: '2026-12-05T20:00:00.000Z',
} as ReturnType<typeof agentState.getAgentState>

describe('computeAgentEnrichment turn-end gated on plannerHasHandedOff (PAN-6144)', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)
  const plannerHasHandedOffMock = vi.mocked(plannerHandoff.plannerHasHandedOff)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  function arrange(role: string, agentId: string, state: string) {
    const dir = makeAgentDir(role)
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(dir)
    getAgentStateSyncMock.mockReturnValue(PLANNER_STATE)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state, resolution: 'working', resolutionCount: 0, turnEndedAt: '2026-12-28T00:00:00.000Z' }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    return dir
  }

  it('(a) an idle plan agent that handed off reports no pending input', async () => {
    const agentId = PLANNER_STATE.id
    const dir = arrange('plan', agentId, 'idle')
    plannerHasHandedOffMock.mockResolvedValue(true)

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN, { kind: 'asks_operator', confidence: 0.9, needsAnswer: true, model: 'm' })

    expect(e.pendingInputKinds).toEqual([])
    expect(e.hasPendingQuestion).toBe(false)
    expect(e.pendingQuestionPrompt).toBeUndefined()
    expect('turnEndAssessment' in e).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })

  it('(b) an idle plan agent that has not handed off still reports agentTurnEnded', async () => {
    const agentId = PLANNER_STATE.id
    const dir = arrange('plan', agentId, 'idle')
    plannerHasHandedOffMock.mockResolvedValue(false)

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.pendingInputKinds).toEqual(['agentTurnEnded'])
    expect(e.pendingQuestionPrompt).toBe('Agent finished its turn and is waiting for your reply')
    rmSync(dir, { recursive: true, force: true })
  })

  it('(c) a handed-off plan agent with a pending AskUserQuestion still reports it', async () => {
    const agentId = PLANNER_STATE.id
    const dir = arrange('plan', agentId, 'idle')
    plannerHasHandedOffMock.mockResolvedValue(true)

    const scan = {
      askUserQuestions: [{
        toolId: 'toolu_real',
        timestamp: '2026-12-05T20:30:00.000Z',
        questions: [{ question: 'Which approach?', header: 'Approach', multiSelect: false, options: [{ label: 'A', description: 'a' }] }],
      }],
      enterPlanModeOpen: false,
      exitPlanModePending: false,
    }

    const e = await computeAgentEnrichment(agentId, undefined, false, scan)

    expect(e.pendingInputKinds).toContain('askUserQuestion')
    expect(e.pendingQuestionReason).toBe('user_question')
    rmSync(dir, { recursive: true, force: true })
  })

  it('(d) a handed-off plan agent with a tool_permission pane modal still reports permissionRequest', async () => {
    const agentId = PLANNER_STATE.id
    const dir = arrange('plan', agentId, 'idle')
    plannerHasHandedOffMock.mockResolvedValue(true)
    detectAwaitingInputForAgentMock.mockResolvedValue({ reason: 'tool_permission', prompt: 'Allow?' })

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.pendingInputKinds).toEqual(['permissionRequest'])
    expect(e.hasPendingQuestion).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })

  it('(e) a handed-off plan agent in waiting-on-human still reports it', async () => {
    const agentId = PLANNER_STATE.id
    const dir = makeAgentDir('plan')
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(dir)
    getAgentStateSyncMock.mockReturnValue(PLANNER_STATE)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({
      state: 'waiting-on-human',
      waitingReason: 'other',
      waitingNotification: 'Need input',
      resolution: 'working',
      resolutionCount: 0,
    }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    plannerHasHandedOffMock.mockResolvedValue(true)

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.hasPendingQuestion).toBe(true)
    expect(e.pendingQuestionPrompt).toBe('Need input')
    rmSync(dir, { recursive: true, force: true })
  })

  it('(f) the handoff check is skipped for an active plan agent, a conv agent and a work agent', async () => {
    // Active plan agent: runtimeState.state !== 'idle' short-circuits before the handoff check.
    let dir = arrange('plan', PLANNER_STATE.id, 'active')
    await computeAgentEnrichment(PLANNER_STATE.id, undefined, false, EMPTY_PENDING_INPUTS_SCAN)
    expect(plannerHasHandedOffMock).not.toHaveBeenCalled()
    rmSync(dir, { recursive: true, force: true })

    // Idle conv agent: role is not 'plan', so the handoff check is skipped, and
    // the idle conv agent still reports agentTurnEnded.
    const convId = 'conv-pan-9001'
    dir = makeAgentDir('')
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(dir)
    getAgentStateSyncMock.mockReturnValue({ id: convId, role: undefined } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0, turnEndedAt: '2026-12-28T00:00:00.000Z' }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    const convEnrichment = await computeAgentEnrichment(convId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)
    expect(plannerHasHandedOffMock).not.toHaveBeenCalled()
    expect(convEnrichment.pendingInputKinds).toContain('agentTurnEnded')
    rmSync(dir, { recursive: true, force: true })

    // Idle work agent: role !== 'plan' short-circuits before the handoff check.
    const workId = 'agent-pan-9001'
    dir = makeAgentDir('work')
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(dir)
    getAgentStateSyncMock.mockReturnValue({ id: workId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0, turnEndedAt: '2026-12-28T00:00:00.000Z' }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    await computeAgentEnrichment(workId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)
    expect(plannerHasHandedOffMock).not.toHaveBeenCalled()
    rmSync(dir, { recursive: true, force: true })
  })
})
