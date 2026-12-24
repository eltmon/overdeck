import { describe, expect, it, vi } from 'vitest'
import { SocketGenerationTracker, type TrackedAttempt } from '../socketGenerations'

function makeAttempt(orphan: () => void = () => {}): TrackedAttempt & { orphan: ReturnType<typeof vi.fn> } {
  return { orphan: vi.fn(orphan) }
}

describe('SocketGenerationTracker (PAN-5767)', () => {
  it('does not orphan attempts begun before the first open', () => {
    const tracker = new SocketGenerationTracker()
    const a = makeAttempt()
    tracker.begin(a)
    expect(tracker.onConnect()).toBe(0)
    expect(a.orphan).not.toHaveBeenCalled()
    expect(tracker.size).toBe(1)
  })

  it('orphans an in-flight attempt exactly once after a silent reconnect', () => {
    const tracker = new SocketGenerationTracker()
    const a = makeAttempt()
    tracker.onConnect()
    tracker.begin(a)
    tracker.onDisconnect()
    expect(tracker.onConnect()).toBe(1)
    expect(a.orphan).toHaveBeenCalledTimes(1)
    tracker.onDisconnect()
    expect(tracker.onConnect()).toBe(0)
    expect(a.orphan).toHaveBeenCalledTimes(1)
    expect(tracker.size).toBe(0)
  })

  it('does not orphan an attempt begun while the socket was down', () => {
    const tracker = new SocketGenerationTracker()
    const a = makeAttempt()
    tracker.onConnect()
    tracker.onDisconnect()
    tracker.begin(a)
    tracker.onConnect()
    expect(a.orphan).not.toHaveBeenCalled()
  })

  it('ignores attempts that ended before the reopen (loud reconnect)', () => {
    const tracker = new SocketGenerationTracker()
    const a = makeAttempt()
    tracker.onConnect()
    tracker.begin(a)
    tracker.onDisconnect()
    tracker.end(a)
    tracker.onConnect()
    expect(a.orphan).not.toHaveBeenCalled()
  })

  it('failed opens do not change the generation', () => {
    const tracker = new SocketGenerationTracker()
    const a = makeAttempt()
    tracker.onConnect()
    tracker.onDisconnect()
    tracker.begin(a)
    tracker.onDisconnect() // failed open: onDisconnect without onConnect
    tracker.onConnect()
    expect(a.orphan).not.toHaveBeenCalled()
  })

  it('an orphan callback that throws does not stop the others', () => {
    const tracker = new SocketGenerationTracker()
    const first = makeAttempt(() => {
      throw new Error('boom')
    })
    const second = makeAttempt()
    tracker.onConnect()
    tracker.begin(first)
    tracker.begin(second)
    tracker.onDisconnect()
    expect(() => tracker.onConnect()).not.toThrow()
    expect(first.orphan).toHaveBeenCalledTimes(1)
    expect(second.orphan).toHaveBeenCalledTimes(1)
  })

  it('wakes a waiter once, on the next open (PAN-6645)', () => {
    const tracker = new SocketGenerationTracker()
    const wake = vi.fn()
    tracker.onNextOpen(wake)
    expect(tracker.waiting).toBe(1)
    tracker.onConnect()
    expect(wake).toHaveBeenCalledTimes(1)
    expect(tracker.waiting).toBe(0)
    tracker.onDisconnect()
    tracker.onConnect()
    expect(wake).toHaveBeenCalledTimes(1)
  })

  it('says whether a socket is open, and tells a send once when it closes (PAN-7164)', () => {
    const tracker = new SocketGenerationTracker()
    expect(tracker.isOpen).toBe(false)
    tracker.onConnect()
    expect(tracker.isOpen).toBe(true)
    const closed = vi.fn()
    const answered = vi.fn()
    tracker.onNextClose(closed)
    tracker.onNextClose(answered)()
    tracker.onDisconnect()
    tracker.onConnect()
    tracker.onDisconnect()
    expect(closed).toHaveBeenCalledTimes(1)
    expect(answered).not.toHaveBeenCalled()
  })

  it('a cancelled waiter is not woken (PAN-6645)', () => {
    const tracker = new SocketGenerationTracker()
    const wake = vi.fn()
    const cancel = tracker.onNextOpen(wake)
    cancel()
    expect(tracker.waiting).toBe(0)
    tracker.onConnect()
    expect(wake).not.toHaveBeenCalled()
  })

  it('a throwing waiter does not stop the others (PAN-6645)', () => {
    const tracker = new SocketGenerationTracker()
    const first = vi.fn(() => {
      throw new Error('boom')
    })
    const second = vi.fn()
    const a = makeAttempt()
    tracker.onConnect()
    tracker.begin(a)
    tracker.onDisconnect()
    tracker.onNextOpen(first)
    tracker.onNextOpen(second)
    let orphaned = -1
    expect(() => { orphaned = tracker.onConnect() }).not.toThrow()
    expect(orphaned).toBe(1)
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    expect(a.orphan).toHaveBeenCalledTimes(1)
  })
})
