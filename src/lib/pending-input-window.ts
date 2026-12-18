// PAN-6682 — read an aligned window from the tail of a transcript, starting
// at a complete line, so a later chunked scan can resume from `start`.
import { open, readFile } from 'fs/promises'
import type { FileHandle } from 'fs/promises'
import {
  isAskUserQuestionHookDenyToolResult,
  isUserTextEntry,
  type PendingQuestion,
  type Question,
} from './ask-user-question-signals.js'

export const PENDING_INPUT_WINDOW_BYTES = 512_000

export interface PendingInputWindow {
  readonly text: string
  readonly start: number
}

/**
 * Read the last `windowBytes` of a file of size `size`, aligned to the start
 * of a complete JSONL line. When the window boundary falls inside a line,
 * that partial line is dropped and `start` points at the next line.
 */
export async function readPendingInputWindow(
  path: string,
  size: number,
  windowBytes: number = PENDING_INPUT_WINDOW_BYTES,
): Promise<PendingInputWindow> {
  const raw = Math.max(0, size - windowBytes)
  if (raw === 0) {
    const text = await readFile(path, 'utf8')
    return { text, start: 0 }
  }
  const length = size - (raw - 1)
  const handle = await open(path, 'r')
  try {
    const buf = Buffer.alloc(length)
    await handle.read(buf, 0, length, raw - 1)
    const idx = buf.indexOf(0x0a)
    if (idx === -1) return { text: '', start: size }
    return { text: buf.subarray(idx + 1).toString('utf8'), start: raw - 1 + idx + 1 }
  } finally {
    await handle.close()
  }
}

export const PENDING_INPUT_COLD_CARRY_BYTES = 16 * 1024 * 1024
const COLD_CARRY_CHUNK_BYTES = 1024 * 1024
const ASK_USER_QUESTION_LINE_MARKER = Buffer.from('AskUserQuestion', 'utf8')

export interface CarriedAsk {
  readonly question: PendingQuestion
  readonly denied: boolean
}

export interface CarryOptions {
  readonly coldCarryBytes?: number
  readonly chunkBytes?: number
}

interface TrackedAsk {
  question: PendingQuestion
  denied: boolean
  offset: number
}

/**
 * Find the start of the next complete line at or after `rawFrom`, within
 * `[0, limit)`. Same alignment rule as `readPendingInputWindow`: if the byte
 * right before `rawFrom` is already a newline, `rawFrom` is a line start.
 */
async function findNextLineStart(
  handle: FileHandle,
  rawFrom: number,
  limit: number,
  chunkBytes: number,
): Promise<number> {
  if (rawFrom === 0) return 0
  let pos = rawFrom - 1
  while (pos < limit) {
    const length = Math.min(chunkBytes, limit - pos)
    const buf = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buf, 0, length, pos)
    if (bytesRead === 0) return limit
    const idx = buf.subarray(0, bytesRead).indexOf(0x0a)
    if (idx !== -1) return pos + idx + 1
    pos += bytesRead
  }
  return limit
}

function processCarryLine(line: Buffer, offset: number, tracked: Map<string, TrackedAsk>): void {
  if (tracked.size === 0 && !line.includes(ASK_USER_QUESTION_LINE_MARKER)) return
  let entry: unknown
  try {
    entry = JSON.parse(line.toString('utf8'))
  } catch {
    return
  }
  if (!entry || typeof entry !== 'object') return
  const e = entry as { type?: unknown; timestamp?: unknown; message?: { content?: unknown } }
  if (e.type === 'user' && isUserTextEntry(entry)) {
    tracked.clear()
    return
  }
  const content = e.message?.content
  if (!Array.isArray(content)) return
  if (e.type === 'assistant') {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue
      const block = item as { type?: unknown; id?: unknown; name?: unknown; input?: { questions?: unknown } }
      if (block.type !== 'tool_use' || block.name !== 'AskUserQuestion' || typeof block.id !== 'string') continue
      const timestamp = typeof e.timestamp === 'string' ? e.timestamp : new Date().toISOString()
      const questions = Array.isArray(block.input?.questions) ? (block.input.questions as Question[]) : []
      tracked.set(block.id, { question: { toolId: block.id, timestamp, questions }, denied: false, offset })
    }
    return
  }
  if (e.type === 'user') {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue
      const block = item as { type?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown }
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      const existing = tracked.get(block.tool_use_id)
      if (!existing) continue
      if (isAskUserQuestionHookDenyToolResult({ content: block.content, is_error: block.is_error })) {
        existing.denied = true
      } else {
        tracked.delete(block.tool_use_id)
      }
    }
  }
}

/**
 * AskUserQuestions still open (tool_use with no non-deny tool_result, and no
 * later operator-text turn) immediately before `windowStart`, scanned in a
 * capped, chunked pass over `[windowStart - coldCarryBytes, windowStart)` so
 * memory use stays bounded on multi-GB transcripts. `ino` is accepted for a
 * later memoization layer (carry-memo) and unused here.
 */
export async function carriedAsksBefore(
  path: string,
  _ino: number,
  windowStart: number,
  options?: CarryOptions,
): Promise<CarriedAsk[]> {
  if (windowStart === 0) return []
  const coldCarryBytes = options?.coldCarryBytes ?? PENDING_INPUT_COLD_CARRY_BYTES
  const chunkBytes = options?.chunkBytes ?? COLD_CARRY_CHUNK_BYTES
  const rawFrom = Math.max(0, windowStart - coldCarryBytes)
  const handle = await open(path, 'r')
  try {
    const from = await findNextLineStart(handle, rawFrom, windowStart, chunkBytes)
    const tracked = new Map<string, TrackedAsk>()
    if (from >= windowStart) return []

    let pos = from
    let lineOffset = from
    let tail = Buffer.alloc(0)
    while (pos < windowStart) {
      const length = Math.min(chunkBytes, windowStart - pos)
      const buf = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buf, 0, length, pos)
      if (bytesRead === 0) break
      pos += bytesRead
      const chunk = tail.length ? Buffer.concat([tail, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead)

      let searchStart = 0
      let idx: number
      while ((idx = chunk.indexOf(0x0a, searchStart)) !== -1) {
        processCarryLine(chunk.subarray(searchStart, idx), lineOffset, tracked)
        lineOffset += idx - searchStart + 1
        searchStart = idx + 1
      }
      tail = chunk.subarray(searchStart)
    }

    return Array.from(tracked.values(), ({ question, denied }) => ({ question, denied }))
  } finally {
    await handle.close()
  }
}
