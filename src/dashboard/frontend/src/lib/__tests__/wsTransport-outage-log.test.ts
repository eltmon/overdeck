/**
 * PAN-6720: WsTransport reports subscription failures and recoveries through
 * the pool's WsOutageLog instead of logging per retry per subscription.
 *
 * Implementation checkpoint (PRD WI-2): the primary fake-timer path for a
 * multi-subscription outage proved unreliable under Effect's retry schedule
 * in this harness, so test 1 uses the documented fallback — a 1 ms retryDelay
 * on real timers, with vi.waitFor polling onRetry counters instead of
 * advancing fake time. The 30 s elapsed-time text is covered by
 * wsOutageLog.test.ts, not here.
 */
import { Cause, Duration, Effect, Queue, Stream } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { PanRpcProtocolClient, TransportPool, WsTransport as WsTransportType } from '../wsTransport'

type Listener = (event: { type: string }) => void

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readyState = 0
  binaryType = 'blob'
  private readonly listeners = new Map<string, Set<Listener>>()

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }

  addEventListener(type: string, listener: Listener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(listener)
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(): void {}

  close(): void {
    this.readyState = 3
  }

  /** Test-only: finish the handshake. */
  open(): void {
    this.readyState = 1
    for (const listener of [...(this.listeners.get('open') ?? [])]) listener({ type: 'open' })
  }
}

let transports: WsTransportType[] = []

async function makeTransport(): Promise<{
  transport: WsTransportType
  pool: TransportPool
  outageLogFor: (pool: TransportPool) => { isOpen: boolean }
}> {
  const { WsTransport, outageLogFor } = await import('../wsTransport')
  const pool = {
    current: (): WsTransportType => transport,
    reset: vi.fn(),
  }
  const transport = new WsTransport('ws://localhost:3000/ws/rpc', pool)
  transports.push(transport)
  return { transport, pool, outageLogFor }
}

describe('WsTransport outage log (PAN-6720)', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>
  let infoSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.resetModules()
    window.history.replaceState(null, '', 'http://localhost:3000/')
    FakeWebSocket.instances = []
    transports = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ csrfToken: 'csrf' })))
    vi.stubGlobal('WebSocket', FakeWebSocket)
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  })

  afterEach(() => {
    for (const transport of transports) transport.dispose()
    transports = []
    warnSpy.mockRestore()
    infoSpy.mockRestore()
    vi.unstubAllGlobals()
  })

  it('a 30 s outage across 8 subscriptions logs one lost line and one reconnected line', async () => {
    const { transport, outageLogFor, pool } = await makeTransport()
    let down = true
    const queues: Queue.Queue<number, Error | Cause.Done>[] = []
    const connect = vi.fn((_client: PanRpcProtocolClient) => {
      if (down) return Stream.fail(new Error('SocketCloseError: 1006'))
      return Stream.callback<number, Error>((queue) =>
        Effect.sync(() => {
          queues.push(queue)
        }),
      )
    })

    const retryCounts = Array.from({ length: 8 }, () => 0)
    for (let i = 0; i < 8; i++) {
      transport.subscribe(connect, () => undefined, {
        retryDelay: Duration.millis(1),
        onRetry: (attempt) => {
          retryCounts[i] = attempt
        },
      })
    }

    await vi.waitFor(() => expect(retryCounts.every((count) => count >= 5)).toBe(true), { timeout: 5000 })
    expect(connect.mock.calls.length).toBeGreaterThan(8 * 3)

    down = false
    await vi.waitFor(() => expect(queues.length).toBeGreaterThanOrEqual(8), { timeout: 5000 })
    for (let i = queues.length - 8; i < queues.length; i++) {
      Queue.offerUnsafe(queues[i]!, i)
    }

    await vi.waitFor(() => expect(infoSpy).toHaveBeenCalledTimes(1))

    const warnCalls = warnSpy.mock.calls.map((call) => String(call[0]))
    const lostCalls = warnCalls.filter((text) => text.startsWith('[WsTransport] connection lost'))
    expect(lostCalls).toHaveLength(1)
    expect(warnCalls.some((text) => text.includes('subscription error'))).toBe(false)

    const infoCalls = infoSpy.mock.calls.map((call) => String(call[0]))
    expect(infoCalls.filter((text) => /^\[WsTransport\] reconnected after/.test(text))).toHaveLength(1)

    const wsTransportLines = [...warnCalls, ...infoCalls].filter((text) => text.startsWith('[WsTransport]'))
    expect(wsTransportLines.length).toBeLessThanOrEqual(2)

    expect(outageLogFor(pool).isOpen).toBe(false)
  })

  it('a real socket open closes an open outage', async () => {
    const { transport } = await makeTransport()
    const connect: Mock<(client: PanRpcProtocolClient) => Stream.Stream<number, Error>> = vi.fn(() =>
      Stream.fail(new Error('SocketCloseError: 1006')),
    )
    transport.subscribe(connect, () => undefined, { retryDelay: Duration.millis(1) })

    await vi.waitFor(() => expect(connect.mock.calls.length).toBeGreaterThanOrEqual(2))
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))

    FakeWebSocket.instances[0]!.open()

    await vi.waitFor(() => {
      const infoCalls = infoSpy.mock.calls.map((call) => String(call[0]))
      expect(infoCalls.filter((text) => /^\[WsTransport\] reconnected after/.test(text))).toHaveLength(1)
    })
  })

  it('two pools keep separate outage state', async () => {
    const { outageLogFor } = await import('../wsTransport')
    const poolA: TransportPool = { current: () => { throw new Error('unused') }, reset: () => undefined }
    const poolB: TransportPool = { current: () => { throw new Error('unused') }, reset: () => undefined }

    const logA = outageLogFor(poolA)
    const logB = outageLogFor(poolB)
    expect(logA).not.toBe(logB)
    expect(outageLogFor(poolA)).toBe(logA)

    logA.recordFailure('boom')
    expect(logA.isOpen).toBe(true)
    expect(logB.isOpen).toBe(false)
  })
})
