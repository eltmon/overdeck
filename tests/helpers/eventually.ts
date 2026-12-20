/**
 * PAN-6580: poll an assertion until it stops throwing, with no wall-clock budget.
 *
 * vi.waitFor and expect.poll fail after their own real-time timeout (1 s by
 * default), so a slow CI runner turns them red while the test still has most
 * of its own timeout left. eventually() has no deadline: the test's timeout is
 * the only bound. Like vi.waitFor, it advances fake timers by intervalMs per
 * attempt when they are installed. Its pause uses node:timers/promises, which
 * vi.useFakeTimers() does not replace (checked for PAN-6580), so it is a real
 * yield that never decides the verdict (docs/TESTING.md, "Real-time waits").
 * When the test ends (passed, failed or timed out) the loop stops, and a
 * failed test prints the last assertion error, so a never-true condition
 * still says why.
 *
 * Called from a hook (`beforeAll`/`beforeEach`/…) instead of a test body,
 * `onTestFinished` throws (there is no current test), so the loop never
 * stops on its own — it runs until its assertion holds or the hook's own
 * `hookTimeout` fails the hook (the promise then keeps running, detached,
 * until this file's forked worker process exits). Only call `eventually()`
 * from a hook when the assertion is a precondition that will become true
 * (e.g. "a fixture service is up"), not one that might never hold.
 *
 * The assertion itself must not await a timer that only `vi.useFakeTimers()`
 * controls: this loop advances fake time between attempts, never while one
 * is pending, so such a promise never settles and the wait hangs until its
 * test's own timeout. Use `vi.advanceTimersByTimeAsync()` directly for that
 * case instead.
 *
 * Pass `advanceFakeTimers: false` to wait for real I/O without moving an installed fake clock.
 */
import { setTimeout as realPause } from 'node:timers/promises'

import { onTestFailed, onTestFinished, vi } from 'vitest'

export interface EventuallyOptions {
  /** Fake-timer advance per attempt when fake timers are installed (default 50, as vi.waitFor). */
  intervalMs?: number
  /** Real pause between attempts (default 10). */
  pauseMs?: number
  /**
   * Advance installed fake timers by intervalMs between attempts (default true). Pass false when
   * the wait is for real I/O and the test must keep the fake clock where it is (PAN-6939).
   */
  advanceFakeTimers?: boolean
}

export async function eventually<T>(assertion: () => T | Promise<T>, options: EventuallyOptions = {}): Promise<T> {
  const intervalMs = options.intervalMs ?? 50
  const pauseMs = options.pauseMs ?? 10
  const advanceFakeTimers = options.advanceFakeTimers ?? true
  let lastError: unknown
  let settled = false
  let finished = false
  try {
    onTestFinished(() => { finished = true })
    onTestFailed(() => {
      // Only a wait that never held reports: an earlier wait that retried and passed stays quiet.
      if (!settled && lastError !== undefined) console.error('[eventually] last assertion error:', lastError)
    })
  } catch {
    // Called outside a test body (a hook): no test to follow, so loop until it holds.
  }
  for (;;) {
    try {
      const value = await assertion()
      settled = true
      return value
    } catch (error) {
      lastError = error
      if (finished) {
        settled = true
        throw error
      }
    }
    if (advanceFakeTimers && vi.isFakeTimers()) vi.advanceTimersByTime(intervalMs)
    await realPause(pauseMs)
    // The test can end while this pause runs; check before the next attempt
    // reaches teardown-removed fixtures, or resolves past its own test's end.
    if (finished) {
      settled = true
      throw lastError
    }
  }
}
