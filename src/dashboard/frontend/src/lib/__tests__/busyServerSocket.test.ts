/**
 * PAN-7155: a server whose main thread is busy must not cost the client its socket, because every dropped
 * client subscribes again. A socket that is really dead must still close. Real RPC client over a fake
 * WebSocket; only timers and Date are faked, because Effect's scheduler runs on setImmediate.
 */
import { WS_METHODS } from '@overdeck/contracts'
import type { Stream } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PanRpcProtocolClient } from '../wsTransport'

class FakeWebSocket extends EventTarget {
  static instances: FakeWebSocket[] = []
  readyState = 0
  binaryType = 'blob'
  subscribes = 0
  pings = 0

  constructor(readonly url: string) {
    super()
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    const parsed: unknown = JSON.parse(data)
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if (message._tag === 'Request') this.subscribes += 1
      if (message._tag === 'Ping') this.pings += 1
      if (message._tag === 'Ping' && answering) this.pong()
    }
  }

  pong(): void { this.dispatchEvent(new MessageEvent('message', { data: '{"_tag":"Pong"}' })) }
  close(): void { this.readyState = 3 }
  open(): void {
    this.readyState = 1
    this.dispatchEvent(new Event('open'))
  }
}

let answering = true
const connect = (client: PanRpcProtocolClient) =>
  client[WS_METHODS.subscribeConversationMessages]({ conversationName: 'c' }) as unknown as Stream.Stream<unknown, Error>

async function advance(ms: number, stepMs = 250): Promise<void> {
  for (let left = ms; ; left -= stepMs) {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve))
    if (left <= 0) return
    await vi.advanceTimersByTimeAsync(Math.min(stepMs, left))
  }
}

describe('a busy dashboard server', () => {
  let stop: () => void = () => undefined

  beforeEach(async () => {
    vi.resetModules()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    window.history.replaceState(null, '', 'http://localhost:3000/')
    FakeWebSocket.instances = []
    answering = true
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ csrfToken: 'csrf' })))
    vi.stubGlobal('WebSocket', FakeWebSocket)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const { getTransport, resetTransport } = await import('../wsTransport')
    const unsubscribe = getTransport().subscribe(connect, () => undefined)
    stop = () => { unsubscribe(); resetTransport() }
    await advance(50, 50)
    FakeWebSocket.instances[0]!.open()
    await advance(6_000)
  })

  afterEach(async () => {
    stop()
    await advance(0)
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps the socket and its subscription through a 15 s pause', async () => {
    const socket = FakeWebSocket.instances[0]!
    expect(socket.subscribes).toBe(1)
    const pings = socket.pings
    answering = false
    await advance(15_000)
    expect(socket.pings).toBeGreaterThan(pings)
    answering = true
    socket.pong()
    await advance(30_000)

    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(socket.subscribes).toBe(1)
  })

  it('replaces a socket that stays silent', async () => {
    answering = false
    await advance(20_000)
    expect(FakeWebSocket.instances).toHaveLength(1)
    await advance(20_000)
    expect(FakeWebSocket.instances.length).toBeGreaterThan(1)
  })

  it('gives a socket that slept through the grace no extra time', async () => {
    answering = false
    vi.setSystemTime(Date.now() + 60 * 60_000)
    await advance(11_000)
    expect(FakeWebSocket.instances.length).toBeGreaterThan(1)
  })
})
