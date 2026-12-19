import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { _resetPendingInputCarryForTests, carriedAsksBefore } from '../pending-input-window.js'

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

const answeredToolResult = (id: string) => ({
  type: 'user',
  message: {
    content: [
      { type: 'tool_result', tool_use_id: id, is_error: false, content: 'ok, answered: Option A' },
    ],
  },
})

const taskNotification = () => ({
  type: 'user',
  message: { content: '<task-notification>something happened</task-notification>' },
})

const humanTurn = (text: string) => ({
  type: 'user',
  origin: { kind: 'human' },
  message: { content: text },
})

describe('carriedAsksBefore (PAN-6682)', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    _resetPendingInputCarryForTests()
    dir = mkdtempSync(join(tmpdir(), 'pending-input-carry-'))
    file = join(dir, 'session.jsonl')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('windowStart 0 returns no carried asks', async () => {
    writeJsonl(file, [askToolUse('t0')])
    expect(await carriedAsksBefore(file, 0, 0)).toEqual([])
  })

  it('ac1: a denied ask survives task-notification and attachment padding; a later human turn clears it', async () => {
    const sizeA = writeJsonl(file, [
      askToolUse('t1'),
      denyToolResult('t1'),
      taskNotification(),
      { type: 'attachment', size: 123_456, preview: 'unrelated padding' },
    ])
    expect(await carriedAsksBefore(file, 0, sizeA)).toEqual([
      { question: { toolId: 't1', timestamp: '2026-12-18T10:00:00Z', questions: askToolUse('t1').message.content[0].input.questions }, denied: true },
    ])

    const sizeB = writeJsonl(file, [
      askToolUse('t1'),
      denyToolResult('t1'),
      taskNotification(),
      { type: 'attachment', size: 123_456, preview: 'unrelated padding' },
      humanTurn('okay, Option A'),
    ])
    expect(await carriedAsksBefore(file, 0, sizeB)).toEqual([])
  })

  it('ac2: a non-deny tool_result clears the ask; one with no result stays open and not denied', async () => {
    const fileA = join(dir, 'a.jsonl')
    const sizeA = writeJsonl(fileA, [askToolUse('t2'), answeredToolResult('t2')])
    expect(await carriedAsksBefore(fileA, 0, sizeA)).toEqual([])

    const fileB = join(dir, 'b.jsonl')
    const sizeB = writeJsonl(fileB, [askToolUse('t3')])
    expect(await carriedAsksBefore(fileB, 0, sizeB)).toEqual([
      { question: { toolId: 't3', timestamp: '2026-12-18T10:00:00Z', questions: askToolUse('t3').message.content[0].input.questions }, denied: false },
    ])
  })

  it('ac3: an api-request-blob and an attachment line that both mention AskUserQuestion in text are not tracked', async () => {
    const size = writeJsonl(file, [
      { type: 'api-request-blob', blob: 'raw request body echoing AskUserQuestion verbatim' },
      { type: 'attachment', preview: 'the agent called AskUserQuestion earlier' },
    ])
    expect(await carriedAsksBefore(file, 0, size)).toEqual([])
  })

  it('ac4: a chunked read (chunkBytes 64) across a long multi-byte line keeps the question text intact', async () => {
    const questionText = `pick one ${'🎉'.repeat(40)}` // pads the line comfortably past 300 bytes
    const line = {
      type: 'assistant',
      timestamp: '2026-12-18T10:00:00Z',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 't4',
            name: 'AskUserQuestion',
            input: { questions: [{ question: questionText, header: 'Choice', multiSelect: false, options: [{ label: 'A', description: 'a' }] }] },
          },
        ],
      },
    }
    const size = writeJsonl(file, [line])
    expect(size).toBeGreaterThan(300)
    const result = await carriedAsksBefore(file, 0, size, { chunkBytes: 64 })
    expect(result).toEqual([
      { question: { toolId: 't4', timestamp: '2026-12-18T10:00:00Z', questions: line.message.content[0].input.questions }, denied: false },
    ])
  })

  it('ac5: an ask placed before windowStart - coldCarryBytes is outside the scanned range', async () => {
    const padding = 'x'.repeat(2000)
    const size = writeJsonl(file, [askToolUse('t5'), { type: 'attachment', pad: padding }])
    expect(await carriedAsksBefore(file, 0, size, { coldCarryBytes: 500 })).toEqual([])
  })
})
