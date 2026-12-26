/** PAN-7164: one request on the socket that is open now, and never on a later one. */
import { Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { SocketGenerationTracker } from '../socketGenerations'
import { WsTransport, type PanRpcProtocolClient } from '../wsTransport'

function transport() {
  const socketGenerations = new SocketGenerationTracker()
  const self = {
    disposed: false, socketGenerations, clientPromise: Promise.resolve({} as PanRpcProtocolClient), runtime: { runPromise: Effect.runPromise },
  }
  const request = (effect: Effect.Effect<string, Error>, signal = new AbortController().signal) =>
    WsTransport.prototype.requestOnOpenSocket.call(self as unknown as WsTransport, () => effect, signal) as Promise<string> | null
  return { socketGenerations, request }
}

describe('requestOnOpenSocket', () => {
  it('sends nothing while no socket is open', () => {
    const { socketGenerations, request } = transport()
    expect(request(Effect.succeed('answer'))).toBeNull()
    socketGenerations.onConnect()
    socketGenerations.onDisconnect()
    expect(request(Effect.succeed('answer'))).toBeNull()
  })

  it('gives the answer, or the error, of the request', async () => {
    const { socketGenerations, request } = transport()
    socketGenerations.onConnect()
    await expect(request(Effect.succeed('answer'))).resolves.toBe('answer')
    await expect(request(Effect.fail(new Error('refused')))).rejects.toThrow('refused')
  })

  it.each(['the socket closes', 'the caller stops'])('rejects and stops the request when %s', async (when) => {
    const { socketGenerations, request } = transport()
    socketGenerations.onConnect()
    const stopped = vi.fn()
    const started = vi.fn()
    const caller = new AbortController()
    const pending = request(Effect.sync(started).pipe(Effect.andThen(Effect.never), Effect.onInterrupt(() => Effect.sync(stopped))), caller.signal)!
    const outcome = expect(pending).rejects.toThrow('closed before the answer')
    await vi.waitFor(() => expect(started).toHaveBeenCalled())
    if (when === 'the socket closes') socketGenerations.onDisconnect()
    else caller.abort()
    await outcome
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled())
  })

  it('never goes out on the next socket when its own closed before it was sent', async () => {
    const { socketGenerations, request } = transport()
    socketGenerations.onConnect()
    const sent = vi.fn()
    const pending = request(Effect.sync(sent).pipe(Effect.as('answer')))!
    const outcome = expect(pending).rejects.toThrow('closed before the answer')
    socketGenerations.onDisconnect()
    socketGenerations.onConnect()
    await outcome
    await new Promise((resolve) => setImmediate(resolve))
    expect(sent).not.toHaveBeenCalled()
  })
})
