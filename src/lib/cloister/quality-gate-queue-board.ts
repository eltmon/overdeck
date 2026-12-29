import { stat, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { fileAgeMs, isErrnoException, publishExclusive, readJson, replaceFile, unlinkIfExists } from './quality-gate-admission-files.js'
import type { RecordLiveness } from './quality-gate-admission-pidns.js'

/**
 * PAN-7218: the queue board, so that waiting for a gate slot costs almost nothing.
 *
 * One waiter, the judge, lists the queue and measures memory on each poll. It
 * publishes a word for every waiter in `queue-board.json`: a wait reason, or
 * `act`. Every other waiter reads only this file on its poll. The board never
 * admits anyone: a waiter told to act runs the complete admission poll itself,
 * with its own fresh readings, so a wrong or old board can only cost time.
 *
 * - The waiter that finds no fresh board, or the board of a dead judge, takes
 *   the role. A judge that leaves the queue names the next waiter still in it.
 * - Older checkouts never read or write the board; they poll for themselves and
 *   are judged from their tickets as before.
 * - A judge cannot check processes in another PID namespace (PAN-5754). A waiter
 *   from another namespace follows it only while its own ticket is the sole
 *   record from there; otherwise it polls for itself, or takes the role when its
 *   namespace has more records than the judge's.
 */

/** Who a queued waiter is behind (PAN-5285). */
export interface QualityGateQueueBlocker {
  gateName: string
  issueId?: string
  workspacePath: string
}

/** The board's word to one waiter: its wait reason, or `act`: run the full admission poll. */
export type QueueWord<Reason> = 'act' | Reason

export interface QueueBoard<Reason> {
  /** Ticket id, pid and PID namespace of the waiter that writes the board. */
  judge: string
  pid: number
  pidNs?: string
  /** When the judge began the listing the words come from. */
  at: number
  /** Slot files held, and the slot count the judge was queued under. */
  taken?: number
  slots?: number
  /** PAN-7471: the judge read `slots` from config.yaml; absent after a failed read and on boards of older checkouts. */
  slotsRead?: boolean
  /** Owners and waiters per PID namespace. */
  records?: Record<string, number>
  /** By ticket id; absent until a new judge has polled once. */
  words?: Record<string, QueueWord<Reason>>
  /** Older-version peers first seen "fitting", so a new judge or a woken waiter does not restart their grace. */
  legacyFitSince?: Record<string, number>
}

/** What a waiter does with this poll: `judge` and `poll` run the full poll, `wait` and a reason do not. */
export type Heard<Reason> = 'judge' | 'poll' | 'wait' | { reason: Reason }

export interface BoardReader {
  ticketId: string
  pidNs: string | undefined
  slots: number
  /** When this waiter last published its ticket. */
  queuedAt: number
  now: number
  boardStaleMs: number
  isProcessAlive: RecordLiveness
}

export interface BoardMember {
  ticketId: string
  pid: number
  pidNs?: string
  followsBoard?: boolean
}

export const QUEUE_BOARD_FILE = 'queue-board.json'

function boardPath(root: string): string {
  return join(root, QUEUE_BOARD_FILE)
}

export function ticketPath(root: string, ticketId: string): string {
  return join(root, `waiter-${ticketId}.json`)
}

function namespaceKey(pidNs: string | undefined): string {
  return pidNs ?? ''
}

export function countNamespaces(records: readonly { pidNs?: string }[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const { pidNs } of records) counts[namespaceKey(pidNs)] = (counts[namespaceKey(pidNs)] ?? 0) + 1
  return counts
}

export async function readQueueBoard<Reason>(root: string): Promise<QueueBoard<Reason> | null> {
  const board = await readJson<QueueBoard<Reason>>(boardPath(root))
  return board && typeof board.judge === 'string' && Number.isFinite(board.at) ? board : null
}

/** Another live judge wrote the board at most `boardStaleMs` ago. */
function isFreshBoard(board: QueueBoard<unknown>, me: Omit<BoardReader, 'slots' | 'queuedAt'>): boolean {
  return board.judge !== me.ticketId
    && Math.abs(me.now - board.at) <= me.boardStaleMs
    && me.isProcessAlive(board.pid, board.pidNs, board.at)
}

/** PAN-7471: the slot count of a fresh board whose judge read it from config.yaml. */
export function goodBoardSlots(board: QueueBoard<unknown> | null, me: Omit<BoardReader, 'slots' | 'queuedAt'>): number | undefined {
  return board?.slotsRead && isFreshBoard(board, me) ? board.slots : undefined
}

export function hearBoard<Reason>(board: QueueBoard<Reason> | null, me: BoardReader): Heard<Reason> {
  if (!board || !isFreshBoard(board, me)) return 'judge'
  if (board.pidNs !== me.pidNs) {
    const mine = board.records?.[namespaceKey(me.pidNs)] ?? 0
    if (mine > (board.records?.[namespaceKey(board.pidNs)] ?? 0)) return 'judge'
    if (mine > 1) return 'poll'
  }
  if (!board.words) return 'wait'
  // The slot count is fixed when a waiter queues, so after a settings change it can differ from the judge's.
  const taken = board.taken ?? 0
  if ((taken >= (board.slots ?? 0)) !== (taken >= me.slots)) return 'poll'
  const word = board.words[me.ticketId]
  // PAN-4610 D15: a listing newer than our ticket that lacks it means the ticket was deleted.
  if (word === undefined) return board.at > me.queuedAt ? 'poll' : 'wait'
  return word === 'act' ? 'poll' : { reason: word }
}

/** Take the judge's role from `observed` (none, stale or outranked). False when another waiter took it first. */
export async function claimQueueBoard(
  root: string,
  observed: QueueBoard<unknown> | null,
  claim: QueueBoard<unknown>,
): Promise<boolean> {
  const path = boardPath(root)
  try {
    if (observed) await unlinkIfExists(path)
    await publishExclusive(path, claim)
    return true
  } catch (error) {
    // Without a writable board every waiter polls for itself, as before PAN-7218.
    if (!isErrnoException(error) || error.code !== 'EEXIST') return true
    if (!await readQueueBoard(root)) await unlinkIfExists(path).catch(() => undefined)
    return false
  }
}

/** Best effort: a board that cannot be written goes stale and the next waiter takes over. */
export async function publishQueueBoard(root: string, board: QueueBoard<unknown>): Promise<void> {
  await replaceFile(boardPath(root), board).catch(() => undefined)
}

/**
 * The judge leaves the queue: name the next waiter that reads the board, or remove the board.
 *
 * PAN-7364: `waiters` was listed before the judge settled into its slot, so a waiter in it may have
 * left since. While its process lives, a board that names it holds everyone until it is stale. Its
 * ticket is checked after the board names it: a waiter deletes its ticket before it reads the board
 * to hand it on, so when both leave at once, at least one of them sees the other.
 */
export async function handOverQueueBoard(
  root: string,
  judge: BoardMember,
  waiters: readonly BoardMember[],
  now: number,
): Promise<void> {
  const board = await readQueueBoard(root)
  if (board?.judge !== judge.ticketId) return
  for (const next of waiters) {
    if (next.ticketId === judge.ticketId || !next.followsBoard || next.pidNs !== judge.pidNs) continue
    await publishQueueBoard(root, {
      judge: next.ticketId,
      pid: next.pid,
      pidNs: next.pidNs,
      at: now,
      legacyFitSince: board.legacyFitSince,
    })
    if (await stat(ticketPath(root, next.ticketId)).catch(() => null)) return
  }
  await unlinkIfExists(boardPath(root)).catch(() => undefined)
}

interface QueuedTicket {
  ticketId: string
  pid: number
  pidNs?: string
  createdAt: number
}

/** Tickets one waiter has already read, by file name; every ticket write makes a new inode. */
export type TicketCache<Ticket> = Map<string, { stamp: string; ticket: Ticket }>

/** Live tickets in queue order. With a `cache`, a ticket's content is read again only after its file changed. */
export async function listLiveTickets<Ticket extends QueuedTicket>(
  root: string,
  isProcessAlive: RecordLiveness,
  tornGraceMs: number,
  cache: TicketCache<Ticket>,
): Promise<Ticket[]> {
  const entries = await readdir(root)
  const tickets: Ticket[] = []
  const listed = new Set<string>()
  for (const entry of entries) {
    const tempPid = /^\.tmp-(\d+)-/.exec(entry)?.[1]
    if (tempPid) {
      // D16: a process killed between write and link leaks its temp file.
      if (!isProcessAlive(Number(tempPid))) await unlinkIfExists(join(root, entry))
      continue
    }
    if (!entry.startsWith('waiter-') || !entry.endsWith('.json')) continue
    const path = join(root, entry)
    const file = await stat(path).catch(() => null)
    if (!file) continue
    const stamp = `${file.ino}:${file.mtimeMs}:${file.size}`
    const cached = cache.get(entry)
    const ticket = cached?.stamp === stamp ? cached.ticket : await readJson<Ticket>(path)
    if (!ticket || typeof ticket.ticketId !== 'string' || !Number.isFinite(ticket.createdAt)) {
      const ageMs = await fileAgeMs(path)
      if (ageMs != null && ageMs > tornGraceMs) await unlinkIfExists(path)
      continue
    }
    if (!isProcessAlive(ticket.pid, ticket.pidNs, ticket.createdAt)) {
      await unlinkIfExists(path)
      continue
    }
    cache.set(entry, { stamp, ticket })
    listed.add(entry)
    tickets.push(ticket)
  }
  for (const entry of cache.keys()) if (!listed.has(entry)) cache.delete(entry)
  return tickets.sort((left, right) => left.createdAt - right.createdAt
    || left.ticketId.localeCompare(right.ticketId))
}
