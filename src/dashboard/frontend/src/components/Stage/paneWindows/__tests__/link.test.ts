import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPaneWindowLink } from '../link'

type Callback = (lock: { name: string } | null) => unknown

interface RecordedRequest {
  name: string
  options: { ifAvailable?: boolean; signal?: AbortSignal }
  callback: Callback
}

/** A fake navigator.locks that records requests; the test decides when and how each is granted. */
function fakeLocks() {
  const requests: RecordedRequest[] = []
  return {
    requests,
    request: (name: string, options: RecordedRequest['options'], callback: Callback) => {
      requests.push({ name, options, callback })
      return new Promise<unknown>(() => {})
    },
    query: () => Promise.resolve({ held: [{ name: 'n1' }], pending: [] }),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('pane-window link (PAN-6387)', () => {
  it('held lists lock names', async () => {
    vi.stubGlobal('navigator', { locks: fakeLocks() })
    const link = createPaneWindowLink()
    expect(link.supportsPresence).toBe(true)
    await expect(link.held()).resolves.toEqual(['n1'])
  })

  it('hold resolves false when the lock is taken', async () => {
    const fake = fakeLocks()
    vi.stubGlobal('navigator', { locks: fake })
    const held = createPaneWindowLink().hold('lock-a')
    expect(fake.requests[0]).toMatchObject({ name: 'lock-a', options: { ifAvailable: true } })
    expect(fake.requests[0].callback(null)).toBeUndefined()
    await expect(held).resolves.toBe(false)
  })

  it('hold resolves true and keeps the callback pending', async () => {
    const fake = fakeLocks()
    vi.stubGlobal('navigator', { locks: fake })
    const held = createPaneWindowLink().hold('lock-a')
    const kept = fake.requests[0].callback({ name: 'lock-a' })
    await expect(held).resolves.toBe(true)
    expect(kept).toBeInstanceOf(Promise)
    let settled = false
    void (kept as Promise<void>).then(() => {
      settled = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)
  })

  it('whenReleased calls back when the request is granted, and cancel aborts the request', () => {
    const fake = fakeLocks()
    vi.stubGlobal('navigator', { locks: fake })
    const onReleased = vi.fn()
    const cancel = createPaneWindowLink().whenReleased('lock-a', onReleased)
    const request = fake.requests[0]
    expect(request.name).toBe('lock-a')
    expect(request.options.ifAvailable).toBeUndefined()
    expect(onReleased).not.toHaveBeenCalled()
    request.callback({ name: 'lock-a' })
    expect(onReleased).toHaveBeenCalledTimes(1)
    expect(request.options.signal?.aborted).toBe(false)
    cancel()
    expect(request.options.signal?.aborted).toBe(true)
  })

  it('with no navigator.locks, supportsPresence is false and held is empty', async () => {
    vi.stubGlobal('navigator', {})
    const link = createPaneWindowLink()
    expect(link.supportsPresence).toBe(false)
    await expect(link.held()).resolves.toEqual([])
    await expect(link.hold('lock-a')).resolves.toBe(true)
  })
})
