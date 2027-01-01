/**
 * EventRouter — Root subscriber that connects WsTransport to the DashboardStore (PAN-428 B4)
 *
 * Mounts once at the app root. On connect:
 * 1. Fetches initial snapshot via getSnapshot RPC
 * 2. Subscribes to the domain event stream (subscribeDomainEvents)
 * 3. Routes each event through the recovery coordinator and into the store
 *
 * Event coalescing: rapid bursts of events are queued via queueMicrotask
 * and flushed to the store in one batch, preventing redundant React renders.
 *
 * Degraded mode (PAN-4279): EventRouter never shows a blocking overlay. It
 * feeds the connection store (`streamLive`, `serverReachable` via
 * `/api/health` probes, `lastLiveAt`) and the health dot in the top bar (`ConnectionStatus.tsx`) reports
 * the outage. Bootstrap is bounded by `bootstrapTimeoutMs()` — `BOOTSTRAP_TIMEOUT_MS`
 * in the browser, `NATIVE_BOOTSTRAP_TIMEOUT_MS` in the phone app (PAN-6156
 * D-7: a 5+ MB snapshot over a relay can be slower than the browser's
 * budget) — and retries with backoff forever; the banner's Retry
 * (`requestReconnect`) always starts a fresh attempt, abandoning any attempt
 * still in flight.
 *
 * Settled reconnect (PAN-6720): a socket that flaps re-arms a settle timer on
 * every automatic reconnect instead of re-bootstrapping per flap, so a
 * sleep/wake with several flaps re-fetches the snapshot once, after the last
 * reconnect holds for RECONNECT_SETTLE_MS (bounded by RECONNECT_SETTLE_MAX_WAIT_MS).
 */

import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ACTIVITY_FEED_QUERY_KEY, loadActivityFeed } from '../lib/activityFeedLoad'
import { useDashboardStore } from '../lib/store'
import { createRecoveryCoordinator, type RecoveryCoordinator } from '../lib/recoveryCoordinator'
import { getTransport, resetTransport, type PanRpcProtocolClient } from '../lib/wsTransport'
import type { DomainEvent, DashboardSnapshot, ReplayEventsResult } from '@overdeck/contracts'
import { WS_METHODS } from '@overdeck/contracts'
import { Stream } from 'effect'
import { isNativeShell } from '../lib/nativeShell'
import { loadSnapshotCacheEntry } from '../lib/snapshotCache'
import { dispatchBackendReconnected, dispatchBackendReconnecting } from '../lib/backendConnectionEvents'
import { probeServerHealth, useConnectionState } from '../lib/connectionState'
import { holdAgentPendingInput, settleAgentPendingInput } from '../lib/agentPendingInputGate'

const SNAPSHOT_FALLBACK_INTERVAL_MS = 2_000
const STREAM_STALENESS_TIMEOUT_MS = 35_000
export const BOOTSTRAP_TIMEOUT_MS = 20_000
/** PAN-6156 D-7: the native phone app's bootstrap budget — a slower relay path over a large snapshot. */
export const NATIVE_BOOTSTRAP_TIMEOUT_MS = 60_000
export function bootstrapTimeoutMs(): number {
  return isNativeShell() ? NATIVE_BOOTSTRAP_TIMEOUT_MS : BOOTSTRAP_TIMEOUT_MS
}
export const EVENT_ROUTER_RECONNECT_BASE_DELAY_MS = 2_000
export const EVENT_ROUTER_RECONNECT_MAX_DELAY_MS = 30_000
export const EVENT_ROUTER_RECONNECT_JITTER_RATIO = 0.2
/** PAN-6720: an automatic reconnect must hold this long, with no new stream failure, before it re-bootstraps. */
export const RECONNECT_SETTLE_MS = 2_000
/** PAN-6720: a stream that keeps flapping still re-bootstraps once this long after the episode's first reconnect. */
export const RECONNECT_SETTLE_MAX_WAIT_MS = 15_000

type SequencedDomainEvent = Exclude<DomainEvent, { type: 'system.heartbeat' }>

function isSequencedDomainEvent(event: DomainEvent): event is SequencedDomainEvent {
  return 'sequence' in event
}

export function eventRouterReconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const safeAttempt = Math.max(1, Math.floor(attempt))
  const baseDelay = Math.min(
    EVENT_ROUTER_RECONNECT_BASE_DELAY_MS * 2 ** (safeAttempt - 1),
    EVENT_ROUTER_RECONNECT_MAX_DELAY_MS,
  )
  const jitter = 1 + ((random() * 2 - 1) * EVENT_ROUTER_RECONNECT_JITTER_RATIO)
  return Math.min(EVENT_ROUTER_RECONNECT_MAX_DELAY_MS, Math.round(baseDelay * jitter))
}

// ─── EventRouter component ────────────────────────────────────────────────────

export function EventRouter() {
  const syncSnapshot = useDashboardStore((s) => s.syncSnapshot)
  const applyEvents = useDashboardStore((s) => s.applyEvents)
  const seedRecentActivity = useDashboardStore((s) => s.seedRecentActivity)
  const queryClient = useQueryClient()
  const recovery = useRef<RecoveryCoordinator | null>(null)
  const pendingBatch = useRef<SequencedDomainEvent[]>([])
  const flushScheduled = useRef(false)

  useEffect(() => {
    const coordinator = createRecoveryCoordinator()
    recovery.current = coordinator
    const connection = useConnectionState.getState()
    let bootstrapInFlight = false
    // Resolves true on success, false on failure, null when superseded.
    let bootstrapPromise: Promise<boolean | null> | null = null
    // Bumped by every bootstrap attempt, forced reconnect and unmount; an
    // attempt whose generation is no longer current never touches state.
    let generation = 0
    let disposed = false
    // Only the most recent health probe may write reachability.
    let probeSeq = 0
    let bootstrapComplete = false
    let reconnecting = false
    let fallbackInterval: ReturnType<typeof setInterval> | null = null
    let stalenessTimeout: ReturnType<typeof setTimeout> | null = null
    let reconnectTimeout: ReturnType<typeof setTimeout> | null = null
    let settleTimeout: ReturnType<typeof setTimeout> | null = null
    let settleEpisodeStartedAt: number | null = null
    let reconnectAttempt = 0
    // Consecutive staleness-watchdog firings with no domain event in between.
    // Drives PAN-3778 escalation: strike 1 resubscribes only the domain
    // stream on the live socket; strike 2+ falls back to a full transport
    // reset (the socket itself is presumed wedged).
    let stalenessStrikes = 0
    let unsubscribe: (() => void) | null = null

    function stopFallbackPoller() {
      if (fallbackInterval) clearInterval(fallbackInterval)
      fallbackInterval = null
    }

    // Polls until the first bootstrap succeeds — no give-up window (PAN-4279).
    function startFallbackPoller() {
      stopFallbackPoller()
      fallbackInterval = setInterval(() => {
        if (bootstrapComplete) {
          stopFallbackPoller()
          return
        }
        // A scheduled reconnect owns recovery: it resets the transport, which
        // a poll over a wedged transport would never do.
        if (reconnectTimeout) return
        bootstrap().catch(console.error)
      }, SNAPSHOT_FALLBACK_INTERVAL_MS)
    }

    function stopStalenessWatchdog() {
      if (stalenessTimeout) clearTimeout(stalenessTimeout)
      stalenessTimeout = null
    }

    function stopScheduledReconnect() {
      if (reconnectTimeout) clearTimeout(reconnectTimeout)
      reconnectTimeout = null
    }

    function stopSettleTimer() {
      if (settleTimeout) clearTimeout(settleTimeout)
      settleTimeout = null
    }

    // PAN-6720: a socket that flaps on wake must trigger one snapshot fetch, not
    // one per flap. Only onReconnect arms or re-arms this timer; onRetry cancels
    // it; live events never re-arm it (heartbeats would postpone it forever).
    function scheduleSettledRebootstrap() {
      stopSettleTimer()
      const now = Date.now()
      if (settleEpisodeStartedAt === null) settleEpisodeStartedAt = now
      const untilMaxWait = settleEpisodeStartedAt + RECONNECT_SETTLE_MAX_WAIT_MS - now
      settleTimeout = setTimeout(() => {
        settleTimeout = null
        settleEpisodeStartedAt = null
        // Another path (gap replay, scheduled reconnect) already recovered, or a
        // scheduled reconnect owns recovery and will bootstrap itself.
        if (!reconnecting || reconnectTimeout) return
        console.log('[EventRouter] transport reconnected and held — re-bootstrapping snapshot')
        bootstrapWithReconnectRetry()
      }, Math.max(0, Math.min(RECONNECT_SETTLE_MS, untilMaxWait)))
    }

    // The stream is down: data is stale until the next bootstrap. Probe HTTP
    // so the phase reads `delayed` (server answers) rather than `unreachable`.
    function markStreamDown() {
      connection.setStreamLive(false)
      const seq = ++probeSeq
      void probeServerHealth().then((reachable) => {
        if (!disposed && seq === probeSeq) connection.setServerReachable(reachable)
      })
    }

    function markBackendReconnecting() {
      reconnecting = true
      dispatchBackendReconnecting()
      markStreamDown()
    }

    function bootstrapWithReconnectRetry() {
      void bootstrap().then((succeeded) => {
        if (succeeded === false) scheduleReconnectDomainStream()
      })
    }

    // Banner Retry: abandon any in-flight attempt (it may never settle — a hung
    // session fetch or getSnapshot) and start over on a fresh transport.
    function forceReconnect() {
      generation += 1
      bootstrapInFlight = false
      bootstrapPromise = null
      reconnectAttempt = 0
      stopSettleTimer()
      settleEpisodeStartedAt = null
      reconnectDomainStream({ fullReset: true })
    }

    function reconnectDomainStream(options?: { fullReset?: boolean }) {
      if (bootstrapInFlight) return
      const fullReset = options?.fullReset ?? true
      stopScheduledReconnect()
      stopSettleTimer()
      markBackendReconnecting()
      unsubscribe?.()
      unsubscribe = null
      // PAN-3778: a full transport reset kills EVERY subscription on the
      // shared socket, and each one (the conversation stream in particular)
      // replays its full snapshot on resubscribe — heavy enough to starve the
      // domain stream past the staleness watchdog again, locking the tab in a
      // self-sustaining reconnect loop. The first staleness recovery therefore
      // resubscribes only the domain stream on the live socket; the reset is
      // reserved for repeated staleness (socket presumed wedged), bootstrap
      // failures, and the explicit Retry button.
      if (fullReset) resetTransport()
      subscribeToDomainEvents()
      bootstrapWithReconnectRetry()
    }

    function scheduleReconnectDomainStream(options?: { fullReset?: boolean }) {
      if (reconnectTimeout || bootstrapInFlight) return
      reconnectAttempt += 1
      const delayMs = eventRouterReconnectDelayMs(reconnectAttempt)
      reconnectTimeout = setTimeout(() => {
        reconnectTimeout = null
        reconnectDomainStream(options)
      }, delayMs)
    }

    function resetStalenessWatchdog() {
      stopStalenessWatchdog()
      stalenessTimeout = setTimeout(() => {
        stalenessStrikes += 1
        console.warn(`[EventRouter] domain event stream stale — scheduling reconnect (strike ${stalenessStrikes})`)
        // Transient blip: announce via the reconnecting event (non-blocking
        // banner in BackendConnectionBoundary) — never the full-screen overlay.
        markBackendReconnecting()
        scheduleReconnectDomainStream({ fullReset: stalenessStrikes > 1 })
      }, STREAM_STALENESS_TIMEOUT_MS)
    }

    // ── Instant render: load from localStorage cache ─────────────────────────
    const cached = loadSnapshotCacheEntry()
    if (cached) {
      syncSnapshot(cached.data)
      connection.markSnapshotCached(Date.parse(cached.timestamp), cached.issuesStripped)
    }

    // ── Activity backfill: HTTP fetch of persisted activity entries ──────────
    async function seedRecentActivityFromApi() {
      try {
        const res = await fetch('/api/activity')
        if (!res.ok) return
        const entries = await res.json()
        if (Array.isArray(entries)) seedRecentActivity(entries)
      } catch {
        // Non-fatal — live events still stream in over the WS.
      }
    }

    // PAN-6732: the feed is folded on the server; live changes arrive as activity.feed_row. Those are
    // not replayed, so a read from before the stream can lack a row and starts again (PAN-7515).
    // An open Activity feed joins this read, and shows its error.
    async function seedActivityFeedFromApi() {
      try {
        await queryClient.cancelQueries({ queryKey: ACTIVITY_FEED_QUERY_KEY })
        await queryClient.fetchQuery({
          queryKey: ACTIVITY_FEED_QUERY_KEY,
          queryFn: ({ signal }) => loadActivityFeed(signal),
          staleTime: 0,
          retry: false,
        })
      } catch {
        // Non-fatal — live events still stream in over the WS.
      }
    }

    // ── Bootstrap: fetch initial snapshot ───────────────────────────────────
    function bootstrap(): Promise<boolean | null> {
      if (bootstrapPromise) return bootstrapPromise

      const gen = ++generation
      bootstrapInFlight = true
      bootstrapPromise = (async () => {
        coordinator.beginSnapshotRecovery('bootstrap')
        // getSnapshot has no timeout of its own, and the transport awaits an
        // untimed session fetch first; a hung attempt must not pin
        // bootstrapInFlight forever (PAN-4279).
        let timeout: ReturnType<typeof setTimeout> | undefined
        try {
          const timeoutMs = bootstrapTimeoutMs()
          const snapshot = await Promise.race([
            getTransport().request((client) =>
              (client as PanRpcProtocolClient)[WS_METHODS.getSnapshot]({}),
            ) as Promise<DashboardSnapshot>,
            new Promise<never>((_, reject) => {
              timeout = setTimeout(
                () => reject(new Error(`getSnapshot timed out after ${timeoutMs}ms`)),
                timeoutMs,
              )
            }),
          ])
          if (gen !== generation) return null
          // PAN-5604: agent pending input must not show a snapshot whose
          // post-snapshot replay has not applied yet; settled below.
          holdAgentPendingInput()
          syncSnapshot(snapshot)
          // Snapshot carries recent activity now; keep the HTTP backfill as a
          // non-fatal compatibility path for older cached/server payloads.
          void seedRecentActivityFromApi()
          void seedActivityFeedFromApi()
          bootstrapComplete = true
          stopFallbackPoller()
          // The snapshot proves that the server answers; a probe still under way must not deny it.
          probeSeq += 1
          connection.setServerReachable(true)
          connection.setStreamLive(true)
          const needsReplay = coordinator.completeSnapshotRecovery(snapshot.sequence)
          // A fresh snapshot already past the replay cap: fail this attempt so
          // the reconnect backoff paces the next one (PAN-4559).
          const replayOutcome = needsReplay ? await replay(snapshot.sequence) : 'caught-up'
          if (replayOutcome === 'too-far-behind') {
            throw new Error('replay after snapshot is too far behind')
          }
          // PAN-5604: a failed replay leaves the store frozen (coordinator not
          // bootstrapped); the gate stays held until the next bootstrap.
          if (replayOutcome === 'caught-up' && gen === generation) settleAgentPendingInput()
          if (reconnecting) {
            reconnecting = false
            reconnectAttempt = 0
            stopScheduledReconnect()
            dispatchBackendReconnected()
          }
          return true
        } catch (err) {
          if (gen !== generation) return null
          console.error('[EventRouter] bootstrap failed:', err)
          coordinator.failRecovery()
          markStreamDown()
          return false
        } finally {
          clearTimeout(timeout)
          if (gen === generation) {
            bootstrapInFlight = false
            bootstrapPromise = null
          }
        }
      })()
      return bootstrapPromise
    }

    // ── Replay: fetch missed events ──────────────────────────────────────────
    // Returns the outcome instead of acting on it: replay() also runs inside
    // bootstrap(), where calling bootstrap() again would await itself.
    async function replay(fromSequence: number): Promise<'caught-up' | 'too-far-behind' | 'failed'> {
      coordinator.beginReplayRecovery()
      try {
        const result = (await getTransport().request((client) =>
          (client as PanRpcProtocolClient)[WS_METHODS.replayEvents]({ fromSequence }),
        )) as ReplayEventsResult
        if ('tooFarBehind' in result) {
          // PAN-4559: the gap exceeds the server's replay cap. failRecovery()
          // ends the replay phase, defers live events and queues the small
          // replay that follows the snapshot; the caller re-bootstraps.
          console.warn(`[EventRouter] replay from ${fromSequence} is too far behind — falling back to a snapshot`)
          coordinator.failRecovery()
          return 'too-far-behind'
        }
        const typed = (result as DomainEvent[]).filter(isSequencedDomainEvent)
        if (typed.length > 0) {
          applyEvents(typed)
          coordinator.markEventBatchApplied(typed[typed.length - 1]!.sequence)
        }
        const needsAnotherReplay = coordinator.completeReplayRecovery()
        if (needsAnotherReplay) {
          return await replay(coordinator.getState().latestSequence)
        }
        drainDeferredEvents()
        return 'caught-up'
      } catch (err) {
        console.error('[EventRouter] replay failed:', err)
        coordinator.failRecovery()
        return 'failed'
      }
    }

    // A live sequence gap: replay, and re-bootstrap through getSnapshot on the
    // existing transport when the gap is past the replay cap (PAN-4559).
    function recoverFromGap() {
      void replay(coordinator.getState().latestSequence).then((outcome) => {
        if (outcome === 'too-far-behind') bootstrapWithReconnectRetry()
      })
    }

    function drainDeferredEvents() {
      // -1 (emitOnly events, e.g. agent.live_figures_changed) must apply
      // after every sequenced event in this batch: sorting numerically
      // would put -1 first, which can land it before the agent.created it
      // depends on and have the reducer silently drop it (PAN-832). Stable
      // sort keeps multiple -1 events in their original arrival order.
      const deferred = pendingBatch.current.splice(0).sort((a, b) => {
        const rankA = a.sequence === -1 ? Infinity : a.sequence
        const rankB = b.sequence === -1 ? Infinity : b.sequence
        return rankA - rankB
      })
      const applyBatch: DomainEvent[] = []
      for (const event of deferred) {
        const classification = coordinator.classifyDomainEvent(event.sequence)
        if (classification === 'ignore') continue
        if (classification === 'apply') {
          applyBatch.push(event)
          coordinator.markEventBatchApplied(event.sequence)
          continue
        }
        pendingBatch.current.push(event)
        if (classification === 'recover') {
          recoverFromGap()
          break
        }
      }
      if (applyBatch.length > 0) {
        applyEvents(applyBatch)
        // Freshness stamp: live data just landed.
        if (useConnectionState.getState().streamLive) connection.setStreamLive(true)
      }
    }

    // ── Event coalescing ──────────────────────────────────────────────────────
    // Batch events across ~16 ms (one frame) instead of queueMicrotask.
    // WebSocket messages arrive in separate tasks; queueMicrotask flushes
    // too eagerly and causes a re-render per message. A small timeout
    // batches rapid bursts into a single store update + React render.
    function scheduleFlush() {
      if (flushScheduled.current) return
      flushScheduled.current = true
      setTimeout(() => {
        flushScheduled.current = false
        drainDeferredEvents()
      }, 16)
    }

    // ── Event handler ─────────────────────────────────────────────────────────
    function handleEvent(event: DomainEvent) {
      stalenessStrikes = 0
      resetStalenessWatchdog()
      if (reconnecting) {
        // A live event proves the stream is back, but the banner only clears
        // after a successful snapshot bootstrap. Never cancel the pending
        // recovery here: heartbeats arrive every 15s, so cancelling it left
        // `reconnecting` latched with nothing scheduled to clear it, and the
        // tab showed "Connection lost — reconnecting…" forever after a
        // dashboard restart. With nothing scheduled or in flight, start the
        // settle timer so a flapping socket re-bootstraps once it holds,
        // instead of once per live event (heartbeats arrive every 15s).
        if (!reconnectTimeout && !bootstrapInFlight && !settleTimeout) scheduleSettledRebootstrap()
      } else {
        reconnectAttempt = 0
        stopScheduledReconnect()
      }
      if (!isSequencedDomainEvent(event)) return

      // PAN-8411: before the sequence checks, because the notice must show while a recovery defers events
      // too. Every surface that shows the page mounts EventRouter.
      if (event.type === 'dashboard.lifecycle_started') connection.startRestartNotice()
      else if (event.type === 'dashboard.lifecycle_completed' || event.type === 'dashboard.lifecycle_failed') connection.endRestartNotice()

      const classification = coordinator.classifyDomainEvent(event.sequence)
      if (classification === 'ignore') return
      if (classification === 'defer') {
        pendingBatch.current.push(event)
        return
      }
      if (classification === 'recover') {
        pendingBatch.current.push(event)
        recoverFromGap()
        return
      }
      // 'apply'
      pendingBatch.current.push(event)
      scheduleFlush()
    }

    // ── Subscribe to domain events ────────────────────────────────────────────
    function subscribeToDomainEvents() {
      unsubscribe?.()
      unsubscribe = getTransport().subscribe(
        (client) =>
          (client as PanRpcProtocolClient)[WS_METHODS.subscribeDomainEvents]({ needsYou: true, restartNotice: true }) as unknown as Stream.Stream<DomainEvent, Error>,
        (event) => handleEvent(event as DomainEvent),
        {
          // PAN-5767: never re-issued by the transport after a silent reconnect —
          // the staleness watchdog below owns domain-stream recovery and bootstraps once.
          // A ping timeout is not silent: it fails the stream, and onRetry and onReconnect act.
          restartOnSilentReconnect: false,
          // When the WebSocket reconnects after a dashboard restart, re-fetch
          // the snapshot from the new server instance. Without this, the
          // frontend operates on a stale snapshot and conversations/sessions
          // that were being viewed vanish with "no longer exists" errors.
          onReconnect: () => {
            scheduleSettledRebootstrap()
          },
          // Retries never block the UI: the degraded-mode banner reports them,
          // and the health probe decides between `delayed` and `unreachable`.
          // Never reset settleEpisodeStartedAt here: the max wait counts across
          // flaps, not from the latest one.
          onRetry: () => {
            stopSettleTimer()
            markBackendReconnecting()
          },
        },
      )
      resetStalenessWatchdog()
    }

    connection.registerReconnect(forceReconnect)
    subscribeToDomainEvents()
    bootstrapWithReconnectRetry()
    startFallbackPoller()

    return () => {
      disposed = true
      generation += 1
      connection.registerReconnect(null)
      stopFallbackPoller()
      stopStalenessWatchdog()
      stopScheduledReconnect()
      stopSettleTimer()
      unsubscribe?.()
    }
  }, [syncSnapshot, applyEvents, seedRecentActivity, queryClient])

  return null
}
