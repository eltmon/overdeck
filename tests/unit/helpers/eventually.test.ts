import { afterEach, describe, expect, it, vi } from 'vitest'

import { eventually } from '../../helpers/eventually.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('eventually', () => {
  it('resolves with the return value once the assertion stops throwing', async () => {
    let calls = 0
    const result = await eventually(() => {
      calls += 1
      if (calls < 3) throw new Error(`not yet (${calls})`)
      return 42
    })
    expect(result).toBe(42)
    expect(calls).toBe(3)
  })

  it('advances fake timers by intervalMs per attempt and observes a faked setTimeout flag flip', async () => {
    vi.useFakeTimers()
    let flag = false
    setTimeout(() => {
      flag = true
    }, 200)
    let attempts = 0
    await eventually(() => {
      attempts += 1
      if (!flag) throw new Error('not yet')
    })
    expect(flag).toBe(true)
    expect(attempts).toBeGreaterThanOrEqual(4)
  })

  it('leaves fake timers alone when advanceFakeTimers is false', async () => {
    vi.useFakeTimers()
    let fired = false
    setTimeout(() => {
      fired = true
    }, 0)
    let calls = 0
    const result = await eventually(
      () => {
        calls += 1
        if (calls < 3) throw new Error(`not yet (${calls})`)
        return 'value'
      },
      { advanceFakeTimers: false },
    )
    expect(result).toBe('value')
    expect(fired).toBe(false)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('awaits an async assertion that rejects twice then resolves', async () => {
    let calls = 0
    const result = await eventually(async () => {
      calls += 1
      if (calls < 3) throw new Error('not yet')
      return 'done'
    })
    expect(result).toBe('done')
    expect(calls).toBe(3)
  })

  it('has no deadline: resolves even as fake time jumps forward between attempts', async () => {
    vi.useFakeTimers()
    const start = Date.now()
    let attempts = 0
    const result = await eventually(() => {
      attempts += 1
      vi.setSystemTime(start + attempts * 10 * 60_000)
      if (attempts < 5) throw new Error('not yet')
      return attempts
    })
    expect(result).toBe(5)
    expect(Date.now() - start).toBeGreaterThanOrEqual(40 * 60_000) // wall-clock-ok: fake system time, not a real wait (PAN-6580)
  })

  // PAN-6580: stops after its own test ends — a wait left running past its
  // test's finish rejects with its last assertion error, for the next test
  // (or an unhandled-rejection listener) to observe, instead of polling forever.
  let pending: Promise<unknown>

  it('starts a never-true wait and returns without awaiting it', () => {
    pending = eventually(() => {
      throw new Error('never')
    })
    pending.catch(() => undefined)
  })

  it('rejects that wait once its test finished', async () => {
    await expect(pending).rejects.toThrow('never')
  })
})
