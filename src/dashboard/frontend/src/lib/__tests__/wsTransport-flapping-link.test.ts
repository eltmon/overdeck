/**
 * PAN-6645: an open conversation stream is subscribed again as soon as
 * `/ws/rpc` reconnects, however long the outage was and however often the
 * transport was replaced. Real RPC client over a fake WebSocket; only timers
 * and Date are faked, because Effect's scheduler runs on setImmediate.
 */
import { WS_METHODS } from '@overdeck/contracts'
import type { Stream } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PanRpcProtocolClient } from '../wsTransport'

class FakeWebSocket extends EventTarget {
  static instances: FakeWebSocket[] = []
  readyState = 0
  binaryType = 'blob'
  readonly tags: string[] = []

  constructor(readonly url: string) {
    super()
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    const parsed: unknown = JSON.parse(data)
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if (message._tag === 'Request') this.tags.push(message.tag)
      if (message._tag === 'Ping') this.dispatchEvent(new MessageEvent('message', { data: '{"_tag":"Pong"}' }))
    }
  }

  close(): void { this.readyState = 3 }

  open(): void {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }

  /** The channel died: what ChannelWebSocket.fail() dispatches. */
  fail(): void {
    this.readyState = 3
    this.dispatchEvent(new Event('error'))
    this.dispatchEvent(new Event('close'))
  }
}

const newest = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!
const subscribes = (socket: FakeWebSocket) =>
  socket.tags.filter((tag) => tag === WS_METHODS.subscribeConversationMessages).length
const connect = (client: PanRpcProtocolClient) =>
  client[WS_METHODS.subscribeConversationMessages]({ conversationName: 'c' }) as unknown as Stream.Stream<unknown, Error>

/** Advance fake time in small steps, letting Effect's setImmediate scheduler run between them. */
async function advance(ms: number, stepMs = 50): Promise<void> {
  for (let left = ms; ; left -= stepMs) {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve))
    if (left <= 0) return
    await vi.advanceTimersByTimeAsync(Math.min(stepMs, left))
  }
}

describe('WsTransport on a flapping link (PAN-6645)', () => {
  let cleanup: Array<() => void> = []

  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    window.history.replaceState(null, '', 'http://localhost:3000/')
    FakeWebSocket.instances = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ csrfToken: 'csrf' })))
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
  })

  afterEach(async () => {
    for (const run of cleanup.reverse()) run()
    cleanup = []
    await advance(0)
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('disposing a transport twice is harmless', async () => {
    const { WsTransport } = await import('../wsTransport')
    const transport = new WsTransport('ws://localhost:3000/ws/rpc')
    await advance(50)
    transport.dispose()
    expect(() => transport.dispose()).not.toThrow()
  })

  it('keeps the subscription when resetTransport() runs while it waits to retry', async () => {
    const { getTransport, resetTransport } = await import('../wsTransport')
    cleanup.push(() => resetTransport())
    cleanup.push(getTransport().subscribe(connect, () => undefined))
    await advance(50)
    newest().open()
    await advance(100)
    newest().fail()
    await advance(100)
    resetTransport()
    getTransport()
    await advance(1_000)
    newest().open()
    await advance(100)
    expect(subscribes(newest())).toBe(1)
  })

  it('subscribes within 100 ms of the socket opening after a 60 s outage', async () => {
    const { getTransport, resetTransport } = await import('../wsTransport')
    cleanup.push(() => resetTransport())
    cleanup.push(getTransport().subscribe(connect, () => undefined))
    await advance(50)
    newest().open()
    await advance(100)
    expect(subscribes(newest())).toBe(1)

    newest().fail()
    await advance(60_000, 100)
    // Each attempt gives up after 10 s; take one that is still connecting.
    while (newest().readyState !== 0) await advance(100)
    const socket = newest()
    socket.open()
    await advance(100)

    expect(subscribes(socket)).toBe(1)
  })

  it('subscribes on every socket when the transport is replaced before any value arrives', async () => {
    const { getTransport, resetTransport } = await import('../wsTransport')
    cleanup.push(() => resetTransport())
    cleanup.push(getTransport().subscribe(connect, () => undefined))
    for (let cycle = 0; cycle < 8; cycle++) {
      await advance(1_000)
      const socket = newest()
      socket.open()
      await advance(100)
      expect(subscribes(socket), `cycle ${cycle}`).toBe(1)
      resetTransport()
      getTransport()
    }
  })

  it('re-issues each of 8 subscriptions exactly once per socket open', async () => {
    const { getTransport, resetTransport } = await import('../wsTransport')
    cleanup.push(() => resetTransport())
    for (let i = 0; i < 8; i++) cleanup.push(getTransport().subscribe(connect, () => undefined))
    await advance(50)
    newest().open()
    await advance(100)
    for (let flap = 0; flap < 3; flap++) {
      newest().fail()
      await advance(5_000)
      while (newest().readyState !== 0) await advance(100)
      const socket = newest()
      socket.open()
      await advance(100)
      expect(subscribes(socket), `flap ${flap}`).toBe(8)
      await advance(3_000)
      expect(subscribes(socket), `flap ${flap}, 3 s later`).toBe(8)
    }
  })
})
