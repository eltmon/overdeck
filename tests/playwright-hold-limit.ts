/**
 * The hold limit of a local Playwright run (PAN-7024).
 *
 * At the limit the runner gets SIGINT, which lets Playwright stop its workers and print a partial
 * report. If it has not finished STOP_GRACE_MS later, its process tree is killed, the slot is
 * released and the runner exits. Both steps end well before the queue's 25-minute reclaim, so a
 * run never outlives its slot.
 *
 * Forced-stop guarantee: the process tree is read from `/proc` directly (`readProcTreeSnapshot`),
 * which needs no `ps` child process, so a missing or hung `ps` binary cannot stop it from finding
 * and killing leftover processes before the slot is released (a review of this issue reproduced
 * exactly that gap with a `ps` that fails). Off Linux, or on the rare host where `/proc` itself
 * cannot be read, it falls back to `readProcessTreeSnapshot` (`ps`); there, a lookup failure still
 * releases the slot without killing anything, a narrower version of the same gap.
 */
import { readdir, readFile } from 'node:fs/promises'

import type { ProcessTreeSnapshot } from '../src/lib/agents/runtime-pid-probe.js'

export const PLAYWRIGHT_MAX_HOLD_MS = 10 * 60_000
export const STOP_GRACE_MS = 60_000

export const HOLD_LIMIT_MESSAGE = '[gate-admission] stopping playwright: a local run may hold a gate slot for at most 10 minutes. '
  + 'Run fewer specs or a lower --repeat-each per command; each command queues again.'
export const FORCED_STOP_MESSAGE = '[gate-admission] playwright did not stop within a minute; killing its processes'

/** A process-tree snapshot that also carries each pid's `/proc` start time, when read from `/proc`. */
export interface TreeSnapshot extends ProcessTreeSnapshot {
  readonly startTimeByPid?: ReadonlyMap<number, string>
}

export interface HoldLimitDeps {
  warn?: (message: string) => void
  interrupt?: () => void
  kill?: (pid: number) => void
  exit?: (code: number) => void
  snapshot?: () => Promise<TreeSnapshot | null>
}

/** Reads the parts of `/proc` the tree walk needs; injectable for tests (mirrors `ProcReader` in `process-tree-rss.ts`). */
export interface ProcTreeReader {
  listPids(): Promise<number[]>
  readStat(pid: number): Promise<string | null>
  readCmdline(pid: number): Promise<string | null>
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null // the process exited between listing and reading
  }
}

const defaultProcTreeReader: ProcTreeReader = {
  async listPids() {
    const entries = await readdir('/proc')
    return entries.filter((name) => /^\d+$/.test(name)).map(Number)
  },
  readStat: (pid) => readOrNull(`/proc/${pid}/stat`),
  readCmdline: (pid) => readOrNull(`/proc/${pid}/cmdline`),
}

/** `{ ppid, startTime }` from a `/proc/<pid>/stat` line; parsed after the last `)`, since `comm` may itself hold either. */
function parseStat(stat: string): { ppid: number; startTime: string } | null {
  const close = stat.lastIndexOf(')')
  if (close < 0) return null
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  const ppid = Number(fields[1])
  const startTime = fields[19] // field 22 overall: state(0) ppid(1) ... starttime(19) after the comm
  if (!Number.isInteger(ppid) || ppid < 0 || startTime === undefined) return null
  return { ppid, startTime }
}

/**
 * The host's process tree read straight from `/proc`: no `ps` child process, so it cannot fail
 * the way a missing or hung `ps` binary can. Every pid's parent and start time come from
 * `/proc/<pid>/stat`, and its command line from `/proc/<pid>/cmdline`. Linux only (the same
 * constraint as `process-tree-rss.ts`'s RSS walk); returns null off Linux, when the pid list
 * itself cannot be read, or when even `selfPid` is missing from the result (a torn read).
 */
export async function readProcTreeSnapshot(
  reader: ProcTreeReader = defaultProcTreeReader,
  platform: NodeJS.Platform = process.platform,
  selfPid: number = process.pid,
): Promise<TreeSnapshot | null> {
  if (platform !== 'linux') return null
  let pids: number[]
  try {
    pids = await reader.listPids()
  } catch {
    return null
  }
  const childrenByPpid = new Map<number, number[]>()
  const argsByPid = new Map<number, string>()
  const startTimeByPid = new Map<number, string>()
  await Promise.all(pids.map(async (pid) => {
    const stat = await reader.readStat(pid)
    if (stat === null) return
    const parsed = parseStat(stat)
    if (parsed === null) return
    const cmdline = await reader.readCmdline(pid)
    argsByPid.set(pid, cmdline === null ? '' : cmdline.replace(/\0+$/, '').split('\0').join(' '))
    startTimeByPid.set(pid, parsed.startTime)
    const siblings = childrenByPpid.get(parsed.ppid)
    if (siblings) siblings.push(pid)
    else childrenByPpid.set(parsed.ppid, [pid])
  }))
  if (!argsByPid.has(selfPid)) return null
  return { commByPid: new Map(), argsByPid, childrenByPpid, startTimeByPid }
}

async function readSnapshot(): Promise<TreeSnapshot | null> {
  const viaProc = await readProcTreeSnapshot()
  if (viaProc) return viaProc
  const { readProcessTreeSnapshot } = await import('../src/lib/agents/runtime-pid-probe.js')
  return readProcessTreeSnapshot()
}

function descendants(tree: TreeSnapshot, rootPid: number): Set<number> {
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
 * parent has since exited. A candidate's command line must still match; when both snapshots also
 * carry its `/proc` start time (true whenever both came from `readProcTreeSnapshot`), that must
 * match too, so a pid later reused by an unrelated process started the same way — the dashboard
 * test fixture starts every isolated server with the same command line — is never mistaken for
 * the original and killed.
 */
export function leftoverPids(before: TreeSnapshot | null, now: TreeSnapshot, rootPid: number): Set<number> {
  const pids = descendants(now, rootPid)
  if (before) {
    for (const pid of descendants(before, rootPid)) {
      const args = now.argsByPid.get(pid)
      if (args === undefined || args !== before.argsByPid.get(pid)) continue
      const beforeStart = before.startTimeByPid?.get(pid)
      const nowStart = now.startTimeByPid?.get(pid)
      if (beforeStart !== undefined && nowStart !== undefined && beforeStart !== nowStart) continue
      pids.add(pid)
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
  let before: TreeSnapshot | null = null
  // A run that ends at the exact moment stopAtLimit is mid-capture must still wait for that
  // capture, or finish() would read `before` as still null and undercount leftovers (PAN-7024 review).
  let beforeCapture: Promise<void> = Promise.resolve()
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
    await beforeCapture
    await killLeftovers()
    await release().catch(() => undefined)
    exit(130)
  }
  const stopAtLimit = async (): Promise<void> => {
    limitReached = true
    warn(HOLD_LIMIT_MESSAGE)
    forceTimer = setTimeout(() => { void forceStop() }, STOP_GRACE_MS)
    forceTimer.unref()
    beforeCapture = snapshot().catch(() => null).then((result) => { before = result })
    await beforeCapture
    if (!finished) interrupt()
  }
  const holdTimer = setTimeout(() => { void stopAtLimit() }, PLAYWRIGHT_MAX_HOLD_MS)
  holdTimer.unref()

  return {
    async finish() {
      finished = true
      clearTimeout(holdTimer)
      clearTimeout(forceTimer)
      if (limitReached) {
        await beforeCapture
        await killLeftovers()
      }
      return limitReached
    },
  }
}
