// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/guest-lifecycle/browser-page-idle-discard.test.ts @ fff4828f226
// Adapted (PAN-6037): no module mocks; the scheduler takes every source by injection.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserGuestIdleDiscardRequest } from '../browser-guest-discard-protection.js'
import type { SystemMemoryLevel } from '../browser-page-urgent-discard.js'
import { createBrowserPageIdleDiscard } from '../browser-page-idle-discard.js'

const MIN = 60_000
const HOUR = 60 * MIN

describe('urgent discard under memory pressure', () => {
  let level: SystemMemoryLevel = 'none'
  let reads = 0
  let scheduler: ReturnType<typeof createBrowserPageIdleDiscard>
  const sent: BrowserGuestIdleDiscardRequest[] = []
  const report = (pageId: string, guestId: number, visible: boolean, generation = 1) =>
    scheduler.report(
      { browserPageId: pageId, webContentsId: guestId, generation, visible },
      7,
      (request) => sent.push(request)
    )
  const sentIds = () => sent.map((request) => request.browserPageId)
  // The app's periodic memory sample, which urgent freeing shares instead of owning a timer.
  let sample = () => {}
  const tick = () => sample()

  beforeEach(() => {
    vi.useFakeTimers()
    level = 'none'
    reads = 0
    sent.length = 0
    scheduler = createBrowserPageIdleDiscard({
      now: () => Date.now(),
      awake: () => true,
      subscribe: () => () => {},
      memoryLevel: () => {
        reads += 1
        return level
      },
      subscribeMemorySamples: (listener) => {
        sample = listener
        return () => {}
      }
    })
  })
  afterEach(() => {
    scheduler.dispose()
    vi.useRealTimers()
  })

  it('frees only the oldest page hidden 10 minutes, and only while memory is critical', () => {
    report('old', 1, false)
    vi.advanceTimersByTime(5 * MIN)
    report('newer', 2, false)
    vi.advanceTimersByTime(6 * MIN)
    expect(sent).toHaveLength(0)

    level = 'critical'
    tick()
    expect(sentIds()).toEqual(['old'])
    expect(scheduler.admit('old', 1, sent[0]!.policyToken)).toBe(true)

    // 'newer' has been hidden under 10 minutes; pressure alone never frees a page seen that recently.
    scheduler.retired('old', 1)
    scheduler.destroyed('old', 1)
    vi.advanceTimersByTime(2 * MIN)
    tick()
    expect(sentIds()).toEqual(['old'])
    level = 'none'
    vi.advanceTimersByTime(5 * MIN)
    tick()
    expect(sentIds()).toEqual(['old'])
  })

  it('keeps the normal Memory Saver free for a page that refused an urgent one', () => {
    report('page', 1, false)
    level = 'critical'
    vi.advanceTimersByTime(11 * MIN)
    tick()
    expect(sentIds()).toEqual(['page'])
    scheduler.refuse('page', 1, sent[0]!.policyToken)

    // Refused pages aren't asked again under pressure, but still get their 4-hour attempt.
    vi.advanceTimersByTime(HOUR)
    tick()
    expect(sentIds()).toEqual(['page'])
    level = 'none'
    vi.advanceTimersByTime(3 * HOUR)
    expect(sentIds()).toEqual(['page', 'page'])
    expect(scheduler.admit('page', 1, sent[1]!.policyToken)).toBe(true)
  })

  it('refuses an urgent free whose pressure cleared before admission', () => {
    report('page', 1, false)
    level = 'critical'
    vi.advanceTimersByTime(11 * MIN)
    tick()
    expect(sentIds()).toEqual(['page'])
    level = 'none'
    expect(scheduler.admit('page', 1, sent[0]!.policyToken)).toBe(false)
  })

  it('owns no timer and reads memory only on the shared sample while a page could be freed', () => {
    tick()
    expect(reads).toBe(0)
    for (let page = 0; page < 300; page++) {
      report(`page-${page}`, page + 1, false)
    }
    const timers = vi.getTimerCount()
    level = 'moderate'
    for (let step = 0; step < 6; step++) {
      tick()
      vi.advanceTimersByTime(10_000)
    }
    expect(reads).toBe(6)
    expect(sent).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(timers)
  })

  it('never lets a late duplicate refusal of an urgent free settle the normal attempt after it', () => {
    report('page', 1, false)
    vi.advanceTimersByTime(4 * HOUR - 30_000)
    level = 'critical'
    tick()
    expect(sentIds()).toEqual(['page'])
    const urgentToken = sent[0]!.policyToken
    scheduler.refuse('page', 1, urgentToken)
    vi.advanceTimersByTime(MIN)
    expect(sentIds()).toEqual(['page', 'page'])
    // Main and the renderer each refuse; the renderer's copy arrives after the normal request went out.
    scheduler.refuse('page', 1, urgentToken)
    expect(scheduler.admit('page', 1, sent[1]!.policyToken)).toBe(true)
  })
})

// Overdeck (PAN-6037): the idle deadline itself.
describe('idle discard deadline', () => {
  const sent: BrowserGuestIdleDiscardRequest[] = []
  let scheduler: ReturnType<typeof createBrowserPageIdleDiscard>

  beforeEach(() => {
    vi.useFakeTimers()
    sent.length = 0
    scheduler = createBrowserPageIdleDiscard({
      now: () => Date.now(),
      awake: () => true,
      subscribe: () => () => {},
      memoryLevel: () => 'none',
      subscribeMemorySamples: () => () => {}
    })
    scheduler.configure({ enabled: true, idleMs: 4 * HOUR })
  })
  afterEach(() => {
    scheduler.dispose()
    vi.useRealTimers()
  })

  it('sends a free request exactly when a hidden page reaches its idle hours', () => {
    scheduler.report(
      { browserPageId: 'tab-1', webContentsId: 1, generation: 1, visible: false },
      0,
      (request) => sent.push(request)
    )
    vi.advanceTimersByTime(4 * HOUR - 1)
    expect(sent).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(sent.map((request) => request.browserPageId)).toEqual(['tab-1'])
    expect(scheduler.admit('tab-1', 1, sent[0]!.policyToken)).toBe(true)
  })

  it('never frees a page while Memory Saver is off or the page is visible', () => {
    scheduler.configure({ enabled: false, idleMs: 4 * HOUR })
    scheduler.report({ browserPageId: 'off', webContentsId: 1, generation: 1, visible: false }, 0, (r) => sent.push(r))
    scheduler.configure({ enabled: true, idleMs: 4 * HOUR })
    scheduler.report({ browserPageId: 'seen', webContentsId: 2, generation: 1, visible: true }, 0, (r) => sent.push(r))
    scheduler.configure({ enabled: false, idleMs: 4 * HOUR })
    vi.advanceTimersByTime(5 * HOUR)
    expect(sent).toHaveLength(0)
  })
})

