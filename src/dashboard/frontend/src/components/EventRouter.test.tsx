import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, cleanup, render } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Schema } from 'effect'
import { toast } from 'sonner'
import type { DashboardSnapshot, DomainEvent } from '@overdeck/contracts'
import { applyEvent, DomainEvent as DomainEventSchema, INITIAL_READ_MODEL_STATE, WS_METHODS } from '@overdeck/contracts'
import { BOOTSTRAP_TIMEOUT_MS, bootstrapTimeoutMs, EventRouter, eventRouterReconnectDelayMs, NATIVE_BOOTSTRAP_TIMEOUT_MS, RECONNECT_SETTLE_MAX_WAIT_MS, RECONNECT_SETTLE_MS } from './EventRouter'
import { ACTIVITY_FEED_QUERY_KEY, loadActivityFeed } from '../lib/activityFeedLoad'
import { useDashboardStore } from '../lib/store'
import { deriveConnectionPhase, useConnectionState } from '../lib/connectionState'
import { installStrictFetchMock } from '../test-utils/strictFetchMock'
import { BACKEND_RECONNECTED_EVENT, BACKEND_RECONNECTING_EVENT } from '../lib/backendConnectionEvents'
import { NOTHING_SETTLED, useAgentPendingInputGate } from '../lib/agentPendingInputGate'
import { useLivePendingAgentInputs } from '../App/hooks/useLivePendingAgentInputs'
import { usePendingInputAnnouncements } from '../App/hooks/usePendingInputAnnouncements'

const wsTransport = vi.hoisted(() => {
  const request = vi.fn()
  const subscribe = vi.fn()
  const state = {
    request,
    subscribe,
    currentTransport: { request, subscribe },
    resetTransport: vi.fn(),
    subscribed: null as ((event: DomainEvent) => void) | null,
    subscribeOptions: null as {
      onReconnect?: () => void
      onRetry?: (attempt: number) => void
      restartOnSilentReconnect?: boolean
    } | null,
    unsubscribe: vi.fn(),
  }
  subscribe.mockImplementation((_connect, listener, options) => {
    state.subscribed = listener
    state.subscribeOptions = options
    return state.unsubscribe
  })
  return state
})
const { request, subscribe, resetTransport, unsubscribe } = wsTransport

vi.mock('../lib/wsTransport', () => ({
  getTransport: () => wsTransport.currentTransport,
  resetTransport: wsTransport.resetTransport,
}))

const snapshotCacheEntry = vi.hoisted(() => ({
  current: null as { data: DashboardSnapshot; timestamp: string; issuesStripped: boolean } | null,
}))

vi.mock('../lib/snapshotCache', () => ({
  loadSnapshotCacheEntry: () => snapshotCacheEntry.current,
  saveSnapshotToCache: vi.fn(),
  scheduleSnapshotCacheSave: vi.fn(),
}))

const snapshot: DashboardSnapshot = {
  sequence: 0,
  agents: [],
  specialists: [],
  reviewStatuses: [],
  issues: [],
  channelPermissionRequests: [],
  timestamp: '2026-05-16T12:00:00.000Z',
}

function resetDashboardStore() {
  useDashboardStore.setState({
    ...INITIAL_READ_MODEL_STATE,
    bootstrapComplete: false,
    snapshotTimestamp: null,
  })
}

function resetConnectionState() {
  useConnectionState.setState({
    serverReachable: true,
    streamLive: false,
    restarting: false,
    hasSnapshot: false,
    lastLiveAt: null,
    liveSnapshot: false,
    cachedIssuesStripped: false,
    reconnect: null,
  })
}

function connectionPhase() {
  return deriveConnectionPhase(useConnectionState.getState())
}

function recoveryOverlay() {
  return document.getElementById('pan-recovery-overlay')
}

function memoryObservationEvent(sequence: number, id = 'obs-live'): DomainEvent {
  return {
    type: 'memory.observation_created',
    sequence,
    timestamp: '2026-05-16T12:00:01.000Z',
    payload: {
      observation: {
        id,
        timestamp: '2026-05-16T12:00:01.000Z',
        projectId: 'overdeck',
        workspaceId: 'feature-pan-1052',
        issueId: 'PAN-1052',
        runId: 'run-1',
        sessionId: 'session-1',
        agentRole: 'work',
        agentHarness: 'claude-code',
        sourceTranscriptOffset: 1,
        actionStatus: 'Live memory update',
        narrative: 'Live memory update narrative',
        summary: 'Live memory update summary',
        files: [],
        tags: [],
        tokens: { prompt: 1, completion: 1, total: 2 },
        model: 'stub-model',
      },
    },
  } as DomainEvent
}

function systemHeartbeatEvent(): DomainEvent {
  return {
    type: 'system.heartbeat',
    timestamp: '2026-05-16T12:00:15.000Z',
    payload: { ts: 1780792215000 },
  } as DomainEvent
}

/** PAN-5604: an agent fixture built from the reducer, so its shape matches production. */
function agentWithAskUserQuestionFixture(agentId: string, toolUseId: string) {
  const created = applyEvent(INITIAL_READ_MODEL_STATE, Schema.decodeUnknownSync(DomainEventSchema)({
    type: 'agent.created',
    sequence: 0,
    timestamp: '2026-05-16T11:59:00.000Z',
    payload: { agentId, issueId: 'PAN-5058', agent: { id: agentId, issueId: 'PAN-5058', status: 'running' } },
  }))
  const enriched = applyEvent(created, Schema.decodeUnknownSync(DomainEventSchema)({
    type: 'agent.enrichment_changed',
    sequence: 1,
    timestamp: '2026-05-16T11:59:30.000Z',
    payload: {
      agentId,
      pendingAskUserQuestion: {
        toolUseId,
        askedAt: '2026-05-16T11:59:30.000Z',
        questions: [{ question: 'Ship it?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      },
    },
  }))
  return enriched.agentsById[agentId]!
}

/** PAN-5604: clears an agent's pendingAskUserQuestion (the server's answer-received event). */
function agentEnrichmentClearedEvent(sequence: number, agentId: string): DomainEvent {
  return Schema.decodeUnknownSync(DomainEventSchema)({
    type: 'agent.enrichment_changed',
    sequence,
    timestamp: '2026-05-16T12:00:02.000Z',
    payload: { agentId },
  }) as DomainEvent
}

/** PAN-832: a live agent.created event, dispatched through the WS path (unlike the fixture above). */
function agentCreatedEvent(sequence: number, agentId: string): DomainEvent {
  return Schema.decodeUnknownSync(DomainEventSchema)({
    type: 'agent.created',
    sequence,
    timestamp: '2026-05-16T12:00:00.000Z',
    payload: { agentId, issueId: 'PAN-5099', agent: { id: agentId, issueId: 'PAN-5099', status: 'running' } },
  }) as DomainEvent
}

/** PAN-832: an emitOnly (sequence -1) live-figures update. */
function agentLiveFiguresChangedEvent(agentId: string, costSoFar: number): DomainEvent {
  return Schema.decodeUnknownSync(DomainEventSchema)({
    type: 'agent.live_figures_changed',
    sequence: -1,
    timestamp: '2026-05-16T12:00:01.000Z',
    payload: { agentId, costSoFar },
  }) as DomainEvent
}

/** PAN-5604: mounted next to <EventRouter /> to watch agent pending input through the gate. */
function PendingInputProbe(props: { askLengths: number[] }) {
  const inputs = useLivePendingAgentInputs()
  props.askLengths.push(inputs.agentsWithAskUserQuestion.length)
  usePendingInputAnnouncements({ ...inputs, convRows: [], issueTitleById: {}, onOpen: () => undefined })
  return null
}

/** PAN-4559: the RPC method name each `request()` call targeted, in call order. */
function requestedMethods(): string[] {
  return request.mock.calls.map(([execute]: [(client: unknown) => unknown]) => {
    let name = ''
    execute(new Proxy({}, { get: (_target, prop) => () => { name = String(prop); return undefined } }))
    return name
  })
}

/** PAN-6720: snapshot fetches, excluding replayEvents and other RPC calls. */
function snapshotCount(): number {
  return requestedMethods().filter((method) => method === WS_METHODS.getSnapshot).length
}

let queryClient: QueryClient

function renderPage(page: ReactElement) {
  queryClient = new QueryClient()
  return render(<QueryClientProvider client={queryClient}>{page}</QueryClientProvider>)
}

describe('EventRouter memory updates', () => {
  let fetchControl: ReturnType<typeof installStrictFetchMock>
  let healthResponse: () => Response | Promise<Response>
  let feedResponse: () => Response | Promise<Response>

  beforeEach(() => {
    vi.useFakeTimers()
    healthResponse = () => Response.json({ status: 'ok' })
    feedResponse = () => Response.json({ rows: [] })
    fetchControl = installStrictFetchMock(({ method, url }) => {
      if (method === 'GET' && url === '/api/activity') return Response.json([])
      if (method === 'GET' && url === '/api/activity/feed') return feedResponse()
      if (method === 'GET' && url === '/api/health') return healthResponse()
      return undefined
    })
    request.mockReset()
    request.mockResolvedValue(snapshot)
    subscribe.mockClear()
    wsTransport.currentTransport = { request, subscribe }
    resetTransport.mockClear()
    unsubscribe.mockReset()
    wsTransport.subscribed = null
    wsTransport.subscribeOptions = null
    document.body.innerHTML = ''
    resetDashboardStore()
    resetConnectionState()
    useAgentPendingInputGate.setState({ held: NOTHING_SETTLED })
    snapshotCacheEntry.current = null
  })

  afterEach(async () => {
    cleanup()
    await fetchControl.assertNoUnexpectedRequests()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('applies memory observation events from the domain stream to the store', async () => {
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    act(() => {
      wsTransport.subscribed!(memoryObservationEvent(1))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16)
    })

    expect(useDashboardStore.getState().observationsByIssueId['PAN-1052']?.[0]?.id).toBe('obs-live')
  })

  describe('the Activity feed (PAN-7515)', () => {
    const feedRow = { kind: 'entry', key: 'entry:1' }
    const feedReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === '/api/activity/feed').length
    const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(10) })
    /** What ActivityFeed does: it reads only while the stream is live. */
    function OpenFeed() {
      const enabled = useConnectionState((state) => state.streamLive)
      useQuery({ queryKey: ACTIVITY_FEED_QUERY_KEY, queryFn: ({ signal }) => loadActivityFeed(signal), enabled, staleTime: Infinity, retry: false })
      return null
    }

    it('is read once after the snapshot, also with the feed open and also when it is empty', async () => {
      renderPage(<><EventRouter /><OpenFeed /></>)
      expect(feedReads()).toBe(0)
      await settle()
      expect(connectionPhase()).toBe('live')
      expect(feedReads()).toBe(1)
      expect(queryClient.getQueryState(ACTIVITY_FEED_QUERY_KEY)).toMatchObject({ status: 'success', fetchStatus: 'idle' })
    })

    it('starts again when a read from before the stream is under way, whose answer can lack a row', async () => {
      let answerSnapshot!: (value: DashboardSnapshot) => void
      request.mockImplementation(() => new Promise((resolve) => { answerSnapshot = resolve }))
      renderPage(<EventRouter />)
      let answerEarlyRead!: (response: Response) => void
      feedResponse = () => new Promise<Response>((resolve) => { answerEarlyRead = resolve })
      void queryClient.fetchQuery({ queryKey: ACTIVITY_FEED_QUERY_KEY, queryFn: ({ signal }) => loadActivityFeed(signal) }).catch(() => {})
      await settle()
      expect(feedReads()).toBe(1)

      feedResponse = () => Response.json({ rows: [feedRow] })
      answerSnapshot(snapshot)
      await settle()
      expect(feedReads()).toBe(2)
      expect(useDashboardStore.getState().activityFeedByKey['entry:1']).toBeDefined()
      answerEarlyRead(new Response(null, { status: 500 }))
    })

    it('does not hold up the live stream, and leaves a failed read to the feed', async () => {
      feedResponse = () => new Response(null, { status: 500 })
      renderPage(<EventRouter />)
      await settle()
      expect(connectionPhase()).toBe('live')
      expect(feedReads()).toBe(1)
      expect(queryClient.getQueryState(ACTIVITY_FEED_QUERY_KEY)?.status).toBe('error')
    })
  })

  it('a stripped cache entry marks cachedIssuesStripped (PAN-6156 D-4)', async () => {
    snapshotCacheEntry.current = { data: { ...snapshot, sequence: 1 }, timestamp: '2026-05-16T12:00:00.000Z', issuesStripped: true }

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(useConnectionState.getState().cachedIssuesStripped).toBe(true)
  })

  it('applies a same-batch agent.live_figures_changed after agent.created, never dropping it (PAN-832)', async () => {
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    // Both land in the same debounced drain batch. Sorting by raw sequence
    // would put the -1 figures event first (before its agent exists); the
    // reducer would then silently discard it.
    act(() => {
      wsTransport.subscribed!(agentLiveFiguresChangedEvent('agent-pan-5099', 2.5))
      wsTransport.subscribed!(agentCreatedEvent(1, 'agent-pan-5099'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16)
    })

    expect(useDashboardStore.getState().agentsById['agent-pan-5099']?.costSoFar).toBe(2.5)
  })

  it('does not show the fallback-expired overlay after bootstrap succeeds', async () => {
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    for (let elapsed = 0; elapsed < 180_000; elapsed += 30_000) {
      act(() => {
        wsTransport.subscribed!(systemHeartbeatEvent())
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(Math.min(30_000, 180_000 - elapsed))
      })
    }

    expect(document.getElementById('pan-recovery-overlay')).toBeNull()
  })

  it('ignores heartbeat frames for sequencing while resetting stream staleness', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    act(() => {
      wsTransport.subscribed!(systemHeartbeatEvent())
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16)
    })

    expect(useDashboardStore.getState()).toMatchObject({
      observationsByIssueId: {},
      sequence: 0,
    })
    expect(request).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(34_983)
    })
    expect(resetTransport).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(17)
    })
    expect(resetTransport).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    // First staleness recovery is soft (PAN-3778): resubscribe on the live
    // socket, never a transport reset that would replay every subscription.
    expect(resetTransport).not.toHaveBeenCalled()
    expect(subscribe).toHaveBeenCalledTimes(2)
    random.mockRestore()
  })

  it('resubscribes the domain stream on the live socket when it goes stale', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(subscribe).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(resetTransport).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
      await Promise.resolve()
    })

    expect(unsubscribe).not.toHaveBeenCalled()
    expect(resetTransport).not.toHaveBeenCalled()
    expect(subscribe).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999)
    })
    expect(resetTransport).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
      await Promise.resolve()
    })

    expect(unsubscribe).toHaveBeenCalledTimes(1)
    // Soft recovery: the shared transport survives so other subscriptions
    // (conversation stream etc.) never replay their snapshots (PAN-3778).
    expect(resetTransport).not.toHaveBeenCalled()
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledTimes(2)
    random.mockRestore()
    warn.mockRestore()
  })

  it('escalates to a full transport reset on consecutive staleness without events', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(subscribe).toHaveBeenCalledTimes(1)

    // Strike 1: watchdog (35s) + reconnect delay (2s) → soft resubscribe.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(37_000)
      await Promise.resolve()
    })
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(resetTransport).not.toHaveBeenCalled()

    // Strike 2 with no event in between: watchdog (35s) + backed-off delay
    // (4s) → the socket is presumed wedged and the transport is reset.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(39_000)
      await Promise.resolve()
    })
    expect(subscribe).toHaveBeenCalledTimes(3)
    expect(resetTransport).toHaveBeenCalledTimes(1)

    random.mockRestore()
    warn.mockRestore()
  })

  it('resets reconnect attempts to the base delay after receiving an event', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(37_000)
      await Promise.resolve()
    })
    expect(subscribe).toHaveBeenCalledTimes(2)

    act(() => {
      wsTransport.subscribed!(systemHeartbeatEvent())
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(35_000)
    })
    expect(subscribe).toHaveBeenCalledTimes(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999)
    })
    expect(subscribe).toHaveBeenCalledTimes(2)

    // The event between stalenesses reset the backoff (base 2s delay) and the
    // strike counter, so this reconnect is soft again — no transport reset.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
      await Promise.resolve()
    })
    expect(subscribe).toHaveBeenCalledTimes(3)
    expect(resetTransport).not.toHaveBeenCalled()

    random.mockRestore()
    warn.mockRestore()
  })

  describe('the planned restart notice (PAN-8411)', () => {
    const lifecycle = (type: 'started' | 'completed' | 'failed'): DomainEvent => ({
      type: `dashboard.lifecycle_${type}`,
      sequence: -1,
      timestamp: '2026-05-16T12:00:01.000Z',
      payload: { reason: 'planned restart', trigger: 'planned-restart' },
    }) as DomainEvent

    async function renderBootstrapped() {
      renderPage(<EventRouter />)
      await act(async () => {
        await Promise.resolve()
      })
      expect(connectionPhase()).toBe('live')
    }

    afterEach(() => {
      useConnectionState.getState().endRestartNotice()
    })

    it('asks the server for the notice', async () => {
      await renderBootstrapped()
      const subscribeDomainEvents = vi.fn()
      const connect = subscribe.mock.calls[0]![0] as (client: unknown) => unknown

      connect({ [WS_METHODS.subscribeDomainEvents]: subscribeDomainEvents })

      expect(subscribeDomainEvents).toHaveBeenCalledWith({ needsYou: true, restartNotice: true })
    })

    it('is restarting on the event and live again after the new bootstrap, without a completed event', async () => {
      await renderBootstrapped()

      act(() => {
        wsTransport.subscribed!(lifecycle('started'))
      })
      expect(connectionPhase()).toBe('restarting')

      // The old server stops, then the stream comes back on the new one.
      act(() => {
        wsTransport.subscribeOptions!.onRetry!(1)
      })
      expect(connectionPhase()).toBe('restarting')
      await act(async () => {
        wsTransport.subscribeOptions!.onReconnect!()
        await vi.advanceTimersByTimeAsync(RECONNECT_SETTLE_MS)
      })

      expect(connectionPhase()).toBe('live')
    })

    it.each(['completed', 'failed'] as const)('ends on the %s event', async (end) => {
      await renderBootstrapped()
      act(() => {
        wsTransport.subscribed!(lifecycle('started'))
      })

      act(() => {
        wsTransport.subscribed!(lifecycle(end))
      })

      expect(connectionPhase()).toBe('live')
    })
  })

  it('opts the domain stream out of silent-reconnect restarts (PAN-5767)', async () => {
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(subscribe).toHaveBeenCalled()
    expect(wsTransport.subscribeOptions?.restartOnSilentReconnect).toBe(false)
  })

  it('never shows the recovery overlay, however many stream retries fail', async () => {
    const reconnecting = vi.fn()
    window.addEventListener(BACKEND_RECONNECTING_EVENT, reconnecting)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribeOptions?.onRetry).toBeTypeOf('function')

    for (const attempt of [1, 6, 20]) {
      act(() => {
        wsTransport.subscribeOptions!.onRetry!(attempt)
      })
      expect(recoveryOverlay()).toBeNull()
    }
    expect(reconnecting).toHaveBeenCalledTimes(3)
    window.removeEventListener(BACKEND_RECONNECTING_EVENT, reconnecting)
  })

  it('reports delayed, not unreachable, when the stream fails while /api/health answers JSON', async () => {
    healthResponse = () => Response.json({ status: 'incoherent' }, { status: 503 })
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(connectionPhase()).toBe('live')

    // The App poll already reported the server down; the probe must clear it.
    useConnectionState.setState({ serverReachable: false })
    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(connectionPhase()).toBe('delayed')
    expect(recoveryOverlay()).toBeNull()
  })

  it('stays live when a health probe from before the new snapshot times out after it', async () => {
    renderPage(<EventRouter />)
    await act(async () => { await Promise.resolve() })
    let answerProbe: (response: Response) => void = () => {}
    healthResponse = () => new Promise<Response>((resolve) => { answerProbe = resolve })
    act(() => wsTransport.subscribeOptions!.onRetry!(1))
    act(() => wsTransport.subscribeOptions!.onReconnect!())
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100) })
    expect(connectionPhase()).toBe('live')

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(connectionPhase()).toBe('live')
    answerProbe(Response.json({ status: 'ok' }))
  })

  it('reports unreachable when the stream fails and /api/health answers a proxy error page', async () => {
    healthResponse = () => new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(connectionPhase()).toBe('unreachable')
    expect(recoveryOverlay()).toBeNull()
  })

  it('re-bootstraps through the live transport before announcing recovery', async () => {
    const reconnecting = vi.fn()
    const reconnected = vi.fn()
    window.addEventListener(BACKEND_RECONNECTING_EVENT, reconnecting)
    window.addEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    const freshRequest = vi.fn().mockResolvedValue(snapshot)
    wsTransport.currentTransport = { request: freshRequest, subscribe }

    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
    })
    expect(reconnecting).toHaveBeenCalledTimes(1)
    expect(reconnected).not.toHaveBeenCalled()

    await act(async () => {
      wsTransport.subscribeOptions!.onReconnect!()
      await vi.advanceTimersByTimeAsync(RECONNECT_SETTLE_MS)
    })

    expect(request).toHaveBeenCalledTimes(1)
    expect(freshRequest).toHaveBeenCalledTimes(1)
    expect(reconnected).toHaveBeenCalledTimes(1)
    window.removeEventListener(BACKEND_RECONNECTING_EVENT, reconnecting)
    window.removeEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
  })

  it('schedules another reconnect when snapshot bootstrap fails after transport recovery', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    const failedFreshRequest = vi.fn().mockRejectedValue(new Error('snapshot unavailable'))
    wsTransport.currentTransport = { request: failedFreshRequest, subscribe }
    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
      wsTransport.subscribeOptions!.onReconnect!()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_SETTLE_MS)
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999)
    })
    expect(resetTransport).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(resetTransport).toHaveBeenCalledTimes(1)
    expect(subscribe).toHaveBeenCalledTimes(2)
    random.mockRestore()
    error.mockRestore()
  })

  it('clears the reconnect banner after a restart even when live events arrive before the retry fires', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const reconnected = vi.fn()
    window.addEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    // Dashboard restart: the stream errors, then comes back on the new server,
    // but the first snapshot fetch against the warming server fails.
    const restartedRequest = vi.fn()
      .mockRejectedValueOnce(new Error('snapshot unavailable'))
      .mockResolvedValue(snapshot)
    wsTransport.currentTransport = { request: restartedRequest, subscribe }
    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
      wsTransport.subscribeOptions!.onReconnect!()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_SETTLE_MS)
    })
    expect(restartedRequest).toHaveBeenCalledTimes(1)
    expect(reconnected).not.toHaveBeenCalled()

    // The healthy stream keeps delivering heartbeats (every 15s) before and
    // after the 2s retry is due. They must not cancel the pending recovery.
    for (let i = 0; i < 4; i += 1) {
      act(() => {
        wsTransport.subscribed!(systemHeartbeatEvent())
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000)
      })
    }

    // Failed snapshot + retried snapshot (+ the replay a failed recovery requests).
    expect(restartedRequest.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(reconnected).toHaveBeenCalledTimes(1)
    window.removeEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
    random.mockRestore()
    error.mockRestore()
  })

  it('re-bootstraps from a live event when reconnecting with nothing scheduled', async () => {
    const reconnected = vi.fn()
    window.addEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    // The stream retried (banner up) but recovered without emitting onReconnect
    // data first; a live heartbeat is the first proof the backend is back.
    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
    })
    act(() => {
      wsTransport.subscribed!(systemHeartbeatEvent())
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_SETTLE_MS)
    })

    expect(request).toHaveBeenCalledTimes(2)
    expect(reconnected).toHaveBeenCalledTimes(1)
    window.removeEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
  })

  it('three flaps within 5 s re-bootstrap once, after the last reconnect holds', async () => {
    const reconnected = vi.fn()
    window.addEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(snapshotCount()).toBe(1)

    // t=0
    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
    })
    // t=300: onReconnect + heartbeat
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    act(() => {
      wsTransport.subscribeOptions!.onReconnect!()
      wsTransport.subscribed!(systemHeartbeatEvent())
    })
    // t=1_800
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
    })
    // t=2_100: onReconnect + heartbeat
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    act(() => {
      wsTransport.subscribeOptions!.onReconnect!()
      wsTransport.subscribed!(systemHeartbeatEvent())
    })
    // t=3_600
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
    })
    // t=3_900: onReconnect + heartbeat
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
    })
    act(() => {
      wsTransport.subscribeOptions!.onReconnect!()
      wsTransport.subscribed!(systemHeartbeatEvent())
    })

    // t=5_899: the settle timer armed at t=3_900 fires at t=5_900, not yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999)
    })
    expect(snapshotCount()).toBe(1)
    expect(reconnected).not.toHaveBeenCalled()

    // t=5_900 plus microtasks for the re-bootstrap's resolved request.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(snapshotCount()).toBe(2)
    expect(reconnected).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('[EventRouter] transport reconnected and held — re-bootstrapping snapshot')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(snapshotCount()).toBe(2)
    expect(reconnected).toHaveBeenCalledTimes(1)

    window.removeEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
    log.mockRestore()
  })

  it('a stream that never holds still re-bootstraps within the max wait', async () => {
    const reconnected = vi.fn()
    window.addEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(snapshotCount()).toBe(1)

    const CYCLE_MS = 1_500
    const RECONNECT_OFFSET_MS = 300
    let elapsed = 0
    let firstOnReconnectAt: number | null = null
    const deadline = () => (firstOnReconnectAt ?? Infinity) + RECONNECT_SETTLE_MAX_WAIT_MS + CYCLE_MS

    while (reconnected.mock.calls.length === 0 && elapsed < deadline()) {
      act(() => {
        wsTransport.subscribeOptions!.onRetry!(1)
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RECONNECT_OFFSET_MS)
      })
      elapsed += RECONNECT_OFFSET_MS
      if (reconnected.mock.calls.length > 0) break
      act(() => {
        wsTransport.subscribeOptions!.onReconnect!()
      })
      firstOnReconnectAt ??= elapsed
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CYCLE_MS - RECONNECT_OFFSET_MS)
      })
      elapsed += CYCLE_MS - RECONNECT_OFFSET_MS
    }

    expect(firstOnReconnectAt).not.toBeNull()
    expect(elapsed).toBeLessThanOrEqual(firstOnReconnectAt! + RECONNECT_SETTLE_MAX_WAIT_MS + CYCLE_MS)
    expect(snapshotCount()).toBe(2)
    expect(reconnected).toHaveBeenCalledTimes(1)

    window.removeEventListener(BACKEND_RECONNECTED_EVENT, reconnected)
  })

  it('operator Retry bootstraps immediately and cancels a pending settle', async () => {
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(snapshotCount()).toBe(1)

    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
      wsTransport.subscribeOptions!.onReconnect!()
    })

    act(() => {
      useConnectionState.getState().requestReconnect()
    })
    expect(snapshotCount()).toBe(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_SETTLE_MS)
    })
    expect(snapshotCount()).toBe(2)
  })

  it('unmount clears a pending settle timer', async () => {
    const { unmount } = renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(snapshotCount()).toBe(1)

    act(() => {
      wsTransport.subscribeOptions!.onRetry!(1)
      wsTransport.subscribeOptions!.onReconnect!()
    })

    unmount()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(RECONNECT_SETTLE_MS)
    })
    expect(snapshotCount()).toBe(1)
  })

  it('requestReconnect starts a fresh bootstrap while one is in flight and ignores the stale result', async () => {
    const realSyncSnapshot = useDashboardStore.getState().syncSnapshot
    const syncSnapshot = vi.fn(realSyncSnapshot)
    useDashboardStore.setState({ syncSnapshot })
    let resolveStale: (value: DashboardSnapshot) => void = () => undefined
    request.mockReturnValueOnce(new Promise<DashboardSnapshot>((resolve) => {
      resolveStale = resolve
    }))
    try {
      renderPage(<EventRouter />)

      await act(async () => {
        await Promise.resolve()
      })
      expect(request).toHaveBeenCalledTimes(1)

      act(() => {
        useConnectionState.getState().requestReconnect()
      })
      expect(resetTransport).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledTimes(2)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      const syncCallsAfterFresh = syncSnapshot.mock.calls.length
      expect(syncCallsAfterFresh).toBe(1)
      expect(connectionPhase()).toBe('live')

      await act(async () => {
        resolveStale({ ...snapshot, sequence: 99 })
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(syncSnapshot).toHaveBeenCalledTimes(syncCallsAfterFresh)
      expect(syncSnapshot).not.toHaveBeenCalledWith(expect.objectContaining({ sequence: 99 }))
    } finally {
      useDashboardStore.setState({ syncSnapshot: realSyncSnapshot })
    }
  })

  it('unregisters its reconnect handler on unmount', async () => {
    const { unmount } = renderPage(<EventRouter />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(useConnectionState.getState().reconnect).toBeTypeOf('function')
    unmount()
    expect(useConnectionState.getState().reconnect).toBeNull()
  })

  it('drops deferred live events that are covered by replay', async () => {
    request
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce([memoryObservationEvent(1, 'obs-replay-1'), memoryObservationEvent(2, 'obs-replay-2')])

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    act(() => {
      wsTransport.subscribed!(memoryObservationEvent(2, 'obs-live-duplicate'))
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const observations = useDashboardStore.getState().observationsByIssueId['PAN-1052'] ?? []
    expect(observations.map((item) => item.id)).toEqual(['obs-replay-1', 'obs-replay-2'])
  })

  it('applies deferred live events that remain after replay', async () => {
    request
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce([memoryObservationEvent(1, 'obs-replay-1')])
      .mockResolvedValueOnce([])

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    act(() => {
      wsTransport.subscribed!(memoryObservationEvent(2, 'obs-live-2'))
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const observations = useDashboardStore.getState().observationsByIssueId['PAN-1052'] ?? []
    expect(observations.map((item) => item.id)).toEqual(['obs-replay-1', 'obs-live-2'])
  })

  it('does not flush out-of-order live events while sequence-gap replay is in flight', async () => {
    let resolveReplay: (events: DomainEvent[]) => void = () => undefined
    const replayPromise = new Promise<DomainEvent[]>((resolve) => {
      resolveReplay = resolve
    })
    request
      .mockResolvedValueOnce(snapshot)
      .mockReturnValueOnce(replayPromise)
      .mockResolvedValueOnce([])

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    act(() => {
      wsTransport.subscribed!(memoryObservationEvent(1, 'obs-live-1'))
      wsTransport.subscribed!(memoryObservationEvent(3, 'obs-live-3'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16)
    })

    expect(useDashboardStore.getState().observationsByIssueId['PAN-1052']).toBeUndefined()

    await act(async () => {
      resolveReplay([memoryObservationEvent(1, 'obs-replay-1'), memoryObservationEvent(2, 'obs-replay-2')])
      await Promise.resolve()
      await Promise.resolve()
    })

    const observations = useDashboardStore.getState().observationsByIssueId['PAN-1052'] ?? []
    expect(observations.map((item) => item.id)).toEqual(['obs-replay-1', 'obs-replay-2', 'obs-live-3'])
  })

  it('falls back to getSnapshot on the live transport when a gap replay is too far behind', async () => {
    request
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({ tooFarBehind: true })
      .mockResolvedValueOnce({ ...snapshot, sequence: 600, timestamp: '2026-05-16T12:10:00.000Z' })
      .mockResolvedValueOnce([])

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    act(() => {
      wsTransport.subscribed!(memoryObservationEvent(600))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20)
    })

    expect(requestedMethods()).toEqual([
      'pan.getSnapshot',
      'pan.replayEvents',
      'pan.getSnapshot',
      'pan.replayEvents',
    ])
    expect(resetTransport).not.toHaveBeenCalled()
    expect(useDashboardStore.getState().snapshotTimestamp).toBe('2026-05-16T12:10:00.000Z')
  })

  it('treats a too-far-behind replay right after a snapshot as a failed bootstrap and retries after backoff', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let resolveSnapshot: (value: DashboardSnapshot) => void = () => undefined
    const snapshotPromise = new Promise<DashboardSnapshot>((resolve) => {
      resolveSnapshot = resolve
    })
    request
      .mockReturnValueOnce(snapshotPromise)
      .mockResolvedValueOnce({ tooFarBehind: true })
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce([])

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    act(() => {
      wsTransport.subscribed!(memoryObservationEvent(700))
    })

    await act(async () => {
      resolveSnapshot(snapshot)
      await vi.advanceTimersByTimeAsync(20)
    })

    expect(request).toHaveBeenCalledTimes(2)
    expect(useConnectionState.getState().streamLive).toBe(false)
    expect(useAgentPendingInputGate.getState().held).not.toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500)
    })

    expect(request.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(requestedMethods()[2]).toBe('pan.getSnapshot')
    error.mockRestore()
  })

  it('times out a getSnapshot that never settles and retries after backoff, never showing the overlay', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    request.mockReturnValue(new Promise<DashboardSnapshot>(() => {}))

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(request).toHaveBeenCalledTimes(1)

    // Fallback polls while the attempt is pending reuse it: no new request.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BOOTSTRAP_TIMEOUT_MS - 1)
    })
    expect(request).toHaveBeenCalledTimes(1)
    expect(recoveryOverlay()).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(useConnectionState.getState().streamLive).toBe(false)
    expect(recoveryOverlay()).toBeNull()

    // Backoff (2 s) → full transport reset and a second getSnapshot.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(resetTransport).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(2)

    // No give-up window: attempts continue well past three minutes.
    for (let elapsed = 0; elapsed < 240_000; elapsed += 30_000) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(recoveryOverlay()).toBeNull()
    }
    const callsAtFourMinutes = request.mock.calls.length
    expect(callsAtFourMinutes).toBeGreaterThan(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BOOTSTRAP_TIMEOUT_MS + 30_000)
    })
    expect(request.mock.calls.length).toBeGreaterThan(callsAtFourMinutes)
    expect(recoveryOverlay()).toBeNull()

    random.mockRestore()
    error.mockRestore()
  })

  it('bootstrapTimeoutMs is 20000 in the browser and 60000 when __OVERDECK_NATIVE__ is true', () => {
    expect(bootstrapTimeoutMs()).toBe(BOOTSTRAP_TIMEOUT_MS)
    expect(bootstrapTimeoutMs()).toBe(20_000)
    ;(globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__ = true
    expect(bootstrapTimeoutMs()).toBe(NATIVE_BOOTSTRAP_TIMEOUT_MS)
    expect(bootstrapTimeoutMs()).toBe(60_000)
    delete (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__
  })

  it('a native bootstrap still pending at 20 s does not fail', async () => {
    (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__ = true
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    request.mockReturnValue(new Promise<DashboardSnapshot>(() => {}))

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_001)
    })
    expect(error).not.toHaveBeenCalledWith('[EventRouter] bootstrap failed:', expect.anything())

    await act(async () => {
      await vi.advanceTimersByTimeAsync(NATIVE_BOOTSTRAP_TIMEOUT_MS - 20_001 + 1)
    })
    expect(error).toHaveBeenCalledWith('[EventRouter] bootstrap failed:', expect.anything())

    error.mockRestore()
    delete (globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__
  })

  it('keeps polling past three minutes without an overlay when getSnapshot keeps failing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    request.mockRejectedValue(new Error('offline'))

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(request).toHaveBeenCalledTimes(1)

    for (let elapsed = 0; elapsed < 180_000; elapsed += 30_000) {
      act(() => {
        wsTransport.subscribed!(systemHeartbeatEvent())
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
    }
    const callsAtThreeMinutes = request.mock.calls.length
    expect(recoveryOverlay()).toBeNull()
    act(() => {
      wsTransport.subscribed!(systemHeartbeatEvent())
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000)
    })

    expect(request.mock.calls.length).toBeGreaterThan(callsAtThreeMinutes)
    expect(recoveryOverlay()).toBeNull()
    error.mockRestore()
  })

  it('keeps agent pending input held until the post-snapshot replay applies', async () => {
    let resolveSnapshot: (value: DashboardSnapshot) => void = () => undefined
    const snapshotPromise = new Promise<DashboardSnapshot>((resolve) => {
      resolveSnapshot = resolve
    })
    let resolveReplay: (events: DomainEvent[]) => void = () => undefined
    const replayPromise = new Promise<DomainEvent[]>((resolve) => {
      resolveReplay = resolve
    })
    request.mockReturnValueOnce(snapshotPromise).mockReturnValueOnce(replayPromise)

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    act(() => {
      wsTransport.subscribed!(memoryObservationEvent(11))
    })

    await act(async () => {
      resolveSnapshot({ ...snapshot, sequence: 10 })
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(useAgentPendingInputGate.getState().held).not.toBeNull()
    expect(useConnectionState.getState().streamLive).toBe(true)

    await act(async () => {
      resolveReplay([memoryObservationEvent(11)])
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(useAgentPendingInputGate.getState().held).toBeNull()
  })

  it('leaves agent pending input held when the post-snapshot replay fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let resolveSnapshot: (value: DashboardSnapshot) => void = () => undefined
    const snapshotPromise = new Promise<DashboardSnapshot>((resolve) => {
      resolveSnapshot = resolve
    })
    let rejectReplay: (err: Error) => void = () => undefined
    const replayPromise = new Promise<DomainEvent[]>((_resolve, reject) => {
      rejectReplay = reject
    })
    request.mockReturnValueOnce(snapshotPromise).mockReturnValueOnce(replayPromise)

    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })
    expect(wsTransport.subscribed).not.toBeNull()

    act(() => {
      wsTransport.subscribed!(memoryObservationEvent(11))
    })

    await act(async () => {
      resolveSnapshot({ ...snapshot, sequence: 10 })
      await vi.advanceTimersByTimeAsync(0)
    })

    await act(async () => {
      rejectReplay(new Error('replay offline'))
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(useAgentPendingInputGate.getState().held).not.toBeNull()
    error.mockRestore()
  })

  it('settles agent pending input after a snapshot that needs no replay', async () => {
    renderPage(<EventRouter />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(useAgentPendingInputGate.getState().held).toBeNull()
  })

  it('never shows a question that the post-snapshot replay clears', async () => {
    const infoSpy = vi.spyOn(toast, 'info')
    const dismissSpy = vi.spyOn(toast, 'dismiss')
    const askLengths: number[] = []
    const agentQ1 = agentWithAskUserQuestionFixture('agent-pan-5058', 'tool-1')
    let resolveSnapshot: (value: DashboardSnapshot) => void = () => undefined
    const snapshotPromise = new Promise<DashboardSnapshot>((resolve) => {
      resolveSnapshot = resolve
    })
    request.mockReturnValueOnce(snapshotPromise)
    request.mockResolvedValueOnce([agentEnrichmentClearedEvent(11, 'agent-pan-5058')])

    try {
      renderPage(<><EventRouter /><PendingInputProbe askLengths={askLengths} /></>)

      await act(async () => {
        await Promise.resolve()
      })
      expect(wsTransport.subscribed).not.toBeNull()

      act(() => {
        wsTransport.subscribed!(agentEnrichmentClearedEvent(11, 'agent-pan-5058'))
      })

      await act(async () => {
        resolveSnapshot({ ...snapshot, sequence: 10, agents: [agentQ1] })
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(askLengths.every((n) => n === 0)).toBe(true)
      expect(infoSpy).not.toHaveBeenCalled()
    } finally {
      infoSpy.mockRestore()
      dismissSpy.mockRestore()
    }
  })

  it('keeps an announced question through a reconnect and ignores a question its replay clears', async () => {
    const infoSpy = vi.spyOn(toast, 'info')
    const dismissSpy = vi.spyOn(toast, 'dismiss')
    const askLengths: number[] = []
    const agentQ1 = agentWithAskUserQuestionFixture('agent-pan-5058', 'tool-1')
    const agentQ2 = agentWithAskUserQuestionFixture('agent-pan-5058-q2', 'tool-2')

    try {
      request.mockResolvedValueOnce({ ...snapshot, sequence: 10, agents: [agentQ1] })

      renderPage(<><EventRouter /><PendingInputProbe askLengths={askLengths} /></>)

      await act(async () => {
        await Promise.resolve()
      })

      expect(infoSpy).toHaveBeenCalledTimes(1)
      expect(infoSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ id: 'agent::agent-pan-5058::tool-1' }),
      )

      let resolveSnapshot2: (value: DashboardSnapshot) => void = () => undefined
      const snapshot2Promise = new Promise<DashboardSnapshot>((resolve) => {
        resolveSnapshot2 = resolve
      })
      request.mockReturnValueOnce(snapshot2Promise)
      request.mockResolvedValueOnce([agentEnrichmentClearedEvent(21, 'agent-pan-5058-q2')])

      act(() => {
        useConnectionState.getState().requestReconnect()
      })
      expect(wsTransport.subscribed).not.toBeNull()

      act(() => {
        wsTransport.subscribed!(agentEnrichmentClearedEvent(21, 'agent-pan-5058-q2'))
      })

      await act(async () => {
        resolveSnapshot2({ ...snapshot, sequence: 20, agents: [agentQ1, agentQ2] })
        await vi.advanceTimersByTimeAsync(0)
      })

      expect(useAgentPendingInputGate.getState().held).toBeNull()
      expect(infoSpy).toHaveBeenCalledTimes(1)
      expect(dismissSpy).not.toHaveBeenCalled()
      for (const call of infoSpy.mock.calls) {
        expect(call[1]).not.toMatchObject({ id: expect.stringContaining('tool-2') })
      }
    } finally {
      infoSpy.mockRestore()
      dismissSpy.mockRestore()
    }
  })
})

describe('eventRouterReconnectDelayMs', () => {
  it('doubles reconnect delays and caps the base delay at 30s', () => {
    const noJitter = () => 0.5
    expect(eventRouterReconnectDelayMs(1, noJitter)).toBe(2_000)
    expect(eventRouterReconnectDelayMs(2, noJitter)).toBe(4_000)
    expect(eventRouterReconnectDelayMs(3, noJitter)).toBe(8_000)
    expect(eventRouterReconnectDelayMs(5, noJitter)).toBe(30_000)
    expect(eventRouterReconnectDelayMs(10, noJitter)).toBe(30_000)
  })

  it('applies jitter within -20% and +20% bounds without exceeding the 30s cap', () => {
    expect(eventRouterReconnectDelayMs(1, () => 0)).toBe(1_600)
    expect(eventRouterReconnectDelayMs(1, () => 1)).toBe(2_400)
    expect(eventRouterReconnectDelayMs(5, () => 0)).toBe(24_000)
    expect(eventRouterReconnectDelayMs(5, () => 1)).toBe(30_000)
  })
})
