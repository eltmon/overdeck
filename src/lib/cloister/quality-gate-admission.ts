import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { getOverdeckHome } from '../paths.js'
import { readCpuPsi } from '../system-health/cpu-psi.js'
import { readProcessTreeRssBytes } from '../system-health/process-tree-rss.js'
import { appendGateLog, gateLogEntry, type GateWaits } from './gate-admission-log.js'
import { fileAgeMs, isErrnoException, publishExclusive, readJson, replaceFile, unlinkIfExists } from './quality-gate-admission-files.js'
import { currentPidNamespace, recordLiveness } from './quality-gate-admission-pidns.js'
import { sampleQualityGatePressure, type QualityGatePressureSample } from './quality-gate-cpu.js'
import {
  clearQueueMemoryBlock,
  evaluateMemoryHeadroom,
  fitsAloneAboveHardReserve,
  fitsAloneOnceDrained,
  markQueueMemoryBlocked,
  memoryBlockOutlasts,
  readGateFootprintEstimate,
  readGateIsShort,
  readMemory,
  readQueueMemoryBlockedSince,
  recordGateFootprintPeak,
  sampleProcMemory,
  sumOwnerMemory,
  type MemoryHeadroomVerdict,
  type QualityGateMemorySample,
} from './quality-gate-memory.js'
import {
  claimQueueBoard,
  countNamespaces,
  goodBoardSlots,
  handOverQueueBoard,
  hearBoard,
  listLiveTickets,
  publishQueueBoard,
  readQueueBoard,
  ticketPath,
  type QualityGateQueueBlocker,
  type QueueWord,
  type TicketCache,
} from './quality-gate-queue-board.js'
import { createGateSettings, QUALITY_GATE_LAST_ADMITTED_FILE, readQualityGateSlots } from './quality-gate-settings.js'
import { clearStaleOwner, listSlotOwnerFiles, ownerIsStale, sameOwner, slotOwnerPath } from './quality-gate-slot-files.js'

export { readQualityGateMemory, type QualityGateMemorySample } from './quality-gate-memory.js'
export { QUALITY_GATE_LAST_ADMITTED_FILE } from './quality-gate-settings.js'
export type { QualityGateQueueBlocker } from './quality-gate-queue-board.js'

/**
 * Machine-wide CPU and memory admission for quality gates, direct Vitest runs,
 * local Playwright runs (PAN-7024) and tsc lanes. Admission has N slots (`resources.quality_gate_slots`,
 * default 2): slot 0 is `owner.json`, slot i >= 1 is `slot-<i>.json`. Waiters
 * queue FIFO. A gate that would run beside another needs an unpressured CPU
 * sample before and after settling; running gates keep their slots
 * (PAN-7382: a gate with none beside it needs no sample). A request with a `footprintKey` also waits while
 * MemAvailable minus the live owners' reservations and its own measured
 * footprint would fall below the governor's soft reserve (PAN-5248).
 *
 * PAN-5285: FIFO yields only to memory. A later waiter may pass when every
 * waiter ahead of it is blocked on memory, judged from their tickets with the
 * same reading, so the first waiter that fits goes and the others keep their
 * places. The head records in its ticket when it first failed the memory rule
 * as head. Once that block outlasts the bypass bound and the head could start
 * alone above the governor's hard reserve once the live owners finish (their
 * observed tree RSS added back to MemAvailable; container gates and unreadable
 * trees count 0; PAN-6448), nobody passes it: the slots drain and the head is
 * admitted alone. A head that could not start alone even then never holds
 * anyone. The estimate and the reserves are re-read on every poll, and each
 * waiter writes its current wait reason into its ticket for status readers.
 *
 * PAN-6448: a waiter whose every waiter ahead is hopeless (memory-blocked
 * and unable to start alone even once the live owners finish) is the
 * effective head: it keeps the memory clock, may start alone, and runs the
 * CPU clock exactly as the waiter at position 0 does, and it drops
 * its memory clock on any poll where it is not the head.
 *
 * PAN-7146: the memory bound is per queue. A blocked head also writes
 * `memory-blocked-since.json`, and it counts, and is judged, from the earlier of
 * its own clock and that marker, so under lasting pressure gates run alone back
 * to back. Only a first waiter admitted above the soft reserve deletes it.
 *
 * PAN-7382: CPU pressure never stops the queue. Gates come in two kinds: short
 * (the last runs of its key are known to take under 30 s) and long (every
 * other). Under pressure one gate of each kind may run, and it starts without
 * waiting for the pressure to clear. So a short waiter may pass long ones that
 * wait only for the running long gate; it keeps its place while the CPU is
 * unpressured, because then the first of them starts by itself.
 *
 * PAN-5520: a further gate waits for CPU, but not for ever. The head records its
 * first CPU block (`cpuBlockedSince`, cleared only by admission so a flapping
 * sample cannot restart it); past `resources.quality_gate_cpu_bypass_minutes` it
 * starts beside the running gates, skipping both CPU samples. The bound is per
 * gate, so under lasting pressure it adds at most one gate per bound (PAN-7382
 * ended the marker by which the whole queue shared one bound, PAN-5588).
 * PSI start threshold: `resources.quality_gate_psi_start_avg10`.
 *
 * PAN-5589: PSI alone is not pressure. Workloads pinned to a few cores raise
 * system-wide PSI and load while other cores sit idle, so contention counts
 * only from 50 % utilization; 75 % is pressure on its own.
 * Admitted parents set OVERDECK_GATE_ADMITTED=1 for child-process reentrancy.
 *
 * PAN-7218: only the judge and the waiters it tells to act run the full poll;
 * the rest read one small file (see quality-gate-queue-board.ts). Every
 * admission still goes through the full poll of the waiter that is admitted.
 */

const QUALITY_GATE_ADMISSION_POLL_MS = 1_000
const QUALITY_GATE_ADMISSION_SETTLE_MS = 1_500
const QUALITY_GATE_ADMISSION_STALE_MS = 25 * 60 * 1_000
/**
 * PAN-4610 D14: an unparseable ticket younger than this may still be mid-write
 * by an old-version process, so pollers leave it alone until it ages out.
 */
const QUALITY_GATE_ADMISSION_TORN_GRACE_MS = 10_000
/**
 * PAN-5285: how long later waiters may pass a memory-blocked head, per queue episode
 * (PAN-7146). Under the wrappers' 30-minute wait, so the head starts before it times out.
 */
const QUALITY_GATE_HEAD_BYPASS_MS = 5 * 60 * 1_000
/**
 * PAN-5285: an older-version waiter froze its estimate and reserve at enqueue,
 * so it can look as if it fits today and still never start. One that has
 * "fitted" with a slot free for this long is treated as blocked on memory.
 */
const QUALITY_GATE_LEGACY_FIT_GRACE_MS = 30 * 1_000
/**
 * PAN-5285: tickets written by this version re-read their estimate per poll
 * and can be admitted alone. Older tickets froze their estimate at enqueue
 * and never start alone, so the bypass bound never applies to them.
 */
const ADMISSION_TICKET_VERSION = 4
/** PAN-7382: from this version a waiter knows short gates. An older head needs empty slots, so nothing passes it. */
const SHORT_GATE_VERSION = 4
/** PAN-7146: from this version a head counts from the queue's memory marker; version 2 knows only its own clock. */
const QUEUE_MEMORY_CLOCK_VERSION = 3
/** PAN-5285: a changed wait reason is reported at most this often, so a flapping queue does not flood the log. */
const QUALITY_GATE_WAIT_REPORT_MS = 60 * 1_000
export interface QualityGateAdmissionRequest {
  issueId?: string
  workspacePath: string
  gateName: string
  attempt: number
  /** PAN-5248: names the gate kind for memory estimation; omitted = no memory rule for this caller's own footprint. */
  footprintKey?: string
  /** PAN-5248 FR-12: reserve the whole footprint until release (container gates, whose memory is outside the host tree). */
  fullReservation?: boolean
}

export type QualityGateWaitReason =
  | {
    kind: 'queue'
    /** 0-based place in the queue. */
    position?: number
    /** The waiter ahead that this one may not pass. */
    blocker?: QualityGateQueueBlocker
    /** The blocker is the head and is due to be admitted alone (PAN-5285). */
    headAlone?: boolean
  }
  | { kind: 'slots' }
  | { kind: 'cpu'; sample: QualityGatePressureSample }
  | { kind: 'memory'; memAvailableBytes: number; reservationsBytes: number; footprintBytes: number; softReserveBytes: number }

export interface QualityGateAdmissionHandle {
  admittedAt: string
  /** 0-based slot this lease holds. */
  slot: number
  /** Slot count the lease was admitted under. */
  slots: number
  /** Footprint estimate the lease was admitted with; 0 without a `footprintKey`. */
  footprintBytes: number
  /** PAN-5285: admitted alone past the bypass bound, below the soft reserve but above the hard reserve. */
  admittedAlone: boolean
  /** PAN-5520: admitted beside another gate past the CPU bypass bound, without waiting for CPU pressure to clear. */
  cpuBypassed: boolean
  /** Record the gate's peak RSS under its footprint key (D12); no-op without a key, never throws. */
  recordPeak(peakBytes: number): Promise<void>
  release(): Promise<void>
}

interface AdmissionTicket extends QualityGateAdmissionRequest {
  ticketId: string
  pid: number
  /** PAN-5754 D-17: the writer's PID namespace; absent on tickets from older checkouts. */
  pidNs?: string
  createdAt: number
  footprintBytes?: number
  /** PAN-5285: absent on tickets from older checkouts. */
  admissionVersion?: number
  /** PAN-5285: the waiter's current wait reason and when it began. */
  wait?: { since: number; reason: QualityGateWaitReason }
  /** PAN-5285: when this waiter, as head, first failed the memory rule; cleared once it fits. */
  memoryBlockedSince?: number
  /** PAN-5520: when this waiter, as head, first sampled CPU pressure; cleared only by admission. */
  cpuBlockedSince?: number
  /** PAN-7218: this waiter reads the queue board, so it can be named judge. */
  followsBoard?: boolean
}

interface AdmissionOwner extends AdmissionTicket {
  acquiredAt: number
  /** Owner tree RSS just before publishing (FR-11). */
  rssBaselineBytes?: number
  /** PAN-5285: admitted alone past the bypass bound. */
  admittedAlone?: boolean
  /** PAN-5520: admitted past the CPU bypass bound. */
  cpuBypassed?: boolean
  /** PAN-7382: the key was known to be short; absent counts as long. */
  short?: boolean
}

export interface QualityGateAdmissionDeps {
  rootDir?: string
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  pid?: number
  isProcessAlive?: (pid: number) => boolean
  /** PAN-5754 D-17: this process's PID namespace; defaults to /proc/self/ns/pid. */
  pidNs?: string
  /** Called with the configured PSI start threshold. */
  samplePressure?: (psiStartAvg10: number) => Promise<QualityGatePressureSample>
  pollMs?: number
  settleMs?: number
  staleMs?: number
  tornGraceMs?: number
  slots?: number
  maxWaitMs?: number
  sampleMemory?: () => Promise<QualityGateMemorySample | 'unknown' | null>
  readTreeRssBytes?: (pid: number) => Promise<number | null>
  softReserveBytes?: number
  /** PAN-5285: floor for a head admitted alone; defaults to `resources.governor_hard_reserve_gb`. */
  hardReserveBytes?: number
  /** PAN-5285: how long later waiters may pass a memory-blocked head. */
  headBypassMs?: number
  /** PAN-5520: PSI start threshold and CPU bypass bound; default to `resources.quality_gate_*`. */
  psiStartAvg10?: number
  cpuBypassMs?: number
  readFootprintEstimate?: (key: string) => Promise<number>
  /** PAN-7382: is the key known to be short? */
  readIsShort?: (key: string) => Promise<boolean>
  onWaiting?: (reason: QualityGateWaitReason) => void
  /** PAN-7471: says once per distinct error that the settings cannot be read; stderr by default. */
  warn?: (message: string) => void
}

type MemoryWaitReason = Extract<QualityGateWaitReason, { kind: 'memory' }>
type QueueWords = Record<string, QueueWord<QualityGateWaitReason>>
type QueueWaitReason = Extract<QualityGateWaitReason, { kind: 'queue' }>

export class QualityGateAdmissionTimeoutError extends Error {
  constructor(
    readonly maxWaitMs: number,
    /** FR-9: the kind of the last wait reason; 'memory' tells callers not to start the gate. */
    readonly lastWaitReason: QualityGateWaitReason['kind'] | null = null,
    readonly lastMemory?: MemoryWaitReason,
  ) {
    super(`quality-gate admission timed out after ${maxWaitMs}ms${lastWaitReason ? ` waiting on ${lastWaitReason}` : ''}`)
    this.name = 'QualityGateAdmissionTimeoutError'
  }
}

let ticketSequence = 0

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return isErrnoException(error) && error.code === 'EPERM'
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function admissionRoot(rootDir?: string): string {
  return rootDir ?? join(getOverdeckHome(), 'verification-workers', 'admission')
}

/** Pids of every live-file slot owner, for the runaway patrol (D9); never throws. */
export async function readQualityGateAdmissionOwnerPids(rootDir?: string): Promise<number[]> {
  try {
    const pids: number[] = []
    for (const { path } of await listSlotOwnerFiles(admissionRoot(rootDir))) {
      const pid = (await readJson<Partial<AdmissionOwner>>(path))?.pid
      if (typeof pid === 'number' && Number.isInteger(pid)) pids.push(pid)
    }
    return pids
  } catch {
    return []
  }
}

/** One running or queued gate, as the read-only queue snapshot reports it (PAN-5283 WI-2). */
export interface QualityGateQueueEntry {
  issueId?: string
  workspacePath: string
  gateName: string
  footprintBytes?: number
  createdAt: number
  /** Set on owners only. */
  acquiredAt?: number
  /** PAN-5285: set on waiters only; the reason the waiter last reported and when it began. */
  wait?: { since: number; reason: QualityGateWaitReason }
  /** PAN-5621: identifies this entry's ticket, for the starvation module to track across polls. */
  ticketId?: string
  footprintKey?: string
  /** PAN-5285: when this entry, as head, first failed the memory rule. */
  memoryBlockedSince?: number
}

export interface QualityGateQueueSnapshot {
  slots: number
  owners: QualityGateQueueEntry[]
  waiters: QualityGateQueueEntry[]
  /** PAN-5621: the admission root could not be read for a reason other than being absent. */
  readError?: string
  /** PAN-5621: from last-admitted.json; when the queue last admitted a gate. */
  lastAdmittedAt?: number
}

function queueEntry(ticket: AdmissionTicket | AdmissionOwner): QualityGateQueueEntry {
  const entry: QualityGateQueueEntry = {
    workspacePath: ticket.workspacePath,
    gateName: ticket.gateName,
    createdAt: ticket.createdAt,
  }
  if (ticket.issueId) entry.issueId = ticket.issueId
  if (typeof ticket.footprintBytes === 'number') entry.footprintBytes = ticket.footprintBytes
  if ('acquiredAt' in ticket && Number.isFinite(ticket.acquiredAt)) entry.acquiredAt = ticket.acquiredAt
  if (ticket.wait && Number.isFinite(ticket.wait.since)) entry.wait = ticket.wait
  if (ticket.ticketId) entry.ticketId = ticket.ticketId
  if (ticket.footprintKey) entry.footprintKey = ticket.footprintKey
  if (Number.isFinite(ticket.memoryBlockedSince)) entry.memoryBlockedSince = ticket.memoryBlockedSince
  return entry
}

function isTicketShape(value: unknown): value is AdmissionTicket {
  const ticket = value as Partial<AdmissionTicket> | null
  return !!ticket
    && typeof ticket.workspacePath === 'string'
    && typeof ticket.gateName === 'string'
    && typeof ticket.pid === 'number'
    && Number.isFinite(ticket.createdAt)
}

/**
 * Read-only snapshot of the gate queue: live owners and live waiters, oldest
 * waiter first. Unlike the acquire loop it never unlinks or writes a file, so
 * the Flywheel page can read it on every poll. Never throws.
 */
export async function readQualityGateQueue(deps: {
  rootDir?: string
  isProcessAlive?: (pid: number) => boolean
  slots?: number
  now?: () => number
  staleMs?: number
} = {}): Promise<QualityGateQueueSnapshot> {
  const slots = deps.slots ?? await readQualityGateSlots(admissionRoot(deps.rootDir))
  const empty: QualityGateQueueSnapshot = { slots, owners: [], waiters: [] }
  const now = deps.now ?? Date.now
  const staleMs = deps.staleMs ?? QUALITY_GATE_ADMISSION_STALE_MS
  const isProcessAlive = recordLiveness(deps.isProcessAlive ?? processIsAlive, currentPidNamespace(), now, staleMs)
  const root = admissionRoot(deps.rootDir)
  try {
    const owners: QualityGateQueueEntry[] = []
    for (const { path } of await listSlotOwnerFiles(root)) {
      const owner = await readJson<AdmissionOwner>(path)
      if (!isTicketShape(owner) || !Number.isFinite(owner.acquiredAt)) continue
      if (ownerIsStale(owner, now(), staleMs, isProcessAlive)) continue
      owners.push(queueEntry(owner))
    }
    const waiters: AdmissionTicket[] = []
    for (const entry of await readdir(root)) {
      if (!entry.startsWith('waiter-') || !entry.endsWith('.json')) continue
      const ticket = await readJson<AdmissionTicket>(join(root, entry))
      if (!isTicketShape(ticket) || !isProcessAlive(ticket.pid, ticket.pidNs, ticket.createdAt)) continue
      waiters.push(ticket)
    }
    waiters.sort((left, right) => left.createdAt - right.createdAt
      || String(left.ticketId).localeCompare(String(right.ticketId)))
    const lastAdmitted = await readJson<{ at?: number }>(join(root, QUALITY_GATE_LAST_ADMITTED_FILE))
    const lastAdmittedAt = Number.isFinite(lastAdmitted?.at) ? lastAdmitted!.at : undefined
    return {
      slots,
      owners,
      waiters: waiters.map(queueEntry),
      ...(lastAdmittedAt !== undefined ? { lastAdmittedAt } : {}),
    }
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return empty
    return { ...empty, readError: error instanceof Error ? error.message : String(error) }
  }
}

function queueBlocker(ticket: AdmissionTicket): QualityGateQueueBlocker {
  return {
    gateName: ticket.gateName,
    ...(ticket.issueId ? { issueId: ticket.issueId } : {}),
    workspacePath: ticket.workspacePath,
  }
}

/** PAN-6448: `head` is true when every waiter ahead is hopeless, so this waiter takes the head's role. */
type QueueJudgement =
  | { block: QueueWaitReason }
  /** PAN-7382: `passes` is the reason to keep our place after all when the CPU is unpressured: a waiter ahead starts then. */
  | { block: null; head: boolean; passes: QueueWaitReason | null }

/** PAN-7382: which kinds of gate hold a slot. */
interface RunningKinds { short: boolean; long: boolean }

function runningKinds(owners: readonly AdmissionOwner[]): RunningKinds {
  return { short: owners.some((owner) => owner.short), long: owners.some((owner) => !owner.short) }
}

/** Memory facts one poll shares between its own rule and its judgement of the waiters ahead. */
interface PollMemory {
  memory: QualityGateMemorySample
  reservationsBytes: number
  /** PAN-6448: live owners' observed tree RSS, which they give back on exit. */
  drainableBytes: number
  softReserveBytes: number
  hardReserveBytes: number
  queueBlockedSince: number | null
}

export async function acquireQualityGateAdmission(
  request: QualityGateAdmissionRequest,
  deps: QualityGateAdmissionDeps = {},
): Promise<QualityGateAdmissionHandle> {
  const root = admissionRoot(deps.rootDir)
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? delay
  const pid = deps.pid ?? process.pid
  // PAN-6580: take the queue position before the first await. Taken after
  // `await mkdir`, two acquisitions started in order in one millisecond could
  // queue reversed, because concurrent mkdir calls complete in either order.
  const createdAt = now()
  const ticketId = `${String(createdAt).padStart(16, '0')}-${String(pid).padStart(10, '0')}-${String(ticketSequence++).padStart(6, '0')}`
  const samplePressure = deps.samplePressure ?? ((psi: number) => sampleQualityGatePressure(sleep, readCpuPsi, psi))
  const pollMs = deps.pollMs ?? QUALITY_GATE_ADMISSION_POLL_MS
  const settleMs = deps.settleMs ?? QUALITY_GATE_ADMISSION_SETTLE_MS
  const staleMs = deps.staleMs ?? QUALITY_GATE_ADMISSION_STALE_MS
  const pidNs = 'pidNs' in deps ? deps.pidNs : currentPidNamespace() // PAN-5754 D-17
  const isProcessAlive = recordLiveness(deps.isProcessAlive ?? processIsAlive, pidNs, now, staleMs)
  const tornGraceMs = deps.tornGraceMs ?? QUALITY_GATE_ADMISSION_TORN_GRACE_MS
  const headBypassMs = deps.headBypassMs ?? QUALITY_GATE_HEAD_BYPASS_MS
  /** PAN-7471: read again per full poll, so a changed setting reaches waiters already queued. */
  const settings = createGateSettings({
    slots: Number.isInteger(deps.slots) && deps.slots! >= 1 ? deps.slots : undefined,
    psiStartAvg10: deps.psiStartAvg10,
    cpuBypassMs: deps.cpuBypassMs,
    softReserveBytes: deps.softReserveBytes,
    hardReserveBytes: deps.hardReserveBytes,
  }, { root, warn: deps.warn })
  /** PAN-7218: a judge refreshes the board every poll, except while it settles into a slot. */
  const boardStaleMs = 3 * pollMs + settleMs + 500
  const boardReader = (at: number) => ({ ticketId, pidNs, now: at, boardStaleMs, isProcessAlive })
  const maxWaitMs = deps.maxWaitMs
  const footprintKey = request.footprintKey
  const sampleMemory = deps.sampleMemory ?? sampleProcMemory
  const readTreeRssBytes = deps.readTreeRssBytes ?? ((treePid: number) => readProcessTreeRssBytes(treePid))
  const readFootprintEstimate = deps.readFootprintEstimate ?? ((key: string) => readGateFootprintEstimate(key, root))
  const readIsShort = deps.readIsShort ?? ((key: string) => readGateIsShort(key, root))

  await mkdir(root, { recursive: true })
  await settings.refresh(async () => goodBoardSlots(await readQueueBoard(root), boardReader(createdAt)))
  const ticket: AdmissionTicket = {
    ...request,
    ticketId,
    pid,
    ...(pidNs !== undefined ? { pidNs } : {}),
    createdAt,
    admissionVersion: ADMISSION_TICKET_VERSION,
    followsBoard: true,
    ...(footprintKey ? { footprintBytes: await readFootprintEstimate(footprintKey) } : {}),
  }
  const ownTicketPath = ticketPath(root, ticketId)

  /** The ticket on disk lags `ticket` until a write succeeds; the loop retries every poll. */
  let ticketDirty = false
  const persistTicket = async (): Promise<void> => {
    try {
      await replaceFile(ownTicketPath, ticket)
      ticketDirty = false
    } catch {
      ticketDirty = true
    }
  }
  /** Start or clear our memory-block clock (head polls only), writing it to the ticket for the waiters behind. */
  const setMemoryBlocked = async (blocked: boolean): Promise<void> => {
    const since = blocked ? ticket.memoryBlockedSince ?? now() : undefined
    if (since !== ticket.memoryBlockedSince) {
      ticket.memoryBlockedSince = since
      ticketDirty = true
    }
    if (ticketDirty) await persistTicket()
    if (since != null) await markQueueMemoryBlocked(root, since)
  }
  /** PAN-5520: start our CPU-block clock as head. */
  const markCpuBlocked = async (): Promise<void> => {
    if (ticket.cpuBlockedSince == null) {
      ticket.cpuBlockedSince = now()
      ticketDirty = true
    }
    if (ticketDirty) await persistTicket()
  }
  /** PAN-5520, PAN-7382: this head has waited for CPU past the bound. */
  const cpuBoundOver = (waiter: AdmissionTicket, bypassMs: number): boolean =>
    waiter.cpuBlockedSince != null && now() - waiter.cpuBlockedSince > bypassMs
  /** PAN-6448: a waiter that is not the head drops its CPU clock. */
  const clearCpuBlocked = async (): Promise<void> => {
    if (ticket.cpuBlockedSince == null) return
    ticket.cpuBlockedSince = undefined
    ticketDirty = true
    await persistTicket()
  }
  /** Older-version peers first seen "fitting" with a slot free, by ticket id (PAN-5285). */
  let legacyFitSince = new Map<string, number>()
  const ticketCache: TicketCache<AdmissionTicket> = new Map()
  let waiters: AdmissionTicket[] = []
  let queuedAt = createdAt
  /** This poll's estimates by footprint key, so waiters of one kind cost one read. */
  let estimates = new Map<string, Promise<number>>()
  const estimateOf = (key: string): Promise<number> => {
    let estimate = estimates.get(key)
    if (!estimate) estimates.set(key, estimate = readFootprintEstimate(key))
    return estimate
  }
  /** PAN-7382: this poll's answers by key, like the estimates. */
  let shortKeys = new Map<string, Promise<boolean>>()
  const isShort = async ({ footprintKey: key, admissionVersion }: AdmissionTicket): Promise<boolean> => {
    if (!key || (admissionVersion ?? 0) < SHORT_GATE_VERSION) return false
    let short = shortKeys.get(key)
    if (!short) shortKeys.set(key, short = readIsShort(key))
    return short
  }

  let reportedKey: string | null = null
  let reportedAt = 0
  let lastWaitKind: QualityGateWaitReason['kind'] | null = null
  let waitingSince = 0
  let lastMemory: MemoryWaitReason | undefined
  /** PAN-7382: the wait by reason. Time up to a reason counts for the one before it, or for the first one. */
  const waits: GateWaits = {}
  let countedUntil = createdAt
  const countWait = (kind: QualityGateWaitReason['kind'] | null, until: number): void => {
    if (kind) waits[kind] = (waits[kind] ?? 0) + until - countedUntil
    countedUntil = until
  }
  /**
   * Called on every blocked poll. Reports the reason the first time, then a
   * changed reason at most once per QUALITY_GATE_WAIT_REPORT_MS (PAN-5285), and
   * records each reported reason in our ticket for status readers.
   */
  const notifyWaiting = async (reason: QualityGateWaitReason): Promise<void> => {
    if (reason.kind === 'memory') lastMemory = reason
    if (reason.kind !== lastWaitKind) {
      waitingSince = now()
      countWait(lastWaitKind ?? reason.kind, waitingSince)
    }
    lastWaitKind = reason.kind
    const key = reason.kind === 'queue'
      ? `queue:${reason.blocker?.gateName}:${reason.blocker?.workspacePath}:${reason.headAlone === true}`
      : reason.kind
    if (key === reportedKey) return
    if (reportedKey !== null && now() - reportedAt < QUALITY_GATE_WAIT_REPORT_MS) return
    reportedKey = key
    reportedAt = now()
    ticket.wait = { since: waitingSince, reason }
    await persistTicket()
    try {
      deps.onWaiting?.(reason)
    } catch {
      // A listener must never break admission.
    }
  }

  const readPollMemory = async (owners: AdmissionOwner[]): Promise<PollMemory | 'unknown' | null> => {
    const memory = await readMemory(sampleMemory)
    if (!memory || memory === 'unknown') return memory
    const { softReserveBytes, hardReserveBytes } = settings.current
    const { reservationsBytes, drainableBytes } = await sumOwnerMemory(owners, readTreeRssBytes)
    const reserves = { softReserveBytes, hardReserveBytes }
    return { memory, reservationsBytes, drainableBytes, ...reserves, queueBlockedSince: await readQueueMemoryBlockedSince(root) }
  }
  const verdictFor = (poll: PollMemory, estimateBytes: number): MemoryHeadroomVerdict => evaluateMemoryHeadroom({
    ...poll.memory,
    softReserveBytes: poll.softReserveBytes,
    estimateBytes,
    reservationsBytes: poll.reservationsBytes,
  })
  const memoryReason = (poll: PollMemory, verdict: MemoryHeadroomVerdict): MemoryWaitReason => ({
    kind: 'memory',
    memAvailableBytes: poll.memory.memAvailableBytes,
    reservationsBytes: poll.reservationsBytes,
    footprintBytes: verdict.footprintBytes,
    softReserveBytes: poll.softReserveBytes,
  })
  /**
   * Alone, the gate would still leave the hard reserve free. Its footprint is
   * clamped to what the host could give it above the hard reserve, not the
   * soft reserve, so a large estimate is never under-counted.
   */
  const fitsAlone = (poll: PollMemory, estimateBytes: number): boolean => fitsAloneAboveHardReserve({
    memAvailableBytes: poll.memory.memAvailableBytes,
    memTotalBytes: poll.memory.memTotalBytes,
    hardReserveBytes: poll.hardReserveBytes,
    estimateBytes,
  }).ok
  /** PAN-6448: alone, once every live owner finished, the gate would still leave the hard reserve free. */
  const fitsOnceDrained = (poll: PollMemory, estimateBytes: number): boolean => fitsAloneOnceDrained({
    memAvailableBytes: poll.memory.memAvailableBytes,
    memTotalBytes: poll.memory.memTotalBytes,
    hardReserveBytes: poll.hardReserveBytes,
    estimateBytes,
    drainableBytes: poll.drainableBytes,
  })
  /**
   * Why we must keep our place behind `ahead`, or null when we may pass all of
   * them: each is blocked on memory and the head is not due to run alone. A
   * head whose memory block has outlasted the bound is due while it would fit
   * alone once the live owners finish (draining the slots is what lets it
   * start). A head that would not fit even then is passed (PAN-6448), and
   * the first waiter behind only such heads is due by the same rule. Called
   * only while a slot is free. PAN-7382: with `passesLong`, the caller also
   * passes long waiters that fit, because the running long gate holds them.
   */
  const queueBlock = async (
    ahead: AdmissionTicket[],
    poll: PollMemory | null,
    passesLong: boolean,
    cpuBypassMs: number,
  ): Promise<QueueJudgement> => {
    const position = ahead.length
    const keepPlace = (blocker: AdmissionTicket, headAlone = false): QueueWaitReason => ({
      kind: 'queue',
      position,
      blocker: queueBlocker(blocker),
      ...(headAlone ? { headAlone } : {}),
    })
    if (!poll) return { block: keepPlace(ahead[0]!) }
    let allHopeless = true
    let passes: QueueWaitReason | null = null
    for (const peer of ahead) {
      if (!peer.footprintKey) return { block: keepPlace(peer) }
      // Older tickets are judged by the estimate they froze at enqueue, as they judge themselves.
      const estimate = peer.admissionVersion ? await estimateOf(peer.footprintKey) : peer.footprintBytes ?? 0
      const verdict = verdictFor(poll, estimate)
      if (verdict.ok) {
        // A head past its bound starts by itself; passing it could take the slot it needs.
        if (passesLong && (peer.admissionVersion ?? 0) >= SHORT_GATE_VERSION && !cpuBoundOver(peer, cpuBypassMs) && !await isShort(peer)) {
          passes ??= keepPlace(peer)
          allHopeless = false
          continue
        }
        if (peer.admissionVersion) return { block: keepPlace(peer) }
        // An older peer that fits with a slot free would have started; past the grace, it is stuck on its frozen numbers.
        const since = legacyFitSince.get(peer.ticketId) ?? now()
        legacyFitSince.set(peer.ticketId, since)
        if (now() - since <= QUALITY_GATE_LEGACY_FIT_GRACE_MS) return { block: keepPlace(peer) }
        allHopeless = false
        continue
      }
      legacyFitSince.delete(peer.ticketId)
      // D7: a peer from an older checkout is never hopeless; it ends the effective-head chain.
      const hopeless = !!peer.admissionVersion && !fitsOnceDrained(poll, estimate)
      const queueSince = (peer.admissionVersion ?? 0) >= QUEUE_MEMORY_CLOCK_VERSION ? poll.queueBlockedSince : null
      if (allHopeless && !hopeless && peer.admissionVersion && memoryBlockOutlasts(headBypassMs, now(), peer.memoryBlockedSince, queueSince)) {
        return { block: keepPlace(peer, true) }
      }
      if (!hopeless) allHopeless = false
    }
    return { block: null, head: allHopeless, passes }
  }

  /** PAN-5285: a due head starts alone once the slots are empty, as long as it would leave the hard reserve free. */
  const mayStartAlone = (waiter: AdmissionTicket, estimateBytes: number, head: boolean, poll: PollMemory, taken: number): boolean =>
    head && taken === 0 && memoryBlockOutlasts(headBypassMs, now(), waiter.memoryBlockedSince, poll.queueBlockedSince)
      && fitsAlone(poll, estimateBytes)

  /**
   * PAN-7218: what each waiter's own full poll would do now that a slot is free. A waiter that
   * could start, or whose clocks or the queue's memory marker need a change, must act; for any
   * other the poll would only report the wait reason given here.
   */
  const judgeQueue = async (poll: PollMemory | null, taken: number, shortMayPass: boolean, cpuBypassMs: number): Promise<QueueWords> => {
    const words: QueueWords = {}
    /** The first block found holds everyone behind it too; PAN-7382: everyone who may pass the same waiters. */
    const blocks = new Map<boolean, QueueWaitReason>()
    for (const [position, waiter] of waiters.entries()) {
      const { memoryBlockedSince, cpuBlockedSince } = waiter
      let head = position === 0
      const passesLong = shortMayPass && await isShort(waiter)
      if (position > 0 && !blocks.has(passesLong)) {
        const judged = await queueBlock(waiters.slice(0, position), poll, passesLong, cpuBypassMs)
        if (judged.block) blocks.set(passesLong, judged.block)
        head = judged.block === null && judged.head
      }
      const shared = blocks.get(passesLong)
      if (shared) {
        words[waiter.ticketId] = memoryBlockedSince != null || cpuBlockedSince != null ? 'act' : { ...shared, position }
        continue
      }
      const estimate = waiter.footprintKey && poll ? await estimateOf(waiter.footprintKey) : null
      const verdict = estimate != null ? verdictFor(poll!, estimate) : null
      const settled = verdict && !verdict.ok
        && !mayStartAlone(waiter, estimate!, head, poll!, taken)
        && (memoryBlockedSince != null) === head
        && (head ? poll!.queueBlockedSince != null : cpuBlockedSince == null)
      words[waiter.ticketId] = settled ? memoryReason(poll!, verdict) : 'act'
    }
    return words
  }

  await publishExclusive(ownTicketPath, ticket)
  queuedAt = now()

  try {
    for (;;) {
      if (maxWaitMs != null && now() - createdAt > maxWaitMs) {
        // PAN-6448: a waiter still holding the head's memory clock timed out on memory, whatever its
        // last poll saw: passers may fill the slots of a hopeless head, and its callers must refuse it.
        const memoryBlocked = ticket.memoryBlockedSince != null && lastMemory != null
        const kind = memoryBlocked ? 'memory' : lastWaitKind
        throw new QualityGateAdmissionTimeoutError(maxWaitMs, kind, kind === 'memory' ? lastMemory : undefined)
      }

      // PAN-7218: hear the judge first; only a waiter that must act goes on to the full poll.
      const at = now()
      const board = await readQueueBoard<QualityGateWaitReason>(root)
      const boardSlots = (): number | undefined => goodBoardSlots(board, boardReader(at))
      if (settings.failed) await settings.refresh(boardSlots) // PAN-7471: on every poll until a read succeeds
      const heard = hearBoard(board, { ...boardReader(at), slots: settings.current.slots, queuedAt })
      if (typeof heard === 'object') await notifyWaiting(heard.reason)
      const self = { judge: ticketId, pid, pidNs }
      const lost = heard === 'judge' && board?.judge !== ticketId
        && !await claimQueueBoard(root, board, { ...self, at, legacyFitSince: board?.legacyFitSince })
      if (typeof heard === 'object' || heard === 'wait' || lost) {
        await sleep(pollMs)
        continue
      }
      await settings.refresh(boardSlots)
      const { slots } = settings.current
      if (board) legacyFitSince = new Map(Object.entries(board.legacyFitSince ?? {}))
      estimates = new Map()
      shortKeys = new Map()

      waiters = await listLiveTickets(root, isProcessAlive, tornGraceMs, ticketCache)
      const position = waiters.findIndex((waiter) => waiter.ticketId === ticketId)
      if (position < 0) {
        // D15: another poller deleted our ticket; republish it to keep our FIFO place.
        try {
          await publishExclusive(ownTicketPath, ticket)
        } catch (error) {
          if (!isErrnoException(error) || error.code !== 'EEXIST') throw error
        }
        queuedAt = now()
        await sleep(pollMs)
        continue
      }

      let reclaimed = false
      const taken = new Set<number>()
      const liveOwners: AdmissionOwner[] = []
      for (const { slot, path } of await listSlotOwnerFiles(root)) {
        const observed = await readJson<AdmissionOwner>(path)
        if (observed) {
          if (ownerIsStale(observed, now(), staleMs, isProcessAlive)) {
            await clearStaleOwner(root, slot, observed, now, staleMs, isProcessAlive)
            reclaimed = true
          } else {
            taken.add(slot)
            liveOwners.push(observed)
          }
          continue
        }
        // D14: a torn slot file may be an old-version process mid-write; it holds
        // the slot until it outlives the torn grace, then it is cleared.
        const ageMs = await fileAgeMs(path)
        if (ageMs == null) continue
        if (ageMs > tornGraceMs) {
          await clearStaleOwner(root, slot, null, now, staleMs, isProcessAlive)
          reclaimed = true
        } else {
          taken.add(slot)
        }
      }
      // PAN-7218: the first waiter also takes the role from a judge behind it.
      const judging = heard === 'judge' || (position === 0 && board?.pidNs === pidNs)
      const publishWords = (words: QueueWords): Promise<void> => publishQueueBoard(root, {
        ...self,
        at,
        taken: taken.size,
        slots,
        ...(settings.failed ? {} : { slotsRead: true }),
        records: countNamespaces([...liveOwners, ...waiters]),
        words,
        legacyFitSince: Object.fromEntries(legacyFitSince),
      })
      const wordsBy = (reasonAt: (index: number) => QualityGateWaitReason): QueueWords =>
        Object.fromEntries(waiters.map((waiter, index) => [waiter.ticketId, reasonAt(index)]))
      // `taken` counts every slot file, so a held slot above a lowered N still counts (D3).
      if (reclaimed || taken.size >= slots) {
        if (taken.size >= slots) {
          const fullReason = (index: number): QualityGateWaitReason =>
            index === 0 ? { kind: 'slots' } : { kind: 'queue', position: index, blocker: queueBlocker(waiters[0]!) }
          if (judging) await publishWords(wordsBy(fullReason))
          await notifyWaiting(fullReason(position))
        }
        await sleep(pollMs)
        continue
      }

      // PAN-5285: re-read the estimate every poll, so a corrected footprint file unblocks a queued waiter.
      if (footprintKey) ticket.footprintBytes = await estimateOf(footprintKey)
      const reading = footprintKey || position > 0 ? await readPollMemory(liveOwners) : null
      if (reading === 'unknown' && taken.size > 0) {
        if (judging) await publishWords(wordsBy(() => ({ kind: 'slots' })))
        await notifyWaiting({ kind: 'slots' }) // PAN-7076: neither none nor plenty, so not beside another gate
        await sleep(pollMs)
        continue
      }
      const poll = reading === 'unknown' ? null : reading
      const cpu = settings.current
      const running = runningKinds(liveOwners)
      if (taken.size > liveOwners.length) running.long = true // D14: a torn slot file is a gate we know nothing about
      const shortMayPass = running.long && !running.short
      if (judging) await publishWords(await judgeQueue(poll, taken.size, shortMayPass, cpu.cpuBypassMs))
      const short = await isShort(ticket)
      const ownVerdict = footprintKey && poll ? verdictFor(poll, ticket.footprintBytes!) : null
      let alone = false
      // PAN-6448: the first waiter behind only hopeless waiters takes the head's role.
      let head = position === 0
      let passes: QueueWaitReason | null = null
      if (position > 0) {
        const judged = await queueBlock(waiters.slice(0, position), poll, shortMayPass && short, cpu.cpuBypassMs)
        if (judged.block) {
          if (ticket.memoryBlockedSince != null) await setMemoryBlocked(false) // FR-7
          await clearCpuBlocked()
          await notifyWaiting(judged.block)
          await sleep(pollMs)
          continue
        }
        head = judged.head
        passes = judged.passes
        if (!head) await clearCpuBlocked()
      }
      if (ownVerdict) await setMemoryBlocked(head && !ownVerdict.ok)
      else if (!head && ticket.memoryBlockedSince != null) await setMemoryBlocked(false) // FR-7
      if (ownVerdict && !ownVerdict.ok) {
        alone = mayStartAlone(ticket, ticket.footprintBytes!, head, poll!, taken.size)
        if (!alone) {
          await notifyWaiting(memoryReason(poll!, ownVerdict))
          await sleep(pollMs)
          continue
        }
      }

      // PAN-7382: without a gate of our kind beside us, CPU pressure does not matter.
      // PAN-5520: with one, a head blocked on CPU for longer than the bound starts too, without
      // sampling again, so a flapping sample cannot hold it.
      const sameKindRuns = short ? running.short : running.long
      const cpuBypassed = sameKindRuns && head && cpuBoundOver(ticket, cpu.cpuBypassMs)
      const pressure = (sameKindRuns && !cpuBypassed) || passes ? await samplePressure(cpu.psiStartAvg10) : null
      if (passes && !pressure?.pressured) {
        await notifyWaiting(passes)
        await sleep(pollMs)
        continue
      }
      if (sameKindRuns && pressure?.pressured) {
        if (head) await markCpuBlocked()
        await notifyWaiting({ kind: 'cpu', sample: pressure })
        await sleep(pollMs)
        continue
      }

      // taken.size < slots guarantees a free index below `slots`.
      let slot = 0
      while (taken.has(slot)) slot++
      const path = slotOwnerPath(root, slot)
      const baseline = footprintKey ? await readTreeRssBytes(pid).catch(() => null) : null
      const owner: AdmissionOwner = {
        ...ticket,
        wait: undefined,
        memoryBlockedSince: undefined,
        cpuBlockedSince: undefined,
        acquiredAt: now(),
        ...(baseline != null ? { rssBaselineBytes: baseline } : {}),
        ...(alone ? { admittedAlone: true } : {}),
        ...(cpuBypassed ? { cpuBypassed: true } : {}),
        ...(short ? { short: true } : {}),
      }
      try {
        await publishExclusive(path, owner)
      } catch (error) {
        if (isErrnoException(error) && error.code === 'EEXIST') {
          if (!await readJson<AdmissionOwner>(path)) {
            await clearStaleOwner(root, slot, null, now, staleMs, isProcessAlive)
          }
          await sleep(pollMs)
          continue
        }
        throw error
      }

      await sleep(settleMs)
      await settings.refresh(boardSlots)
      const others: AdmissionOwner[] = []
      for (const { path: otherPath } of await listSlotOwnerFiles(root)) {
        const other = await readJson<AdmissionOwner>(otherPath)
        if (other && other.ticketId !== ticketId && !ownerIsStale(other, now(), staleMs, isProcessAlive)) others.push(other)
      }
      // PAN-7382: only a gate of our kind that took its slot before us counts, so of two that start at once one stays.
      const startedBefore = others.some((other) => Boolean(other.short) === short
        && (other.acquiredAt - owner.acquiredAt || other.ticketId.localeCompare(ticketId)) < 0)
      const settledPressure = startedBefore && !cpuBypassed ? await samplePressure(cpu.psiStartAvg10) : null
      if (settledPressure?.pressured) {
        if (head) await markCpuBlocked()
        await notifyWaiting({ kind: 'cpu', sample: settledPressure })
        if (sameOwner(await readJson<AdmissionOwner>(path), owner)) {
          await unlinkIfExists(path)
        }
        await sleep(pollMs)
        continue
      }

      if (footprintKey) {
        // FR-10: re-check memory against the other live owners after settling.
        // PAN-5285: a head admitted alone skips the soft-reserve rule, which it already
        // failed, but re-checks the hard reserve with fresh memory and reserves, and gives
        // the slot back if that now fails or another gate joined it.
        const footprintBytes = owner.footprintBytes ?? 0
        const settledReading = await readPollMemory(others)
        const settledPoll = settledReading === 'unknown' ? null : settledReading
        const settledVerdict = settledPoll ? verdictFor(settledPoll, footprintBytes) : null
        const failed = alone || settledReading === 'unknown'
          ? others.length > 0 || (settledPoll != null && !fitsAlone(settledPoll, footprintBytes))
          : settledVerdict != null && !settledVerdict.ok
        if (failed) {
          if (settledPoll && settledVerdict) await notifyWaiting(memoryReason(settledPoll, settledVerdict))
          if (sameOwner(await readJson<AdmissionOwner>(path), owner)) await unlinkIfExists(path)
          await sleep(pollMs)
          continue
        }
      }

      await unlinkIfExists(ownTicketPath)
      await handOverQueueBoard(root, ticket, waiters, now())
      // PAN-5621: best-effort; the starvation module's episode rule tolerates a missing or stale marker.
      // PAN-7471: a guessed slot count is never stored as the last one read.
      const marker = { at: owner.acquiredAt, ...(settings.source === 'default' ? {} : { slots: settings.current.slots }) }
      await replaceFile(join(root, QUALITY_GATE_LAST_ADMITTED_FILE), marker).catch(() => undefined)
      // PAN-7146: the first waiter fits above the soft reserve; a gate that passed a blocked one proves nothing.
      if (position === 0 && ownVerdict?.ok) await clearQueueMemoryBlock(root)
      countWait(lastWaitKind, owner.acquiredAt)
      let released = false
      return {
        admittedAt: new Date(owner.acquiredAt).toISOString(),
        slot,
        slots,
        footprintBytes: owner.footprintBytes ?? 0,
        admittedAlone: alone,
        cpuBypassed,
        async recordPeak(peakBytes: number) {
          if (!footprintKey) return
          try {
            await recordGateFootprintPeak(footprintKey, peakBytes, root, now, now() - owner.acquiredAt)
          } catch {
            // D12: recording is best-effort.
          }
        },
        async release() {
          if (released) return
          released = true
          const releasedAt = now()
          if (sameOwner(await readJson<AdmissionOwner>(path), owner)) {
            await unlinkIfExists(path)
          }
          await appendGateLog(root, gateLogEntry(request, createdAt, owner.acquiredAt, releasedAt, waits, settings.slotsUsed)) // PAN-7338
        },
      }
    }
  } catch (error) {
    await unlinkIfExists(ownTicketPath)
    await handOverQueueBoard(root, ticket, waiters, now())
    if (error instanceof QualityGateAdmissionTimeoutError) {
      const gaveUpAt = now()
      countWait(lastWaitKind, gaveUpAt)
      await appendGateLog(root, gateLogEntry(request, createdAt, gaveUpAt, gaveUpAt, waits, settings.slotsUsed)) // PAN-7338
    }
    throw error
  }
}
