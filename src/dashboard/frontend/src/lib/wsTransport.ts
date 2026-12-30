/**
 * WsTransport — Effect-based WebSocket RPC client for the Overdeck dashboard (PAN-428 B4)
 *
 * Connects to /ws/rpc using the PanRpcGroup contract.
 * Provides request (unary), requestStream (stream to completion), and
 * subscribe (persistent stream with auto-reconnect) operations.
 * subscribe() also re-issues every in-flight stream after a reconnect that did
 * not fail it (PAN-5767, see ./socketGenerations). A ping timeout fails open
 * calls since Effect 4.2.2, so it takes the same path as a server close.
 * A busy server does not count as a ping timeout (PAN-7155, see BUSY_SERVER_GRACE_MS).
 * Console logging for every retry across every subscription floods the
 * console after a sleep/wake; each per-subscription warning instead reports
 * to the pool's WsOutageLog, which logs one line per outage (PAN-6720).
 * A socket open ends a subscription's retry wait early, through
 * `socketGenerations.onNextOpen()` — a relay socket can die before the
 * backoff delay elapses (PAN-6645).
 *
 * Modeled on T3Code's WsTransport pattern.
 */

import { Deferred, Duration, Effect, Exit, Layer, ManagedRuntime, Scope, Stream } from 'effect'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import { RequestId } from 'effect/rpc/RpcMessage'
import * as Socket from 'effect/socket/Socket'
import { PanRpcGroup } from '@overdeck/contracts'
import { useConnectionState } from './connectionState'
import { DashboardSessionUnauthorizedError } from './dashboardSessionError'
import { markSessionMinted, noteSessionMint } from './firstVisitSession'
import { isNativeShell } from './nativeShell'
import { setMessageSocketBoot } from './messageSocket'
import { SocketGenerationTracker, type TrackedAttempt } from './socketGenerations'
import { WsOutageLog } from './wsOutageLog'

// ─── Protocol setup ───────────────────────────────────────────────────────────

let nextRequestId = 0

/**
 * Request ids are strings. Effect would send numbers, and a server on Effect 4.0.0-beta.73 answers a number
 * with a `Defect`, which ends every call of the page. A page meets such a server on a linked machine, and
 * while an update waits for its restart. Remove this when no supported version runs beta.73 (PAN-4551).
 */
export const makePanRpcClient = RpcClient.make(PanRpcGroup, {
  generateRequestId: () => RequestId(String(nextRequestId++)),
})

type RpcClientFactory = typeof makePanRpcClient
export type PanRpcProtocolClient = RpcClientFactory extends Effect.Effect<infer C, any, any>
  ? C
  : never

function resolveRpcUrl(url?: string): string {
  if (url) return url
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
  // Use VITE_API_URL when available — frontend and API are on different subdomains
  // (e.g. feature-pan-428.overdeck.localhost vs api-feature-pan-428.overdeck.localhost)
  const apiUrl = import.meta.env.VITE_API_URL
  if (apiUrl) {
    const apiHost = new URL(apiUrl).host
    return `${proto}://${apiHost}/ws/rpc`
  }
  return `${proto}://${window.location.host}/ws/rpc`
}

/** The RPC URL of the dashboard with another WebSocket path (PAN-4650: `/ws/linked/<env>/rpc`). */
export function rpcUrlWithPath(path: string): string {
  const url = new URL(resolveRpcUrl())
  url.pathname = path
  return url.toString()
}

function dashboardSessionUrl(url?: string): string {
  const rpcUrl = new URL(resolveRpcUrl(url))
  rpcUrl.protocol = rpcUrl.protocol === 'wss:' ? 'https:' : 'http:'
  rpcUrl.pathname = '/api/dashboard/session'
  rpcUrl.search = ''
  rpcUrl.hash = ''
  return rpcUrl.toString()
}

function dashboardSessionUrls(url?: string): string[] {
  const apiSessionUrl = dashboardSessionUrl(url)
  const apiHost = new URL(apiSessionUrl).host
  if (apiHost === window.location.host) return [apiSessionUrl]
  return [apiSessionUrl, new URL('/api/dashboard/session', window.location.origin).toString()]
}

let dashboardSessionPromise: Promise<void> | null = null
let dashboardCsrfToken: string | null = null

// Re-exported for backward compatibility: existing callers that import this
// from wsTransport (e.g. wsTransport.test.ts) keep working. XTerminal.tsx
// imports it from ./dashboardSessionError directly — see that module's header.
export { DashboardSessionUnauthorizedError }

function consumeDashboardBootstrapToken(): string | null {
  if (typeof window === 'undefined') return null
  const hash = window.location.hash.replace(/^#/, '')
  if (!hash) return null
  const params = new URLSearchParams(hash)
  const token = params.get('overdeck_token') ?? params.get('token')
  if (!token) return null
  params.delete('overdeck_token')
  params.delete('token')
  const nextHash = params.toString()
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash ? `#${nextHash}` : ''}`)
  return token
}

/**
 * Read and strip a `#pair=<credential>` pairing credential (PAN-3762). The
 * credential only ever travels in the fragment, and it leaves the address bar
 * before any request is made.
 */
function consumePairingCredential(): string | null {
  if (typeof window === 'undefined') return null
  const hash = window.location.hash.replace(/^#/, '')
  if (!hash) return null
  const params = new URLSearchParams(hash)
  const credential = params.get('pair')
  if (!credential) return null
  params.delete('pair')
  const nextHash = params.toString()
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${nextHash ? `#${nextHash}` : ''}`)
  return credential
}

/** A pairing exchange the server refused; the message is the server's `error` text. */
export class DashboardPairingError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'DashboardPairingError'
  }
}

/**
 * Trade a pairing credential for this browser's own device session. The
 * server sets the `overdeck_device` cookie; the session mint that follows then
 * refreshes it. A refusal never falls back to the root bootstrap.
 */
async function exchangePairingCredential(url: string | undefined, credential: string): Promise<void> {
  const exchangeUrl = new URL(dashboardSessionUrl(url))
  exchangeUrl.pathname = '/api/pairing/exchange'
  const platform = typeof navigator !== 'undefined' && navigator.platform ? navigator.platform : 'unknown'
  const response = await fetch(exchangeUrl.toString(), {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential, label: `Browser on ${platform}`, delivery: 'cookie' }),
  })
  if (response.ok) return
  const data = await response.json().catch(() => null) as { error?: unknown } | null
  const reason = typeof data?.error === 'string' ? data.error : `HTTP ${response.status}`
  throw new DashboardPairingError(`Pairing failed: ${reason}`, response.status)
}

export function ensureDashboardSession(url?: string): Promise<void> {
  // The phone app authenticates every request with its phone token inside the channel (PAN-4837).
  if (typeof window === 'undefined' || isNativeShell()) return Promise.resolve()
  const token = consumeDashboardBootstrapToken()
  const pairingCredential = consumePairingCredential()
  dashboardSessionPromise ??= (pairingCredential
    ? exchangePairingCredential(url, pairingCredential)
    : Promise.resolve()
  ).then(() => Promise.all(dashboardSessionUrls(url).map(async (sessionUrl) => {
    const response = await fetch(sessionUrl, {
      method: 'POST',
      credentials: 'include',
      headers: token ? { 'x-overdeck-internal-token': token } : undefined,
    })
    if (response.status === 401) throw new DashboardSessionUnauthorizedError(sessionUrl)
    if (!response.ok) throw new Error(`Dashboard session bootstrap failed: HTTP ${response.status}`)
    const data = await response.json().catch(() => null) as { csrfToken?: unknown; messageDelivery?: unknown } | null
    return { csrfToken: typeof data?.csrfToken === 'string' ? data.csrfToken : null, messageDelivery: typeof data?.messageDelivery === 'string' ? data.messageDelivery : null }
  }))).then((sessions) => {
    dashboardCsrfToken = sessions.find(({ csrfToken }) => csrfToken !== null)?.csrfToken ?? null
    setMessageSocketBoot(sessions[0]?.messageDelivery ?? null) // the first is the server that /ws/rpc reaches
    markSessionMinted()
    useConnectionState.getState().setSessionAuthFailed(false)
  }).catch((err) => {
    dashboardSessionPromise = null
    if (err instanceof DashboardSessionUnauthorizedError) {
      useConnectionState.getState().setSessionAuthFailed(true)
    }
    throw err
  })
  noteSessionMint(dashboardSessionPromise)
  return dashboardSessionPromise
}

export async function dashboardMutationJsonHeaders(url?: string): Promise<Record<string, string>> {
  // A phone credential needs no CSRF token (PAN-4837 FR-9).
  if (isNativeShell()) return { 'Content-Type': 'application/json' }
  await ensureDashboardSession(url)
  if (!dashboardCsrfToken) throw new Error('Dashboard CSRF token unavailable')
  return {
    'Content-Type': 'application/json',
    'x-overdeck-csrf-token': dashboardCsrfToken,
  }
}

/**
 * How long the server may stay silent before the page gives up the socket (PAN-7155). The dashboard answers
 * pings on its main thread. A busy main thread must not cost every page its socket, because each one then
 * subscribes again and makes the server busier. Any frame of the server counts as a sign of life.
 */
export const BUSY_SERVER_GRACE_MS = 20_000

function createPanRpcProtocolLayer(tracker: SocketGenerationTracker, outageLog: WsOutageLog, url?: string) {
  const resolvedUrl = resolveRpcUrl(url)

  const socketLayer = Layer.effect(Socket.Socket)(Socket.makeWebSocket(resolvedUrl)).pipe(
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
  )

  // PAN-5767: retryTransientErrors reconnects silently after a failed open;
  // the hooks let subscribe() re-issue the streams the old socket orphaned.
  const hooksLayer = Layer.succeed(RpcClient.ConnectionHooks)({
    onConnect: Effect.sync(() => outageLog.recordConnected(tracker.onConnect())),
    onDisconnect: Effect.sync(() => tracker.onDisconnect()),
  })

  return RpcClient.layerProtocolSocket({ retryTransientErrors: true, pingTimeout: BUSY_SERVER_GRACE_MS }).pipe(
    Layer.provide(Layer.mergeAll(socketLayer, RpcSerialization.layerJson, hooksLayer)),
  )
}

// ─── WsTransport ─────────────────────────────────────────────────────────────

export interface SubscribeOptions {
  readonly retryDelay?: Duration.Input
  /** Called when the subscription reconnects after a failure. Use this to
   *  re-bootstrap state (e.g. re-fetch the snapshot from the new server). */
  readonly onReconnect?: () => void
  /** Called each time a persistent subscription has to retry after a stream failure. */
  readonly onRetry?: (attempt: number) => void
  /** Re-issue the stream after a silent socket reconnect (PAN-5767). Default true.
   *  EventRouter's domain stream sets false: its staleness watchdog owns recovery. */
  readonly restartOnSilentReconnect?: boolean
}

export const RECONNECT_BASE_DELAY_MS = 500
export const RECONNECT_MAX_DELAY_MS = 10_000

export function reconnectBackoffDelayMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt))
  return Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (safeAttempt - 1), RECONNECT_MAX_DELAY_MS)
}

const DEFAULT_RETRY_DELAY = Duration.millis(RECONNECT_BASE_DELAY_MS)

/** Exponential from `baseMs`, capped at RECONNECT_MAX_DELAY_MS, with 80–120 % jitter. */
function retryDelayMs(failures: number, baseMs: number): number {
  const capped = Math.min(baseMs * 2 ** (failures - 1), RECONNECT_MAX_DELAY_MS)
  return capped * (0.8 + Math.random() * 0.4)
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  return String(error)
}

/**
 * Where a subscription finds the live transport and replaces a failed one.
 * The default is the dashboard singleton; a linked machine's transports
 * (PAN-4650) keep their own pool so a reconnect never lands on `/ws/rpc`.
 */
export interface TransportPool {
  current(): WsTransport
  reset(failed: WsTransport): void
}

const outageLogs = new WeakMap<TransportPool, WsOutageLog>()
/** One outage log per pool (PAN-6720): an outage outlives resetTransport(), and linked machines keep their own. */
export function outageLogFor(pool: TransportPool): WsOutageLog {
  let log = outageLogs.get(pool)
  if (!log) {
    log = new WsOutageLog()
    outageLogs.set(pool, log)
  }
  return log
}

export class WsTransport {
  private readonly runtime: ManagedRuntime.ManagedRuntime<RpcClient.Protocol, never>
  private readonly clientScope: Scope.Closeable
  private readonly clientPromise: Promise<PanRpcProtocolClient>
  private disposed = false
  /** Which in-flight subscribe() attempts a silent reconnect orphaned (PAN-5767). */
  readonly socketGenerations = new SocketGenerationTracker()
  /** One console line per outage across every subscription on this pool (PAN-6720). */
  readonly outageLog: WsOutageLog

  constructor(url?: string, private readonly pool: TransportPool = defaultPool) {
    this.outageLog = outageLogFor(pool)
    this.runtime = ManagedRuntime.make(createPanRpcProtocolLayer(this.socketGenerations, this.outageLog, url))
    this.clientScope = this.runtime.runSync(Scope.make())
    this.clientPromise = ensureDashboardSession(url).then(() =>
      this.runtime.runPromise(
        Scope.provide(this.clientScope)(makePanRpcClient),
      ),
    )
  }

  /** One-off unary RPC call */
  async request<TSuccess>(
    execute: (client: PanRpcProtocolClient) => Effect.Effect<TSuccess, Error, never>,
  ): Promise<TSuccess> {
    if (this.disposed) throw new Error('WsTransport disposed')
    const client = await this.clientPromise
    return this.runtime.runPromise(Effect.suspend(() => execute(client)))
  }

  /**
   * One request on the socket that is open now (PAN-7164), or null when none is. `request` waits for the
   * next socket and never hears that its own one closed; this one rejects as soon as the socket closes,
   * and then never goes out on a later one.
   */
  requestOnOpenSocket<TSuccess>(
    execute: (client: PanRpcProtocolClient) => Effect.Effect<TSuccess, Error, never>,
    signal: AbortSignal,
  ): Promise<TSuccess> | null {
    if (this.disposed || !this.socketGenerations.isOpen) return null
    const stop = new AbortController()
    return new Promise<TSuccess>((resolve, reject) => {
      const lost = (): void => {
        stop.abort()
        reject(new Error('The socket closed before the answer'))
      }
      const cancelClose = this.socketGenerations.onNextClose(lost)
      signal.addEventListener('abort', lost, { once: true })
      this.clientPromise
        .then((client) => {
          stop.signal.throwIfAborted()
          return this.runtime.runPromise(Effect.suspend(() => execute(client)), { signal: stop.signal })
        })
        .then(resolve, reject)
        .finally(() => {
          cancelClose()
          signal.removeEventListener('abort', lost)
        })
    })
  }

  /** Stream to completion (one-shot) */
  async requestStream<TValue>(
    connect: (client: PanRpcProtocolClient) => Stream.Stream<TValue, Error, never>,
    listener: (value: TValue) => void,
  ): Promise<void> {
    if (this.disposed) throw new Error('WsTransport disposed')
    const client = await this.clientPromise
    await this.runtime.runPromise(
      Stream.runForEach(connect(client), (value) =>
        Effect.sync(() => {
          try {
            listener(value)
          } catch {
            // Swallow listener errors — keep stream alive
          }
        }),
      ),
    )
  }

  /** Persistent subscription with automatic reconnection */
  subscribe<TValue>(
    connect: (client: PanRpcProtocolClient) => Stream.Stream<TValue, Error, never>,
    listener: (value: TValue) => void,
    options?: SubscribeOptions,
  ): () => void {
    if (this.disposed) return () => undefined

    let active = true
    let currentCancel: (() => void) | null = null
    const retryBaseMs = Duration.toMillis(options?.retryDelay ?? DEFAULT_RETRY_DELAY)
    const onReconnect = options?.onReconnect
    const onRetry = options?.onRetry
    const restartOnSilentReconnect = options?.restartOnSilentReconnect ?? true
    let hasConnectedOnce = false
    let reconnectAttempts = 0
    /** Failures since the socket last opened; only this drives the retry delay (PAN-6645). */
    let failuresSinceOpen = 0

    const runStream = (client: PanRpcProtocolClient) =>
      Stream.runForEach(connect(client), (value) =>
        Effect.sync(() => {
          if (!active) return
          // Fire onReconnect the first time we receive data after a
          // reconnection. This lets EventRouter re-bootstrap its
          // snapshot from the new server instance.
          if (hasConnectedOnce) {
            hasConnectedOnce = false // reset so it only fires once per reconnect
            reconnectAttempts = 0
            this.outageLog.recordRecovered()
            if (onReconnect) {
              try { onReconnect() } catch { /* non-fatal */ }
            }
          }
          try {
            listener(value)
          } catch {
            // Swallow listener errors
          }
        }),
      )

    // PAN-6645: the delay paces retries while the socket is down. Once it opens
    // there is nothing left to wait for, and a relay socket can live for less
    // than the delay, so the open ends the wait.
    const waitToRetry = (transport: WsTransport) =>
      Effect.suspend(() => {
        failuresSinceOpen += 1
        return Effect.raceFirst(
          Effect.sleep(Duration.millis(retryDelayMs(failuresSinceOpen, retryBaseMs))),
          Effect.callback<void>((resume) => {
            const cancel = transport.socketGenerations.onNextOpen(() => {
              failuresSinceOpen = 0
              resume(Effect.void)
            })
            return Effect.sync(cancel)
          }),
        )
      })

    const run = () => {
      if (!active) return
      const transport = this.pool.current()

      currentCancel = transport.runtime.runCallback(
        Effect.promise(() => transport.clientPromise).pipe(
          Effect.flatMap((client) => {
            if (!restartOnSilentReconnect) return runStream(client)
            // PAN-5767: a silent reconnect never fails this attempt, so race it
            // against an orphan signal. When the signal wins, the attempt
            // succeeds and Effect.forever re-issues it with a fresh connect().
            // Never restart through currentCancel(): onExit would treat the
            // interrupt as a failure and reset the whole transport (PAN-3778).
            const orphaned = Deferred.makeUnsafe<void>()
            const attempt: TrackedAttempt = {
              orphan: () => {
                if (!active) return
                hasConnectedOnce = true // fire onReconnect on the first value after the restart
                Deferred.doneUnsafe(orphaned, Effect.void)
              },
            }
            return Effect.acquireUseRelease(
              Effect.sync(() => transport.socketGenerations.begin(attempt)),
              () => runStream(client).pipe(Effect.raceFirst(Deferred.await(orphaned))),
              () => Effect.sync(() => transport.socketGenerations.end(attempt)),
            )
          }),
          Effect.catchDefect((defect: unknown) =>
            Effect.fail(new Error(formatError(defect))),
          ),
          Effect.tapError((err) =>
            Effect.sync(() => {
              if (active) {
                hasConnectedOnce = true // mark that next successful data = reconnect
                reconnectAttempts += 1
                try { onRetry?.(reconnectAttempts) } catch { /* non-fatal */ }
                this.outageLog.recordFailure(formatError(err))
              }
            }),
          ),
          Effect.catch(() => waitToRetry(transport)),
          Effect.forever,
        ),
        {
          onExit: (exit) => {
            if (active && Exit.isFailure(exit)) {
              hasConnectedOnce = true
              reconnectAttempts += 1
              try { onRetry?.(reconnectAttempts) } catch { /* non-fatal */ }
              this.outageLog.recordFailure('subscription exited, reconnecting on a fresh transport')
              // PAN-6645: a transport someone else replaced is not this stream's
              // failure, so it never inherits the backoff of earlier failures.
              const delayMs = transport.disposed ? RECONNECT_BASE_DELAY_MS : reconnectBackoffDelayMs(reconnectAttempts)
              // Scheduled first: a throwing reset must not lose the restart.
              setTimeout(run, delayMs)
              this.pool.reset(transport)
            }
          },
        },
      )
    }

    run()

    return () => {
      active = false
      currentCancel?.()
    }
  }

  dispose(): void {
    // PAN-6645: closing the scope interrupts subscriptions, whose onExit can
    // reset the pool and land here again. A second pass threw "ManagedRuntime
    // disposed" out of onExit and the subscription was lost for good.
    if (this.disposed) return
    this.disposed = true
    this.runtime.runSync(Scope.close(this.clientScope, Exit.void))
    // The WebSocket lives in the runtime's protocol/socket layer, not the
    // client scope — without disposing the runtime, every resetTransport()
    // leaked a live socket that kept receiving the full domain-event fan-out.
    void this.runtime.dispose()
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────────

let _transport: WsTransport | null = null

export function getTransport(): WsTransport {
  if (!_transport) {
    _transport = new WsTransport()
  }
  return _transport
}

const defaultPool: TransportPool = { current: getTransport, reset: resetTransport }

export function resetTransport(failed?: WsTransport): void {
  if (!_transport) return
  // When a specific transport is named, only reset if it is still the live
  // singleton. N subscriptions failing on the same dead socket each call
  // resetTransport; without this guard the 2nd..Nth calls would dispose the
  // fresh replacement transport the earlier ones just reconnected to,
  // cascading into a page-wide reconnect stampede.
  if (failed && failed !== _transport) return
  const transport = _transport
  // Disposal interrupts subscriptions, whose onExit can reset this same transport.
  _transport = null
  transport.dispose()
}
