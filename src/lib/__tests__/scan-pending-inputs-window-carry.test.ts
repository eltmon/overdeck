/**
 * PAN-6682 — scanPendingInputs merges a carried hook-denied AskUserQuestion
 * (its tool_use pushed out of the real 512 KB window) ahead of the window's
 * own questions. Uses the real PENDING_INPUT_WINDOW_BYTES window, so every
 * scenario here pads with a single oversized line to control exactly where
 * the window boundary falls.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { scanPendingInputs } from '../agent-enrichment.js'
import { _resetPendingInputCarryForTests, _pendingInputCarryStatsForTests } from '../pending-input-window.js'
import { _resetPendingInputsCacheForTests } from '../pending-inputs-cache.js'

const line = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`

/** A single JSONL line of exactly `totalBytes` (its own trailing newline included). */
function paddingLine(totalBytes: number): string {
  const prefix = '{"type":"attachment","pad":"'
  const suffix = '"}'
  const overhead = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(suffix, 'utf8') + 1
  return `${prefix}${'x'.repeat(totalBytes - overhead)}${suffix}\n`
}

// Comfortably over the 512,000-byte window on its own, so (bigPad bytes) + (any
// small tail line) always exceeds the window and the alignment search lands
// inside bigPad, putting the window boundary exactly at the next line start.
const BIG_PAD_BYTES = 600_000

const askToolUse = (id: string) => ({
  type: 'assistant',
  timestamp: '2026-12-18T10:00:00Z',
  message: { content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [{ question: 'pick one', header: 'Choice', multiSelect: false, options: [{ label: 'A', description: 'a' }] }] } }] },
})

const denyToolResult = (id: string) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: [{ type: 'text', text: 'PAN-1520: surfaced to the operator as plain text.' }] }] },
})

const answeredToolResult = (id: string) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content: 'ok, answered: Option A' }] },
})

const humanTurn = (text: string) => ({ type: 'user', origin: { kind: 'human' }, message: { content: text } })

describe('scanPendingInputs merges carried asks (PAN-6682)', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    _resetPendingInputsCacheForTests()
    _resetPendingInputCarryForTests()
    dir = mkdtempSync(join(tmpdir(), 'scan-window-carry-'))
    file = join(dir, 'session.jsonl')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('ac1: a denied ask survives over 600 KB of non-operator padding; a later human turn clears it (warm rescan)', async () => {
    const content = line(askToolUse('t1')) + line(denyToolResult('t1')) + paddingLine(BIG_PAD_BYTES)
    writeFileSync(file, content, 'utf8')

    const first = await scanPendingInputs(file)
    expect(first.askUserQuestions.map((q) => q.toolId)).toEqual(['t1'])

    // AC 20 (review gap): a warm rescan — more non-operator padding, still no
    // operator turn — must show it pending too, not just the cold first scan.
    const contentWarm = content + line({ type: 'attachment', pad: 'more padding, still no operator turn' })
    writeFileSync(file, contentWarm, 'utf8')
    const warm = await scanPendingInputs(file)
    expect(warm.askUserQuestions.map((q) => q.toolId)).toEqual(['t1'])

    const content2 = contentWarm + line(humanTurn('okay, Option A'))
    writeFileSync(file, content2, 'utf8')
    const second = await scanPendingInputs(file)
    expect(second.askUserQuestions).toEqual([])
  })

  it('ac2: a hook-deny tool_result as the first window line makes the carried ask pending', async () => {
    const content = line(askToolUse('t2')) + paddingLine(BIG_PAD_BYTES) + line(denyToolResult('t2'))
    writeFileSync(file, content, 'utf8')

    const result = await scanPendingInputs(file)
    expect(result.askUserQuestions.map((q) => q.toolId)).toEqual(['t2'])
  })

  it('ac2: a non-deny tool_result as the first window line clears the carried ask', async () => {
    const content = line(askToolUse('t3')) + paddingLine(BIG_PAD_BYTES) + line(answeredToolResult('t3'))
    writeFileSync(file, content, 'utf8')

    const result = await scanPendingInputs(file)
    expect(result.askUserQuestions).toEqual([])
  })

  it('ac2: a carried ask with no result at all is not surfaced', async () => {
    const content = line(askToolUse('t4')) + paddingLine(BIG_PAD_BYTES)
    writeFileSync(file, content, 'utf8')

    const result = await scanPendingInputs(file)
    expect(result.askUserQuestions).toEqual([])
  })

  it('ac3: an EnterPlanMode entirely before the window does not leak into plan-mode state', async () => {
    const enterPlanMode = { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'ep1', name: 'EnterPlanMode', input: {} }] } }
    const content = line(enterPlanMode) + line(askToolUse('t5')) + line(denyToolResult('t5')) + paddingLine(BIG_PAD_BYTES)
    writeFileSync(file, content, 'utf8')

    const result = await scanPendingInputs(file)
    expect(result.enterPlanModeOpen).toBe(false)
    expect(result.exitPlanModePending).toBe(false)
    expect(result.askUserQuestions.map((q) => q.toolId)).toEqual(['t5'])
  })

  it('ac4: an operator turn inside the window short-circuits the carry scan (prefixBytesRead stays 0)', async () => {
    const content = line(askToolUse('t6')) + line(denyToolResult('t6')) + paddingLine(BIG_PAD_BYTES) + line(humanTurn('okay, Option A'))
    writeFileSync(file, content, 'utf8')

    const before = _pendingInputCarryStatsForTests().prefixBytesRead
    const result = await scanPendingInputs(file)
    const read = _pendingInputCarryStatsForTests().prefixBytesRead - before

    expect(result.askUserQuestions).toEqual([])
    expect(read).toBe(0)
  })

  it('ac5: a carried denied ask is ordered before a denied ask inside the window', async () => {
    const content = line(askToolUse('carried')) + line(denyToolResult('carried')) + paddingLine(BIG_PAD_BYTES)
      + line(askToolUse('inWindow')) + line(denyToolResult('inWindow'))
    writeFileSync(file, content, 'utf8')

    const result = await scanPendingInputs(file)
    expect(result.askUserQuestions.map((q) => q.toolId)).toEqual(['carried', 'inWindow'])
  })
})
