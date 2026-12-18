import { Effect } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const detectionMocks = vi.hoisted(() => ({
  detectAwaitingInputForAgent: vi.fn(async () => null),
}))
vi.mock('../../agent-input-detection.js', () => ({
  detectAwaitingInputForAgent: detectionMocks.detectAwaitingInputForAgent,
}))

const backendMocks = vi.hoisted(() => ({
  probeAgentPane: vi.fn(async (): Promise<'present' | 'gone' | 'unknown'> => 'present'),
  hostTerminalBackendName: vi.fn(async (): Promise<'herdr' | 'tmux'> => 'herdr'),
  sessionExists: vi.fn(() => Effect.succeed(false)),
}))
vi.mock('../../terminal-backends/agent-pane-io.js', () => ({ probeAgentPane: backendMocks.probeAgentPane }))
vi.mock('../../terminal-backends/select.js', () => ({ hostTerminalBackendName: backendMocks.hostTerminalBackendName }))
vi.mock('../../tmux.js', () => ({ sessionExists: backendMocks.sessionExists }))

import { TmuxError } from '../../errors.js'
import {
  DESTRUCTIVE_RECOVERY_BLOCKING_REASONS,
  detectPendingOperatorDecision,
  type PendingOperatorDecisionDeps,
} from '../pending-decision-gate.js'

function createDeps(overrides: PendingOperatorDecisionDeps = {}): PendingOperatorDecisionDeps {
  return {
    sessionExists: vi.fn(async () => true),
    detectAwaitingInputForAgent: vi.fn(async () => null),
    countPendingAskUserQuestionsForCurrentAgentSession: vi.fn(async () => 0),
    warn: vi.fn(),
    ...overrides,
  }
}

describe('detectPendingOperatorDecision', () => {
  it('returns a pane decision for a live blocking permission prompt', async () => {
    const deps = createDeps({
      detectAwaitingInputForAgent: vi.fn(async () => ({
        reason: 'tool_permission',
        prompt: 'Allow this Bash command?',
      })),
    })

    await expect(detectPendingOperatorDecision('agent-pan-3228', deps)).resolves.toEqual({
      source: 'pane',
      reason: 'tool_permission',
      prompt: 'Allow this Bash command?',
    })
    expect(deps.countPendingAskUserQuestionsForCurrentAgentSession).not.toHaveBeenCalled()
  })

  it('does not treat rate limits as destructive-recovery blockers', async () => {
    const deps = createDeps({
      detectAwaitingInputForAgent: vi.fn(async () => ({
        reason: 'rate_limit',
        prompt: 'Keep current model or switch?',
      })),
    })

    await expect(detectPendingOperatorDecision('agent-pan-3228', deps)).resolves.toBeNull()
    expect(DESTRUCTIVE_RECOVERY_BLOCKING_REASONS.has('rate_limit')).toBe(false)
  })

  it('returns null when neither detector finds pending operator input', async () => {
    await expect(detectPendingOperatorDecision('agent-pan-3228', createDeps())).resolves.toBeNull()
  })

  it('finds unanswered AskUserQuestion state even without a live tmux session', async () => {
    const detectAwaitingInputForAgent = vi.fn(async () => null)
    const deps = createDeps({
      sessionExists: vi.fn(async () => false),
      detectAwaitingInputForAgent,
      countPendingAskUserQuestionsForCurrentAgentSession: vi.fn(async () => 1),
    })

    await expect(detectPendingOperatorDecision('agent-pan-3228', deps)).resolves.toEqual({
      source: 'jsonl-auq',
      reason: 'ask_user_question',
    })
    expect(detectAwaitingInputForAgent).not.toHaveBeenCalled()
  })

  it('fails open on TmuxError and continues to the JSONL detector', async () => {
    const warning = vi.fn()
    const deps = createDeps({
      detectAwaitingInputForAgent: vi.fn(async () => {
        throw new TmuxError({
          command: 'capture-pane',
          message: 'capture failed',
        })
      }),
      warn: warning,
    })

    await expect(detectPendingOperatorDecision('agent-pan-3228', deps)).resolves.toBeNull()
    expect(deps.countPendingAskUserQuestionsForCurrentAgentSession).toHaveBeenCalledWith('agent-pan-3228')
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining('Pending operator decision pane check failed open for agent-pan-3228'),
    )
  })
})

describe('detectPendingOperatorDecision default detector (PAN-5812)', () => {
  it('reads the pane with { cache: false } after sessionExists confirmed the session', async () => {
    detectionMocks.detectAwaitingInputForAgent.mockClear()
    const deps: PendingOperatorDecisionDeps = {
      sessionExists: vi.fn(async () => true),
      countPendingAskUserQuestionsForCurrentAgentSession: vi.fn(async () => 0),
      warn: vi.fn(),
    }

    await expect(detectPendingOperatorDecision('agent-pan-5812', deps)).resolves.toBeNull()
    expect(detectionMocks.detectAwaitingInputForAgent).toHaveBeenCalledTimes(1)
    expect(detectionMocks.detectAwaitingInputForAgent).toHaveBeenCalledWith('agent-pan-5812', { cache: false })
  })
})

describe('detectPendingOperatorDecision default sessionExists, backend-aware (PAN-5685)', () => {
  beforeEach(() => {
    detectionMocks.detectAwaitingInputForAgent.mockReset()
    detectionMocks.detectAwaitingInputForAgent.mockResolvedValue(null)
    backendMocks.probeAgentPane.mockReset()
    backendMocks.probeAgentPane.mockResolvedValue('present')
    backendMocks.hostTerminalBackendName.mockReset()
    backendMocks.hostTerminalBackendName.mockResolvedValue('herdr')
    backendMocks.sessionExists.mockReset()
    backendMocks.sessionExists.mockReturnValue(Effect.succeed(false))
  })

  function defaultDeps(countPendingAskUserQuestionsForCurrentAgentSession = vi.fn(async () => 0)): PendingOperatorDecisionDeps {
    return { countPendingAskUserQuestionsForCurrentAgentSession, warn: vi.fn() }
  }

  it('Herdr host, probe present: detection runs and tmux is never asked', async () => {
    backendMocks.probeAgentPane.mockResolvedValue('present')
    detectionMocks.detectAwaitingInputForAgent.mockResolvedValue({ reason: 'tool_permission', prompt: 'ok?' })

    await expect(detectPendingOperatorDecision('agent-x', defaultDeps())).resolves.toEqual({
      source: 'pane',
      reason: 'tool_permission',
      prompt: 'ok?',
    })
    expect(detectionMocks.detectAwaitingInputForAgent).toHaveBeenCalledWith('agent-x', { cache: false })
    expect(backendMocks.sessionExists).not.toHaveBeenCalled()
  })

  it('Herdr host, probe unknown: detection runs', async () => {
    backendMocks.probeAgentPane.mockResolvedValue('unknown')

    await detectPendingOperatorDecision('agent-x', defaultDeps())
    expect(detectionMocks.detectAwaitingInputForAgent).toHaveBeenCalledWith('agent-x', { cache: false })
  })

  it('Herdr host, probe gone, tmux has-session true: detection runs (legacy tmux agent)', async () => {
    backendMocks.probeAgentPane.mockResolvedValue('gone')
    backendMocks.sessionExists.mockReturnValue(Effect.succeed(true))

    await detectPendingOperatorDecision('agent-x', defaultDeps())
    expect(backendMocks.sessionExists).toHaveBeenCalledWith('agent-x')
    expect(detectionMocks.detectAwaitingInputForAgent).toHaveBeenCalledWith('agent-x', { cache: false })
  })

  it('Herdr host, probe gone, tmux false: detection does not run', async () => {
    backendMocks.probeAgentPane.mockResolvedValue('gone')
    backendMocks.sessionExists.mockReturnValue(Effect.succeed(false))

    await expect(detectPendingOperatorDecision('agent-x', defaultDeps())).resolves.toBeNull()
    expect(detectionMocks.detectAwaitingInputForAgent).not.toHaveBeenCalled()
  })

  it('Herdr host, probe rejects: fails open with the pane-check warning', async () => {
    backendMocks.probeAgentPane.mockRejectedValue(new Error('herdr socket timeout'))
    const warn = vi.fn()

    await expect(detectPendingOperatorDecision('agent-x', defaultDeps())).resolves.toBeNull()
    await detectPendingOperatorDecision('agent-x', { ...defaultDeps(), warn })
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Pending operator decision pane check failed open for agent-x'),
    )
    expect(detectionMocks.detectAwaitingInputForAgent).not.toHaveBeenCalled()
  })

  it('tmux host: probeAgentPane is never called', async () => {
    backendMocks.hostTerminalBackendName.mockResolvedValue('tmux')
    backendMocks.sessionExists.mockReturnValue(Effect.succeed(true))

    await detectPendingOperatorDecision('agent-x', defaultDeps())
    expect(backendMocks.probeAgentPane).not.toHaveBeenCalled()
    expect(backendMocks.sessionExists).toHaveBeenCalledWith('agent-x')
  })
})
