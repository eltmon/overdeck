import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { usePriorityConversation } from '../usePriorityConversation'

const fetchMock = vi.fn()
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  fetchMock.mockReset().mockImplementation(async () => new Response('{}', { status: 404 }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const client = () => new QueryClient()
const wrapperOf = (queries: QueryClient) => ({ children }: { children: ReactNode }) => <QueryClientProvider client={queries}>{children}</QueryClientProvider>

it('reports an address that names no conversation, and drops the report once a pane shows it as a session without a row (PAN-2649)', async () => {
  const { result, rerender } = renderHook(({ unregistered }) => usePriorityConversation('rollout-x', undefined, unregistered), {
    wrapper: wrapperOf(client()), initialProps: { unregistered: false },
  })
  await vi.advanceTimersByTimeAsync(10_000)
  await waitFor(() => expect(result.current.error?.message).toBe('Conversation not found.'))
  rerender({ unregistered: true })
  expect(result.current.error).toBeNull()
})

it('asks nothing about a session without a row', async () => {
  const { result } = renderHook(() => usePriorityConversation('rollout-x', undefined, true), { wrapper: wrapperOf(client()) })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(fetchMock).not.toHaveBeenCalled()
  expect(result.current.error).toBeNull()
})
