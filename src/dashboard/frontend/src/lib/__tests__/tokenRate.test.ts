import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TokenRateSnapshot } from '@overdeck/contracts'

const transport = vi.hoisted(() => ({ subscribe: vi.fn(), open: 0, send: (_snapshot: unknown): void => undefined }))
vi.mock('../wsTransport', () => ({ getTransport: () => transport }))

import {
  formatTokenRate,
  retainTokenRate,
  rowRate,
  rowReporting,
  TOKEN_RATE_STALE_MS,
  tokenRateView,
  useTokenRate,
  useTokenRateStore,
} from '../tokenRate'

function snapshot(output: number, extra: Partial<TokenRateSnapshot> = {}): TokenRateSnapshot {
  return {
    lastMinute: '2026-12-24T11:59:00.000Z',
    outputByMinute: Array.from({ length: 30 }, () => output),
    average: { output, input: 0, cacheWrite: 0, cacheRead: 0, requests: 1 },
    sessions: [],
    providers: [],
    costUsdLastHour: 0,
    ...extra,
  }
}

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('the token rate subscription (PAN-7208)', () => {
  let releases: Array<() => void>
  const retain = () => {
    const release = retainTokenRate()
    releases.push(release)
    return release
  }
  const state = () => useTokenRateStore.getState()

  beforeEach(() => {
    vi.useFakeTimers()
    releases = []
    transport.open = 0
    transport.subscribe.mockReset().mockImplementation((_connect: unknown, listener: (value: unknown) => void) => {
      transport.open += 1
      transport.send = listener
      return () => { transport.open -= 1 }
    })
    useTokenRateStore.setState({ snapshot: null, stale: false })
  })

  afterEach(() => {
    for (const release of releases) release()
    Reflect.deleteProperty(document, 'visibilityState')
    vi.useRealTimers()
  })

  it('shares one stream between two holders and closes it with the last', () => {
    const first = retain()
    const second = retain()
    expect(transport.subscribe).toHaveBeenCalledTimes(1)

    first()
    first()
    expect(transport.open).toBe(1)
    second()
    expect(transport.open).toBe(0)
  })

  it('closes while the tab is hidden and opens one stream when it shows again', () => {
    retain()
    setVisibility('hidden')
    expect(transport.open).toBe(0)

    setVisibility('visible')
    expect(transport.open).toBe(1)
    expect(transport.subscribe).toHaveBeenCalledTimes(2)
  })

  it('opens nothing for a holder in a hidden tab, or after the last release', () => {
    setVisibility('hidden')
    const release = retain()
    expect(transport.subscribe).not.toHaveBeenCalled()
    release()
    setVisibility('visible')
    expect(transport.subscribe).not.toHaveBeenCalled()
  })

  it('goes stale 150 s after the last snapshot and recovers with the next', () => {
    retain()
    transport.send(snapshot(100))
    vi.advanceTimersByTime(TOKEN_RATE_STALE_MS - 1)
    expect(state().stale).toBe(false)

    vi.advanceTimersByTime(1)
    expect(state().stale).toBe(true)
    expect(tokenRateView(state(), [])).toEqual({ kind: 'missing' })

    transport.send(snapshot(100))
    expect(state().stale).toBe(false)
  })

  it('counts the time the tab was hidden towards the age of the snapshot', () => {
    retain()
    transport.send(snapshot(100))
    setVisibility('hidden')
    vi.advanceTimersByTime(TOKEN_RATE_STALE_MS - 10_000)
    setVisibility('visible')
    expect(state().stale).toBe(false)
    vi.advanceTimersByTime(10_000)
    expect(state().stale).toBe(true)

    transport.send(snapshot(100))
    setVisibility('hidden')
    vi.advanceTimersByTime(TOKEN_RATE_STALE_MS)
    expect(state().stale).toBe(false)
    setVisibility('visible')
    expect(state().stale).toBe(true)
  })

  it('useTokenRate holds the stream only while enabled', () => {
    const { result, rerender, unmount } = renderHook(({ enabled }) => useTokenRate(enabled), { initialProps: { enabled: false } })
    expect(transport.subscribe).not.toHaveBeenCalled()

    rerender({ enabled: true })
    act(() => transport.send(snapshot(100)))
    expect(result.current.snapshot?.average.output).toBe(100)

    unmount()
    expect(transport.open).toBe(0)
  })
})

describe('formatTokenRate (PAN-7208)', () => {
  it.each([
    [0, '0'], [999, '999'], [1_000, '1k'], [4_720, '4.7k'], [9_960, '10k'], [47_000, '47k'], [999_600, '1M'], [5_627_000, '5.6M'],
  ])('writes %d as %s', (n, text) => {
    expect(formatTokenRate(n)).toBe(text)
  })
})

describe('tokenRateView (PAN-7208)', () => {
  const zeros = Array.from({ length: 30 }, () => 0)

  it('is missing without a snapshot or with a stale one', () => {
    expect(tokenRateView({ snapshot: null, stale: false }, ['per-request'])).toEqual({ kind: 'missing' })
    expect(tokenRateView({ snapshot: snapshot(100), stale: true }, ['per-request'])).toEqual({ kind: 'missing' })
  })

  it('is idle on zero output only when every working harness reports each request', () => {
    const state = { snapshot: snapshot(0), stale: false }
    expect(tokenRateView(state, [])).toEqual({ kind: 'idle' })
    expect(tokenRateView(state, ['per-request', 'per-request'])).toEqual({ kind: 'idle' })
    expect(tokenRateView(state, ['per-request', 'swept'])).toEqual({ kind: 'missing' })
    expect(tokenRateView(state, ['not-live'])).toEqual({ kind: 'missing' })
  })

  it('is active with output, and leaves a gap for a recent zero only when a harness reports late', () => {
    const outputByMinute = [...zeros.slice(0, 26), 50, 0, 0, 0]
    const state = { snapshot: snapshot(10, { outputByMinute }), stale: false }

    expect(tokenRateView(state, ['per-request'])).toEqual({ kind: 'active', perMinute: 10, points: outputByMinute })
    expect(tokenRateView(state, ['swept'])).toEqual({
      kind: 'active', perMinute: 10, points: [...zeros.slice(0, 25), null, 50, null, null, null],
    })
  })
})

describe('rowRate (PAN-7208)', () => {
  const state = { snapshot: snapshot(100, { sessions: [{ sessionId: 'conv-a', output: 4_720 }] }), stale: false }

  it('shows the output of the session, whatever its harness', () => {
    expect(rowRate(state, { sessionId: 'conv-a', harness: 'claude-code' })).toEqual({ text: '4.7k/min' })
    expect(rowRate(state, { sessionId: 'conv-a', harness: 'codex' })).toEqual({ text: '4.7k/min' })
  })

  it('shows 0/min only for a harness that reports each request', () => {
    expect(rowRate(state, { sessionId: 'conv-b', harness: 'claude-code' })).toEqual({ text: '0/min' })
    expect(rowRate(state, { sessionId: 'conv-b', harness: 'codex' })).toEqual({
      text: '—', title: 'Codex reports its tokens up to 5 minutes late.',
    })
    expect(rowRate(state, { sessionId: 'conv-b', harness: 'kimi-code' })).toEqual({
      text: '—', title: 'Kimi Code does not report its tokens while it runs.',
    })
    expect(rowRate(state, { sessionId: 'conv-b', harness: 'claude-code', linked: true })).toEqual({
      text: '—', title: 'Runs on another machine. Its tokens are counted there.',
    })
  })

  it('shows a dash without a current snapshot', () => {
    expect(rowRate({ snapshot: null, stale: false }, { sessionId: 'conv-a' })).toEqual({ text: '—' })
    expect(rowRate({ ...state, stale: true }, { sessionId: 'conv-a' })).toEqual({ text: '—' })
  })

  it('classes a linked session as not live', () => {
    expect(rowReporting({ harness: 'claude-code', linked: true })).toBe('not-live')
    expect(rowReporting({ harness: 'claude-code' })).toBe('per-request')
  })
})
