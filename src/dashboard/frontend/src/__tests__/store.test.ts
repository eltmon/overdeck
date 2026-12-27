/**
 * Unit tests for the DashboardStore event reducers and selectors (PAN-428 B4)
 */

import { beforeEach, describe, it, expect } from 'vitest'
import {
  syncSnapshotReducer,
  applyEventReducer,
  applyEventsReducer,
  selectAgents,
  selectAgentById,
  selectAgentsByRole,
  selectDerivedIssueState,
  selectAgentOutput,
  selectChannelPermissionRequests,
  selectIsBootstrapped,
  selectResources,
  selectIssues,
  selectIssuesByCycle,
  selectIssueByIdentifier,
  selectActiveAgentForIssue,
  selectMemoryObservations,
  selectMemoryStatus,
  selectPendingInputSubjects,
  selectResetMarkersByScope,
  openingTabInputFor,
  useDashboardStore,
  type DashboardState,
} from '../lib/store'
import {
  INITIAL_READ_MODEL_STATE,
  type AgentSnapshot,
  type DashboardSnapshot,
  type DomainEvent,
} from '@overdeck/contracts'

// ─── Test fixtures ────────────────────────────────────────────────────────────

const baseAgent: AgentSnapshot = {
  id: 'agent-1',
  issueId: 'PAN-1',
  workspace: '/ws/1',
  runtime: 'claude-code',
  model: 'claude-sonnet-4',
  status: 'running',
  startedAt: '2026-01-01T00:00:00Z',
}

// PAN-1048 — role-tagged agent fixture used to exercise selectAgentsByRole.
const reviewAgent: AgentSnapshot = {
  id: 'review-1',
  issueId: 'PAN-1',
  workspace: '/ws/1',
  runtime: 'claude-code',
  model: 'claude-sonnet-4',
  status: 'running',
  startedAt: '2026-01-01T00:00:00Z',
  role: 'review',
}

const emptyState: DashboardState = {
  ...INITIAL_READ_MODEL_STATE,
  derivedIssueStateByIssueId: {},
  backendPanesById: {},
  drawer: { issueId: null, tab: 'overview' },
  bootstrapComplete: false,
  snapshotTimestamp: null,
}

function makeSnapshot(seq = 5): DashboardSnapshot {
  return {
    sequence: seq,
    agents: [baseAgent],
    // PAN-1048 — specialists projection retired; field kept on the wire for
    // back-compat but always empty.
    specialists: [],
    reviewStatuses: [],
    issues: [],
    channelPermissionRequests: [],
    timestamp: '2026-01-01T00:00:00Z',
  }
}

function makeEvent(type: DomainEvent['type'], seq: number, payload: Record<string, unknown> = {}): DomainEvent {
  return { type, sequence: seq, timestamp: new Date().toISOString(), payload } as DomainEvent
}

function makeObservation(id: string) {
  return {
    id,
    timestamp: '2026-05-16T12:00:00.000Z',
    projectId: 'overdeck',
    workspaceId: 'feature-pan-1052',
    issueId: 'PAN-1052',
    runId: 'run-1',
    sessionId: 'session-1',
    agentRole: 'work',
    agentHarness: 'claude-code',
    sourceTranscriptOffset: 1,
    actionStatus: `Completed ${id}`,
    narrative: `Narrative ${id}`,
    summary: `Summary ${id}`,
    files: [],
    tags: [],
    tokens: { prompt: 1, completion: 1, total: 2 },
    model: 'stub-model',
  }
}

const memoryStatus = {
  name: 'PAN-1052 memory status',
  headline: 'Memory status updated',
  summary: 'Memory status summary',
  goal: 'Exercise memory store slices',
  phase: 'verifying',
  accomplished: ['observations'],
  decided: [],
  open: [],
  nextSteps: ['continue'],
  confidence: 0.9,
  workingSet: ['src/dashboard/frontend/src/lib/store.ts'],
  tags: ['memory'],
} as const

const resetMarker = {
  id: 'reset-1',
  scope: 'workspace',
  scopeId: 'feature-pan-1052',
  reason: 'reset test',
  fromTimestamp: '2026-05-16T12:00:00.000Z',
  createdAt: '2026-05-16T12:00:00.000Z',
} as const

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  useDashboardStore.setState(emptyState)
})

describe('drawer store slice', () => {
  it('replaces the open issue instead of stacking drawers', () => {
    useDashboardStore.getState().openIssue('PAN-1')
    useDashboardStore.getState().openIssue('PAN-2', 'plan')

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-2', tab: 'plan' })
    expect(window.location.search).toBe('?issue=PAN-2&tab=plan')
  })

  it('closes by removing drawer URL params and resetting state', () => {
    window.history.replaceState(null, '', '/?phase=ship&issue=PAN-1&tab=activity')
    useDashboardStore.getState().syncDrawerFromUrl()

    useDashboardStore.getState().closeIssue()

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: null, tab: 'overview' })
    expect(window.location.search).toBe('?phase=ship')
  })

  it('opens on Conversation, pending, from a URL that names an issue without a tab before bootstrap', () => {
    window.history.replaceState(null, '', '/?issue=PAN-1')
    useDashboardStore.getState().syncDrawerFromUrl()

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1', tab: 'conversation', tabSource: 'pending' })
  })

  it('keeps the closed drawer value when the URL names no issue', () => {
    window.history.replaceState(null, '', '/')
    useDashboardStore.getState().syncDrawerFromUrl()

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: null, tab: 'overview' })
  })

  it.each(['overview', 'terminal'])('keeps an explicit ?tab=%s from the URL', (tab) => {
    window.history.replaceState(null, '', `/?issue=PAN-1&tab=${tab}`)
    useDashboardStore.getState().syncDrawerFromUrl()

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1', tab })
  })

  it('handles rapid open-close-open bursts without creating stale state', () => {
    for (let i = 0; i < 50; i += 1) {
      useDashboardStore.getState().openIssue(`PAN-${i}`)
      useDashboardStore.getState().closeIssue()
    }

    useDashboardStore.getState().openIssue('PAN-final')

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-final', tab: 'conversation', tabSource: 'pending' })
    expect(window.location.search).toBe('?issue=PAN-final')
  })

  it('preserves drawer state through event reducer updates', () => {
    const state = { ...emptyState, drawer: { issueId: 'PAN-1', tab: 'overview' } }
    const next = applyEventReducer(state, makeEvent('agent.created', 1, { agentId: 'agent-1', agent: baseAgent }))

    expect(next.drawer).toEqual({ issueId: 'PAN-1', tab: 'overview' })
  })

  // ─── opening-tab rule (PAN-6326) ──────────────────────────────────────────

  it('opens a backlog issue on Overview, writing no tab to the URL', () => {
    useDashboardStore.setState({ bootstrapComplete: true })
    useDashboardStore.getState().openIssue('PAN-1')

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1', tab: 'overview', tabSource: 'auto' })
    expect(window.location.search).toBe('?issue=PAN-1')
  })

  it('opens a planned issue on Plan', () => {
    useDashboardStore.setState({
      bootstrapComplete: true,
      derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'planned' } },
    })
    useDashboardStore.getState().openIssue('PAN-1')

    expect(useDashboardStore.getState().drawer.tab).toBe('plan')
  })

  it('opens an issue with a live agent on Conversation', () => {
    useDashboardStore.setState({ bootstrapComplete: true, agentsById: { 'agent-1': baseAgent } })
    useDashboardStore.getState().openIssue('PAN-1')

    expect(useDashboardStore.getState().drawer.tab).toBe('conversation')
  })

  it('focuses the waiting agent on Conversation and writes no agent to the URL', () => {
    useDashboardStore.setState({
      bootstrapComplete: true,
      agentsById: { 'agent-1': { ...baseAgent, hasPendingQuestion: true } },
    })
    useDashboardStore.getState().openIssue('PAN-1')

    expect(useDashboardStore.getState().drawer).toEqual({
      issueId: 'PAN-1',
      tab: 'conversation',
      tabSource: 'auto',
      agentId: 'agent-1',
    })
    expect(new URLSearchParams(window.location.search).has('agent')).toBe(false)
  })

  it('keeps a caller-named tab and writes it to the URL', () => {
    useDashboardStore.setState({ bootstrapComplete: true })
    useDashboardStore.getState().openIssue('PAN-1', 'tasks')

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1', tab: 'tasks' })
    expect(window.location.search).toBe('?issue=PAN-1&tab=tasks')
  })

  it('falls through to the rule when the URL names an unknown tab', () => {
    useDashboardStore.setState({ bootstrapComplete: true })
    window.history.replaceState(null, '', '/?issue=PAN-1&tab=nonsense')
    useDashboardStore.getState().syncDrawerFromUrl()

    expect(useDashboardStore.getState().drawer).toEqual({ issueId: 'PAN-1', tab: 'overview', tabSource: 'auto' })
  })

  it('keeps the chosen tab on a same-issue resync with no tab in the URL', () => {
    useDashboardStore.setState({ bootstrapComplete: true })
    useDashboardStore.getState().openIssue('PAN-1')
    expect(useDashboardStore.getState().drawer.tab).toBe('overview')

    useDashboardStore.setState({ agentsById: { 'agent-1': baseAgent } })
    useDashboardStore.getState().syncDrawerFromUrl()

    expect(useDashboardStore.getState().drawer.tab).toBe('overview')
  })
})

// ─── syncSnapshotReducer ──────────────────────────────────────────────────────

describe('syncSnapshotReducer', () => {
  it('sets bootstrapComplete and populates state from snapshot', () => {
    const next = syncSnapshotReducer(emptyState, makeSnapshot(10))
    expect(next.bootstrapComplete).toBe(true)
    expect(next.sequence).toBe(10)
    expect(Object.keys(next.agentsById)).toHaveLength(1)
    expect(next.agentsById['agent-1']).toEqual(baseAgent)
  })
})

// ─── Agent event reducers ─────────────────────────────────────────────────────

describe('applyEventReducer — agent events', () => {
  it('agent.created adds agent to store', () => {
    const event = makeEvent('agent.created', 1, { agentId: 'agent-1', issueId: 'PAN-1', agent: baseAgent })
    const next = applyEventReducer(emptyState, event)
    expect(next.agentsById['agent-1']).toEqual(baseAgent)
    expect(next.sequence).toBe(1)
  })

  it('agent.started adds agent to store', () => {
    const event = makeEvent('agent.started', 2, { agentId: 'agent-1', issueId: 'PAN-1', agent: baseAgent })
    const next = applyEventReducer(emptyState, event)
    expect(next.agentsById['agent-1']).toEqual(baseAgent)
  })

  it('agent.stopped keeps a stopped agent in the store', () => {
    const state: DashboardState = { ...emptyState, agentsById: { 'agent-1': baseAgent } }
    const event = makeEvent('agent.stopped', 3, { agentId: 'agent-1', issueId: 'PAN-1' })
    const next = applyEventReducer(state, event)
    expect(next.agentsById['agent-1']).toMatchObject({ status: 'stopped', hasLivePane: false, hasLiveTmuxSession: false })
    expect(Object.keys(next.agentsById)).toHaveLength(1)
  })

  it('agent.status_changed updates agent status and tmux liveness', () => {
    const state: DashboardState = { ...emptyState, agentsById: { 'agent-1': baseAgent } }
    const event = makeEvent('agent.status_changed', 4, { agentId: 'agent-1', status: 'stopped', hasLiveTmuxSession: false })
    const next = applyEventReducer(state, event)
    expect(next.agentsById['agent-1']!.status).toBe('stopped')
    expect(next.agentsById['agent-1']!.hasLiveTmuxSession).toBe(false)
    // #4105: an event carrying only the deprecated name still sets hasLivePane.
    expect(next.agentsById['agent-1']!.hasLivePane).toBe(false)
  })

  it('agent.status_changed leaves agentsById unchanged if agent not found', () => {
    const event = makeEvent('agent.status_changed', 5, { agentId: 'unknown', status: 'stopped' })
    const next = applyEventReducer(emptyState, event)
    expect(next.agentsById).toEqual({})
    expect(next.agentsById).toBe(emptyState.agentsById)
  })

  it('agent.output_received appends lines and caps at 200', () => {
    const state: DashboardState = {
      ...emptyState,
      agentOutputById: { 'agent-1': ['existing line'] },
    }
    const event = makeEvent('agent.output_received', 6, {
      agentId: 'agent-1',
      lines: ['line 1', 'line 2'],
    })
    const next = applyEventReducer(state, event)
    expect(next.agentOutputById['agent-1']).toEqual(['existing line', 'line 1', 'line 2'])
  })

  it('agent.output_received caps at 200 lines', () => {
    const bigOutput = Array.from({ length: 199 }, (_, i) => `line ${i}`)
    const state: DashboardState = { ...emptyState, agentOutputById: { 'a1': bigOutput } }
    const event = makeEvent('agent.output_received', 7, { agentId: 'a1', lines: ['x', 'y'] })
    const next = applyEventReducer(state, event)
    expect(next.agentOutputById['a1']!.length).toBe(200)
  })
})

// ─── Runtime reducers ─────────────────────────────────────────────────────────

describe('applyEventReducer — runtime events', () => {
  it('agent.channel_reply stores structured reply in runtime snapshot', () => {
    const event = makeEvent('agent.channel_reply', 8, {
      agentId: 'agent-1',
      reply: {
        kind: 'done',
        summary: 'Implementation complete',
        artifactRefs: [{ uri: 'file:///tmp/report.txt', label: 'report' }],
      },
    })
    const next = applyEventReducer(emptyState, event)
    expect(next.agentRuntimeById['agent-1']?.channelReply).toMatchObject({
      kind: 'done',
      summary: 'Implementation complete',
      artifactRefs: [{ uri: 'file:///tmp/report.txt', label: 'report' }],
    })
    expect(next.agentRuntimeById['agent-1']?.resolution).toBe('done')
  })

  it('agent.message_received clears stale channel reply on new inbound message', () => {
    const withReply = applyEventReducer(
      emptyState,
      makeEvent('agent.channel_reply', 9, {
        agentId: 'agent-1',
        reply: { kind: 'needs_input', summary: 'Need answer', artifactRefs: [] },
      }),
    )
    const next = applyEventReducer(
      withReply,
      makeEvent('agent.message_received', 10, {
        agentId: 'agent-1',
        direction: 'to_agent',
        source: 'user',
      }),
    )
    expect(next.agentRuntimeById['agent-1']?.channelReply).toBeUndefined()
  })

  it('agent.stopped clears stale channel reply for restarted agents', () => {
    const withReply = applyEventReducer(
      emptyState,
      makeEvent('agent.channel_reply', 11, {
        agentId: 'agent-1',
        reply: { kind: 'done', summary: 'Implementation complete', artifactRefs: [] },
      }),
    )
    const next = applyEventReducer(
      withReply,
      makeEvent('agent.stopped', 12, {
        agentId: 'agent-1',
        issueId: 'PAN-1',
      }),
    )
    expect(next.agentRuntimeById['agent-1']?.activity).toBe('stopped')
    expect(next.agentRuntimeById['agent-1']?.channelReply).toBeUndefined()
  })
})

// ─── Resource / activity reducers ─────────────────────────────────────────────

describe('applyEventReducer — resources and activity', () => {
  it('resources.updated sets resource stats', () => {
    const resources = { containers: 3, networks: 2 }
    const event = makeEvent('resources.updated', 9, { resources })
    const next = applyEventReducer(emptyState, event)
    expect(next.resources).toEqual(resources)
  })

  it('shadow.inference_update stores content per issue', () => {
    const event = makeEvent('shadow.inference_update', 10, {
      issueId: 'PAN-42',
      content: 'Agent is working on...',
    })
    const next = applyEventReducer(emptyState, event)
    expect(next.shadowInferenceByIssueId['PAN-42']).toBe('Agent is working on...')
  })
})

describe('seedRecentActivity', () => {
  beforeEach(() => {
    useDashboardStore.setState({ recentActivity: [], diagnosticActivity: [], activityFeedByKey: {} })
  })

  it('backfills persisted activity entries fetched over HTTP', () => {
    useDashboardStore.getState().seedRecentActivity([
      { id: 'restart-1', timestamp: '2026-06-11T23:24:05.000Z', audience: 'feed', source: 'dashboard', message: 'Dashboard restarted via pan reload', link: '/conv/2762' },
    ])
    const activity = useDashboardStore.getState().recentActivity as Array<Record<string, unknown>>
    expect(activity).toHaveLength(1)
    expect(activity[0]?.['id']).toBe('restart-1')
    expect(activity[0]?.['link']).toBe('/conv/2762')
  })

  it('keeps live entries on id collisions and sorts newest-first', () => {
    useDashboardStore.setState({
      recentActivity: [
        { id: 'dup', timestamp: '2026-06-11T23:30:00.000Z', audience: 'timeline', source: 'work', message: 'live version' },
      ],
    })
    useDashboardStore.getState().seedRecentActivity([
      { id: 'dup', timestamp: '2026-06-11T23:30:00.000Z', audience: 'timeline', source: 'work', message: 'fetched version' },
      { id: 'older', timestamp: '2026-06-11T22:00:00.000Z', audience: 'feed', source: 'dashboard', message: 'older entry' },
    ])
    const activity = useDashboardStore.getState().recentActivity as Array<Record<string, unknown>>
    expect(activity.map((e) => e['id'])).toEqual(['dup', 'older'])
    expect(activity[0]?.['message']).toBe('live version')
  })

  it('caps the merged list at 50 entries', () => {
    const fetched = Array.from({ length: 80 }, (_, i) => ({
      id: `entry-${i}`,
      timestamp: `2026-06-11T20:00:${String(i % 60).padStart(2, '0')}.000Z`,
      audience: 'feed',
      source: 'dashboard',
      message: `entry ${i}`,
    }))
    useDashboardStore.getState().seedRecentActivity(fetched)
    expect((useDashboardStore.getState().recentActivity as unknown[]).length).toBe(50)
  })

  it('keeps diagnostic rows, and rows stored without an audience, apart from news', () => {
    useDashboardStore.getState().seedRecentActivity([
      { id: 'news', timestamp: '2026-06-11T20:00:00.000Z', audience: 'feed', message: 'merged' },
      { id: 'phase', timestamp: '2026-06-11T20:00:01.000Z', audience: 'diagnostic', message: 'start-agent.phase=spawn' },
      { id: 'old', timestamp: '2026-06-11T20:00:02.000Z', message: 'stored before PAN-6732' },
    ])
    const ids = (rows: unknown[]) => (rows as Array<{ id: string }>).map((row) => row.id)
    expect(ids(useDashboardStore.getState().recentActivity)).toEqual(['news'])
    expect(ids(useDashboardStore.getState().diagnosticActivity)).toEqual(['old', 'phase'])
  })

  it('seedActivityFeed replaces the rows but keeps every change made while the request was in flight', () => {
    const row = (key: string, summary: string) => ({ kind: 'issue', key, at: '2026-06-11T20:00:00.000Z', summary }) as never
    const patch = (key: string, value: unknown) =>
      useDashboardStore.getState().applyEvent(makeEvent('activity.feed_row', 1, { key, row: value }))
    useDashboardStore.setState({
      activityFeedByKey: { same: row('same', 'old'), changed: row('changed', 'old'), left: row('left', 'old'), gone: row('gone', 'old') },
    })
    const before = useDashboardStore.getState().activityFeedByKey
    patch('changed', row('changed', 'live'))
    patch('left', null)
    patch('appeared', row('appeared', 'live'))
    useDashboardStore.getState().seedActivityFeed([row('same', 'fetched'), row('changed', 'fetched'), row('left', 'fetched')], before)
    const rows = useDashboardStore.getState().activityFeedByKey as Record<string, { summary: string }>
    expect(Object.fromEntries(Object.entries(rows).map(([key, value]) => [key, value.summary])))
      .toEqual({ same: 'fetched', changed: 'live', appeared: 'live' })
  })
})

// ─── Memory reducers ──────────────────────────────────────────────────────────

describe('applyEventReducer — memory events', () => {
  it('stores memory observations by issue through the shared reducer', () => {
    const observation = makeObservation('obs-1')
    const next = applyEventReducer(
      emptyState,
      makeEvent('memory.observation_created', 11, { observation }),
    )

    expect(next.observationsByIssueId['PAN-1052']).toEqual([observation])
    expect(next.sequence).toBe(11)
  })

  it('caps memory observations at 50 per issue', () => {
    const events = Array.from({ length: 51 }, (_, index) => makeEvent(
      'memory.observation_created',
      index + 1,
      { observation: makeObservation(`obs-${index}`) },
    ))

    const next = applyEventsReducer(emptyState, events)

    expect(next.observationsByIssueId['PAN-1052']).toHaveLength(50)
    expect(next.observationsByIssueId['PAN-1052']?.[0]?.id).toBe('obs-1')
    expect(next.observationsByIssueId['PAN-1052']?.[49]?.id).toBe('obs-50')
  })

  it('stores memory status and reset markers by key', () => {
    const withStatus = applyEventReducer(
      emptyState,
      makeEvent('memory.status_updated', 12, {
        identity: { projectId: 'overdeck', workspaceId: 'feature-pan-1052', issueId: 'PAN-1052' },
        status: memoryStatus,
      }),
    )
    const next = applyEventReducer(
      withStatus,
      makeEvent('memory.reset_marker_created', 13, { marker: resetMarker }),
    )

    expect(next.statusByIssueId['PAN-1052']).toEqual(memoryStatus)
    expect(next.resetMarkersByScopeId['workspace:feature-pan-1052']).toEqual([resetMarker])
  })
})

// ─── applyEventsReducer ───────────────────────────────────────────────────────

describe('applyEventsReducer', () => {
  it('applies a batch of events in order', () => {
    const events: DomainEvent[] = [
      makeEvent('agent.created', 1, { agentId: 'a1', issueId: 'PAN-1', agent: baseAgent }),
      makeEvent('agent.stopped', 2, { agentId: 'a1', issueId: 'PAN-1' }),
    ]
    const next = applyEventsReducer(emptyState, events)
    expect(next.agentsById['a1']).toMatchObject({
      status: 'stopped',
      hasLiveTmuxSession: false,
    })
    expect(next.sequence).toBe(2)
  })

  it('sequence is set to maximum seen across events', () => {
    const events: DomainEvent[] = [
      makeEvent('agent.created', 5, { agentId: 'a1', issueId: 'PAN-1', agent: baseAgent }),
      makeEvent('agent.stopped', 7, { agentId: 'a1', issueId: 'PAN-1' }),
    ]
    const next = applyEventsReducer(emptyState, events)
    expect(next.sequence).toBe(7)
  })
})

// ─── Selectors ────────────────────────────────────────────────────────────────

describe('selectors', () => {
  const state: DashboardState = {
    ...emptyState,
    bootstrapComplete: true,
    agentsById: { 'a1': baseAgent, 'review-1': reviewAgent },
    agentOutputById: { 'a1': ['line 1', 'line 2'] },
    resources: { containers: 5, networks: 3 },
  }

  it('selectAgents returns array of agents', () => {
    expect(selectAgents(state).map((a) => a.id).sort()).toEqual(['agent-1', 'review-1'])
  })

  it('selectAgentById returns agent for known id', () => {
    expect(selectAgentById('a1')(state)).toEqual(baseAgent)
  })

  it('selectAgentById returns undefined for unknown id', () => {
    expect(selectAgentById('unknown')(state)).toBeUndefined()
  })

  it('selectAgentsByRole returns role-tagged agents (PAN-1048)', () => {
    expect(selectAgentsByRole('review')(state)).toEqual([reviewAgent])
    expect(selectAgentsByRole('test')(state)).toEqual([])
  })

  it('selectDerivedIssueState returns undefined when not present', () => {
    expect(selectDerivedIssueState('PAN-1')(state)).toBeUndefined()
  })

  it('selectDerivedIssueState finds an issue whose id was typed in lower case (PAN-7434)', () => {
    const derived = { issueId: 'PAN-1', state: 'working' } as const
    expect(selectDerivedIssueState('pan-1')({ ...state, derivedIssueStateByIssueId: { 'PAN-1': derived } })).toBe(derived)
  })

  it('selectAgentOutput returns lines for known agent', () => {
    expect(selectAgentOutput('a1')(state)).toEqual(['line 1', 'line 2'])
  })

  it('selectAgentOutput returns empty array for unknown agent', () => {
    expect(selectAgentOutput('unknown')(state)).toEqual([])
  })

  it('selectIsBootstrapped returns true when bootstrapped', () => {
    expect(selectIsBootstrapped(state)).toBe(true)
  })

  it('selectResources returns resource stats', () => {
    expect(selectResources(state)).toEqual({ containers: 5, networks: 3 })
  })

  it('selectMemoryObservations returns observations for an issue', () => {
    const observation = makeObservation('obs-selector')
    const withMemory: DashboardState = {
      ...state,
      observationsByIssueId: { 'PAN-1052': [observation] },
    }

    expect(selectMemoryObservations('PAN-1052')(withMemory)).toEqual([observation])
    expect(selectMemoryObservations('PAN-404')(withMemory)).toEqual([])
  })

  it('selectMemoryStatus returns status for an issue', () => {
    const withMemory: DashboardState = {
      ...state,
      statusByIssueId: { 'PAN-1052': memoryStatus },
    }

    expect(selectMemoryStatus('PAN-1052')(withMemory)).toEqual(memoryStatus)
    expect(selectMemoryStatus('PAN-404')(withMemory)).toBeUndefined()
  })

  it('selectResetMarkersByScope returns markers for a scope key', () => {
    const withMemory: DashboardState = {
      ...state,
      resetMarkersByScopeId: { 'workspace:feature-pan-1052': [resetMarker] },
    }

    expect(selectResetMarkersByScope('workspace', 'feature-pan-1052')(withMemory)).toEqual([resetMarker])
    expect(selectResetMarkersByScope('issue', 'PAN-404')(withMemory)).toEqual([])
  })

  it('selectChannelPermissionRequests returns pending requests oldest first', () => {
    const withPermissions: DashboardState = {
      ...state,
      channelPermissionRequestsById: {
        'perm-2': {
          requestId: 'perm-2',
          agentId: 'agent-2',
          issueId: 'PAN-2',
          toolName: 'Bash',
          description: 'Run npm test',
          inputPreview: '{"command":"npm test"}',
          createdAt: '2026-05-07T18:31:00.000Z',
        },
        'perm-1': {
          requestId: 'perm-1',
          agentId: 'agent-1',
          issueId: 'PAN-1',
          toolName: 'Read',
          description: 'Read continue file',
          inputPreview: '{"file":".pan/continue.json"}',
          createdAt: '2026-05-07T18:30:00.000Z',
        },
      },
    }

    expect(selectChannelPermissionRequests(withPermissions).map((request) => request.requestId)).toEqual([
      'perm-1',
      'perm-2',
    ])
  })
})

describe('openingTabInputFor', () => {
  it('marks stopped, dead and failed agents as ended', () => {
    const state: DashboardState = {
      ...emptyState,
      agentsById: {
        'a-stopped': { ...baseAgent, id: 'a-stopped', issueId: 'PAN-1', status: 'stopped' },
        'a-dead': { ...baseAgent, id: 'a-dead', issueId: 'PAN-1', status: 'dead' },
        'a-failed': { ...baseAgent, id: 'a-failed', issueId: 'PAN-1', status: 'failed' },
        'a-running': { ...baseAgent, id: 'a-running', issueId: 'PAN-1', status: 'running' },
      },
    }

    const result = openingTabInputFor(state, 'PAN-1')
    const endedById = Object.fromEntries(result.agents.map((agent) => [agent.id, agent.ended]))
    expect(endedById).toEqual({
      'a-stopped': true,
      'a-dead': true,
      'a-failed': true,
      'a-running': false,
    })
  })

  it('matches the issue id without regard to case', () => {
    const state: DashboardState = {
      ...emptyState,
      agentsById: {
        'a1': { ...baseAgent, id: 'a1', issueId: 'pan-7', status: 'running' },
      },
    }

    const result = openingTabInputFor(state, 'PAN-7')
    expect(result.agents.map((agent) => agent.id)).toEqual(['a1'])
  })
})

// ─── selectPendingInputSubjects (PAN-3051) ────────────────────────────────────

describe('selectPendingInputSubjects', () => {
  /**
   * The live defect: with `experimental.claudeCodeChannelsMcp: false` no Channels
   * bridge runs, so `channelPermissionRequestsById` stays empty and the only
   * evidence of the prompt is the pane detection's `tool_permission` reason.
   * Agents froze on `❯ Do you want to proceed?` and produced no decision.
   */
  it('surfaces a tool-permission prompt with the Channels map empty', () => {
    const state: DashboardState = {
      ...emptyState,
      agentsById: {
        'agent-min-896': {
          ...baseAgent,
          id: 'agent-min-896',
          issueId: 'MIN-896',
          hasPendingQuestion: true,
          pendingQuestionReason: 'tool_permission',
          pendingQuestionPrompt: 'Claude needs your permission',
          pendingInputKinds: [],
        },
      },
      channelPermissionRequestsById: {},
    }

    const subjects = selectPendingInputSubjects(state)
    expect(subjects).toHaveLength(1)
    expect(subjects[0]!.agentId).toBe('agent-min-896')
    expect(subjects[0]!.kinds).toContain('permissionRequest')
  })

  it('does not duplicate the kind when the Channels map also has the request', () => {
    const state: DashboardState = {
      ...emptyState,
      agentsById: {
        'agent-1': {
          ...baseAgent,
          hasPendingQuestion: true,
          pendingQuestionReason: 'tool_permission',
        },
      },
      channelPermissionRequestsById: {
        'perm-1': {
          requestId: 'perm-1',
          agentId: 'agent-1',
          issueId: 'PAN-1',
          toolName: 'Bash',
          description: 'Run npm test',
          inputPreview: '{"command":"npm test"}',
          createdAt: '2026-05-07T18:30:00.000Z',
        },
      },
    }

    const subjects = selectPendingInputSubjects(state)
    expect(subjects).toHaveLength(1)
    expect(subjects[0]!.kinds).toEqual(['permissionRequest'])
    expect(subjects[0]!.permissionRequestIds).toEqual(['perm-1'])
  })

  /**
   * PAN-1591 must keep holding: the fuzzy `hasPendingQuestion` bool on its own —
   * the generic 'other' pane/runtime fallbacks — names no answerable prompt and
   * must not put a phantom row on the operator's list.
   */
  it('ignores a pending question whose reason is not a tool permission', () => {
    const state: DashboardState = {
      ...emptyState,
      agentsById: {
        'agent-1': {
          ...baseAgent,
          hasPendingQuestion: true,
          pendingQuestionReason: 'other',
        },
      },
      channelPermissionRequestsById: {},
    }

    expect(selectPendingInputSubjects(state)).toEqual([])
  })

  /**
   * PAN-3233 — a question-family pane/runtime detection (no structured payload)
   * promotes to the 'paneQuestion' kind and must surface as a decision, unlike
   * the kind-less 'other' fallback above.
   */
  it('surfaces an agent whose only kind is paneQuestion', () => {
    const state: DashboardState = {
      ...emptyState,
      agentsById: {
        'agent-1': {
          ...baseAgent,
          hasPendingQuestion: true,
          pendingQuestionReason: 'user_question',
          pendingInputKinds: ['paneQuestion'],
        },
      },
      channelPermissionRequestsById: {},
    }

    const subjects = selectPendingInputSubjects(state)
    expect(subjects).toHaveLength(1)
    expect(subjects[0]!.kinds).toEqual(['paneQuestion'])
  })
})

// ─── selectIssues / selectIssuesByCycle ───────────────────────────────────────

describe('selectIssues', () => {
  it('returns raw issues array', () => {
    const issues = [{ id: 'PAN-1' }, { id: 'PAN-2' }]
    const state: DashboardState = { ...emptyState, issuesRaw: issues }
    expect(selectIssues(state)).toEqual(issues)
  })

  it('returns empty array when no issues', () => {
    expect(selectIssues(emptyState)).toEqual([])
  })
})

describe('selectIssuesByCycle', () => {
  const issues = [
    { id: 'PAN-1', canonicalStatus: 'todo', state: 'todo' },
    { id: 'PAN-2', canonicalStatus: 'in_progress', state: 'started' },
    { id: 'PAN-3', canonicalStatus: 'done', state: 'done' },
    { id: 'PAN-4', canonicalStatus: 'canceled', state: 'canceled' },
    { id: 'PAN-5', canonicalStatus: 'in_review', state: 'in_review' },
  ]
  const state: DashboardState = { ...emptyState, issuesRaw: issues }

  it('excludes canceled issues when includeCompleted=false (done issues stay visible)', () => {
    const result = selectIssuesByCycle('current', false)(state) as Array<{ id: string }>
    expect(result.map(i => i.id)).toEqual(['PAN-1', 'PAN-2', 'PAN-3', 'PAN-5'])
  })

  it('includes all issues when includeCompleted=true', () => {
    const result = selectIssuesByCycle('current', true)(state)
    expect(result).toHaveLength(5)
  })

  it('filters by state field as well as canonicalStatus', () => {
    const mixedIssues = [
      { id: 'A', state: 'done' },
      { id: 'B', canonicalStatus: 'canceled' },
      { id: 'C', state: 'todo' },
    ]
    const s: DashboardState = { ...emptyState, issuesRaw: mixedIssues }
    const result = selectIssuesByCycle('all', false)(s) as Array<{ id: string }>
    // Done issues are always visible (PAN-500); only canceled filtered out
    expect(result.map(i => i.id)).toEqual(['A', 'C'])
  })

  it('returns empty array when no issues', () => {
    expect(selectIssuesByCycle('current', false)(emptyState)).toEqual([])
  })

  it('returns one module-level selector and a stable array (PAN-6446)', () => {
    expect(selectIssuesByCycle('current', false)).toBe(selectIssuesByCycle('all', false))
    const selector = selectIssuesByCycle('current', false)
    expect(selector(state)).toBe(selector(state))
    expect(selectIssuesByCycle('current', true)(state)).toBe(issues)
  })
})

describe('index selectors (PAN-6446)', () => {
  function agent(id: string, status: AgentSnapshot['status'], issueId = 'PAN-7'): AgentSnapshot {
    return { ...baseAgent, id, issueId, status }
  }

  it('selectIssueByIdentifier looks up case-insensitively and reuses the index map', () => {
    const issues = [{ identifier: 'PAN-1', title: 'one' }, { identifier: 'PAN-2', title: 'two' }]
    const first: DashboardState = { ...emptyState, issuesRaw: issues }
    const second: DashboardState = { ...first, agentsById: { a: baseAgent } }
    expect(selectIssueByIdentifier('pan-1')(first)).toBe(issues[0])
    expect(selectIssueByIdentifier('PAN-2')(second)).toBe(issues[1])
    expect(selectIssueByIdentifier('PAN-3')(second)).toBeUndefined()
    // Both states share one issuesRaw reference, so the lookup reuses one map:
    // the same issue object comes back without a rescan.
    expect(selectIssueByIdentifier('PAN-1')(second)).toBe(selectIssueByIdentifier('pan-1')(first))
  })

  it('selectActiveAgentForIssue prefers a live agent over a stopped one', () => {
    const state: DashboardState = {
      ...emptyState,
      agentsById: {
        'agent-pan-7': agent('agent-pan-7', 'stopped'),
        'review-pan-7': agent('review-pan-7', 'running'),
      },
    }
    expect(selectActiveAgentForIssue('pan-7')(state)?.id).toBe('review-pan-7')
  })

  it('selectActiveAgentForIssue prefers agent-<issue> when every agent is stopped (MIN-865)', () => {
    const state: DashboardState = {
      ...emptyState,
      agentsById: {
        'planning-pan-7': agent('planning-pan-7', 'stopped'),
        'agent-pan-7': agent('agent-pan-7', 'error'),
        'agent-pan-8': agent('agent-pan-8', 'running', 'PAN-8'),
      },
    }
    expect(selectActiveAgentForIssue('PAN-7')(state)?.id).toBe('agent-pan-7')
    expect(selectActiveAgentForIssue('PAN-9')(state)).toBeUndefined()
  })
})
