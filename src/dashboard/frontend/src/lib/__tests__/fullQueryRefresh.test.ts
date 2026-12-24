import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cancelFullQueryRefresh, FULL_QUERY_REFRESH_COALESCE_MS, requestFullQueryRefresh } from '../fullQueryRefresh'

function makeClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
}

describe('fullQueryRefresh (PAN-6720)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('invalidates once, 1 s after the last request in a burst', async () => {
    const queryClient = makeClient()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

    requestFullQueryRefresh(queryClient, 'reconnect')
    await vi.advanceTimersByTimeAsync(400)
    requestFullQueryRefresh(queryClient, 'reconnect')
    await vi.advanceTimersByTimeAsync(400)
    requestFullQueryRefresh(queryClient, 'reconnect')

    await vi.advanceTimersByTimeAsync(FULL_QUERY_REFRESH_COALESCE_MS - 1)
    expect(invalidate).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith({})
  })

  it('logs one line naming the coalesced reasons', async () => {
    const queryClient = makeClient()
    vi.spyOn(queryClient, 'invalidateQueries')
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    requestFullQueryRefresh(queryClient, 'outage-recovered')
    requestFullQueryRefresh(queryClient, 'socket-reconnected')
    await vi.advanceTimersByTimeAsync(FULL_QUERY_REFRESH_COALESCE_MS)

    expect(log).toHaveBeenCalledTimes(1)
    const [line] = log.mock.calls[0]!
    expect(line).toContain('outage-recovered')
    expect(line).toContain('socket-reconnected')
    log.mockRestore()
  })

  it('cancel drops a pending refresh', async () => {
    const queryClient = makeClient()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

    requestFullQueryRefresh(queryClient, 'reconnect')
    cancelFullQueryRefresh(queryClient)
    await vi.advanceTimersByTimeAsync(5_000)

    expect(invalidate).not.toHaveBeenCalled()
  })

  it('keeps separate state per QueryClient', async () => {
    const clientA = makeClient()
    const clientB = makeClient()
    const invalidateA = vi.spyOn(clientA, 'invalidateQueries')
    const invalidateB = vi.spyOn(clientB, 'invalidateQueries')

    requestFullQueryRefresh(clientA, 'reconnect')
    requestFullQueryRefresh(clientB, 'reconnect')
    await vi.advanceTimersByTimeAsync(FULL_QUERY_REFRESH_COALESCE_MS)

    expect(invalidateA).toHaveBeenCalledTimes(1)
    expect(invalidateB).toHaveBeenCalledTimes(1)
  })

  it('a request after a fired refresh starts a new window', async () => {
    const queryClient = makeClient()
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

    requestFullQueryRefresh(queryClient, 'reconnect')
    await vi.advanceTimersByTimeAsync(FULL_QUERY_REFRESH_COALESCE_MS)
    expect(invalidate).toHaveBeenCalledTimes(1)

    requestFullQueryRefresh(queryClient, 'reconnect')
    await vi.advanceTimersByTimeAsync(FULL_QUERY_REFRESH_COALESCE_MS)
    expect(invalidate).toHaveBeenCalledTimes(2)
  })
})
