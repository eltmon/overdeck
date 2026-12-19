import { QueryClient } from '@tanstack/react-query'
import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dispatchBackendReconnected } from '../../../lib/backendConnectionEvents'
import { FULL_QUERY_REFRESH_COALESCE_MS } from '../../../lib/fullQueryRefresh'
import { useReconnectQueryRefresh } from '../useReconnectQueryRefresh'

describe('useReconnectQueryRefresh (PAN-6720)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('two reconnects 200 ms apart lead to exactly one invalidateQueries call', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    renderHook(() => useReconnectQueryRefresh(queryClient))

    dispatchBackendReconnected()
    await vi.advanceTimersByTimeAsync(200)
    dispatchBackendReconnected()

    await vi.advanceTimersByTimeAsync(FULL_QUERY_REFRESH_COALESCE_MS - 1)
    expect(invalidate).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  it('after unmount, a dispatch followed by a 5 s advance causes no call', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    const { unmount } = renderHook(() => useReconnectQueryRefresh(queryClient))

    unmount()
    dispatchBackendReconnected()
    await vi.advanceTimersByTimeAsync(5_000)

    expect(invalidate).not.toHaveBeenCalled()
  })
})
