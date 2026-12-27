/**
 * Unit tests for shared event reducers (PAN-434)
 *
 * Tests pure logic in packages/contracts/src/event-reducers.ts.
 * These reducers are used by both the server read model and the frontend Zustand store.
 */

import { describe, it, expect } from 'vitest'
import {
  applyEvent,
  applyEvents,
  syncSnapshot,
  INITIAL_READ_MODEL_STATE,
  ReadModelState,
} from '../../packages/contracts/src/event-reducers.js'
import { deriveProjectCi } from '../../packages/contracts/src/project-ci.js'
import type { AgentSnapshot, DashboardSnapshot, DomainEvent, PrStateView, ProjectCiSnapshot } from '../../packages/contracts/src/index.js'

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeState(overrides: Partial<ReadModelState> = {}): ReadModelState {
  return { ...INITIAL_READ_MODEL_STATE, ...overrides }
}

function ts(): string {
  return new Date().toISOString()
}

const baseAgent: AgentSnapshot = {
  id: 'agent-1',
  issueId: 'PAN-1',
  status: 'running',
  phase: 'implementation',
  worktree: '/tmp/agent-1',
  tmuxSession: 'pan-agent-1',
  startedAt: '2026-01-01T10:00:00Z',
  model: 'claude-opus-4-6',
}

// ─── INITIAL_READ_MODEL_STATE ────────────────────────────────────────────────

describe('INITIAL_READ_MODEL_STATE', () => {
  it('starts with sequence 0', () => {
    expect(INITIAL_READ_MODEL_STATE.sequence).toBe(0)
  })

  it('starts with empty collections', () => {
    expect(INITIAL_READ_MODEL_STATE.agentsById).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.derivedIssueStateByIssueId).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.backendPanesById).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.agentOutputById).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.issuesRaw).toEqual([])
    expect(INITIAL_READ_MODEL_STATE.recentActivity).toEqual([])
    expect(INITIAL_READ_MODEL_STATE.shadowInferenceByIssueId).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.observationsByIssueId).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.statusByIssueId).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.rollupsByIssueId).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.resetMarkersByScopeId).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.healthByIssueId).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.ciByProjectKey).toEqual({})
    expect(INITIAL_READ_MODEL_STATE.resources).toBeNull()
  })
})

// ─── syncSnapshot ────────────────────────────────────────────────────────────

describe('syncSnapshot', () => {
  // DashboardSnapshot carries bootstrap state; high-volume output and shadow
  // inference still arrive via events.
  const snapshot: DashboardSnapshot = {
    sequence: 10,
    agents: [baseAgent],
    // PAN-1048 — specialists projection retired; snapshot field kept on the
    // wire for back-compat but the reducer no longer materializes it.
    specialists: [],
    // PAN-3917 FR-6/FR-12 — derived pipeline state and live pane inventory
    // replace the old reviewStatuses bootstrap field.
    derivedIssueStates: [],
    backendPanes: [],
    resources: { cpu: 30, memPercent: 50, memUsed: 1000, memTotal: 2000 },
    timestamp: new Date().toISOString(),
  }

  it('populates agentsById keyed by agent id', () => {
    const state = syncSnapshot(makeState(), snapshot)
    expect(state.agentsById['agent-1']).toEqual(baseAgent)
  })

  it('sets sequence from snapshot', () => {
    const state = syncSnapshot(makeState(), snapshot)
    expect(state.sequence).toBe(10)
  })

  it('sets resources', () => {
    const state = syncSnapshot(makeState(), snapshot)
    expect(state.resources).toEqual({ cpu: 30, memPercent: 50, memUsed: 1000, memTotal: 2000 })
  })

  it('sets issuesRaw from snapshot.issues if present', () => {
    const snapshotWithIssues = { ...snapshot, issues: [{ id: 'PAN-1' }, { id: 'PAN-2' }] } as any
    const state = syncSnapshot(makeState(), snapshotWithIssues)
    expect(state.issuesRaw).toHaveLength(2)
  })

  it('populates derivedIssueStateByIssueId keyed by issueId (PAN-3917 FR-6)', () => {
    const derived = { issueId: 'PAN-1', state: 'in-review' as const }
    const state = syncSnapshot(makeState(), { ...snapshot, derivedIssueStates: [derived] })
    expect(state.derivedIssueStateByIssueId['PAN-1']).toEqual(derived)
  })

  it('populates backendPanesById keyed by pane id (PAN-3917 FR-12)', () => {
    const pane = {
      id: 'pane-1',
      issue: 'PAN-1',
      role: 'work' as const,
      harness: 'claude-code',
      model: 'claude-opus-4-6',
      state: 'working' as const,
    }
    const state = syncSnapshot(makeState(), { ...snapshot, backendPanes: [pane] })
    expect(state.backendPanesById['pane-1']).toEqual(pane)
  })

  it('seeds recentActivity from the snapshot', () => {
    const state = syncSnapshot(makeState(), {
      ...snapshot,
      recentActivity: [{ id: 'activity-1', timestamp: '2026-06-11T23:24:05.000Z', message: 'Restarted' }],
    })
    expect(state.recentActivity).toEqual([
      { id: 'activity-1', timestamp: '2026-06-11T23:24:05.000Z', message: 'Restarted' },
    ])
  })

  it('hydrates conversation progress fields from snapshot', () => {
    const state = syncSnapshot(makeState(), {
      ...snapshot,
      scanProgress: {
        active: true,
        mode: 'system',
        dirs: [],
        dirsProcessed: 1,
        dirsTotal: 2,
        sessionsFound: 3,
        elapsedMs: 4,
        inserted: 5,
        updated: 6,
        skipped: 7,
        errors: 8,
        durationMs: 9,
      },
      enrichStats: { processed: 1, totalCost: 0.02, failures: 0, durationMs: 10 },
      enrichProgressBySessionId: {
        42: { sessionId: 42, level: 2, model: 'claude-sonnet-4-6', cost: 0.01, success: true, timestamp: ts() },
      },
      embedProgressBySessionId: {
        42: { sessionId: 42, model: 'text-embedding-3-small', success: true, timestamp: ts() },
      },
    })

    expect(state.scanProgress?.sessionsFound).toBe(3)
    expect(state.enrichStats?.processed).toBe(1)
    expect(state.enrichProgressBySessionId[42]?.level).toBe(2)
    expect(state.embedProgressBySessionId[42]?.success).toBe(true)
  })

  it('preserves existing issuesRaw when snapshot has no issues field', () => {
    const existing = makeState({ issuesRaw: [{ id: 'OLD' }] as unknown[] })
    const state = syncSnapshot(existing, snapshot)
    expect(state.issuesRaw).toHaveLength(1)
    expect((state.issuesRaw[0] as any).id).toBe('OLD')
  })

  it('hydrates memory state from snapshot', () => {
    const state = syncSnapshot(makeState(), {
      ...snapshot,
      memory: {
        observationsByIssueId: { 'PAN-1': [] },
        healthByIssueId: {
          'PAN-1': {
            projectId: 'overdeck',
            issueId: 'PAN-1',
            status: 'healthy',
            reason: null,
            updatedAt: ts(),
          },
        },
      },
    })

    expect(state.observationsByIssueId['PAN-1']).toEqual([])
    expect(state.healthByIssueId['PAN-1']?.status).toBe('healthy')
  })

  it('hydrates project CI state from the snapshot', () => {
    const record: ProjectCiSnapshot = {
      projectKey: 'overdeck',
      repo: 'eltmon/overdeck',
      branch: 'main',
      headSha: 'sha-a',
      suites: { '1': { status: 'completed', conclusion: 'success' } },
      updatedAt: '2026-08-04T08:00:00.000Z',
    }
    const state = syncSnapshot(makeState(), {
      ...snapshot,
      ciByProjectKey: { overdeck: record },
    })

    expect(state.ciByProjectKey).toEqual({ overdeck: record })
  })

  it('preserves project CI state when the snapshot omits it', () => {
    const record: ProjectCiSnapshot = {
      projectKey: 'overdeck',
      repo: 'eltmon/overdeck',
      branch: 'main',
      headSha: 'sha-a',
      suites: {},
      updatedAt: '2026-08-04T08:00:00.000Z',
    }
    const state = syncSnapshot(makeState({ ciByProjectKey: { overdeck: record } }), snapshot)

    expect(state.ciByProjectKey).toEqual({ overdeck: record })
  })
})

// ─── applyEvent — project CI events ──────────────────────────────────────────

describe('applyEvent — project CI events', () => {
  const existing: ProjectCiSnapshot = {
    projectKey: 'overdeck',
    repo: 'eltmon/overdeck',
    branch: 'main',
    headSha: 'sha-a',
    suites: {
      '1': {
        status: 'completed',
        conclusion: 'success',
        observedAt: '2026-08-04T08:00:00.000Z',
      },
    },
    updatedAt: '2026-08-04T08:00:00.000Z',
  }

  it('ignores a first suite observation that is not verified against the branch head', () => {
    const next = applyEvent(makeState(), {
      type: 'project.ci_suite_observed',
      sequence: 1,
      timestamp: ts(),
      payload: {
        projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-a',
        suiteId: '1', status: 'queued', conclusion: null, observedAt: '2026-08-04T08:00:00.000Z',
      },
    })

    expect(next.ciByProjectKey).toEqual({})
  })

  it('creates a project record from an authoritative first observation', () => {
    const next = applyEvent(makeState(), {
      type: 'project.ci_suite_observed',
      sequence: 1,
      timestamp: ts(),
      payload: {
        projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-a',
        suiteId: '1', status: 'queued', conclusion: null, observedAt: '2026-08-04T08:00:00.000Z',
        authoritativeHead: true,
      },
    })

    expect(next.ciByProjectKey.overdeck).toEqual({
      projectKey: 'overdeck',
      repo: 'eltmon/overdeck',
      branch: 'main',
      headSha: 'sha-a',
      suites: {
        '1': {
          status: 'queued', conclusion: null, htmlUrl: undefined,
          observedAt: '2026-08-04T08:00:00.000Z',
        },
      },
      updatedAt: '2026-08-04T08:00:00.000Z',
    })
  })

  it('merges suites observed for the same head SHA', () => {
    const next = applyEvent(makeState({ ciByProjectKey: { overdeck: existing } }), {
      type: 'project.ci_suite_observed',
      sequence: 2,
      timestamp: ts(),
      payload: {
        projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-a',
        suiteId: '2', status: 'in_progress', conclusion: null, observedAt: '2026-08-04T08:05:00.000Z',
      },
    })

    expect(next.ciByProjectKey.overdeck?.suites['2']).toEqual({
      status: 'in_progress', conclusion: null, htmlUrl: undefined,
      observedAt: '2026-08-04T08:05:00.000Z',
    })
    expect(next.ciByProjectKey.overdeck?.updatedAt).toBe('2026-08-04T08:05:00.000Z')
  })

  it('does not regress a suite from a delayed same-SHA observation', () => {
    const state = makeState({ ciByProjectKey: { overdeck: existing } })
    const next = applyEvent(state, {
      type: 'project.ci_suite_observed',
      sequence: 2,
      timestamp: ts(),
      payload: {
        projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-a',
        suiteId: '1', status: 'queued', conclusion: null, observedAt: '2026-08-04T07:59:00.000Z',
      },
    })

    expect(next.ciByProjectKey).toBe(state.ciByProjectKey)
  })

  it('allows cross-SHA replacement only for an authoritative observation', () => {
    const state = makeState({ ciByProjectKey: { overdeck: existing } })
    const unverified = applyEvent(state, {
      type: 'project.ci_suite_observed',
      sequence: 2,
      timestamp: ts(),
      payload: {
        projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-b',
        suiteId: '3', status: 'queued', conclusion: null, observedAt: '2026-08-04T08:10:00.000Z',
      },
    })
    const verified = applyEvent(state, {
      type: 'project.ci_suite_observed',
      sequence: 3,
      timestamp: ts(),
      payload: {
        projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-b',
        suiteId: '3', status: 'queued', conclusion: null, observedAt: '2026-08-04T08:10:00.000Z',
        authoritativeHead: true,
      },
    })

    expect(unverified.ciByProjectKey).toBe(state.ciByProjectKey)
    expect(verified.ciByProjectKey.overdeck?.headSha).toBe('sha-b')
  })

  it('replaces the projection with the complete authoritative head, including no-suite heads', () => {
    const next = applyEvent(makeState({ ciByProjectKey: { overdeck: existing } }), {
      type: 'project.ci_head_observed',
      sequence: 2,
      timestamp: ts(),
      payload: {
        projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-b',
        suites: {}, observedAt: '2026-08-04T08:10:00.000Z',
      },
    })

    expect(next.ciByProjectKey.overdeck).toMatchObject({ headSha: 'sha-b', suites: {} })
  })

  it('drops an older authoritative projection', () => {
    const state = makeState({ ciByProjectKey: { overdeck: existing } })
    const next = applyEvent(state, {
      type: 'project.ci_head_observed',
      sequence: 2,
      timestamp: ts(),
      payload: {
        projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-old',
        suites: {}, observedAt: '2026-08-04T07:00:00.000Z',
      },
    })

    expect(next.ciByProjectKey).toBe(state.ciByProjectKey)
    expect(next.sequence).toBe(2)
  })
})

describe('the last known CI from before a start (PAN-7660)', () => {
  const payload = (headSha: string, observedAt: string, more: object = {}) => ({ projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha, suites: { 1: { status: 'completed', conclusion: 'success' } }, observedAt, ...more })
  const head = (state: ReadModelState, headSha: string, observedAt: string, more: object = {}) =>
    applyEvent(state, { type: 'project.ci_head_observed', sequence: state.sequence + 1, timestamp: ts(), payload: payload(headSha, observedAt, more) } as never)
  const suite = (state: ReadModelState, headSha: string, observedAt: string, authoritativeHead?: boolean) =>
    applyEvent(state, { type: 'project.ci_suite_observed', sequence: state.sequence + 1, timestamp: ts(), payload: {
      projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha, suiteId: '9', status: 'queued', conclusion: null, observedAt, ...(authoritativeHead === undefined ? {} : { authoritativeHead }) } } as never)
  const [EARLY, LATE] = ['2026-08-04T07:00:00.000Z', '2026-08-04T09:00:00.000Z']
  const last = () => head(makeState({ ciByProjectKey: {} }), 'sha-old', LATE, { lastKnown: true })

  it('is shown while nothing else is known, and never replaces anything', () => {
    expect(last().ciByProjectKey.overdeck).toMatchObject({ headSha: 'sha-old', lastKnown: true, updatedAt: LATE })
    expect(head(last(), 'sha-other', LATE, { lastKnown: true }).ciByProjectKey.overdeck!.headSha).toBe('sha-old')
    const real = head(makeState({ ciByProjectKey: {} }), 'sha-a', EARLY)
    expect(head(real, 'sha-old', LATE, { lastKnown: true }).ciByProjectKey).toBe(real.ciByProjectKey)
  })

  it('gives way to whatever GitHub says now, also with an older time', () => {
    const observed = head(last(), 'sha-a', EARLY).ciByProjectKey.overdeck!
    expect(observed.headSha).toBe('sha-a')
    expect(observed).not.toHaveProperty('lastKnown')
    // The same commit too: a suite of now does not go into the old record.
    expect(suite(last(), 'sha-old', EARLY, true).ciByProjectKey.overdeck).toEqual({
      projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-old', suites: { 9: { status: 'queued', conclusion: null, htmlUrl: undefined, observedAt: EARLY } }, updatedAt: EARLY,
    })
  })

  it('stays when a suite of a commit arrives that is not known to be the CI head', () => {
    expect(suite(last(), 'sha-b', LATE).ciByProjectKey.overdeck).toMatchObject({ headSha: 'sha-old', lastKnown: true })
  })
})

describe('deriveProjectCi', () => {
  it('reports failure before in-progress when any suite has failed', () => {
    const result = deriveProjectCi({
      projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-a',
      suites: {
        failed: { status: 'completed', conclusion: 'failure' },
        running: { status: 'in_progress', conclusion: null },
      },
      updatedAt: '2026-08-04T08:00:00.000Z',
    })

    expect(result).toMatchObject({ state: 'failure', completed: 1, total: 2 })
  })

  it('uses a single suite htmlUrl and a commit checks URL for multiple suites', () => {
    const base: ProjectCiSnapshot = {
      projectKey: 'overdeck', repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-a',
      suites: { '1': { status: 'completed', conclusion: 'success', htmlUrl: 'https://github.com/run/1' } },
      updatedAt: '2026-08-04T08:00:00.000Z',
    }

    expect(deriveProjectCi(base).href).toBe('https://github.com/run/1')
    expect(deriveProjectCi({
      ...base,
      suites: { ...base.suites, '2': { status: 'completed', conclusion: 'success' } },
    }).href).toBe('https://github.com/eltmon/overdeck/commit/sha-a/checks')
  })
})

// ─── applyEvent — agent events ───────────────────────────────────────────────

describe('applyEvent — agent.started', () => {
  it('adds agent to agentsById', () => {
    const state = applyEvent(makeState(), {
      type: 'agent.started',
      sequence: 1,
      timestamp: ts(),
      payload: { agentId: 'agent-1', issueId: 'PAN-1', agent: baseAgent },
    })
    expect(state.agentsById['agent-1']).toEqual(baseAgent)
  })

  it('updates sequence', () => {
    const state = applyEvent(makeState(), {
      type: 'agent.started',
      sequence: 7,
      timestamp: ts(),
      payload: { agentId: 'agent-1', issueId: 'PAN-1', agent: baseAgent },
    })
    expect(state.sequence).toBe(7)
  })
})

describe('applyEvent — agent.created', () => {
  it('adds agent to agentsById', () => {
    const state = applyEvent(makeState(), {
      type: 'agent.created',
      sequence: 2,
      timestamp: ts(),
      payload: { agentId: 'agent-1', issueId: 'PAN-1', agent: baseAgent },
    })
    expect(state.agentsById['agent-1']).toEqual(baseAgent)
  })
})

describe('applyEvent — agent.stopped', () => {
  it('retains agent in agentsById with stopped status', () => {
    const state = makeState({ agentsById: { 'agent-1': baseAgent } })
    const next = applyEvent(state, {
      type: 'agent.stopped',
      sequence: 3,
      timestamp: ts(),
      payload: { agentId: 'agent-1', issueId: 'PAN-1' },
    })
    expect(next.agentsById['agent-1']).toMatchObject({ status: 'stopped', hasLiveTmuxSession: false })
    expect(Object.keys(next.agentsById)).toHaveLength(1)
  })

  it('does not error when agent not found', () => {
    const state = makeState()
    const next = applyEvent(state, {
      type: 'agent.stopped',
      sequence: 3,
      timestamp: ts(),
      payload: { agentId: 'unknown', issueId: 'PAN-99' },
    })
    expect(next.agentsById).toEqual({})
  })

  it('preserves other agents', () => {
    const agent2: AgentSnapshot = { ...baseAgent, id: 'agent-2', issueId: 'PAN-2' }
    const state = makeState({ agentsById: { 'agent-1': baseAgent, 'agent-2': agent2 } })
    const next = applyEvent(state, {
      type: 'agent.stopped',
      sequence: 4,
      timestamp: ts(),
      payload: { agentId: 'agent-1', issueId: 'PAN-1' },
    })
    expect(next.agentsById['agent-2']).toEqual(agent2)
    expect(next.agentsById['agent-1']?.status).toBe('stopped')
    expect(Object.keys(next.agentsById)).toHaveLength(2)
  })

  it('drops stored turn diff summaries for the stopped agent', () => {
    const state = makeState({
      agentsById: { 'agent-1': baseAgent },
      turnDiffSummariesByAgentId: {
        'agent-1': [{ turnId: 'turn-1', completedAt: ts(), files: [] }],
        'agent-2': [{ turnId: 'turn-2', completedAt: ts(), files: [] }],
      },
    })
    const next = applyEvent(state, {
      type: 'agent.stopped',
      sequence: 4,
      timestamp: ts(),
      payload: { agentId: 'agent-1', issueId: 'PAN-1' },
    })
    expect(next.turnDiffSummariesByAgentId['agent-1']).toBeUndefined()
    expect(next.turnDiffSummariesByAgentId['agent-2']).toEqual(state.turnDiffSummariesByAgentId['agent-2'])
  })
})

describe('applyEvent — agent.status_changed', () => {
  it('updates status on known agent', () => {
    const state = makeState({ agentsById: { 'agent-1': baseAgent } })
    const next = applyEvent(state, {
      type: 'agent.status_changed',
      sequence: 5,
      timestamp: ts(),
      payload: { agentId: 'agent-1', status: 'stopped' },
    })
    expect(next.agentsById['agent-1']!.status).toBe('stopped')
  })

  it('leaves agentsById unchanged if agent not found', () => {
    const state = makeState()
    const next = applyEvent(state, {
      type: 'agent.status_changed',
      sequence: 5,
      timestamp: ts(),
      payload: { agentId: 'unknown', status: 'stopped' },
    })
    expect(next.agentsById).toBe(state.agentsById)
  })

  it('updates sequence even when agent not found', () => {
    const state = makeState({ sequence: 0 })
    const next = applyEvent(state, {
      type: 'agent.status_changed',
      sequence: 5,
      timestamp: ts(),
      payload: { agentId: 'unknown', status: 'stopped' },
    })
    expect(next.sequence).toBe(5)
  })

  it('drops stored turn diff summaries when the agent enters a terminal status', () => {
    const state = makeState({
      agentsById: { 'agent-1': baseAgent },
      turnDiffSummariesByAgentId: {
        'agent-1': [{ turnId: 'turn-1', completedAt: ts(), files: [] }],
      },
    })
    const next = applyEvent(state, {
      type: 'agent.status_changed',
      sequence: 5,
      timestamp: ts(),
      payload: { agentId: 'agent-1', status: 'stopped' },
    })
    expect(next.turnDiffSummariesByAgentId['agent-1']).toBeUndefined()
  })

  // PAN-2633 — pending-input wipe must be gated on tmux liveness for idle-alive agents.
  const agentWithPendingInput: AgentSnapshot = {
    ...baseAgent,
    hasPendingQuestion: true,
    pendingQuestionCount: 1,
    pendingQuestionPrompt: 'Approve this plan?',
    pendingQuestionReason: 'plan-approval',
    pendingInputCount: 2,
    pendingInputKinds: ['auq', 'plan'],
    pendingAskUserQuestion: { question: 'Approve this plan?', options: [{ label: 'Yes', value: 'yes' }] } as any,
    pendingProposedPlan: { planId: 'plan-1', title: 'Plan' } as any,
  }

  it('preserves pending-input fields on stopped status when tmux session is live', () => {
    const state = makeState({ agentsById: { 'agent-1': agentWithPendingInput } })
    const next = applyEvent(state, {
      type: 'agent.status_changed',
      sequence: 5,
      timestamp: ts(),
      payload: { agentId: 'agent-1', status: 'stopped', hasLiveTmuxSession: true },
    })
    const agent = next.agentsById['agent-1']!
    expect(agent.hasPendingQuestion).toBe(true)
    expect(agent.pendingQuestionCount).toBe(1)
    expect(agent.pendingQuestionPrompt).toBe('Approve this plan?')
    expect(agent.pendingQuestionReason).toBe('plan-approval')
    expect(agent.pendingInputCount).toBe(2)
    expect(agent.pendingInputKinds).toEqual(['auq', 'plan'])
    expect(agent.pendingAskUserQuestion).toEqual(agentWithPendingInput.pendingAskUserQuestion)
    expect(agent.pendingProposedPlan).toEqual(agentWithPendingInput.pendingProposedPlan)
  })

  it('deletes pending-input fields on stopped status when tmux session is not live', () => {
    const state = makeState({ agentsById: { 'agent-1': agentWithPendingInput } })
    const next = applyEvent(state, {
      type: 'agent.status_changed',
      sequence: 5,
      timestamp: ts(),
      payload: { agentId: 'agent-1', status: 'stopped', hasLiveTmuxSession: false },
    })
    const agent = next.agentsById['agent-1']!
    expect(agent.hasPendingQuestion).toBeUndefined()
    expect(agent.pendingQuestionCount).toBeUndefined()
    expect(agent.pendingQuestionPrompt).toBeUndefined()
    expect(agent.pendingQuestionReason).toBeUndefined()
    expect(agent.pendingInputCount).toBeUndefined()
    expect(agent.pendingInputKinds).toBeUndefined()
    expect(agent.pendingAskUserQuestion).toBeUndefined()
    expect(agent.pendingProposedPlan).toBeUndefined()
  })

  it('deletes pending-input fields on stopped status when hasLiveTmuxSession is absent', () => {
    const state = makeState({ agentsById: { 'agent-1': agentWithPendingInput } })
    const next = applyEvent(state, {
      type: 'agent.status_changed',
      sequence: 5,
      timestamp: ts(),
      payload: { agentId: 'agent-1', status: 'stopped' },
    })
    const agent = next.agentsById['agent-1']!
    expect(agent.hasPendingQuestion).toBeUndefined()
    expect(agent.pendingQuestionCount).toBeUndefined()
    expect(agent.pendingQuestionPrompt).toBeUndefined()
    expect(agent.pendingQuestionReason).toBeUndefined()
    expect(agent.pendingInputCount).toBeUndefined()
    expect(agent.pendingInputKinds).toBeUndefined()
    expect(agent.pendingAskUserQuestion).toBeUndefined()
    expect(agent.pendingProposedPlan).toBeUndefined()
  })

  it('preserves pending-input fields while running regardless of hasLiveTmuxSession', () => {
    const state = makeState({ agentsById: { 'agent-1': agentWithPendingInput } })
    const next = applyEvent(state, {
      type: 'agent.status_changed',
      sequence: 5,
      timestamp: ts(),
      payload: { agentId: 'agent-1', status: 'running', hasLiveTmuxSession: false },
    })
    const agent = next.agentsById['agent-1']!
    expect(agent.hasPendingQuestion).toBe(true)
    expect(agent.pendingQuestionCount).toBe(1)
    expect(agent.pendingQuestionPrompt).toBe('Approve this plan?')
    expect(agent.pendingQuestionReason).toBe('plan-approval')
    expect(agent.pendingInputCount).toBe(2)
    expect(agent.pendingInputKinds).toEqual(['auq', 'plan'])
    expect(agent.pendingAskUserQuestion).toEqual(agentWithPendingInput.pendingAskUserQuestion)
    expect(agent.pendingProposedPlan).toEqual(agentWithPendingInput.pendingProposedPlan)
  })
})

describe('applyEvent — agent.turn_diff_completed', () => {
  it('retains only the latest 200 summaries per agent', () => {
    const existing = Array.from({ length: 200 }, (_, index) => ({
      turnId: `turn-${index + 1}`,
      completedAt: `2026-05-08T05:${String(index).padStart(2, '0')}:00.000Z`,
      files: [{ path: `src/file-${index + 1}.ts`, additions: 1, deletions: 0 }],
    }))
    const state = makeState({ turnDiffSummariesByAgentId: { 'agent-1': existing } })
    const next = applyEvent(state, {
      type: 'agent.turn_diff_completed',
      sequence: 6,
      timestamp: ts(),
      payload: {
        agentId: 'agent-1',
        turnId: 'turn-201',
        completedAt: '2026-05-08T09:21:00.000Z',
        files: [{ path: 'src/file-201.ts', additions: 3, deletions: 1 }],
      },
    })

    expect(next.turnDiffSummariesByAgentId['agent-1']).toHaveLength(200)
    expect(next.turnDiffSummariesByAgentId['agent-1']?.[0]?.turnId).toBe('turn-2')
    expect(next.turnDiffSummariesByAgentId['agent-1']?.at(-1)?.turnId).toBe('turn-201')
  })
})

describe('applyEvent — agent.output_received', () => {
  it('appends lines to existing output', () => {
    const state = makeState({ agentOutputById: { 'agent-1': ['existing'] } })
    const next = applyEvent(state, {
      type: 'agent.output_received',
      sequence: 6,
      timestamp: ts(),
      payload: { agentId: 'agent-1', lines: ['new1', 'new2'] },
    })
    expect(next.agentOutputById['agent-1']).toEqual(['existing', 'new1', 'new2'])
  })

  it('creates new buffer for unknown agent', () => {
    const state = makeState()
    const next = applyEvent(state, {
      type: 'agent.output_received',
      sequence: 6,
      timestamp: ts(),
      payload: { agentId: 'agent-1', lines: ['hello'] },
    })
    expect(next.agentOutputById['agent-1']).toEqual(['hello'])
  })

  it('caps output at 200 lines', () => {
    const bigOutput = Array.from({ length: 199 }, (_, i) => `line ${i}`)
    const state = makeState({ agentOutputById: { 'agent-1': bigOutput } })
    const next = applyEvent(state, {
      type: 'agent.output_received',
      sequence: 7,
      timestamp: ts(),
      payload: { agentId: 'agent-1', lines: ['x', 'y', 'z'] },
    })
    expect(next.agentOutputById['agent-1']!.length).toBe(200)
    // Most recent lines kept
    expect(next.agentOutputById['agent-1']!.at(-1)).toBe('z')
    expect(next.agentOutputById['agent-1']!.at(-2)).toBe('y')
  })
})

// ─── applyEvent — specialist events (sequence-only no-ops post PAN-1048) ────
// The specialistsByName projection has been retired. Specialist lifecycle is
// now visible via agent.started / agent.stopped + role-filtered agentsById.
// Specialist events still flow over the wire so older clients don't crash, but
// the reducer only advances the sequence number.

describe('applyEvent — specialist.* events (post PAN-1048)', () => {
  it('only advances sequence for specialist.started', () => {
    const state = makeState({ sequence: 0 })
    const next = applyEvent(state, {
      type: 'specialist.started',
      sequence: 10,
      timestamp: ts(),
      payload: { name: 'review', state: 'active', isRunning: true },
    } as any)
    expect(next.sequence).toBe(10)
    expect(next.agentsById).toBe(state.agentsById)
  })

  it('only advances sequence for specialist.completed', () => {
    const state = makeState({ sequence: 0 })
    const next = applyEvent(state, {
      type: 'specialist.completed',
      sequence: 11,
      timestamp: ts(),
      payload: { name: 'review', issueId: 'PAN-1' },
    } as any)
    expect(next.sequence).toBe(11)
  })

  it('only advances sequence for specialist.failed', () => {
    const state = makeState({ sequence: 0 })
    const next = applyEvent(state, {
      type: 'specialist.failed',
      sequence: 12,
      timestamp: ts(),
      payload: { name: 'review', issueId: 'PAN-1', error: 'timeout' },
    } as any)
    expect(next.sequence).toBe(12)
  })
})

// ─── applyEvent — derived issue state / backend panes (PAN-3917 FR-6/FR-12) ──

describe('applyEvent — issue_state.changed', () => {
  it('updates derivedIssueStateByIssueId keyed by issueId', () => {
    const issueState = { issueId: 'PAN-1', state: 'changes-requested' as const, attention: 'needs-you' as const }
    const state = applyEvent(makeState(), {
      type: 'issue_state.changed',
      sequence: 15,
      timestamp: ts(),
      payload: { issueState },
    })
    expect(state.derivedIssueStateByIssueId['PAN-1']).toEqual(issueState)
    expect(state.sequence).toBe(15)
  })
})

describe('applyEvent — backend_pane.changed / backend_pane.removed', () => {
  const pane = {
    id: 'pane-2',
    issue: 'PAN-2',
    role: 'review' as const,
    harness: 'claude-code',
    model: 'claude-opus-4-6',
    state: 'idle' as const,
  }

  it('adds/updates a pane in backendPanesById on backend_pane.changed', () => {
    const state = applyEvent(makeState(), {
      type: 'backend_pane.changed',
      sequence: 16,
      timestamp: ts(),
      payload: { pane },
    })
    expect(state.backendPanesById['pane-2']).toEqual(pane)
    expect(state.sequence).toBe(16)
  })

  it('removes a pane from backendPanesById on backend_pane.removed', () => {
    const withPane = makeState({ backendPanesById: { 'pane-2': pane } })
    const state = applyEvent(withPane, {
      type: 'backend_pane.removed',
      sequence: 17,
      timestamp: ts(),
      payload: { paneId: 'pane-2' },
    })
    expect(state.backendPanesById['pane-2']).toBeUndefined()
    expect(state.sequence).toBe(17)
  })
})

// ─── applyEvent — resources ──────────────────────────────────────────────────

describe('applyEvent — resources.updated', () => {
  it('updates resources', () => {
    const resources = { cpu: 45, memPercent: 60, memUsed: 8000, memTotal: 16000 }
    const state = applyEvent(makeState(), {
      type: 'resources.updated',
      sequence: 20,
      timestamp: ts(),
      payload: { resources },
    })
    expect(state.resources).toEqual(resources)
  })
})

// ─── applyEvent — issues ─────────────────────────────────────────────────────

describe('applyEvent — issues.snapshot', () => {
  it('replaces issuesRaw', () => {
    const issues = [{ id: 'PAN-1' }, { id: 'PAN-2' }]
    const state = makeState({ issuesRaw: [{ id: 'OLD' }] })
    const next = applyEvent(state, {
      type: 'issues.snapshot',
      sequence: 25,
      timestamp: ts(),
      payload: { issues } as any,
    })
    expect(next.issuesRaw).toHaveLength(2)
    expect((next.issuesRaw[0] as any).id).toBe('PAN-1')
  })
})

// ─── applyEvent — activity ───────────────────────────────────────────────────

describe('applyEvent — activity.updated', () => {
  it('replaces recentActivity', () => {
    const events = [{ agentId: 'a', type: 'commit', message: 'fix', timestamp: ts() }]
    const state = applyEvent(makeState(), {
      type: 'activity.updated',
      sequence: 30,
      timestamp: ts(),
      payload: { events } as any,
    })
    expect(state.recentActivity).toHaveLength(1)
  })

  it('caps activity at 50 entries', () => {
    const events = Array.from({ length: 60 }, (_, i) => ({
      agentId: `agent-${i}`,
      type: 'activity',
      message: `event ${i}`,
      timestamp: ts(),
    }))
    const state = applyEvent(makeState(), {
      type: 'activity.updated',
      sequence: 31,
      timestamp: ts(),
      payload: { events } as any,
    })
    expect(state.recentActivity).toHaveLength(50)
  })
})

describe('applyEvent — activity.entry and activity.feed_row (PAN-6732)', () => {
  const entry = (id: string, audience: string) => ({
    type: 'activity.entry', sequence: 40, timestamp: ts(),
    payload: { id, source: 'dashboard', level: 'info', message: id, audience },
  }) as any
  const ids = (rows: readonly unknown[]) => rows.map((row) => (row as { id: string }).id)

  it('450 diagnostic rows do not evict a feed row', () => {
    const noise = Array.from({ length: 450 }, (_, i) => entry(`phase-${i}`, 'diagnostic'))
    const state = applyEvents(makeState(), [entry('merged', 'feed'), ...noise])
    expect(ids(state.recentActivity)).toEqual(['merged'])
    expect(state.diagnosticActivity).toHaveLength(300)
    expect(ids(state.diagnosticActivity)[0]).toBe('phase-449')
  })

  it('a same-id row that changes audience leaves the other slice', () => {
    const quiet = applyEvents(makeState(), [entry('other', 'feed'), entry('condition', 'feed'), entry('condition', 'diagnostic')])
    expect(ids(quiet.recentActivity)).toEqual(['other'])
    expect(ids(quiet.diagnosticActivity)).toEqual(['condition'])

    const back = applyEvent(quiet, entry('condition', 'timeline'))
    expect(ids(back.recentActivity)).toEqual(['condition', 'other'])
    expect(back.diagnosticActivity).toEqual([])
  })

  it('activity.feed_row sets and removes a key', () => {
    const feedRow = (key: string, row: unknown) => ({ type: 'activity.feed_row', sequence: -1, timestamp: ts(), payload: { key, row } }) as any
    const row = { kind: 'issue', key: 'issue:PAN-1', stage: 'merged' }
    const set = applyEvents(makeState({ sequence: 7 }), [feedRow('issue:PAN-1', row), feedRow('issue:PAN-2', { ...row, key: 'issue:PAN-2' })])
    expect(set.activityFeedByKey['issue:PAN-1']).toEqual(row)
    expect(set.sequence).toBe(7)

    const removed = applyEvent(set, feedRow('issue:PAN-1', null))
    expect(Object.keys(removed.activityFeedByKey)).toEqual(['issue:PAN-2'])
  })
})

// ─── applyEvent — conversation.title_changed ─────────────────────────────────

describe('applyEvent — conversation.title_changed', () => {
  it('increments conversationsListRevision', () => {
    const state = applyEvent(makeState({ conversationsListRevision: 7 }), {
      type: 'conversation.title_changed',
      sequence: 32,
      timestamp: ts(),
      payload: { conversationName: 'conv-1', title: 'New title', titleSource: 'auto' },
    })
    expect(state.conversationsListRevision).toBe(8)
  })
})

// ─── applyEvent — shadow inference ──────────────────────────────────────────

describe('applyEvent — shadow.inference_update', () => {
  it('updates shadowInferenceByIssueId', () => {
    const state = applyEvent(makeState(), {
      type: 'shadow.inference_update',
      sequence: 40,
      timestamp: ts(),
      payload: { issueId: 'PAN-1', content: 'analysis result' },
    })
    expect(state.shadowInferenceByIssueId['PAN-1']).toBe('analysis result')
  })

  it('preserves existing entries', () => {
    const state = makeState({ shadowInferenceByIssueId: { 'PAN-1': 'existing' } })
    const next = applyEvent(state, {
      type: 'shadow.inference_update',
      sequence: 41,
      timestamp: ts(),
      payload: { issueId: 'PAN-2', content: 'new analysis' },
    })
    expect(next.shadowInferenceByIssueId['PAN-1']).toBe('existing')
    expect(next.shadowInferenceByIssueId['PAN-2']).toBe('new analysis')
  })
})

// ─── applyEvent — sequence tracking ─────────────────────────────────────────

describe('applyEvent — sequence tracking', () => {
  it('uses max of current and event sequence', () => {
    const state = makeState({ sequence: 10 })
    // Lower sequence event should not decrease sequence
    const next = applyEvent(state, {
      type: 'resources.updated',
      sequence: 5,
      timestamp: ts(),
      payload: { resources: { cpu: 1, memPercent: 1, memUsed: 1, memTotal: 2 } },
    })
    expect(next.sequence).toBe(10)
  })

  it('advances sequence when event is higher', () => {
    const state = makeState({ sequence: 10 })
    const next = applyEvent(state, {
      type: 'resources.updated',
      sequence: 15,
      timestamp: ts(),
      payload: { resources: { cpu: 1, memPercent: 1, memUsed: 1, memTotal: 2 } },
    })
    expect(next.sequence).toBe(15)
  })

  it('planning/cost events only update sequence (no data change)', () => {
    const state = makeState({ sequence: 0, agentsById: { 'agent-1': baseAgent } })
    const next = applyEvent(state, {
      type: 'planning.started',
      sequence: 99,
      timestamp: ts(),
      payload: { issueId: 'PAN-1', planningId: 'plan-1' } as any,
    })
    expect(next.sequence).toBe(99)
    expect(next.agentsById).toBe(state.agentsById)
  })
})

// ─── applyEvents (batch) ─────────────────────────────────────────────────────

describe('applyEvents', () => {
  it('applies multiple events in order', () => {
    const state = makeState()
    const next = applyEvents(state, [
      {
        type: 'agent.started',
        sequence: 1,
        timestamp: ts(),
        payload: { agentId: 'agent-1', issueId: 'PAN-1', agent: baseAgent },
      },
      {
        type: 'agent.status_changed',
        sequence: 2,
        timestamp: ts(),
        payload: { agentId: 'agent-1', status: 'stopped' },
      },
    ])
    expect(next.sequence).toBe(2)
    expect(next.agentsById['agent-1']!.status).toBe('stopped')
  })

  it('returns initial state unchanged for empty array', () => {
    const state = makeState()
    expect(applyEvents(state, [])).toBe(state)
  })

  it('final sequence reflects highest event', () => {
    const state = makeState()
    const next = applyEvents(state, [
      {
        type: 'resources.updated',
        sequence: 3,
        timestamp: ts(),
        payload: { resources: { cpu: 1, memPercent: 1, memUsed: 1, memTotal: 2 } },
      },
      {
        type: 'resources.updated',
        sequence: 7,
        timestamp: ts(),
        payload: { resources: { cpu: 2, memPercent: 2, memUsed: 2, memTotal: 4 } },
      },
      {
        type: 'resources.updated',
        sequence: 5,
        timestamp: ts(),
        payload: { resources: { cpu: 3, memPercent: 3, memUsed: 3, memTotal: 6 } },
      },
    ])
    expect(next.sequence).toBe(7)
  })
})

// ─── Workspace Lifecycle Events (PAN-485) ────────────────────────────────────

describe('applyEvent — workspace.created', () => {
  it('is a no-op (only updates sequence)', () => {
    const state = makeState({ agentsById: { 'agent-1': baseAgent } })
    const next = applyEvent(state, {
      type: 'workspace.created',
      sequence: 5,
      timestamp: ts(),
      payload: { issueId: 'PAN-1', workspacePath: '/workspaces/feature-pan-1' },
    })
    expect(next.sequence).toBe(5)
    expect(next.agentsById).toEqual(state.agentsById)
    expect(next.issuesRaw).toEqual(state.issuesRaw)
  })
})

describe('applyEvent — workspace.wipe_started', () => {
  it('sets canonicalStatus and state to wiping on matching issue (by identifier)', () => {
    const state = makeState({
      issuesRaw: [{ identifier: 'PAN-1', canonicalStatus: 'in_progress', state: 'in_progress' }],
    })
    const next = applyEvent(state, {
      type: 'workspace.wipe_started',
      sequence: 6,
      timestamp: ts(),
      payload: { issueId: 'PAN-1' },
    })
    expect((next.issuesRaw[0] as any).canonicalStatus).toBe('wiping')
    expect((next.issuesRaw[0] as any).state).toBe('wiping')
  })

  it('sets canonicalStatus and state to wiping on matching issue (by id)', () => {
    const state = makeState({
      issuesRaw: [{ id: 'issue-uuid-1', canonicalStatus: 'in_progress', state: 'in_progress' }],
    })
    const next = applyEvent(state, {
      type: 'workspace.wipe_started',
      sequence: 6,
      timestamp: ts(),
      payload: { issueId: 'issue-uuid-1' },
    })
    expect((next.issuesRaw[0] as any).canonicalStatus).toBe('wiping')
  })

  it('does not affect other issues', () => {
    const state = makeState({
      issuesRaw: [
        { identifier: 'PAN-1', canonicalStatus: 'in_progress' },
        { identifier: 'PAN-2', canonicalStatus: 'in_progress' },
      ],
    })
    const next = applyEvent(state, {
      type: 'workspace.wipe_started',
      sequence: 6,
      timestamp: ts(),
      payload: { issueId: 'PAN-1' },
    })
    expect((next.issuesRaw[1] as any).canonicalStatus).toBe('in_progress')
  })
})

describe('applyEvent — workspace.destroyed', () => {
  it('removes all agents for the issue from agentsById', () => {
    const agent2: AgentSnapshot = { ...baseAgent, id: 'agent-2', issueId: 'PAN-2' }
    const state = makeState({
      agentsById: { 'agent-1': baseAgent, 'agent-2': agent2 },
      issuesRaw: [{ identifier: 'PAN-1', canonicalStatus: 'in_progress', state: 'in_progress' }],
    })
    const next = applyEvent(state, {
      type: 'workspace.destroyed',
      sequence: 7,
      timestamp: ts(),
      payload: { issueId: 'PAN-1' },
    })
    expect(next.agentsById['agent-1']).toBeUndefined()
    expect(next.agentsById['agent-2']).toEqual(agent2)
  })

  it('resets canonicalStatus and state to todo', () => {
    const state = makeState({
      issuesRaw: [{ identifier: 'PAN-1', canonicalStatus: 'wiping', state: 'wiping' }],
    })
    const next = applyEvent(state, {
      type: 'workspace.destroyed',
      sequence: 7,
      timestamp: ts(),
      payload: { issueId: 'PAN-1' },
    })
    expect((next.issuesRaw[0] as any).canonicalStatus).toBe('todo')
    expect((next.issuesRaw[0] as any).state).toBe('todo')
  })

  it('is safe when no agents exist for the issue', () => {
    const state = makeState({ issuesRaw: [{ identifier: 'PAN-1', canonicalStatus: 'in_progress' }] })
    const next = applyEvent(state, {
      type: 'workspace.destroyed',
      sequence: 7,
      timestamp: ts(),
      payload: { issueId: 'PAN-1' },
    })
    expect(next.agentsById).toEqual({})
  })
})

describe('applyEvent — workspace.deleted', () => {
  it('removes all agents for the issue and resets canonicalStatus to todo', () => {
    const state = makeState({
      agentsById: { 'agent-1': baseAgent },
      issuesRaw: [{ identifier: 'PAN-1', canonicalStatus: 'in_progress', state: 'in_progress' }],
    })
    const next = applyEvent(state, {
      type: 'workspace.deleted',
      sequence: 8,
      timestamp: ts(),
      payload: { issueId: 'PAN-1' },
    })
    expect(next.agentsById['agent-1']).toBeUndefined()
    expect((next.issuesRaw[0] as any).canonicalStatus).toBe('todo')
    expect((next.issuesRaw[0] as any).state).toBe('todo')
  })

  it('removes stored turn diff summaries for agents in the deleted workspace issue', () => {
    const agent2: AgentSnapshot = { ...baseAgent, id: 'agent-2', issueId: 'PAN-2' }
    const state = makeState({
      agentsById: { 'agent-1': baseAgent, 'agent-2': agent2 },
      turnDiffSummariesByAgentId: {
        'agent-1': [{ turnId: 'turn-1', completedAt: ts(), files: [] }],
        'agent-2': [{ turnId: 'turn-2', completedAt: ts(), files: [] }],
      },
    })
    const next = applyEvent(state, {
      type: 'workspace.deleted',
      sequence: 8,
      timestamp: ts(),
      payload: { issueId: 'PAN-1' },
    })
    expect(next.turnDiffSummariesByAgentId['agent-1']).toBeUndefined()
    expect(next.turnDiffSummariesByAgentId['agent-2']).toEqual(state.turnDiffSummariesByAgentId['agent-2'])
  })
})

describe('applyEvent — workspace.aborted', () => {
  it('removes planning agent by sessionName when provided', () => {
    const planningAgent: AgentSnapshot = { ...baseAgent, id: 'planning-pan-1', issueId: 'PAN-1' }
    const workAgent: AgentSnapshot = { ...baseAgent, id: 'agent-pan-1', issueId: 'PAN-1' }
    const state = makeState({ agentsById: { 'planning-pan-1': planningAgent, 'agent-pan-1': workAgent } })
    const next = applyEvent(state, {
      type: 'workspace.aborted',
      sequence: 9,
      timestamp: ts(),
      payload: { issueId: 'PAN-1', sessionName: 'planning-pan-1' },
    })
    expect(next.agentsById['planning-pan-1']).toBeUndefined()
    expect(next.agentsById['agent-pan-1']).toEqual(workAgent)
  })

  it('removes all agents for the issueId when sessionName is not provided', () => {
    const agent2: AgentSnapshot = { ...baseAgent, id: 'agent-2', issueId: 'PAN-2' }
    const state = makeState({ agentsById: { 'agent-1': baseAgent, 'agent-2': agent2 } })
    const next = applyEvent(state, {
      type: 'workspace.aborted',
      sequence: 9,
      timestamp: ts(),
      payload: { issueId: 'PAN-1' },
    })
    expect(next.agentsById['agent-1']).toBeUndefined()
    expect(next.agentsById['agent-2']).toEqual(agent2)
  })

  it('is safe when agent not found by sessionName', () => {
    const state = makeState({ agentsById: {} })
    const next = applyEvent(state, {
      type: 'workspace.aborted',
      sequence: 9,
      timestamp: ts(),
      payload: { issueId: 'PAN-1', sessionName: 'planning-pan-1' },
    })
    expect(next.agentsById).toEqual({})
  })

  it('removes turn diff summaries for the aborted planning session only', () => {
    const planningAgent: AgentSnapshot = { ...baseAgent, id: 'planning-pan-1', issueId: 'PAN-1' }
    const workAgent: AgentSnapshot = { ...baseAgent, id: 'agent-pan-1', issueId: 'PAN-1' }
    const state = makeState({
      agentsById: { 'planning-pan-1': planningAgent, 'agent-pan-1': workAgent },
      turnDiffSummariesByAgentId: {
        'planning-pan-1': [{ turnId: 'turn-plan', completedAt: ts(), files: [] }],
        'agent-pan-1': [{ turnId: 'turn-work', completedAt: ts(), files: [] }],
      },
    })
    const next = applyEvent(state, {
      type: 'workspace.aborted',
      sequence: 9,
      timestamp: ts(),
      payload: { issueId: 'PAN-1', sessionName: 'planning-pan-1' },
    })
    expect(next.turnDiffSummariesByAgentId['planning-pan-1']).toBeUndefined()
    expect(next.turnDiffSummariesByAgentId['agent-pan-1']).toEqual(state.turnDiffSummariesByAgentId['agent-pan-1'])
  })
})

// ─── github.pr_state_changed (PAN-6698) ──────────────────────────────────────

describe('github.pr_state_changed', () => {
  const view = (number: number, overrides: Partial<PrStateView['snapshot']> = {}, observedAt = '2026-12-19T12:00:00.000Z'): PrStateView => ({
    key: { host: 'github.com', repository: 'o/r', number },
    headSha: 'sha', version: 1, observedAt,
    snapshot: {
      state: 'open', isDraft: false, title: '', headBranch: null, baseBranch: null, reviewState: 'none', checks: 'pending', mergeable: null,
      additions: null, deletions: null, changedFiles: null, author: null, updatedAt: null, mergedAt: null, closedAt: null, syncedAt: observedAt,
      ...overrides,
    },
  })
  const changed = (payload: PrStateView) => ({ type: 'github.pr_state_changed' as const, sequence: -1, timestamp: ts(), payload })

  it('holds the open PR and drops it when it merges', () => {
    const open = applyEvent(makeState(), changed(view(7)))
    expect(Object.keys(open.githubPrs)).toEqual(['github.com/o/r#7'])
    expect(applyEvent(open, changed(view(7, { state: 'merged' }))).githubPrs).toEqual({})
  })

  it('keeps the 200 newest PRs', () => {
    const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString()
    let state = makeState()
    for (let n = 1; n <= 201; n += 1) state = applyEvent(state, changed(view(n, {}, at(n))))
    expect(Object.keys(state.githubPrs)).toHaveLength(200)
    expect(state.githubPrs['github.com/o/r#1']).toBeUndefined()
    expect(state.githubPrs['github.com/o/r#201']).toBeDefined()
  })
})

// ─── issue.statusChanged (PAN-7108: ticketStatusKept) ────────────────────────

describe('issue.statusChanged', () => {
  const statusChanged = (payload: Record<string, unknown>, sequence = 5) => ({
    type: 'issue.statusChanged' as const, sequence, timestamp: ts(), payload,
  }) as unknown as DomainEvent

  const withIssue = () => makeState({
    issuesRaw: [{ identifier: 'PAN-1', status: 'In Progress', canonicalStatus: 'in_progress', state: 'in_progress' }],
    sequence: 1,
  })

  it('patches status, canonicalStatus, state and labels for an ordinary ticket', () => {
    const next = applyEvent(withIssue(), statusChanged({ issueId: 'PAN-1', status: 'Done', canonicalStatus: 'done', labels: ['merged'] }))
    expect(next.issuesRaw).toEqual([{ identifier: 'PAN-1', status: 'Done', canonicalStatus: 'done', state: 'done', labels: ['merged'] }])
    expect(next.sequence).toBe(5)
  })

  it('leaves issuesRaw untouched and only advances sequence for a kept ticket', () => {
    const before = withIssue()
    const next = applyEvent(before, statusChanged({ issueId: 'PAN-1', status: 'Done', canonicalStatus: 'done', ticketStatusKept: true }))
    expect(next.issuesRaw).toBe(before.issuesRaw)
    expect(next.sequence).toBe(5)
  })
})
