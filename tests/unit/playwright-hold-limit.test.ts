import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProcessTreeSnapshot } from '../../src/lib/agents/runtime-pid-probe.js'
import {
  FORCED_STOP_MESSAGE,
  HOLD_LIMIT_MESSAGE,
  leftoverPids,
  PLAYWRIGHT_MAX_HOLD_MS,
  startHoldLimit,
  STOP_GRACE_MS,
} from '../playwright-hold-limit.js'

function snapshotOf(childrenByPpid: Record<number, number[]>, argsByPid: Record<number, string> = {}): ProcessTreeSnapshot {
  return {
    commByPid: new Map(),
    argsByPid: new Map(Object.entries(argsByPid).map(([pid, args]) => [Number(pid), args])),
    childrenByPpid: new Map(Object.entries(childrenByPpid).map(([ppid, children]) => [Number(ppid), children])),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('startHoldLimit', () => {
  it('interrupts once at 10 minutes, not one millisecond earlier', async () => {
    const warn = vi.fn()
    const interrupt = vi.fn()
    const kill = vi.fn()
    const exit = vi.fn()
    const snapshot = vi.fn(async () => snapshotOf({}))
    const release = vi.fn(async () => undefined)
    startHoldLimit(release, { warn, interrupt, kill, exit, snapshot })

    await vi.advanceTimersByTimeAsync(PLAYWRIGHT_MAX_HOLD_MS - 1)
    expect(interrupt).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(interrupt).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(HOLD_LIMIT_MESSAGE)
  })

  it('forces the stop when Playwright does not finish: kills, then releases, then exits', async () => {
    const order: string[] = []
    const warn = vi.fn()
    const interrupt = vi.fn()
    const kill = vi.fn((pid: number) => { order.push(`kill:${pid}`) })
    const exit = vi.fn((code: number) => { order.push(`exit:${code}`) })
    const snapshot = vi.fn(async () => snapshotOf({ [process.pid]: [4242] }))
    const release = vi.fn(async () => { order.push('release') })
    startHoldLimit(release, { warn, interrupt, kill, exit, snapshot })

    await vi.advanceTimersByTimeAsync(PLAYWRIGHT_MAX_HOLD_MS)
    // finish() is never called: the run is treated as stuck.
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS)

    expect(warn).toHaveBeenCalledWith(FORCED_STOP_MESSAGE)
    expect(order).toEqual(['kill:4242', 'release', 'exit:130'])
  })

  it('still releases and exits when the process list cannot be read', async () => {
    const order: string[] = []
    const kill = vi.fn()
    const exit = vi.fn((code: number) => { order.push(`exit:${code}`) })
    const snapshot = vi.fn(async () => { throw new Error('ps failed') })
    const release = vi.fn(async () => { order.push('release') })
    startHoldLimit(release, { interrupt: vi.fn(), kill, exit, snapshot, warn: vi.fn() })

    await vi.advanceTimersByTimeAsync(PLAYWRIGHT_MAX_HOLD_MS + STOP_GRACE_MS)

    expect(kill).not.toHaveBeenCalled()
    expect(order).toEqual(['release', 'exit:130'])
  })

  it('does not force a run that stops in the grace period: kills leftovers, no exit', async () => {
    const kill = vi.fn()
    const exit = vi.fn()
    const snapshot = vi.fn(async () => snapshotOf({ [process.pid]: [4242] }))
    const release = vi.fn(async () => undefined)
    const handle = startHoldLimit(release, { interrupt: vi.fn(), kill, exit, snapshot, warn: vi.fn() })

    await vi.advanceTimersByTimeAsync(PLAYWRIGHT_MAX_HOLD_MS)
    await vi.advanceTimersByTimeAsync(30_000)
    const limitReached = await handle.finish()

    expect(limitReached).toBe(true)
    expect(exit).not.toHaveBeenCalled()
    expect(kill).toHaveBeenCalledWith(4242)

    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS)
    expect(exit).not.toHaveBeenCalled()
  })

  it('never interrupts a run that ends in time', async () => {
    const interrupt = vi.fn()
    const kill = vi.fn()
    const exit = vi.fn()
    const release = vi.fn(async () => undefined)
    const handle = startHoldLimit(release, { interrupt, kill, exit, warn: vi.fn(), snapshot: vi.fn(async () => snapshotOf({})) })

    const limitReached = await handle.finish()
    await vi.advanceTimersByTimeAsync(PLAYWRIGHT_MAX_HOLD_MS + STOP_GRACE_MS)

    expect(limitReached).toBe(false)
    expect(interrupt).not.toHaveBeenCalled()
    expect(kill).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
  })
})

describe('leftoverPids', () => {
  it('includes a process whose parent has exited', () => {
    const before = snapshotOf({ 1: [2] }, { 2: 'worker --x' })
    const now = snapshotOf({}, { 2: 'worker --x' })
    expect(leftoverPids(before, now, 1)).toEqual(new Set([2]))
  })

  it('excludes the runner itself', () => {
    const now = snapshotOf({ 1: [2] })
    expect(leftoverPids(null, now, 1)).not.toContain(1)
  })

  it('excludes an unrelated process outside the root pid\'s tree', () => {
    const now = snapshotOf({ 999: [555] }, { 555: 'unrelated --y' })
    expect(leftoverPids(null, now, 1)).toEqual(new Set())
  })

  it('excludes a reused pid whose command line changed', () => {
    const before = snapshotOf({ 1: [2] }, { 2: 'worker --x' })
    const now = snapshotOf({}, { 2: 'some-other-process' })
    expect(leftoverPids(before, now, 1)).toEqual(new Set())
  })
})
