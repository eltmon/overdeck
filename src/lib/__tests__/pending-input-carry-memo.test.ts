import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  _pendingInputCarryStatsForTests,
  _resetPendingInputCarryForTests,
  carriedAsksBefore,
  noteOperatorTurnInWindow,
} from '../pending-input-window.js'

function writeJsonl(file: string, lines: ReadonlyArray<Record<string, unknown>>): number {
  const content = `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`
  writeFileSync(file, content, 'utf8')
  return Buffer.byteLength(content, 'utf8')
}

const askToolUse = (id: string) => ({
  type: 'assistant',
  timestamp: '2026-12-18T10:00:00Z',
  message: {
    content: [
      {
        type: 'tool_use',
        id,
        name: 'AskUserQuestion',
        input: { questions: [{ question: 'pick one', header: 'Choice', multiSelect: false, options: [{ label: 'A', description: 'a' }] }] },
      },
    ],
  },
})

const denyToolResult = (id: string) => ({
  type: 'user',
  message: {
    content: [
      { type: 'tool_result', tool_use_id: id, is_error: true, content: [{ type: 'text', text: 'PAN-1520: surfaced to the operator as plain text.' }] },
    ],
  },
})

const taskNotification = () => ({
  type: 'user',
  message: { content: '<task-notification>something happened</task-notification>' },
})

describe('carry memo (PAN-6682)', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    _resetPendingInputCarryForTests()
    dir = mkdtempSync(join(tmpdir(), 'pending-input-carry-memo-'))
    file = join(dir, 'session.jsonl')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('ac1: a warm rescan after appended non-operator bytes reads at most the delta and keeps the denied question', async () => {
    const sizeA = writeJsonl(file, [askToolUse('t1'), denyToolResult('t1')])
    expect(await carriedAsksBefore(file, 1, sizeA)).toEqual([
      { question: { toolId: 't1', timestamp: '2026-12-18T10:00:00Z', questions: askToolUse('t1').message.content[0].input.questions }, denied: true },
    ])

    const sizeB = writeJsonl(file, [askToolUse('t1'), denyToolResult('t1'), taskNotification(), taskNotification()])
    const before = _pendingInputCarryStatsForTests().prefixBytesRead
    const result = await carriedAsksBefore(file, 1, sizeB)
    const read = _pendingInputCarryStatsForTests().prefixBytesRead - before

    expect(read).toBeLessThanOrEqual(sizeB - sizeA)
    expect(result).toEqual([
      { question: { toolId: 't1', timestamp: '2026-12-18T10:00:00Z', questions: askToolUse('t1').message.content[0].input.questions }, denied: true },
    ])
  })

  it('ac2: noteOperatorTurnInWindow(W) then a scan to a greater windowStart only reads [W, newW)', async () => {
    const sizeW = writeJsonl(file, [askToolUse('t2'), denyToolResult('t2')])
    noteOperatorTurnInWindow(file, 2, sizeW)

    const sizeNew = writeJsonl(file, [askToolUse('t2'), denyToolResult('t2'), taskNotification()])
    const before = _pendingInputCarryStatsForTests().prefixBytesRead
    const result = await carriedAsksBefore(file, 2, sizeNew)
    const read = _pendingInputCarryStatsForTests().prefixBytesRead - before

    expect(result).toEqual([])
    expect(read).toBeLessThanOrEqual(sizeNew - sizeW)
  })

  it('ac3a: a different ino falls back to a cold scan instead of reusing the memo', async () => {
    const sizeA = writeJsonl(file, [askToolUse('t3'), denyToolResult('t3')])
    await carriedAsksBefore(file, 3, sizeA)

    const sizeB = writeJsonl(file, [askToolUse('t4'), denyToolResult('t4')])
    const result = await carriedAsksBefore(file, 99, sizeB)
    expect(result).toEqual([
      { question: { toolId: 't4', timestamp: '2026-12-18T10:00:00Z', questions: askToolUse('t4').message.content[0].input.questions }, denied: true },
    ])
  })

  it('ac3b: a windowStart below the memo offset falls back to a cold scan and never moves the memo offset backwards', async () => {
    const sizeA = writeJsonl(file, [askToolUse('t5'), denyToolResult('t5')])
    await carriedAsksBefore(file, 5, sizeA)

    // Cold scan of an earlier point in the same (rewritten) file — same ino, smaller windowStart.
    const earlier = writeJsonl(file, [askToolUse('t6')])
    const result = await carriedAsksBefore(file, 5, earlier)
    expect(result).toEqual([
      { question: { toolId: 't6', timestamp: '2026-12-18T10:00:00Z', questions: askToolUse('t6').message.content[0].input.questions }, denied: false },
    ])

    // The memo offset (sizeA) was not pulled back to `earlier`: a later warm
    // continuation from sizeA still carries t5 as denied.
    const sizeC = writeJsonl(file, [askToolUse('t5'), denyToolResult('t5'), taskNotification()])
    const warmResult = await carriedAsksBefore(file, 5, sizeC)
    expect(warmResult).toEqual([
      { question: { toolId: 't5', timestamp: '2026-12-18T10:00:00Z', questions: askToolUse('t5').message.content[0].input.questions }, denied: true },
    ])
  })

  it('ac4: a 513th distinct path evicts the first, which then costs a cold scan again', async () => {
    const paths: string[] = []
    for (let i = 0; i < 513; i++) {
      const p = join(dir, `p${i}.jsonl`)
      const size = writeJsonl(p, [askToolUse(`t${i}`), denyToolResult(`t${i}`)])
      await carriedAsksBefore(p, 1, size)
      paths.push(p)
    }

    const firstSize = writeJsonl(paths[0], [askToolUse('t0'), denyToolResult('t0'), taskNotification()])
    const before = _pendingInputCarryStatsForTests().prefixBytesRead
    await carriedAsksBefore(paths[0], 1, firstSize)
    const read = _pendingInputCarryStatsForTests().prefixBytesRead - before

    // A warm continuation would read only the appended task-notification line
    // (well under 100 bytes); eviction forces a cold scan of the whole file.
    expect(read).toBeGreaterThan(100)
  })

  it('ac5: appended bytes pushing a denied ask\'s line past coldCarryBytes before windowStart drop it, same as after a reset', async () => {
    const sizeA = writeJsonl(file, [askToolUse('t7'), denyToolResult('t7')])
    expect(await carriedAsksBefore(file, 7, sizeA, { coldCarryBytes: 10_000 })).toEqual([
      { question: { toolId: 't7', timestamp: '2026-12-18T10:00:00Z', questions: askToolUse('t7').message.content[0].input.questions }, denied: true },
    ])

    const padding = 'x'.repeat(20_000)
    const sizeB = writeJsonl(file, [askToolUse('t7'), denyToolResult('t7'), { type: 'attachment', pad: padding }])
    const warmResult = await carriedAsksBefore(file, 7, sizeB, { coldCarryBytes: 10_000 })
    expect(warmResult).toEqual([])

    _resetPendingInputCarryForTests()
    const coldResult = await carriedAsksBefore(file, 7, sizeB, { coldCarryBytes: 10_000 })
    expect(coldResult).toEqual([])
  })
})
