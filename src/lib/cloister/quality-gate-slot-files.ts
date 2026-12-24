import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { isErrnoException, publishExclusive, readJson, unlinkIfExists } from './quality-gate-admission-files.js'
import { currentPidNamespace, type RecordLiveness } from './quality-gate-admission-pidns.js'

/** The slot owner files of the admission root, and how a stale one is reclaimed through its breaker file. */

/** The owner fields that identify a lease and its age. */
interface SlotOwner {
  ticketId: string
  pid: number
  pidNs?: string
  acquiredAt: number
}

interface AdmissionBreaker {
  pid: number
  acquiredAt: number
  pidNs?: string
}

const DEFAULT_QUALITY_GATE_SLOTS = 2

/**
 * Slot count from the global config only, so every workspace sharing the
 * machine-wide admission root sees the same limit (D5). Never throws: the
 * Vitest globalSetup runs without admission when acquire rejects.
 */
export async function resolveQualityGateSlots(): Promise<number> {
  try {
    const { loadGlobalConfigNoMigration } = await import('../config-yaml/load.js')
    const slots = (await loadGlobalConfigNoMigration()).config.resources.qualityGateSlots
    return Number.isInteger(slots) && slots >= 1 ? slots : DEFAULT_QUALITY_GATE_SLOTS
  } catch {
    return DEFAULT_QUALITY_GATE_SLOTS
  }
}

export function slotOwnerPath(root: string, slot: number): string {
  return join(root, slot === 0 ? 'owner.json' : `slot-${slot}.json`)
}

function slotBreakerPath(root: string, slot: number): string {
  return join(root, slot === 0 ? 'owner.break' : `slot-${slot}.break`)
}

/** Canonical slot owner files only; aliases such as `slot-0.json` or `slot-01.json` are not slots (D6a). */
export async function listSlotOwnerFiles(root: string): Promise<{ slot: number; path: string }[]> {
  const files: { slot: number; path: string }[] = []
  for (const entry of await readdir(root)) {
    if (entry === 'owner.json') {
      files.push({ slot: 0, path: join(root, entry) })
      continue
    }
    const slot = Number(/^slot-([1-9]\d*)\.json$/.exec(entry)?.[1])
    if (Number.isSafeInteger(slot)) files.push({ slot, path: join(root, entry) })
  }
  return files
}

export function sameOwner(left: SlotOwner | null, right: SlotOwner): boolean {
  return left?.ticketId === right.ticketId
    && left.pid === right.pid
    && left.acquiredAt === right.acquiredAt
}

export function ownerIsStale(
  owner: SlotOwner,
  now: number,
  staleMs: number,
  isProcessAlive: RecordLiveness,
): boolean {
  return now - owner.acquiredAt > staleMs || !isProcessAlive(owner.pid, owner.pidNs)
}

async function acquireBreaker(
  root: string,
  slot: number,
  now: () => number,
  staleMs: number,
  isProcessAlive: RecordLiveness,
): Promise<boolean> {
  const path = slotBreakerPath(root, slot)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await publishExclusive(path, { pid: process.pid, acquiredAt: now(), pidNs: currentPidNamespace() })
      return true
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'EEXIST') throw error
      const existing = await readJson<AdmissionBreaker>(path)
      if (
        existing
        && now() - existing.acquiredAt <= staleMs
        && isProcessAlive(existing.pid, existing.pidNs)
      ) return false
      await unlinkIfExists(path)
    }
  }
  return false
}

export async function clearStaleOwner(
  root: string,
  slot: number,
  observed: SlotOwner | null,
  now: () => number,
  staleMs: number,
  isProcessAlive: RecordLiveness,
): Promise<void> {
  if (!await acquireBreaker(root, slot, now, staleMs, isProcessAlive)) return
  const path = slotOwnerPath(root, slot)
  try {
    const current = await readJson<SlotOwner>(path)
    if (
      (!observed && !current)
      || (observed && sameOwner(current, observed)
        && ownerIsStale(observed, now(), staleMs, isProcessAlive))
    ) {
      await unlinkIfExists(path)
    }
  } finally {
    await unlinkIfExists(slotBreakerPath(root, slot))
  }
}
