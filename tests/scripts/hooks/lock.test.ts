import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { withLock } from '../../../sync-sources/hooks/lib/lock.js'

const DEAD = String(spawnSync(process.execPath, ['-e', '']).pid)
const MINUTE = 60_000

let root: string
let name: string
let dir: string

beforeEach(() => {
  vi.useFakeTimers()
  root = mkdtempSync(join(tmpdir(), 'overdeck hook '))
  name = join(root, 'state', 'session-1')
  dir = `${name}.lock.d`
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(root, { recursive: true, force: true })
})

/** A lock that somebody else holds. */
function hold(pid: string | null, ageMs = 0): void {
  mkdirSync(dir, { recursive: true })
  if (pid !== null) writeFileSync(join(dir, 'pid'), pid)
  const madeSeconds = Date.now() / 1000 - ageMs / 1000
  utimesSync(dir, madeSeconds, madeSeconds)
}

describe('withLock', () => {
  it('holds the lock while the work runs, and leaves nothing behind', async () => {
    let during = ''
    expect(await withLock(name, 0, () => { during = readFileSync(join(dir, 'pid'), 'utf8') })).toBe(true)
    expect(during).toBe(String(process.pid))
    expect(readdirSync(join(root, 'state'))).toEqual([])
  })

  it('gives the lock back when the work fails', async () => {
    await expect(withLock(name, 0, () => { throw new Error('broken') })).rejects.toThrow('broken')
    expect(existsSync(dir)).toBe(false)
  })

  it('runs one after the other', async () => {
    const steps: string[] = []
    let endFirst = (): void => undefined
    const first = withLock(name, 0, () => {
      steps.push('first starts')
      return new Promise<void>((resolve) => { endFirst = resolve }).then(() => { steps.push('first ends') })
    })
    const second = withLock(name, 5000, () => { steps.push('second starts') })
    await vi.advanceTimersByTimeAsync(1000)
    expect(steps).toEqual(['first starts'])
    endFirst()
    await vi.advanceTimersByTimeAsync(1000)
    expect(await Promise.all([first, second])).toEqual([true, true])
    expect(steps).toEqual(['first starts', 'first ends', 'second starts'])
  })

  it('gives up after its wait and does not run the work', async () => {
    hold(String(process.ppid))
    const work = vi.fn()
    const result = withLock(name, 500, work)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await result).toBe(false)
    expect(work).not.toHaveBeenCalled()
    expect(readFileSync(join(dir, 'pid'), 'utf8')).toBe(String(process.ppid))
  })

  it.each([
    ['its holder has ended', DEAD, 0],
    ['it is older than 10 minutes', String(process.ppid), 11 * MINUTE],
    ['its maker ended before it wrote its pid', null, MINUTE],
  ])('takes a lock over when %s', async (_name, pid, age) => {
    hold(pid, age)
    const work = vi.fn()
    const result = withLock(name, 500, work)
    await vi.advanceTimersByTimeAsync(100)
    expect(await result).toBe(true)
    expect(work).toHaveBeenCalledOnce()
    expect(readdirSync(join(root, 'state'))).toEqual([])
  })

  it('waits for the pid of a lock that was made just now', async () => {
    hold(null)
    const result = withLock(name, 500, () => undefined)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await result).toBe(false)
    expect(existsSync(dir)).toBe(true)
  })

  it('fails at once when the folder cannot be made', async () => {
    writeFileSync(join(root, 'state'), 'a file')
    await expect(withLock(name, 5000, () => undefined)).rejects.toThrow()
  })
})
