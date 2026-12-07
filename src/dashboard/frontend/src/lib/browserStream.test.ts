import type { BrowserViewerOutput } from '@overdeck/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  browserStreamControlLabel,
  browserStreamUrl,
  createBrowserStreamClient,
  type BrowserStreamClient,
  type BrowserStreamControl,
  type BrowserStreamEvents,
} from './browserStream'

// PAN-6038 (WI-13): the /ws/browser client — acks, close-code mapping, backoff and send gating.

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void

class FakeWebSocket {
  static readonly OPEN = 1
  static instances: FakeWebSocket[] = []
  readyState = 0
  binaryType = 'blob'
  readonly sent: string[] = []
  private readonly listeners = new Map<string, Listener[]>()
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.readyState = 3
  }
  private emit(type: string, event: { data?: unknown; code?: number; reason?: string } = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
  open() {
    this.readyState = 1
    this.emit('open')
  }
  receive(data: unknown) {
    this.emit('message', { data })
  }
  serverClose(code: number, reason = '') {
    this.readyState = 3
    this.emit('close', { code, reason })
  }
}

const control = (controller: BrowserStreamControl['controller'], agent: BrowserStreamControl['agent'] = null): BrowserViewerOutput => ({
  type: 'control',
  canOperate: true,
  controller,
  agent,
  generation: 1,
  dialog: null,
})

const latest = () => FakeWebSocket.instances.at(-1)!
const flush = () => vi.advanceTimersByTimeAsync(0)

let events: { frames: ArrayBuffer[]; outputs: BrowserViewerOutput[]; gone: number; unavailable: unknown[]; unauthorized: number; connected: boolean[] }
let client: BrowserStreamClient

const handlers = (): BrowserStreamEvents => ({
  onFrame: (jpeg) => void events.frames.push(jpeg),
  onOutput: (output) => void events.outputs.push(output),
  onConnectedChange: (connected) => void events.connected.push(connected),
  onGone: () => void (events.gone += 1),
  onUnavailable: (unavailable) => void events.unavailable.push(unavailable),
  onUnauthorized: () => void (events.unauthorized += 1),
})

const start = async () => {
  client = createBrowserStreamClient({ tabId: 'tab-1', maxWidth: 1280, maxHeight: 800 }, handlers(), { ensureSession: async () => {} })
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', FakeWebSocket)
  FakeWebSocket.instances = []
  events = { frames: [], outputs: [], gone: 0, unavailable: [], unauthorized: 0, connected: [] }
})

afterEach(() => {
  client?.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('createBrowserStreamClient', () => {
  it('connects to /ws/browser on the dashboard host with the tab and size', async () => {
    await start()
    expect(latest().url).toBe(browserStreamUrl({ tabId: 'tab-1', maxWidth: 1280, maxHeight: 800 }))
    expect(latest().url).toContain('/ws/browser?tabId=tab-1&maxWidth=1280&maxHeight=800')
    expect(latest().binaryType).toBe('arraybuffer')
  })

  it('acks every binary message and paints only non-empty ones', async () => {
    await start()
    latest().open()
    latest().receive(new ArrayBuffer(0))
    latest().receive(new Uint8Array([1, 2, 3]).buffer)
    expect(latest().sent).toEqual(['{"type":"ack"}', '{"type":"ack"}'])
    expect(events.frames.map((frame) => frame.byteLength)).toEqual([3])
  })

  it('passes decoded JSON outputs on and drops malformed ones', async () => {
    await start()
    latest().open()
    latest().receive(JSON.stringify({ type: 'viewport', width: 1280, height: 800 }))
    latest().receive('not json')
    latest().receive(JSON.stringify({ type: 'viewport', width: 'wide' }))
    latest().receive(JSON.stringify({ type: 'stats', latencyMs: 42 }))
    expect(events.outputs).toEqual([
      { type: 'viewport', width: 1280, height: 800 },
      { type: 'stats', latencyMs: 42 },
    ])
  })

  it('reconnects with 500, 1000 and 2000 ms backoff, capped at 10 000 ms', async () => {
    await start()
    const delays: number[] = []
    for (let attempt = 0; attempt < 6; attempt++) {
      const before = FakeWebSocket.instances.length
      latest().open()
      latest().serverClose(1011)
      let waited = 0
      while (FakeWebSocket.instances.length === before) {
        await vi.advanceTimersByTimeAsync(100)
        waited += 100
      }
      delays.push(waited)
    }
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 10000])
  })

  it('stops with gone on 4404 and never reconnects', async () => {
    await start()
    latest().open()
    latest().serverClose(4404, 'tab closed')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(events.gone).toBe(1)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('reports the last unavailable message on 4503 and stops', async () => {
    await start()
    latest().open()
    const unavailable = { type: 'unavailable', reason: 'engine_not_installed', message: 'Chromium is not installed.', fixCommand: 'pan browser setup' }
    latest().receive(JSON.stringify(unavailable))
    latest().serverClose(4503, JSON.stringify({ reason: 'engine_not_installed' }))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(events.unavailable).toEqual([unavailable])
    expect(events.outputs).toEqual([])
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('falls back to the close reason when 4503 arrives without a message', async () => {
    await start()
    latest().open()
    latest().serverClose(4503, JSON.stringify({ reason: 'missing_libraries' }))
    expect(events.unavailable).toMatchObject([{ type: 'unavailable', reason: 'missing_libraries' }])
  })

  it('reconnects at once on 1012', async () => {
    await start()
    latest().open()
    latest().serverClose(1012, 'reconnect')
    await flush()
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  it('reports unauthorized after three refused upgrades', async () => {
    await start()
    for (let refusal = 0; refusal < 3; refusal++) {
      latest().serverClose(1006)
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(events.unauthorized).toBe(1)
    expect(FakeWebSocket.instances).toHaveLength(3)
  })

  it('keeps reconnecting through 1006-before-open closes while the link is down (PAN-6051 D-15)', async () => {
    let live = false
    client = createBrowserStreamClient({ tabId: 'tab-1', maxWidth: 1280, maxHeight: 800 }, handlers(), {
      ensureSession: async () => {},
      isLinkLive: () => live,
    })
    await flush()
    for (let dial = 0; dial < 5; dial++) {
      latest().serverClose(1006)
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(events.unauthorized).toBe(0)
    expect(FakeWebSocket.instances).toHaveLength(6)
    // Back online, refusals count again.
    live = true
    for (let refusal = 0; refusal < 3; refusal++) {
      latest().serverClose(1006)
      await vi.advanceTimersByTimeAsync(10_000)
    }
    expect(events.unauthorized).toBe(1)
  })

  it('adds the JPEG quality to the URL only when given (PAN-6051 D-17)', () => {
    const location = { protocol: 'https:', host: 'dash.test' }
    expect(browserStreamUrl({ tabId: 't', maxWidth: 10, maxHeight: 10, quality: 50 }, location)).toContain('quality=50')
    expect(browserStreamUrl({ tabId: 't', maxWidth: 10, maxHeight: 10 }, location)).not.toContain('quality')
  })

  it('drops input while another controls the tab but always sends takeControl', async () => {
    await start()
    latest().open()
    const move = { type: 'mouse', action: 'move', x: 1, y: 2, button: 'none', buttons: 0, clickCount: 0, modifiers: 0 } as const
    expect(client.send(move)).toBe(false)
    latest().receive(JSON.stringify(control('another-viewer')))
    expect(client.send(move)).toBe(false)
    expect(client.send({ type: 'takeControl' })).toBe(true)
    latest().receive(JSON.stringify(control('you')))
    expect(client.send(move)).toBe(true)
    expect(latest().sent).toEqual([JSON.stringify({ type: 'takeControl' }), JSON.stringify(move)])
  })
})

describe('browserStreamControlLabel', () => {
  it('names who controls the tab', () => {
    expect(browserStreamControlLabel(null)).toBe('Connecting…')
    expect(browserStreamControlLabel(control('you') as BrowserStreamControl)).toBe('You have control')
    expect(browserStreamControlLabel(control('another-viewer') as BrowserStreamControl)).toBe('Another viewer has control')
    expect(browserStreamControlLabel(control('agent', { id: 'a1', label: 'ACME-42' }) as BrowserStreamControl)).toBe('ACME-42 is using this tab')
    expect(browserStreamControlLabel(control('unclaimed') as BrowserStreamControl)).toBe('Watching')
  })
})

describe('browserStreamUrl frames (PAN-6050 WI-10)', () => {
  it('asks for an outputs-only stream with frames=0 and leaves it out by default', () => {
    const location = { protocol: 'http:', host: 'dash.test' }
    expect(browserStreamUrl({ tabId: 't', maxWidth: 10, maxHeight: 10, frames: false }, location)).toContain('&frames=0')
    expect(browserStreamUrl({ tabId: 't', maxWidth: 10, maxHeight: 10 }, location)).not.toContain('frames=')
  })
})
