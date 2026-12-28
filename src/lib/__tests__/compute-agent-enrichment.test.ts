import { describe, expect, it, vi } from 'vitest'
import { applyEvent, INITIAL_READ_MODEL_STATE, type DomainEvent } from '@overdeck/contracts'
import { Effect } from 'effect'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { computeAgentEnrichment, EMPTY_PENDING_INPUTS_SCAN } from '../agent-enrichment.js'
import * as agentState from '../agents/agent-state.js'
import * as runtimeState from '../agents/runtime-state.js'
import * as agentInputDetection from '../agent-input-detection.js'
import * as deftPending from '../deft/pending.js'
import { answerOperatorDecision, requestOperatorDecision } from '../cloister/operator-decision.js'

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

function makeAgentDir(role: string) {
  const dir = mkdtempSync(join(tmpdir(), 'pan-enrichment-test-'))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ role }))
  return dir
}

describe('computeAgentEnrichment hasActiveSpecialist suppression', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)

  it('produces pendingInputKinds for a review-role agent even when hasActiveSpecialist is true', async () => {
    const agentDir = makeAgentDir('review')
    const agentId = `agent-test-${Date.now()}`
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'review' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue({ reason: 'rate_limit', prompt: 'Switch model?' })

    const enrichment = await computeAgentEnrichment(agentId, undefined, true, EMPTY_PENDING_INPUTS_SCAN)

    expect(enrichment.role).toBe('review')
    expect(enrichment.hasPendingQuestion).toBe(true)
    expect(enrichment.pendingInputKinds).toContain('rateLimit')
    expect(enrichment.pendingInputCount).toBeGreaterThan(0)

    rmSync(agentDir, { recursive: true, force: true })
  })

  it('surfaces a tool_permission pane detection for a work-role agent even when hasActiveSpecialist is true', async () => {
    const agentDir = makeAgentDir('work')
    const agentId = `agent-test-${Date.now()}`
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue({ reason: 'tool_permission', prompt: 'Allow background operator?' })

    const enrichment = await computeAgentEnrichment(agentId, undefined, true, EMPTY_PENDING_INPUTS_SCAN)

    expect(enrichment.role).toBe('work')
    expect(enrichment.hasPendingQuestion).toBe(true)
    expect(enrichment.pendingInputKinds).toEqual(['permissionRequest'])
    expect(enrichment.resolution).toBe('needs_input')

    rmSync(agentDir, { recursive: true, force: true })
  })

  // Review fix (PAN-3233): the pane exemption must not also unsuppress
  // unrelated stale JSONL/plan state sitting in the same scan.
  it('surfaces only the pane permission — not a stale pendingProposedPlan — when both are present under an active specialist', async () => {
    const agentDir = makeAgentDir('work')
    const agentId = `agent-test-${Date.now()}`
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue({ reason: 'tool_permission', prompt: 'Allow background operator?' })
    const scanWithStalePlan = {
      ...EMPTY_PENDING_INPUTS_SCAN,
      exitPlanModePending: true,
      pendingProposedPlan: { toolUseId: 'toolu_stale_plan', askedAt: '2026-07-28T11:00:00.000Z', plan: 'Stale cached plan' },
    }

    const enrichment = await computeAgentEnrichment(agentId, undefined, true, scanWithStalePlan)

    expect(enrichment.hasPendingQuestion).toBe(true)
    expect(enrichment.pendingInputKinds).toEqual(['permissionRequest'])
    expect(enrichment.pendingProposedPlan).toBeUndefined()

    rmSync(agentDir, { recursive: true, force: true })
  })

  it('suppresses a JSONL AskUserQuestion for a work-role agent when hasActiveSpecialist is true', async () => {
    const agentDir = makeAgentDir('work')
    const agentId = `agent-test-${Date.now()}`
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    const scanWithQuestion = {
      ...EMPTY_PENDING_INPUTS_SCAN,
      askUserQuestions: [
        {
          toolId: 'toolu_suppressed_auq',
          timestamp: '2026-07-28T12:00:00.000Z',
          questions: [
            { question: 'Which approach?', header: 'Approach', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] },
          ],
        },
      ],
    }

    const enrichment = await computeAgentEnrichment(agentId, undefined, true, scanWithQuestion)

    expect(enrichment.role).toBe('work')
    expect(enrichment.hasPendingQuestion).toBe(false)
    expect(enrichment.pendingInputKinds).toEqual([])
    expect(enrichment.pendingInputCount).toBe(0)

    rmSync(agentDir, { recursive: true, force: true })
  })

  it('suppresses the whole pendingQuestion fingerprint, not just hasPendingQuestion', async () => {
    const agentDir = makeAgentDir('work')
    const agentId = `agent-test-${Date.now()}`
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    const scanWithQuestion = {
      ...EMPTY_PENDING_INPUTS_SCAN,
      askUserQuestions: [
        {
          toolId: 'toolu_fingerprint_auq',
          timestamp: '2026-07-28T12:00:00.000Z',
          questions: [
            { question: 'Which approach?', header: 'Approach', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] },
          ],
        },
      ],
    }

    const enrichment = await computeAgentEnrichment(agentId, undefined, true, scanWithQuestion)

    expect(enrichment.hasPendingQuestion).toBe(false)
    expect(enrichment.pendingQuestionCount).toBe(0)
    expect(enrichment.pendingQuestionPrompt).toBeUndefined()
    expect(enrichment.pendingQuestionReason).toBeUndefined()

    rmSync(agentDir, { recursive: true, force: true })
  })
})

describe('computeAgentEnrichment pendingQuestionCount folding', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)

  it('counts 1 for a blocking pane detection with no JSONL questions', async () => {
    const agentDir = makeAgentDir('work')
    const agentId = `agent-test-${Date.now()}`
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue({ reason: 'tool_permission', prompt: 'Allow?' })

    const enrichment = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(enrichment.pendingQuestionCount).toBe(1)

    rmSync(agentDir, { recursive: true, force: true })
  })

  it('counts 0 for the generic other fallback', async () => {
    const agentDir = makeAgentDir('work')
    const agentId = `agent-test-${Date.now()}`
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'needs_input', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)

    const enrichment = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(enrichment.pendingQuestionReason).toBe('other')
    expect(enrichment.pendingQuestionCount).toBe(0)

    rmSync(agentDir, { recursive: true, force: true })
  })

  it('reports the JSONL question count unchanged when JSONL questions are pending', async () => {
    const agentDir = makeAgentDir('work')
    const agentId = `agent-test-${Date.now()}`
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    const scanWithQuestion = {
      ...EMPTY_PENDING_INPUTS_SCAN,
      askUserQuestions: [
        {
          toolId: 'toolu_count_auq',
          timestamp: '2026-07-28T12:00:00.000Z',
          questions: [
            { question: 'Which approach?', header: 'Approach', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] },
          ],
        },
      ],
    }

    const enrichment = await computeAgentEnrichment(agentId, undefined, false, scanWithQuestion)

    expect(enrichment.pendingQuestionCount).toBe(1)

    rmSync(agentDir, { recursive: true, force: true })
  })
})

describe('computeAgentEnrichment paneQuestion kind', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)

  it('surfaces paneQuestion for a runtime user_question detection', async () => {
    const agentDir = makeAgentDir('work')
    const agentId = `agent-test-${Date.now()}`
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(
      Effect.succeed({ state: 'waiting-on-human', waitingReason: 'user_question', resolution: 'working', resolutionCount: 0 }),
    )
    detectAwaitingInputForAgentMock.mockResolvedValue(null)

    const enrichment = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(enrichment.hasPendingQuestion).toBe(true)
    expect(enrichment.pendingInputKinds).toEqual(['paneQuestion'])
    expect(enrichment.pendingInputCount).toBe(1)

    rmSync(agentDir, { recursive: true, force: true })
  })
})

/**
 * Regression: the enrichment must never assert "nothing is pending" from a scan
 * it did not perform. An agent blocked on an AskUserQuestion writes nothing to
 * its JSONL, so its mtime never moves again — the poller therefore replays the
 * cached scan forever. When the old code took that path it fabricated an empty
 * scan, which latched the operator's dialog closed until a server restart.
 */
describe('computeAgentEnrichment cached-scan replay', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)

  const scanWithQuestion = {
    askUserQuestions: [
      {
        toolId: 'toolu_cached_auq',
        timestamp: '2026-07-15T12:00:00.000Z',
        questions: [
          {
            question: 'Which approach?',
            header: 'Approach',
            multiSelect: false,
            options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }],
          },
        ],
      },
    ],
    enterPlanModeOpen: false,
    exitPlanModePending: false,
  }

  function arrange(role: string, agentId: string) {
    const agentDir = makeAgentDir(role)
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    return agentDir
  }

  it('surfaces the AskUserQuestion from a replayed scan instead of reporting none', async () => {
    const agentId = 'agent-cached-scan-1'
    const agentDir = arrange('work', agentId)

    const enrichment = await computeAgentEnrichment(agentId, undefined, false, scanWithQuestion)

    expect(enrichment.pendingAskUserQuestion?.toolUseId).toBe('toolu_cached_auq')
    expect(enrichment.pendingInputKinds).toContain('askUserQuestion')
    expect(enrichment.hasPendingQuestion).toBe(true)

    rmSync(agentDir, { recursive: true, force: true })
  })

  it('does not count an agent that drafts its plan as waiting, only one whose plan is ready (PAN-7478)', async () => {
    const agentId = 'agent-drafts-plan'
    const agentDir = arrange('work', agentId)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'active', resolution: 'working', resolutionCount: 0 }))

    const drafting = await computeAgentEnrichment(agentId, undefined, false, { askUserQuestions: [], enterPlanModeOpen: true, exitPlanModePending: false })
    expect(drafting.pendingInputKinds ?? []).toEqual([])
    expect(drafting.hasPendingQuestion).toBe(false)
    const ready = await computeAgentEnrichment(agentId, undefined, false, { askUserQuestions: [], enterPlanModeOpen: true, exitPlanModePending: true })
    expect(ready.pendingInputKinds).toEqual(['exitPlanMode'])

    rmSync(agentDir, { recursive: true, force: true })
  })

  it('re-surfaces the question once specialist suppression clears, without a fresh scan', async () => {
    const agentId = 'agent-cached-scan-2'
    const agentDir = arrange('work', agentId)

    // A review/test/merge specialist parks the work agent: the payload is suppressed.
    const suppressed = await computeAgentEnrichment(agentId, undefined, true, scanWithQuestion)
    expect(suppressed.pendingAskUserQuestion).toBeUndefined()
    expect(suppressed.hasPendingQuestion).toBe(false)

    // Specialist finishes. The JSONL never changed, so only the cached scan is
    // available — the question must come back rather than stay latched off.
    const restored = await computeAgentEnrichment(agentId, undefined, false, scanWithQuestion)
    expect(restored.pendingAskUserQuestion?.toolUseId).toBe('toolu_cached_auq')
    expect(restored.hasPendingQuestion).toBe(true)

    rmSync(agentDir, { recursive: true, force: true })
  })

  it('returns the scan it used so the poller can cache it against the mtime', async () => {
    const agentId = 'agent-cached-scan-3'
    const agentDir = arrange('work', agentId)

    const enrichment = await computeAgentEnrichment(agentId, undefined, false, scanWithQuestion)
    expect(enrichment.jsonlScan).toEqual(scanWithQuestion)

    rmSync(agentDir, { recursive: true, force: true })
  })

  it('surfaces open Deft escalations on an unchanged cached scan, even under specialist suppression (PAN-4849)', async () => {
    const agentId = 'agent-cached-scan-5'
    const agentDir = arrange('work', agentId)
    vi.mocked(deftPending.deftEscalationQuestions).mockResolvedValue({
      questions: [{
        toolId: 'deft-escalation:esc-20261102120100-bbbbbb',
        timestamp: '2026-11-02T12:01:00Z',
        questions: [{ question: 'Which table layout?', header: 'question', multiSelect: false, options: [{ label: 'Dismiss', description: 'Resolve as dismissed' }] }],
      }],
      externalCount: 1,
    })

    for (const hasActiveSpecialist of [false, true]) {
      const enrichment = await computeAgentEnrichment(agentId, '2026-11-02T13:00:00Z', hasActiveSpecialist, EMPTY_PENDING_INPUTS_SCAN)
      expect(enrichment.pendingInputKinds).toEqual(['askUserQuestion'])
      expect(enrichment.pendingAskUserQuestion?.toolUseId).toBe('deft-escalation:esc-20261102120100-bbbbbb')
      expect(enrichment.deftExternalEscalations).toBe(1)
    }

    vi.mocked(deftPending.deftEscalationQuestions).mockResolvedValue({ questions: [], externalCount: 0 })
    rmSync(agentDir, { recursive: true, force: true })
  })

  it('keeps an external-only Deft escalation out of pending input (PAN-4849 review)', async () => {
    const agentId = 'agent-cached-scan-6'
    const agentDir = arrange('work', agentId)
    vi.mocked(deftPending.deftEscalationQuestions).mockResolvedValue({ questions: [], externalCount: 2 })

    const enrichment = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)
    expect(enrichment).toMatchObject({ pendingInputCount: 0, pendingInputKinds: [], hasPendingQuestion: false, deftExternalEscalations: 2 })

    vi.mocked(deftPending.deftEscalationQuestions).mockResolvedValue({ questions: [], externalCount: 0 })
    rmSync(agentDir, { recursive: true, force: true })
  })

  it('reports nothing pending for an explicitly empty scan', async () => {
    const agentId = 'agent-cached-scan-4'
    const agentDir = arrange('work', agentId)

    const enrichment = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)
    expect(enrichment.pendingAskUserQuestion).toBeUndefined()
    expect(enrichment.pendingInputKinds).toEqual([])

    rmSync(agentDir, { recursive: true, force: true })
  })
})

/**
 * An interactive session does not finish — it yields the turn. A question asked
 * in prose leaves no AskUserQuestion tool_use and no modal in the pane, so every
 * other detector misses it and the agent sits silent. Observed live on
 * planning-pan-2760: 36 minutes idle with three options on screen, and the
 * dashboard reporting hasPendingQuestion:false.
 */
describe('computeAgentEnrichment interactive turn-end', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)

  function arrange(role: string, agentId: string, state: string) {
    const agentDir = makeAgentDir(role)
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state, resolution: 'working', resolutionCount: 0, turnEndedAt: '2026-12-28T00:00:00.000Z' }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    return agentDir
  }

  it('flags an idle plan-role agent as waiting on the operator', async () => {
    const agentId = 'planning-pan-2760'
    const dir = arrange('plan', agentId, 'idle')

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.pendingInputKinds).toContain('agentTurnEnded')
    expect(e.hasPendingQuestion).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })

  it('does NOT flag an idle work-role agent — its idle can mean between-items', async () => {
    const agentId = 'agent-pan-2760'
    const dir = arrange('work', agentId, 'idle')

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.pendingInputKinds).not.toContain('agentTurnEnded')
    expect(e.hasPendingQuestion).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })

  it('does NOT flag an actively working plan agent', async () => {
    const agentId = 'planning-pan-2761'
    const dir = arrange('plan', agentId, 'active')

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.pendingInputKinds).not.toContain('agentTurnEnded')
    rmSync(dir, { recursive: true, force: true })
  })

  it('prefers the real question over the generic turn-end when both are true', async () => {
    const agentId = 'planning-pan-2762'
    const dir = arrange('plan', agentId, 'idle')

    const scan = {
      askUserQuestions: [{
        toolId: 'toolu_real',
        timestamp: '2026-07-15T12:00:00.000Z',
        questions: [{ question: 'Which approach?', header: 'Approach', multiSelect: false, options: [{ label: 'A', description: 'a' }] }],
      }],
      enterPlanModeOpen: false,
      exitPlanModePending: false,
    }
    const e = await computeAgentEnrichment(agentId, undefined, false, scan)

    expect(e.pendingInputKinds).toContain('askUserQuestion')
    expect(e.pendingInputKinds).not.toContain('agentTurnEnded')
    expect(e.pendingQuestionReason).toBe('user_question')
    rmSync(dir, { recursive: true, force: true })
  })
})

/** PAN-7710: real event sequences, through the real reducer and the real mapping. */
describe('computeAgentEnrichment: only a real turn end asks the operator (PAN-7710)', () => {
  const PLANNER = 'planning-pan-7712'
  type Step = readonly [type: string, payload: Record<string, unknown>]
  const activity = (value: string, hookName?: string): Step => ['agent.activity_changed', { activity: value, ...(hookName ? { hookName } : {}) }]
  const session = (claudeSessionId: string): Step => ['agent.model_set', { model: 'm', claudeSessionId }]
  const prompt = activity('working', 'UserPromptSubmit')
  const stop = activity('idle', 'Stop')
  const COMPACTED: readonly Step[] = [activity('working', 'PreCompact'), activity('idle', 'SessionStart'), session('s1'), activity('idle', 'PostCompact')]

  /** What the operator is asked after each step. */
  async function kindsAfterEach(steps: readonly Step[], scan = EMPTY_PENDING_INPUTS_SCAN) {
    const dir = makeAgentDir('plan')
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(dir)
    vi.mocked(agentState.getAgentState).mockReturnValue({ id: PLANNER, role: 'plan' } as ReturnType<typeof agentState.getAgentState>)
    vi.mocked(agentInputDetection.detectAwaitingInputForAgent).mockResolvedValue(null)
    let state = INITIAL_READ_MODEL_STATE
    const kinds: string[][] = []
    for (const [index, [type, payload]] of steps.entries()) {
      const event = { type, sequence: index + 1, timestamp: new Date(1_790_000_000_000 + index * 1000).toISOString(), payload: { agentId: PLANNER, ...payload } }
      state = applyEvent(state, event as unknown as DomainEvent)
      const runtime = runtimeState.snapshotToRuntimeState(state.agentRuntimeById[PLANNER] ?? null)
      vi.mocked(runtimeState.getAgentRuntimeState).mockReturnValue(Effect.succeed(runtime))
      kinds.push([...(await computeAgentEnrichment(PLANNER, undefined, false, scan)).pendingInputKinds])
    }
    rmSync(dir, { recursive: true, force: true })
    return kinds
  }

  it('a planner that just started asks nothing', async () => {
    expect((await kindsAfterEach([activity('idle', 'SessionStart'), session('s1')])).flat()).toEqual([])
  })

  it('a planner that thinks after a compaction asks nothing', async () => {
    // planning-pan-7712, 2026-12-27 20:01:28: compacted in its turn, then a silent advisor call for two minutes.
    const steps = [session('s1'), prompt, activity('working', 'PostToolUse'), ...COMPACTED]
    expect((await kindsAfterEach(steps)).flat()).toEqual([])
    const ended = await kindsAfterEach([...steps, activity('working', 'PreToolUse'), activity('working', 'PostToolUse'), stop])
    expect(ended.slice(0, -1).flat()).toEqual([])
    expect(ended.at(-1)).toEqual(['agentTurnEnded'])
  })

  it('a tool call that approves itself asks nothing before, during and after the call', async () => {
    const steps = [prompt, activity('working', 'PreToolUse'), ['agent.thinking_started', { lastToolAt: '2026-12-28T00:00:00.000Z' }] as const, activity('working', 'PostToolUse')]
    expect((await kindsAfterEach(steps)).flat()).toEqual([])
  })

  it('a planner whose turn ended is reported at once, also after a compaction at rest, until it is answered', async () => {
    const kinds = await kindsAfterEach([session('s1'), prompt, stop, ...COMPACTED, ['agent.message_received', { direction: 'to_agent' }], prompt])
    expect(kinds[2]).toEqual(['agentTurnEnded'])
    expect(kinds[6]).toEqual(['agentTurnEnded'])
    expect(kinds.slice(7).flat()).toEqual([])
  })

  it('an AskUserQuestion and an open permission prompt are reported at once, also without turnEndedAt', async () => {
    const question = {
      ...EMPTY_PENDING_INPUTS_SCAN,
      askUserQuestions: [{
        toolId: 'toolu_q', timestamp: '2026-12-28T00:00:00.000Z',
        questions: [{ question: 'Which approach?', header: 'Approach', multiSelect: false, options: [{ label: 'A', description: 'a' }] }],
      }],
    }
    expect(await kindsAfterEach([activity('working', 'PreToolUse')], question)).toEqual([['askUserQuestion']])
    const [permission] = await kindsAfterEach([['agent.waiting_started', { reason: 'tool_permission', message: 'Allow Bash?' }]])
    expect(permission).toEqual(['permissionRequest'])
  })
})

describe('computeAgentEnrichment turnEndAssessment attachment (PAN-4371)', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)

  function arrange(role: string, agentId: string, state: string) {
    const agentDir = makeAgentDir(role)
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state, resolution: 'working', resolutionCount: 0, turnEndedAt: '2026-12-28T00:00:00.000Z' }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    return agentDir
  }

  it('ac1: with no fifth argument, the idle conv-pan-1 shape is unchanged and carries no turnEndAssessment key', async () => {
    const agentId = 'conv-pan-1'
    const dir = arrange('', agentId, 'idle')

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(JSON.stringify(e)).toMatchInlineSnapshot(`"{"hasPendingQuestion":true,"pendingQuestionCount":0,"pendingQuestionPrompt":"Agent finished its turn and is waiting for your reply","pendingQuestionReason":"other","pendingInputCount":1,"pendingInputKinds":["agentTurnEnded"],"resolution":"working","resolutionCount":0,"jsonlScan":{"askUserQuestions":[],"enterPlanModeOpen":false,"exitPlanModePending":false}}"`)
    expect('turnEndAssessment' in e).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })

  it('ac2: with an assessment, an idle conv-pan-1 agent returns it and pendingInputKinds equals [agentTurnEnded]', async () => {
    const agentId = 'conv-pan-1'
    const dir = arrange('', agentId, 'idle')
    const assessment = { kind: 'asks_operator', confidence: 0.9, needsAnswer: true, model: 'm' }

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN, assessment)

    expect(e.turnEndAssessment).toEqual(assessment)
    expect(e.pendingInputKinds).toEqual(['agentTurnEnded'])
    rmSync(dir, { recursive: true, force: true })
  })

  it('ac3: an idle work-role agent (not interactive) given an assessment has no turnEndAssessment key', async () => {
    const agentId = 'agent-pan-4371'
    const dir = arrange('work', agentId, 'idle')
    const assessment = { kind: 'reports_complete', confidence: 0.95, needsAnswer: false, model: 'm' }

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN, assessment)

    expect('turnEndAssessment' in e).toBe(false)
    expect(e.pendingInputKinds).not.toContain('agentTurnEnded')
    rmSync(dir, { recursive: true, force: true })
  })
})

/**
 * The plan payload was a dead wire: the scan produced it and the poller emitted
 * `enrichment.pendingProposedPlan`, but the field was never on AgentEnrichment,
 * so it read `undefined` forever and no plan reached the store from the agent
 * path. It compiled because the root tsconfig excluded the dashboard.
 */
describe('computeAgentEnrichment plan payload', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)

  const scanWithPlan = {
    askUserQuestions: [],
    enterPlanModeOpen: false,
    exitPlanModePending: true,
    pendingProposedPlan: { toolUseId: 'toolu_plan', askedAt: '2026-07-16T03:00:00.000Z', plan: 'Revert 58e23c4.' },
  }

  function arrange(role: string, agentId: string) {
    const dir = makeAgentDir(role)
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(dir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'active', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    return dir
  }

  it('carries the proposed plan through to the enrichment', async () => {
    const agentId = 'agent-pan-2748'
    const dir = arrange('work', agentId)

    const e = await computeAgentEnrichment(agentId, undefined, false, scanWithPlan)

    expect(e.pendingProposedPlan?.toolUseId).toBe('toolu_plan')
    expect(e.pendingInputKinds).toContain('exitPlanMode')
    rmSync(dir, { recursive: true, force: true })
  })

  it('suppresses the plan while a specialist owns the issue', async () => {
    const agentId = 'agent-pan-2749'
    const dir = arrange('work', agentId)

    const e = await computeAgentEnrichment(agentId, undefined, true, scanWithPlan)

    expect(e.pendingProposedPlan).toBeUndefined()
    rmSync(dir, { recursive: true, force: true })
  })
})

/**
 * PAN-3070 — an agent frozen on an unanswered tool-permission prompt was
 * reported `resolution: working` (and `status: healthy` by the REST listing)
 * for hours, while the Decisions surface simultaneously showed it as needing
 * the operator. The runtime resolution is written by the stop hook and stays at
 * whatever it last was, so the detection computed here is the fresher evidence
 * and has to win.
 */
describe('computeAgentEnrichment blocking-prompt resolution', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)

  function arrange(agentId: string) {
    const agentDir = makeAgentDir('work')
    vi.spyOn(agentState, 'getAgentDir').mockReturnValue(agentDir)
    getAgentStateSyncMock.mockReturnValue({ id: agentId, role: 'work' } as ReturnType<typeof agentState.getAgentState>)
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'active', resolution: 'working', resolutionCount: 3 }))
    return agentDir
  }

  it('reports needs_input and a permissionRequest kind for a parked permission prompt', async () => {
    const agentId = 'agent-min-896'
    const dir = arrange(agentId)
    detectAwaitingInputForAgentMock.mockResolvedValue({ reason: 'tool_permission', prompt: 'Allow .devcontainer edit?' })

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.hasPendingQuestion).toBe(true)
    expect(e.pendingQuestionReason).toBe('tool_permission')
    expect(e.resolution).toBe('needs_input')
    expect(e.pendingInputKinds).toContain('permissionRequest')
    expect(e.pendingInputCount).toBeGreaterThan(0)
    rmSync(dir, { recursive: true, force: true })
  })

  it('leaves a genuinely working agent alone', async () => {
    const agentId = 'agent-pan-3070'
    const dir = arrange(agentId)
    detectAwaitingInputForAgentMock.mockResolvedValue(null)

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.hasPendingQuestion).toBe(false)
    expect(e.resolution).toBe('working')
    expect(e.pendingInputKinds).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })

  it('retires a stale needs_input fallback once the agent resumes tool activity', async () => {
    const agentId = 'agent-pan-3367'
    const dir = arrange(agentId)
    getAgentRuntimeStateMock.mockReturnValue(
      Effect.succeed({ state: 'active', resolution: 'needs_input', resolutionCount: 8 }),
    )
    detectAwaitingInputForAgentMock.mockResolvedValue(null)

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.hasPendingQuestion).toBe(false)
    expect(e.pendingQuestionPrompt).toBeUndefined()
    expect(e.pendingInputKinds).toEqual([])
    expect(e.resolution).toBe('needs_input')
    rmSync(dir, { recursive: true, force: true })
  })
})

// PAN-4383: an open `pan ask` decision surfaces as a pending AskUserQuestion.
describe('computeAgentEnrichment operator decision', () => {
  const getAgentRuntimeStateMock = vi.mocked(runtimeState.getAgentRuntimeState)
  const getAgentStateSyncMock = vi.mocked(agentState.getAgentState)
  const detectAwaitingInputForAgentMock = vi.mocked(agentInputDetection.detectAwaitingInputForAgent)

  function setup(agentId: string) {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-enrichment-decision-'))
    getAgentStateSyncMock.mockReturnValue(
      { id: agentId, role: 'work', workspace } as ReturnType<typeof agentState.getAgentState>,
    )
    getAgentRuntimeStateMock.mockReturnValue(Effect.succeed({ state: 'idle', resolution: 'working', resolutionCount: 0 }))
    detectAwaitingInputForAgentMock.mockResolvedValue(null)
    return workspace
  }

  const ask = (workspace: string, agentId: string) => requestOperatorDecision(workspace, {
    issueId: 'PAN-1',
    agentId,
    question: 'Rotate the leaked token?',
    options: ['Yes', 'No'],
  })

  it('surfaces the open decision as an askUserQuestion that needs input', async () => {
    const agentId = 'agent-pan-1'
    const workspace = setup(agentId)
    const decision = ask(workspace, agentId)

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.pendingInputKinds).toContain('askUserQuestion')
    expect(e.pendingAskUserQuestion?.toolUseId).toBe(`operator-decision:${decision.questionId}`)
    expect(e.pendingAskUserQuestion?.questions[0]?.options.map(o => o.label)).toEqual(['Yes', 'No'])
    expect(e.resolution).toBe('needs_input')
    rmSync(workspace, { recursive: true, force: true })
  })

  it('carries the decision context as its own field', async () => {
    const agentId = 'agent-pan-1'
    const workspace = setup(agentId)
    requestOperatorDecision(workspace, {
      issueId: 'PAN-1',
      agentId,
      question: 'Rotate the leaked token?',
      options: ['Yes', 'No'],
      context: 'Push protection blocked the branch.',
    })

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.pendingAskUserQuestion?.questions[0]?.question).toBe('Rotate the leaked token?')
    expect(e.pendingAskUserQuestion?.questions[0]?.context).toBe('Push protection blocked the branch.')
    rmSync(workspace, { recursive: true, force: true })
  })

  it('reports no askUserQuestion once the decision is answered', async () => {
    const agentId = 'agent-pan-1'
    const workspace = setup(agentId)
    answerOperatorDecision(workspace, ask(workspace, agentId), 'Yes', 'dashboard-answer')

    const e = await computeAgentEnrichment(agentId, undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.pendingInputKinds).not.toContain('askUserQuestion')
    expect(e.pendingAskUserQuestion).toBeUndefined()
    rmSync(workspace, { recursive: true, force: true })
  })

  it("does not show another agent's decision", async () => {
    const workspace = setup('agent-pan-1')
    ask(workspace, 'agent-pan-1-slot')

    const e = await computeAgentEnrichment('agent-pan-1', undefined, false, EMPTY_PENDING_INPUTS_SCAN)

    expect(e.pendingInputKinds).not.toContain('askUserQuestion')
    rmSync(workspace, { recursive: true, force: true })
  })

  it('shows only the decision while a specialist is active', async () => {
    const agentId = 'agent-pan-1'
    const workspace = setup(agentId)
    const decision = ask(workspace, agentId)
    const staleScan = {
      ...EMPTY_PENDING_INPUTS_SCAN,
      askUserQuestions: [{
        toolId: 'toolu_stale',
        timestamp: new Date().toISOString(),
        questions: [{ question: 'Old question?', header: 'Old', multiSelect: false, options: [{ label: 'a', description: '' }] }],
      }],
    }

    const e = await computeAgentEnrichment(agentId, undefined, true, staleScan)

    expect(e.pendingInputKinds).toEqual(['askUserQuestion'])
    expect(e.pendingAskUserQuestion?.toolUseId).toBe(`operator-decision:${decision.questionId}`)
    expect(e.pendingQuestionCount).toBe(1)
    expect(e.hasPendingQuestion).toBe(true)
    rmSync(workspace, { recursive: true, force: true })
  })
})
