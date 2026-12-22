/**
 * The hold limit of a local Playwright run (PAN-7024).
 *
 * At the limit the runner gets SIGINT, which lets Playwright stop its workers and print a partial
 * report. If it has not finished STOP_GRACE_MS later, its process tree is killed, the slot is
 * released and the runner exits. Both steps end well before the queue's 25-minute reclaim, so a
 * run never outlives its slot.
 */
import type { ProcessTreeSnapshot } from '../src/lib/agents/runtime-pid-probe.js'

export const PLAYWRIGHT_MAX_HOLD_MS = 10 * 60_000
export const STOP_GRACE_MS = 60_000

export const HOLD_LIMIT_MESSAGE = '[gate-admission] stopping playwright: a local run may hold a gate slot for at most 10 minutes. '
  + 'Run fewer specs or a lower --repeat-each per command; each command queues again.'
export const FORCED_STOP_MESSAGE = '[gate-admission] playwright did not stop within a minute; killing its processes'

export interface HoldLimitDeps {
  warn?: (message: string) => void
  interrupt?: () => void
  kill?: (pid: number) => void
  exit?: (code: number) => void
  snapshot?: () => Promise<ProcessTreeSnapshot | null>
}

async function readSnapshot(): Promise<ProcessTreeSnapshot | null> {
  const { readProcessTreeSnapshot } = await import('../src/lib/agents/runtime-pid-probe.js')
  return readProcessTreeSnapshot()
}

function descendants(tree: ProcessTreeSnapshot, rootPid: number): Set<number> {
  const found = new Set<number>()
  const queue = [rootPid]
  while (queue.length > 0) {
    for (const child of tree.childrenByPpid.get(queue.shift()!) ?? []) {
      if (found.has(child)) continue
      found.add(child)
      queue.push(child)
    }
  }
  return found
}

/**
 * Processes of the run that are still alive: descendants now, plus descendants at the limit whose
 * parent has since exited. The command line must match, so a reused pid is never killed.
 */
export function leftoverPids(before: ProcessTreeSnapshot | null, now: ProcessTreeSnapshot, rootPid: number): Set<number> {
  const pids = descendants(now, rootPid)
  if (before) {
    for (const pid of descendants(before, rootPid)) {
      const args = now.argsByPid.get(pid)
      if (args !== undefined && args === before.argsByPid.get(pid)) pids.add(pid)
    }
  }
  return pids
}

/** Start the clock. `finish()` stops it, removes leftovers after a limit stop, and resolves true if the limit was hit. */
export function startHoldLimit(
  release: () => Promise<void>,
  deps: HoldLimitDeps = {},
): { finish: () => Promise<boolean> } {
  const warn = deps.warn ?? console.error
  const interrupt = deps.interrupt ?? (() => { process.kill(process.pid, 'SIGINT') })
  const kill = deps.kill ?? ((pid: number) => { process.kill(pid, 'SIGKILL') })
  const exit = deps.exit ?? ((code: number) => { process.exit(code) })
  const snapshot = deps.snapshot ?? readSnapshot
  let before: ProcessTreeSnapshot | null = null
  let limitReached = false
  let finished = false
  let forceTimer: NodeJS.Timeout | undefined

  const killLeftovers = async (): Promise<void> => {
    const now = await snapshot().catch(() => null)
    if (!now) return
    for (const pid of leftoverPids(before, now, process.pid)) {
      try {
        kill(pid)
      } catch {
        // Already gone.
      }
    }
  }
  const forceStop = async (): Promise<void> => {
    warn(FORCED_STOP_MESSAGE)
    await killLeftovers()
    await release().catch(() => undefined)
    exit(130)
  }
  const stopAtLimit = async (): Promise<void> => {
    limitReached = true
    warn(HOLD_LIMIT_MESSAGE)
    forceTimer = setTimeout(() => { void forceStop() }, STOP_GRACE_MS)
    forceTimer.unref()
    before = await snapshot().catch(() => null)
    if (!finished) interrupt()
  }
  const holdTimer = setTimeout(() => { void stopAtLimit() }, PLAYWRIGHT_MAX_HOLD_MS)
  holdTimer.unref()

  return {
    async finish() {
      finished = true
      clearTimeout(holdTimer)
      clearTimeout(forceTimer)
      if (limitReached) await killLeftovers()
      return limitReached
    },
  }
}
