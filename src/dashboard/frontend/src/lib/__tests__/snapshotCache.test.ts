/**
 * Unit tests for the localStorage snapshot cache (PAN-437)
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  saveSnapshotToCache,
  loadSnapshotFromCache,
  loadSnapshotCacheEntry,
  clearSnapshotCache,
  scheduleSnapshotCacheSave,
  cancelScheduledSnapshotCacheSave,
  stripSnapshotForCache,
} from '../snapshotCache'
import type { DashboardSnapshot } from '@overdeck/contracts'

function makeSnapshot(sequence = 1, issueCount = 0): DashboardSnapshot {
  return {
    sequence,
    agents: [],
    specialists: [],
    reviewStatuses: [],
    issues: Array.from({ length: issueCount }, (_, i) => ({ id: `issue-${i}` })),
    timestamp: new Date().toISOString(),
  }
}

beforeEach(() => {
  clearSnapshotCache()
})

// ─── load ─────────────────────────────────────────────────────────────────────

describe('loadSnapshotFromCache', () => {
  it('returns null when nothing is cached', () => {
    expect(loadSnapshotFromCache()).toBeNull()
  })

  it('returns the saved snapshot', () => {
    const snapshot = makeSnapshot(7)
    saveSnapshotToCache(snapshot)
    const loaded = loadSnapshotFromCache()
    expect(loaded).not.toBeNull()
    expect(loaded!.sequence).toBe(7)
  })

  it('returns null for corrupt JSON', () => {
    localStorage.setItem('pan-snapshot-cache-v1', 'INVALID JSON {{{')
    expect(loadSnapshotFromCache()).toBeNull()
  })

  it('returns null when cached entry has no sequence field', () => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data: { foo: 'bar' }, timestamp: new Date().toISOString() }))
    expect(loadSnapshotFromCache()).toBeNull()
  })

  it('ignores entries stored under a different (old) version key', () => {
    localStorage.setItem('pan-snapshot-cache-v0', JSON.stringify({ data: makeSnapshot(99), timestamp: new Date().toISOString() }))
    expect(loadSnapshotFromCache()).toBeNull()
  })
})

describe('loadSnapshotCacheEntry issuesStripped (PAN-6156 D-4, D-6)', () => {
  it('a quota-stripped save loads with issuesStripped true', () => {
    const originalSetItem = Storage.prototype.setItem
    let calls = 0
    Storage.prototype.setItem = function (key: string, value: string) {
      calls++
      if (calls === 1) throw new DOMException('Quota exceeded', 'QuotaExceededError')
      return originalSetItem.call(this, key, value)
    }
    try {
      saveSnapshotToCache(makeSnapshot(1, 120_000))
      expect(loadSnapshotCacheEntry()?.issuesStripped).toBe(true)
    } finally {
      Storage.prototype.setItem = originalSetItem
    }
  })

  it('a normal save loads with issuesStripped false', () => {
    saveSnapshotToCache(makeSnapshot(1, 3))
    expect(loadSnapshotCacheEntry()?.issuesStripped).toBe(false)
  })

  it('an old entry with no flag and no issues loads as stripped', () => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data: makeSnapshot(1, 0), timestamp: new Date().toISOString() }))
    expect(loadSnapshotCacheEntry()?.issuesStripped).toBe(true)
  })

  it('an old entry with no flag but real issues does not load as stripped', () => {
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data: makeSnapshot(1, 3), timestamp: new Date().toISOString() }))
    expect(loadSnapshotCacheEntry()?.issuesStripped).toBe(false)
  })
})

describe('loadSnapshotCacheEntry', () => {
  it('returns the snapshot with the ISO timestamp it was stored at', () => {
    const storedAt = '2026-09-27T23:30:00.000Z'
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data: makeSnapshot(3), timestamp: storedAt }))
    const entry = loadSnapshotCacheEntry()
    expect(entry?.timestamp).toBe(storedAt)
    expect(entry?.data.sequence).toBe(3)
  })

  it('stamps entries written by saveSnapshotToCache', () => {
    saveSnapshotToCache(makeSnapshot(5))
    const entry = loadSnapshotCacheEntry()
    expect(Number.isNaN(Date.parse(entry!.timestamp))).toBe(false)
  })

  it('returns null for corrupt entries', () => {
    localStorage.setItem('pan-snapshot-cache-v1', 'INVALID JSON {{{')
    expect(loadSnapshotCacheEntry()).toBeNull()
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data: { foo: 'bar' }, timestamp: '2026-09-27T23:30:00.000Z' }))
    expect(loadSnapshotCacheEntry()).toBeNull()
    localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify({ data: makeSnapshot(1) }))
    expect(loadSnapshotCacheEntry()).toBeNull()
  })
})

// ─── save ─────────────────────────────────────────────────────────────────────

describe('saveSnapshotToCache', () => {
  it('persists and retrieves a snapshot round-trip', () => {
    const snapshot = makeSnapshot(42)
    saveSnapshotToCache(snapshot)
    const loaded = loadSnapshotFromCache()
    expect(loaded!.sequence).toBe(42)
    expect(loaded!.agents).toEqual([])
  })

  it('strips issues when localStorage throws QuotaExceededError', () => {
    const originalSetItem = Storage.prototype.setItem
    let calls = 0
    Storage.prototype.setItem = function (key: string, value: string) {
      calls++
      if (calls === 1) {
        const err = new DOMException('Quota exceeded', 'QuotaExceededError')
        throw err
      }
      return originalSetItem.call(this, key, value)
    }

    try {
      const bigSnapshot = makeSnapshot(1, 120_000)
      saveSnapshotToCache(bigSnapshot)

      const loaded = loadSnapshotFromCache()
      expect(loaded).not.toBeNull()
      // Issues should be stripped to empty array after QuotaExceededError fallback
      expect(loaded!.issues).toEqual([])
      expect(calls).toBe(2)
    } finally {
      Storage.prototype.setItem = originalSetItem
    }
  })

  it('preserves full snapshot when it fits within localStorage quota', () => {
    // 120,000 issue entries ≈ 2.5MB serialized — should fit in jsdom's
    // unbounded localStorage without triggering QuotaExceededError
    const bigSnapshot = makeSnapshot(1, 120_000)
    saveSnapshotToCache(bigSnapshot)

    const loaded = loadSnapshotFromCache()
    expect(loaded).not.toBeNull()
    expect(loaded!.issues.length).toBe(120_000)
  })

  it('overwrites a previous entry on re-save', () => {
    saveSnapshotToCache(makeSnapshot(1))
    saveSnapshotToCache(makeSnapshot(2))
    expect(loadSnapshotFromCache()!.sequence).toBe(2)
  })

  it('silently ignores non-quota setItem errors (no fallback attempted)', () => {
    const originalSetItem = Storage.prototype.setItem
    let calls = 0
    Storage.prototype.setItem = function (key: string, value: string) {
      calls++
      throw new TypeError('localStorage is disabled')
    }

    try {
      saveSnapshotToCache(makeSnapshot(1, 10))
      expect(calls).toBe(1)
      expect(loadSnapshotFromCache()).toBeNull()
    } finally {
      Storage.prototype.setItem = originalSetItem
    }
  })

  it('silently ignores when fallback write also fails', () => {
    const originalSetItem = Storage.prototype.setItem
    let calls = 0
    Storage.prototype.setItem = function (key: string, value: string) {
      calls++
      const err = new DOMException('Quota exceeded', 'QuotaExceededError')
      throw err
    }

    try {
      saveSnapshotToCache(makeSnapshot(1, 10))
      expect(calls).toBe(2)
      expect(loadSnapshotFromCache()).toBeNull()
    } finally {
      Storage.prototype.setItem = originalSetItem
    }
  })

  it('preserves all non-issue fields after QuotaExceededError fallback', () => {
    const originalSetItem = Storage.prototype.setItem
    let calls = 0
    Storage.prototype.setItem = function (key: string, value: string) {
      calls++
      if (calls === 1) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      return originalSetItem.call(this, key, value)
    }

    try {
      const snapshot = makeSnapshot(42, 120_000)
      saveSnapshotToCache(snapshot)

      const loaded = loadSnapshotFromCache()
      expect(loaded).not.toBeNull()
      expect(loaded!.sequence).toBe(42)
      expect(loaded!.agents).toEqual([])
      expect(loaded!.issues).toEqual([])
    } finally {
      Storage.prototype.setItem = originalSetItem
    }
  })
})

// ─── clear ────────────────────────────────────────────────────────────────────

describe('clearSnapshotCache', () => {
  it('removes the cached entry', () => {
    saveSnapshotToCache(makeSnapshot(5))
    clearSnapshotCache()
    expect(loadSnapshotFromCache()).toBeNull()
  })
})

// ─── scheduled save and stripping (PAN-6446) ──────────────────────────────────

describe('scheduleSnapshotCacheSave (PAN-6446)', () => {
  const originalIdle = globalThis.requestIdleCallback

  beforeEach(() => {
    vi.useFakeTimers()
    cancelScheduledSnapshotCacheSave()
  })

  afterEach(() => {
    cancelScheduledSnapshotCacheSave()
    if (originalIdle) globalThis.requestIdleCallback = originalIdle
    else delete (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('writes nothing synchronously, then one coalesced write of the latest snapshot after 50 ms without requestIdleCallback', () => {
    delete (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    scheduleSnapshotCacheSave(makeSnapshot(1))
    scheduleSnapshotCacheSave(makeSnapshot(2))
    scheduleSnapshotCacheSave(makeSnapshot(3))
    expect(setItem).not.toHaveBeenCalled()

    vi.advanceTimersByTime(49)
    expect(setItem).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(loadSnapshotFromCache()?.sequence).toBe(3)
  })

  it('flushes through requestIdleCallback when the browser has it', () => {
    const idle = vi.fn((cb: IdleRequestCallback) => setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 10 } as IdleDeadline), 10) as unknown as number)
    globalThis.requestIdleCallback = idle as unknown as typeof globalThis.requestIdleCallback
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    scheduleSnapshotCacheSave(makeSnapshot(1))
    scheduleSnapshotCacheSave(makeSnapshot(2))
    expect(idle).toHaveBeenCalledTimes(1)
    expect(idle.mock.calls[0]![1]).toEqual({ timeout: 2000 })
    expect(setItem).not.toHaveBeenCalled()

    vi.advanceTimersByTime(10)
    expect(setItem).toHaveBeenCalledTimes(1)
    expect(loadSnapshotFromCache()?.sequence).toBe(2)
  })
})

describe('stripSnapshotForCache (PAN-6446)', () => {
  it('truncates long descriptions, keeps identity fields and omits recentActivity', () => {
    const description = 'x'.repeat(2000)
    const snapshot = {
      ...makeSnapshot(1),
      issues: [
        { identifier: 'PAN-1', title: 'Long', status: 'Todo', description },
        { identifier: 'PAN-2', title: 'Short', status: 'Done', description: 'brief' },
      ],
      recentActivity: [{ id: 'a1' }],
    } as DashboardSnapshot

    saveSnapshotToCache(snapshot)
    const cached = loadSnapshotFromCache()!
    const [long, short] = cached.issues as Array<Record<string, unknown>>
    expect(long!['description']).toHaveLength(512)
    expect(long!['descriptionTruncated']).toBe(true)
    expect(long!['identifier']).toBe('PAN-1')
    expect(long!['title']).toBe('Long')
    expect(long!['status']).toBe('Todo')
    expect(short).toEqual({ identifier: 'PAN-2', title: 'Short', status: 'Done', description: 'brief' })
    expect('recentActivity' in cached).toBe(false)
  })

  it('shrinks a 500-issue fixture with 2 KB descriptions from ~1.08 MB to ~0.30 MB', () => {
    const snapshot = {
      ...makeSnapshot(1),
      issues: Array.from({ length: 500 }, (_, i) => ({ identifier: `PAN-${i}`, title: `Issue ${i}`, description: 'd'.repeat(2000) })),
      recentActivity: Array.from({ length: 200 }, (_, i) => ({ id: `a${i}`, message: 'm'.repeat(200) })),
    } as DashboardSnapshot
    const before = JSON.stringify(snapshot).length
    const after = JSON.stringify(stripSnapshotForCache(snapshot)).length
    // Measured: 1,076,202 characters before stripping, 300,893 after.
    expect(after).toBeLessThan(before * 0.3)
  })
})
