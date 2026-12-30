/**
 * PAN-4551: this page also opens servers that run Effect 4.0.0-beta.73, for example a linked machine that
 * was not updated yet. Such a server answers a request whose id is not a string with a `Defect`, which ends
 * every call and stream of the socket. Real RPC client over a fake WebSocket that behaves like that server.
 */
import { WS_METHODS } from '@overdeck/contracts'
import type { Effect, Stream } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PanRpcProtocolClient, WsTransport } from '../wsTransport'

interface ClientFrame {
  readonly _tag: string
  readonly id?: unknown
  readonly requestId?: unknown
  readonly tag?: string
}

const plan = (n: number) => ({ id: `command-${n}`, type: 'open-xbrief', path: `/plan-${n}.json` })

/** A server on beta.73: ids are strings or the request is refused, and a stream sends its next value after an ack. */
class OldServerSocket extends EventTarget {
  static latest: OldServerSocket
  /** The stream sends one value and stays open, as a real subscription does. */
  static staysOpen = false
  readyState = 0
  binaryType = 'blob'
  readonly frames: ClientFrame[] = []
  private readonly sent = new Map<string, number>()

  constructor(readonly url: string) {
    super()
    OldServerSocket.latest = this
    setTimeout(() => {
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
    }, 0)
  }

  send(data: string): void {
    const parsed = JSON.parse(data) as ClientFrame | ClientFrame[]
    for (const frame of Array.isArray(parsed) ? parsed : [parsed]) this.receive(frame)
  }

  close(): void { this.readyState = 3 }

  of(tag: string): ClientFrame[] { return this.frames.filter((frame) => frame._tag === tag) }

  private receive(frame: ClientFrame): void {
    if (frame._tag === 'Ping') return this.answer({ _tag: 'Pong' })
    this.frames.push(frame)
    if (frame._tag === 'Request') {
      if (typeof frame.id !== 'string') return this.answer({ _tag: 'Defect', defect: `Invalid request id: ${String(frame.id)}` })
      if (frame.tag === WS_METHODS.sendConversationMessage) {
        return this.answer({ _tag: 'Exit', requestId: frame.id, exit: { _tag: 'Success', value: { answered: true, status: 200, body: 'ok', boot: 'b' } } })
      }
      this.sent.set(frame.id, 0)
      return this.nextValue(frame.id)
    }
    // As beta.73 does, look the stream up by its string id.
    if (typeof frame.requestId !== 'string') return this.answer({ _tag: 'Defect', defect: 'Invalid request id' })
    if (frame._tag === 'Ack') this.nextValue(frame.requestId)
    if (frame._tag === 'Interrupt') this.sent.delete(frame.requestId)
  }

  private nextValue(id: string): void {
    const n = this.sent.get(id)
    if (n === undefined || (OldServerSocket.staysOpen && n > 0)) return
    this.sent.set(id, n + 1)
    this.answer(n < 3
      ? { _tag: 'Chunk', requestId: id, values: [plan(n)] }
      : { _tag: 'Exit', requestId: id, exit: { _tag: 'Success', value: null } })
  }

  private answer(frame: unknown): void {
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })))
  }
}

const commands = (client: PanRpcProtocolClient) =>
  client[WS_METHODS.subscribeUiCommands]({}) as unknown as Stream.Stream<{ path: string }, Error>

describe('a page on a server with Effect 4.0.0-beta.73', () => {
  let transport: WsTransport

  beforeEach(async () => {
    vi.resetModules()
    OldServerSocket.staysOpen = false
    window.history.replaceState(null, '', 'http://localhost:3000/')
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ csrfToken: 'csrf' })))
    vi.stubGlobal('WebSocket', OldServerSocket)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const { getTransport } = await import('../wsTransport')
    transport = getTransport()
  })

  afterEach(() => {
    transport.dispose()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('gets the answer to a call', async () => {
    const answer = await transport.request((client) =>
      client[WS_METHODS.sendConversationMessage]({ name: 'c', body: {} }) as unknown as Effect.Effect<{ body: string }, Error>)
    expect(answer.body).toBe('ok')
    expect(OldServerSocket.latest.of('Request').map((frame) => typeof frame.id)).toEqual(['string'])
  })

  it('gets every value of a stream and its end', async () => {
    const paths: string[] = []
    await transport.requestStream(commands, (command) => { paths.push(command.path) })
    expect(paths).toEqual(['/plan-0.json', '/plan-1.json', '/plan-2.json'])
    const [request] = OldServerSocket.latest.of('Request')
    expect(typeof request!.id).toBe('string')
    expect(OldServerSocket.latest.of('Ack').map((frame) => frame.requestId)).toEqual([request!.id, request!.id, request!.id])
  })

  it('cancels a stream by its string id, and a later call still works', async () => {
    OldServerSocket.staysOpen = true
    const paths: string[] = []
    const cancel = transport.subscribe(commands, (command) => {
      paths.push(command.path)
      cancel()
    })
    await vi.waitFor(() => expect(OldServerSocket.latest.of('Interrupt')).toHaveLength(1))
    const [request] = OldServerSocket.latest.of('Request')
    expect(typeof request!.id).toBe('string')
    expect(OldServerSocket.latest.of('Interrupt')[0]!.requestId).toBe(request!.id)
    expect(paths).toEqual(['/plan-0.json'])

    const answer = await transport.request((client) =>
      client[WS_METHODS.sendConversationMessage]({ name: 'c', body: {} }) as unknown as Effect.Effect<{ body: string }, Error>)
    expect(answer.body).toBe('ok')
  })
})
