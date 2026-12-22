import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  FORCED_STOP_MESSAGE,
  HOLD_LIMIT_MESSAGE,
  leftoverPids,
  PLAYWRIGHT_MAX_HOLD_MS,
  readProcTreeSnapshot,
  startHoldLimit,
  STOP_GRACE_MS,
  type ProcTreeReader,
  type TreeSnapshot,
} from '../playwright-hold-limit.js'

function snapshotOf(
  childrenByPpid: Record<number, number[]>,
  argsByPid: Record<number, string> = {},
  startTimeByPid?: Record<number, string>,
): TreeSnapshot {
  return {
    commByPid: new Map(),
    argsByPid: new Map(Object.entries(argsByPid).map(([pid, args]) => [Number(pid), args])),
    childrenByPpid: new Map(Object.entries(childrenByPpid).map(([ppid, children]) => [Number(ppid), children])),
    ...(startTimeByPid ? { startTimeByPid: new Map(Object.entries(startTimeByPid).map(([pid, t]) => [Number(pid), t])) } : {}),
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

  it('still releases and exits when the process list cannot be read (snapshot rejects)', async () => {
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

  it('still releases and exits when the process list cannot be read (snapshot resolves null)', async () => {
    // readProcTreeSnapshot/readProcessTreeSnapshot report a failed lookup by resolving null, not
    // by rejecting (PAN-6476); this is the realistic shape the production default returns.
    const order: string[] = []
    const kill = vi.fn()
    const exit = vi.fn((code: number) => { order.push(`exit:${code}`) })
    const snapshot = vi.fn(async (): Promise<TreeSnapshot | null> => null)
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

  it('finish() waits for a before-capture still in flight, so a limit-end race does not undercount leftovers', async () => {
    const beforeSnapshot = snapshotOf({ [process.pid]: [4242] }, { 4242: 'worker --x' })
    // Reparented in the "now" snapshot: pid 4242's parent has already exited, so it is missing
    // from childrenByPpid[process.pid] here and only leftoverPids's `before` fallback finds it.
    const afterSnapshot = snapshotOf({}, { 4242: 'worker --x' })
    let resolveBeforeCapture!: (snap: TreeSnapshot | null) => void
    let calls = 0
    const snapshot = vi.fn(() => {
      calls += 1
      if (calls === 1) return new Promise<TreeSnapshot | null>((resolve) => { resolveBeforeCapture = resolve })
      return Promise.resolve(afterSnapshot)
    })
    const kill = vi.fn()
    const release = vi.fn(async () => undefined)
    const handle = startHoldLimit(release, { warn: vi.fn(), interrupt: vi.fn(), kill, exit: vi.fn(), snapshot })

    await vi.advanceTimersByTimeAsync(PLAYWRIGHT_MAX_HOLD_MS)
    // The hold timer fired; stopAtLimit is awaiting its "before" capture, still unresolved.
    const finishPromise = handle.finish()
    await Promise.resolve()
    expect(kill).not.toHaveBeenCalled()

    resolveBeforeCapture(beforeSnapshot)
    const limitReached = await finishPromise

    expect(limitReached).toBe(true)
    expect(kill).toHaveBeenCalledWith(4242)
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

  it('excludes a reused pid with an identical command line but a different /proc start time', () => {
    // The dashboard test fixture starts every isolated server with the same command line
    // (isolated-dashboard.ts:166-182), so args alone cannot tell the original from a replacement.
    const before = snapshotOf({ 1: [2] }, { 2: 'node dist/dashboard/server.js' }, { 2: '111111' })
    const now = snapshotOf({}, { 2: 'node dist/dashboard/server.js' }, { 2: '222222' })
    expect(leftoverPids(before, now, 1)).toEqual(new Set())
  })

  it('includes a reparented process when both snapshots agree on its /proc start time', () => {
    const before = snapshotOf({ 1: [2] }, { 2: 'node dist/dashboard/server.js' }, { 2: '111111' })
    const now = snapshotOf({}, { 2: 'node dist/dashboard/server.js' }, { 2: '111111' })
    expect(leftoverPids(before, now, 1)).toEqual(new Set([2]))
  })
})

describe('readProcTreeSnapshot', () => {
  function readerOf(stats: Record<number, string>, cmdlines: Record<number, string> = {}): ProcTreeReader {
    return {
      listPids: async () => Object.keys(stats).map(Number),
      readStat: async (pid) => stats[pid] ?? null,
      readCmdline: async (pid) => cmdlines[pid] ?? null,
    }
  }

  it('returns null off Linux without reading /proc', async () => {
    const reader = readerOf({})
    const listPids = vi.spyOn(reader, 'listPids')
    await expect(readProcTreeSnapshot(reader, 'darwin', 1)).resolves.toBeNull()
    expect(listPids).not.toHaveBeenCalled()
  })

  it('returns null when the pid list itself cannot be read', async () => {
    const reader: ProcTreeReader = { listPids: async () => { throw new Error('EPERM') }, readStat: async () => null, readCmdline: async () => null }
    await expect(readProcTreeSnapshot(reader, 'linux', 1)).resolves.toBeNull()
  })

  it('returns null when selfPid is missing from the result (a torn read)', async () => {
    const reader = readerOf({ 2: '2 (node) S 1 2 2 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 999999' })
    await expect(readProcTreeSnapshot(reader, 'linux', 1)).resolves.toBeNull()
  })

  it('parses ppid, start time and cmdline, and builds the children map', async () => {
    // stat fields after the last ")": state ppid pgrp session tty tpgid flags minflt cminflt
    // majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
    const reader = readerOf(
      {
        1: '1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 100',
        2: '2 (node) S 1 2 2 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 555',
      },
      { 1: 'node\u0000server.js\u0000', 2: 'node\u0000worker.js\u0000' },
    )
    const snapshot = await readProcTreeSnapshot(reader, 'linux', 1)
    expect(snapshot).not.toBeNull()
    expect(snapshot!.childrenByPpid.get(1)).toEqual([2])
    expect(snapshot!.argsByPid.get(1)).toBe('node server.js')
    expect(snapshot!.argsByPid.get(2)).toBe('node worker.js')
    expect(snapshot!.startTimeByPid!.get(2)).toBe('555')
  })

  it('skips a pid whose stat vanished mid-walk, without failing the rest', async () => {
    const reader: ProcTreeReader = {
      listPids: async () => [1, 2],
      readStat: async (pid) => (pid === 1 ? '1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 100' : null),
      readCmdline: async () => null,
    }
    const snapshot = await readProcTreeSnapshot(reader, 'linux', 1)
    expect(snapshot).not.toBeNull()
    expect(snapshot!.argsByPid.has(2)).toBe(false)
  })
})
