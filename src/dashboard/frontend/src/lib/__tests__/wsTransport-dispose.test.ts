import { Effect, Stream } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

class FakeWebSocket extends EventTarget {
  readyState = 0
  binaryType = 'blob'

  constructor(readonly url: string) {
    super()
    Promise.resolve().then(() => {
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
    })
  }

  send(): void {}
  close(): void { this.readyState = 3 }
}

describe('WsTransport disposal during reconnect', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    window.history.replaceState(null, '', 'http://localhost:3000/')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ csrfToken: 'csrf' })))
    vi.stubGlobal('WebSocket', FakeWebSocket)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('reconnects an active subscription without rejecting runtime disposal', async () => {
    const { getTransport, resetTransport } = await import('../wsTransport')
    const transport = getTransport()
    const listener = vi.fn()
    const unsubscribe = transport.subscribe(
      () => Stream.concat(Stream.make('connected'), Stream.never),
      listener,
    )
    try {
      await transport.request(() => Effect.void)
      await vi.advanceTimersByTimeAsync(0)
      expect(listener).toHaveBeenCalledTimes(1)

      resetTransport()
      await vi.advanceTimersByTimeAsync(500)
      await getTransport().request(() => Effect.void)
      expect(listener).toHaveBeenCalledTimes(2)
      expect(getTransport()).not.toBe(transport)
    } finally {
      unsubscribe()
      resetTransport()
      await vi.advanceTimersByTimeAsync(0)
    }
  })
})
