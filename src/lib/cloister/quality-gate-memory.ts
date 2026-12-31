import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { clearSinceMarker, readSinceMarker, writeSinceMarker } from './quality-gate-admission-files.js'
import { readQualityGateSettings } from './quality-gate-settings.js'

/**
 * Memory arithmetic for quality-gate admission (PAN-5248).
 *
 * A gate's footprint estimate is the largest of its last recorded peak RSS
 * values (D5), stored one file per footprint key under
 * `<admissionRoot>/footprints/` (D8). A waiter may start only while
 * MemAvailable minus the live owners' reservations and its own footprint
 * stays at or above the governor's soft reserve (FR-2, NFR-3), except a head
 * admitted alone (PAN-5285), which needs only the hard reserve. An owner's
 * reservation is the part of its footprint it has not allocated yet (D4).
 * PAN-7146: also holds the queue's memory marker.
 * PAN-7382: each peak also carries how long the run took, for {@link readGateIsShort}.
 * PAN-6116: a typecheck key also keeps the largest peak of the last 7 days.
 *
 * Kept free of memory-governor.ts and runaway-process-patrol.ts (NFR-6):
 * the tsc wrapper and the Vitest globalSetup load it.
 */

const GiB = 1024 ** 3

export const DEFAULT_GATE_FOOTPRINT_BYTES = 2.5 * GiB
export const GATE_FOOTPRINT_HISTORY = 5
/** PAN-7382: a gate is short when each known run time among its last {@link GATE_FOOTPRINT_HISTORY} runs is below this. */
export const SHORT_GATE_MS = 30_000
const SHORT_GATE_MIN_RUNS = 3
/** PAN-6116: how long a typecheck key keeps its largest peak beyond the newest 5. */
const TYPECHECK_PEAK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

interface FootprintPeak {
  bytes: number
  at: number
  /** PAN-7382: absent on runs from older checkouts, which keep the field of the entries they rewrite. */
  ranMs?: number
}

interface FootprintFile {
  key: string
  peaks: FootprintPeak[]
}

let tempSequence = 0

export function footprintStoreDir(admissionRoot: string): string {
  return join(admissionRoot, 'footprints')
}

function footprintFileName(key: string): string {
  return `${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`
}

function isValidPeak(peak: unknown): peak is FootprintPeak {
  const candidate = peak as Partial<FootprintPeak> | null
  return typeof candidate?.bytes === 'number' && Number.isFinite(candidate.bytes) && candidate.bytes > 0
}

/** A lane alone, the verification gate, or `npm run typecheck`. */
function isTypecheckKey(key: string): boolean {
  return key.startsWith('tsc:') || key.startsWith('gate:typecheck:') || key === 'chain:typecheck'
}

/**
 * PAN-6116: an incremental run needs far less memory than one from scratch, and
 * which one a waiter will be is unknown before it starts. So the largest recent
 * typecheck peak (the newest of equals) takes the oldest of the newest 5 places.
 */
function retainedPeaks(key: string, peaks: FootprintPeak[], now: number): FootprintPeak[] {
  const newest = peaks.slice(-GATE_FOOTPRINT_HISTORY)
  if (!isTypecheckKey(key)) return newest
  const recent = peaks.filter((peak) => now - peak.at <= TYPECHECK_PEAK_RETENTION_MS)
  const largest = recent.reduce<FootprintPeak | undefined>(
    (best, peak) => (best && best.bytes > peak.bytes ? best : peak),
    undefined,
  )
  return largest && !newest.includes(largest) ? [largest, ...newest.slice(1)] : newest
}

/** Stored peaks for `key`, oldest first; an absent, torn or foreign file reads as none. */
async function readPeaks(key: string, admissionRoot: string): Promise<FootprintPeak[]> {
  try {
    const parsed = JSON.parse(
      await readFile(join(footprintStoreDir(admissionRoot), footprintFileName(key)), 'utf8'),
    ) as Partial<FootprintFile>
    if (parsed.key !== key || !Array.isArray(parsed.peaks)) return []
    return parsed.peaks.filter(isValidPeak)
  } catch {
    return []
  }
}

/** Largest of the last recorded peaks for `key`, or the default when none exist. */
export async function readGateFootprintEstimate(key: string, admissionRoot: string): Promise<number> {
  const peaks = await readPeaks(key, admissionRoot)
  if (peaks.length === 0) return DEFAULT_GATE_FOOTPRINT_BYTES
  return Math.max(...peaks.map((peak) => peak.bytes))
}

/** PAN-7382: is `key` known to be short: at least 3 known run times among its last runs, every one under 30 s? */
export async function readGateIsShort(key: string, admissionRoot: string): Promise<boolean> {
  const runs = (await readPeaks(key, admissionRoot)).flatMap(({ ranMs }) => (typeof ranMs === 'number' ? [ranMs] : []))
  return runs.length >= SHORT_GATE_MIN_RUNS && runs.every((ranMs) => ranMs < SHORT_GATE_MS)
}

/**
 * Append one peak for `key`, keeping the newest {@link GATE_FOOTPRINT_HISTORY}
 * (typecheck keys: see {@link retainedPeaks}).
 * Written to a temp file in the same directory, then renamed over the target;
 * two writers racing on one key may lose one peak (accepted, D8).
 */
export async function recordGateFootprintPeak(
  key: string,
  peakBytes: number,
  admissionRoot: string,
  now: () => number = Date.now,
  ranMs?: number,
): Promise<void> {
  if (!Number.isFinite(peakBytes) || peakBytes <= 0) return
  const dir = footprintStoreDir(admissionRoot)
  await mkdir(dir, { recursive: true })
  const at = now()
  const peaks = retainedPeaks(
    key,
    [...(await readPeaks(key, admissionRoot)), { bytes: peakBytes, at, ...(ranMs != null ? { ranMs } : {}) }],
    at,
  )
  const name = footprintFileName(key)
  const tempPath = join(dir, `.tmp-${process.pid}-${tempSequence++}-${name}`)
  const body: FootprintFile = { key, peaks }
  try {
    await writeFile(tempPath, JSON.stringify(body))
    await rename(tempPath, join(dir, name))
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

export interface QualityGateMemorySample {
  memAvailableBytes: number
  memTotalBytes: number
}

export async function sampleProcMemory(): Promise<QualityGateMemorySample | 'unknown' | null> {
  const { readProcMemory } = await import('../../dashboard/server/services/proc-memory.js')
  const { memAvailable, memTotal } = await readProcMemory()
  return memAvailable === null ? 'unknown' : { memAvailableBytes: memAvailable, memTotalBytes: memTotal }
}

/** NFR-2: an unreadable or zero MemAvailable skips the memory rule. PAN-7076: `unknown` runs gates one at a time. */
export async function readMemory(
  sample: () => Promise<QualityGateMemorySample | 'unknown' | null>,
): Promise<QualityGateMemorySample | 'unknown' | null> {
  try {
    const memory = await sample()
    if (memory === 'unknown') return memory
    return memory && memory.memAvailableBytes > 0 ? memory : null
  } catch {
    return null
  }
}

/** The gate's own MemAvailable read; null when unknown, unreadable or zero. */
export async function readQualityGateMemory(): Promise<QualityGateMemorySample | null> {
  const memory = await readMemory(sampleProcMemory)
  return memory === 'unknown' ? null : memory
}

/**
 * PAN-5285: `resources.governor_soft_reserve_gb` and `governor_hard_reserve_gb`
 * in bytes from one global-config read (D9), each falling back to its RAM-share
 * default. The hard reserve is the floor for a head admitted alone.
 */
export async function resolveGateReserveBytes(): Promise<{ softBytes: number; hardBytes: number }> {
  const { softReserveBytes, hardReserveBytes } = (await readQualityGateSettings()).settings
  return { softBytes: softReserveBytes, hardBytes: hardReserveBytes }
}

/** `resources.governor_soft_reserve_gb` in bytes (global config only, D9), or the RAM-share default. */
export async function resolveSoftReserveBytes(): Promise<number> {
  return (await resolveGateReserveBytes()).softBytes
}

export interface MemoryHeadroomInput {
  memAvailableBytes: number
  memTotalBytes: number
  softReserveBytes: number
  estimateBytes: number
  reservationsBytes: number
}

export interface MemoryHeadroomVerdict {
  ok: boolean
  /** The estimate clamped to what the host could ever offer (NFR-3). */
  footprintBytes: number
  /** MemAvailable left after reservations and this gate's footprint. */
  headroomBytes: number
}

/** FR-2: may a gate of `estimateBytes` start without pushing MemAvailable below the soft reserve? */
export function evaluateMemoryHeadroom(input: MemoryHeadroomInput): MemoryHeadroomVerdict {
  const footprintBytes = Math.min(input.estimateBytes, Math.max(0, input.memTotalBytes - input.softReserveBytes))
  const headroomBytes = input.memAvailableBytes - input.reservationsBytes - footprintBytes
  return { ok: headroomBytes >= input.softReserveBytes, footprintBytes, headroomBytes }
}

export interface FitsAloneInput {
  memAvailableBytes: number
  memTotalBytes: number
  hardReserveBytes: number
  estimateBytes: number
}

/**
 * PAN-5285 alone rule, shared with starvation detection (PAN-5621): admitted
 * alone, the gate must still leave the hard reserve free. The footprint is
 * clamped to what the host could give it above the hard reserve, so a large
 * estimate is never under-counted.
 */
export function fitsAloneAboveHardReserve(input: FitsAloneInput): { ok: boolean; footprintBytes: number } {
  const footprintBytes = Math.min(input.estimateBytes, Math.max(0, input.memTotalBytes - input.hardReserveBytes))
  return { ok: input.memAvailableBytes - footprintBytes >= input.hardReserveBytes, footprintBytes }
}

/**
 * D4: memory a live owner has been promised but has not allocated yet. Growth
 * above its baseline counts as allocated; without a baseline or a tree read,
 * or with `fullReservation`, it reserves its whole footprint. Old-version
 * owners carry no footprint and reserve 0 (NFR-4).
 */
export function ownerReservationBytes(
  owner: { footprintBytes?: number; rssBaselineBytes?: number; fullReservation?: boolean },
  treeRssBytes: number | null,
): number {
  const footprint = owner.footprintBytes ?? 0
  if (owner.fullReservation || owner.rssBaselineBytes === undefined || treeRssBytes === null) return footprint
  return Math.max(0, footprint - Math.max(0, treeRssBytes - owner.rssBaselineBytes))
}

/** The owner fields the drain projection and reservations read (PAN-5248, PAN-6448). */
export interface OwnerMemoryFacts {
  pid: number
  footprintBytes?: number
  rssBaselineBytes?: number
  fullReservation?: boolean
}

/**
 * PAN-6448: memory a live owner is observed to use, which it gives back on
 * exit: its current tree RSS. A container gate's memory is outside the host
 * tree and its footprint is only a promise, so it counts 0, as does a tree
 * that cannot be read (NFR-3: under-counting only delays a head).
 */
export function ownerDrainableBytes(owner: OwnerMemoryFacts, treeRssBytes: number | null): number {
  if (owner.fullReservation || treeRssBytes === null) return 0
  return treeRssBytes
}

/** D4 + PAN-6448: live owners' reservations and drainable bytes from one tree read per owner (NFR-2). */
export async function sumOwnerMemory(
  owners: readonly OwnerMemoryFacts[],
  readTreeRssBytes: (pid: number) => Promise<number | null>,
): Promise<{ reservationsBytes: number; drainableBytes: number }> {
  let reservationsBytes = 0
  let drainableBytes = 0
  for (const owner of owners) {
    const treeRss = owner.fullReservation ? null : await readTreeRssBytes(owner.pid).catch(() => null)
    if (owner.footprintBytes) reservationsBytes += ownerReservationBytes(owner, treeRss)
    drainableBytes += ownerDrainableBytes(owner, treeRss)
  }
  return { reservationsBytes, drainableBytes }
}

/**
 * PAN-6448: would the gate fit alone above the hard reserve once every live
 * owner finished, counting only memory observed in use (NFR-3)?
 */
export function fitsAloneOnceDrained(input: FitsAloneInput & { drainableBytes: number }): boolean {
  return fitsAloneAboveHardReserve({
    memAvailableBytes: input.memAvailableBytes + input.drainableBytes,
    memTotalBytes: input.memTotalBytes,
    hardReserveBytes: input.hardReserveBytes,
    estimateBytes: input.estimateBytes,
  }).ok
}

/** PAN-7146: the queue's memory-pressure episode, `{"since": <epoch ms>}`, in the admission root. */
export const QUEUE_MEMORY_MARKER_FILE = 'memory-blocked-since.json'

/** When the queue's memory block began, or null when there is none or the marker is unreadable. Never throws. */
export function readQueueMemoryBlockedSince(root: string): Promise<number | null> {
  return readSinceMarker(join(root, QUEUE_MEMORY_MARKER_FILE))
}

/** Start the queue's memory block at `since` unless a valid one is recorded. Never throws. */
export function markQueueMemoryBlocked(root: string, since: number): Promise<void> {
  return writeSinceMarker(join(root, QUEUE_MEMORY_MARKER_FILE), since)
}

/** End the queue's memory block. Never throws. */
export function clearQueueMemoryBlock(root: string): Promise<void> {
  return clearSinceMarker(join(root, QUEUE_MEMORY_MARKER_FILE))
}

/** Has a memory block, counted from the earlier of the head's own clock and the queue's, outlasted the bound? */
export function memoryBlockOutlasts(boundMs: number, now: number, ownSince: number | undefined, queueSince: number | null): boolean {
  return now - Math.min(ownSince ?? Infinity, queueSince ?? Infinity) > boundMs
}
