import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}))

import { useNotificationPauseStore } from '../lib/notificationPause'
import { useNotificationPausePaletteActions } from './palette-notification-actions'

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

beforeEach(() => {
  useNotificationPauseStore.setState({ status: null })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useNotificationPausePaletteActions (PAN-6264)', () => {
  it('labels the row "Pause notifications" when not paused', () => {
    useNotificationPauseStore.setState({ status: { paused: false, until: null } })
    const { result } = renderHook(() => useNotificationPausePaletteActions())
    expect(result.current).toHaveLength(1)
    expect(result.current[0]!.label).toBe('Pause notifications')
  })

  it('labels the row "Resume notifications" when paused', () => {
    useNotificationPauseStore.setState({ status: { paused: true, until: null } })
    const { result } = renderHook(() => useNotificationPausePaletteActions())
    expect(result.current[0]!.label).toBe('Resume notifications')
  })

  it('selecting it while not paused posts { paused: true, until: null }', async () => {
    useNotificationPauseStore.setState({ status: { paused: false, until: null } })
    const fetchMock = vi.fn(async () => response({ paused: true, until: null }))
    vi.stubGlobal('fetch', fetchMock)
    const { result } = renderHook(() => useNotificationPausePaletteActions())

    result.current[0]!.onSelect()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    const [, init] = fetchMock.mock.calls[0]!
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ paused: true, until: null })
  })

  it('selecting it while paused posts { paused: false }', async () => {
    useNotificationPauseStore.setState({ status: { paused: true, until: null } })
    const fetchMock = vi.fn(async () => response({ paused: false, until: null }))
    vi.stubGlobal('fetch', fetchMock)
    const { result } = renderHook(() => useNotificationPausePaletteActions())

    result.current[0]!.onSelect()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    const [, init] = fetchMock.mock.calls[0]!
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ paused: false })
  })
})
