/**
 * PAN-7338: the gate log, one line per quality gate that left the admission
 * queue: how long it waited and how long it ran.
 *
 * Files `gate-log-<YYYY-MM-DD>.jsonl` (UTC day of the release) live in the
 * admission root beside the tickets and slots, whose readers take other names
 * only. `gate-log-started.json` keeps the start of the capture: before it, no
 * line does not mean no gate. The dashboard deletes files older than 30 days
 * when it starts, so the same is true before the oldest kept day.
 *
 * Measurement only, and best effort: a failed write never fails or refuses a
 * gate. Imports no SQLite, because the Vitest global setup and the tsc wrapper
 * load this module.
 */
import { appendFile, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import { readSinceMarker, writeSinceMarker } from './quality-gate-admission-files.js'

export interface GateLogEntry {
  /** Epoch ms. The gate ran for `ranMs` before this, and waited for `waitedMs` before that. */
  releasedAt: number
  gate: string
  workspace: string
  issueId?: string
  waitedMs: number
  /** 0 when the gate gave up waiting. */
  ranMs: number
  /** PAN-7382: the footprint key; run times and "short" are per key. */
  key?: string
  /** PAN-7382: `waitedMs` by what the gate waited for; `queue` is its place behind another waiter. Absent when it never waited. */
  waits?: GateWaits
  /** PAN-7471: every slot count the gate used while it queued, in order, without repeats in a row. */
  slots?: number[]
}

export type GateWaits = Partial<Record<'cpu' | 'memory' | 'slots' | 'queue', number>>

const STARTED_FILE = 'gate-log-started.json'
const DAY_FILE = /^gate-log-(\d{4}-\d{2}-\d{2})\.jsonl$/
const DAY_MS = 24 * 60 * 60 * 1_000
const KEEP_MS = 30 * DAY_MS

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
/** The day files from this UTC day on are kept. */
const oldestKeptDay = (nowMs: number): string => utcDay(nowMs - KEEP_MS)

export function gateLogEntry(
  request: { gateName: string; workspacePath: string; issueId?: string; footprintKey?: string },
  queuedAt: number,
  acquiredAt: number,
  releasedAt: number,
  waits: GateWaits = {},
  slots: number[] = [],
): GateLogEntry {
  return {
    releasedAt,
    gate: request.gateName,
    workspace: request.workspacePath,
    ...(request.issueId ? { issueId: request.issueId } : {}),
    waitedMs: Math.max(0, acquiredAt - queuedAt),
    ranMs: Math.max(0, releasedAt - acquiredAt),
    ...(request.footprintKey ? { key: request.footprintKey } : {}),
    ...(Object.keys(waits).length > 0 ? { waits } : {}),
    ...(slots.length > 0 ? { slots: [...slots] } : {}),
  }
}

/** Append one line. Never throws. */
export async function appendGateLog(root: string, entry: GateLogEntry): Promise<void> {
  try {
    await writeSinceMarker(join(root, STARTED_FILE), entry.releasedAt - entry.ranMs - entry.waitedMs)
    await appendFile(join(root, `gate-log-${utcDay(entry.releasedAt)}.jsonl`), `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // Best effort (NFR-3).
  }
}

function parseEntry(line: string): GateLogEntry | null {
  try {
    const entry = JSON.parse(line) as Partial<GateLogEntry> | null
    return entry && typeof entry.gate === 'string' && typeof entry.workspace === 'string'
      && Number.isFinite(entry.releasedAt) && Number.isFinite(entry.waitedMs) && Number.isFinite(entry.ranMs)
      ? entry as GateLogEntry
      : null
  } catch {
    return null // A torn line.
  }
}

/**
 * The entries whose wait or run overlaps `fromMs` to `toMs`, and the time from
 * which the log is complete: the start of the capture, or the start of the
 * oldest day kept at `nowMs` when that is later (null = nothing was ever
 * logged). A gate is filed under the day of its release, so the day after
 * `toMs` is read too.
 */
export async function readGateLog(root: string, fromMs: number, toMs: number, nowMs: number): Promise<{ since: number | null; entries: GateLogEntry[] }> {
  const started = await readSinceMarker(join(root, STARTED_FILE))
  const since = started === null ? null : Math.max(started, Date.parse(oldestKeptDay(nowMs)))
  const entries: GateLogEntry[] = []
  const lastDay = utcDay(toMs + DAY_MS)
  for (let at = fromMs; utcDay(at) <= lastDay; at += DAY_MS) {
    const text = await readFile(join(root, `gate-log-${utcDay(at)}.jsonl`), 'utf8').catch(() => '')
    for (const line of text.split('\n')) {
      const entry = parseEntry(line)
      if (entry && entry.releasedAt > fromMs && entry.releasedAt - entry.ranMs - entry.waitedMs < toMs) entries.push(entry)
    }
  }
  return { since, entries }
}

/** Delete day files older than 30 days. Never throws. */
export async function pruneGateLog(root: string, nowMs: number): Promise<void> {
  try {
    const oldestKept = oldestKeptDay(nowMs)
    for (const name of await readdir(root)) {
      const day = DAY_FILE.exec(name)?.[1]
      if (day && day < oldestKept) await unlink(join(root, name)).catch(() => undefined)
    }
  } catch {
    // Best effort: the folder may not exist yet.
  }
}
