/**
 * PAN-5767: subscribe() re-issues in-flight streams after a silent socket
 * reconnect (a ping timeout), without resetting the transport pool.
 *
 * The orphan rule itself is covered by socketGenerations.test.ts; these tests
 * drive the tracker hooks directly and check the subscribe() wiring. No test
 * here waits on a delay, so no timers are faked: vi.waitFor only polls for the
 * session mint and the first connect() call.
 */
import { Cause, Effect, Queue, Stream } from 'effect'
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

interface Harness {
  transport: WsTransportType
  pool: TransportPool & { reset: ReturnType<typeof vi.fn> }
  connect: Mock<(client: PanRpcProtocolClient) => Stream.Stream<number, Error>>
  /** Push a value into the most recent connect() stream. */
  push: (value: number) => void
}

let harness: Harness | null = null

async function makeHarness(): Promise<Harness> {
  const { WsTransport } = await import('../wsTransport')
  const queues: Queue.Queue<number, Error | Cause.Done>[] = []
  const connect = vi.fn((_client: PanRpcProtocolClient) =>
    Stream.callback<number, Error>((queue) =>
      Effect.sync(() => {
        queues.push(queue)
      }),
    ),
  )
  const pool = {
    current: () => transport,
    reset: vi.fn(),
  }
  const transport = new WsTransport('ws://localhost:3000/ws/rpc', pool)
  return {
    transport,
    pool,
    connect,
    push: (value) => {
      const queue = queues[queues.length - 1]
      if (!queue) throw new Error('no live stream')
      Queue.offerUnsafe(queue, value)
    },
  }
}

describe('WsTransport silent reconnect (PAN-5767)', () => {
  beforeEach(() => {
    vi.resetModules()
    window.history.replaceState(null, '', 'http://localhost:3000/')
    FakeWebSocket.instances = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ csrfToken: 'csrf' })))
    vi.stubGlobal('WebSocket', FakeWebSocket)
  })

  afterEach(() => {
    harness?.transport.dispose()
    harness = null
    vi.unstubAllGlobals()
  })

  it('re-issues a live subscription after a silent reconnect without resetting the pool', async () => {
    harness = await makeHarness()
    const { transport, pool, connect } = harness
    const onRetry = vi.fn()
    transport.subscribe(connect, () => undefined, { onRetry })
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
    transport.socketGenerations.onConnect()

    transport.socketGenerations.onDisconnect()
    transport.socketGenerations.onConnect()

    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2))
    expect(pool.reset).not.toHaveBeenCalled()
    expect(onRetry).not.toHaveBeenCalled()
    expect(transport.socketGenerations.size).toBe(1)
  })

  it('fires onReconnect once on the first value after a silent restart', async () => {
    harness = await makeHarness()
    const { transport, connect, push } = harness
    const onReconnect = vi.fn()
    const listener = vi.fn()
    transport.subscribe(connect, listener, { onReconnect })
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
    transport.socketGenerations.onConnect()
    push(1)
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(1))
    expect(onReconnect).not.toHaveBeenCalled()

    transport.socketGenerations.onDisconnect()
    transport.socketGenerations.onConnect()
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2))

    push(2)
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(2))
    expect(onReconnect).toHaveBeenCalledTimes(1)
    push(3)
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(3))
    expect(onReconnect).toHaveBeenCalledTimes(1)
  })

  it('does not re-issue when restartOnSilentReconnect is false', async () => {
    harness = await makeHarness()
    const { transport, connect, push } = harness
    const listener = vi.fn()
    transport.subscribe(connect, listener, { restartOnSilentReconnect: false })
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
    // begin() would run before connect() in the same attempt, so an opted-out
    // attempt is visibly untracked here and no reconnect can orphan it.
    expect(transport.socketGenerations.size).toBe(0)
    transport.socketGenerations.onConnect()

    transport.socketGenerations.onDisconnect()
    transport.socketGenerations.onConnect()
    // A value that reaches the listener proves the original stream is still live.
    push(1)
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(1))

    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('stops tracking after unsubscribe', async () => {
    harness = await makeHarness()
    const { transport, connect } = harness
    const unsubscribe = transport.subscribe(connect, () => undefined)
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(transport.socketGenerations.size).toBe(1))
    transport.socketGenerations.onConnect()

    unsubscribe()
    await vi.waitFor(() => expect(transport.socketGenerations.size).toBe(0))
    transport.socketGenerations.onDisconnect()
    transport.socketGenerations.onConnect()

    expect(transport.socketGenerations.size).toBe(0)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('the connect hook fires on a real socket open', async () => {
    harness = await makeHarness()
    const { transport, connect } = harness
    const onConnect = vi.spyOn(transport.socketGenerations, 'onConnect')
    transport.subscribe(connect, () => undefined)
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1))

    FakeWebSocket.instances[0]!.open()

    await vi.waitFor(() => expect(onConnect).toHaveBeenCalledTimes(1))
  })
})
