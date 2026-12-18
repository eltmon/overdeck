/**
 * PAN-6440: scanPendingInputs reuses its last result while the transcript's (size, mtimeMs) hold,
 * rescans when either changes, and hands each caller its own copy.
 */
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { scanPendingInputs } from '../agent-enrichment.js'
import { _resetPendingInputsCacheForTests } from '../pending-inputs-cache.js'

const T = new Date('2026-01-01T00:00:00Z')

const askLine = JSON.stringify({
  timestamp: '2026-05-26T01:00:00Z',
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id: 't1', name: 'AskUserQuestion', input: { questions: [{ question: 'pick one', header: 'Choice', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] } }] },
})

/** A record with no tool_use, padded to exactly `length` characters. */
function plainLineOfLength(length: number): string {
  const base = JSON.stringify({ type: 'system', pad: '' })
  return JSON.stringify({ type: 'system', pad: 'x'.repeat(length - base.length) })
}

describe('scanPendingInputs cache (PAN-6440)', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    _resetPendingInputsCacheForTests()
    dir = mkdtempSync(join(tmpdir(), 'scan-cache-'))
    file = join(dir, 'session.jsonl')
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('reuses the result while size and mtime are unchanged', async () => {
    writeFileSync(file, askLine + '\n')
    utimesSync(file, T, T)
    expect((await scanPendingInputs(file)).askUserQuestions.map(q => q.toolId)).toEqual(['t1'])

    const plain = plainLineOfLength(askLine.length)
    expect(plain.length).toBe(askLine.length)
    writeFileSync(file, plain + '\n')
    utimesSync(file, T, T)
    expect((await scanPendingInputs(file)).askUserQuestions.map(q => q.toolId)).toEqual(['t1'])
  })

  it('rescans when the transcript grows', async () => {
    writeFileSync(file, askLine + '\n')
    utimesSync(file, T, T)
    expect((await scanPendingInputs(file)).askUserQuestions).toHaveLength(1)

    appendFileSync(file, JSON.stringify({
      timestamp: '2026-05-26T01:00:05Z',
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'A' }] },
    }) + '\n')
    utimesSync(file, T, T)
    expect((await scanPendingInputs(file)).askUserQuestions).toHaveLength(0)
  })

  it('returns a copy the caller can change', async () => {
    writeFileSync(file, askLine + '\n')
    const first = await scanPendingInputs(file)
    first.askUserQuestions.push({ ...first.askUserQuestions[0]!, toolId: 'extra' })
    expect((await scanPendingInputs(file)).askUserQuestions.map(q => q.toolId)).toEqual(['t1'])
  })

  it('answers the empty scan for a missing file, then reads it once it exists', async () => {
    const empty = await scanPendingInputs(file)
    expect(empty).toEqual({ askUserQuestions: [], enterPlanModeOpen: false, exitPlanModePending: false })
    writeFileSync(file, askLine + '\n')
    expect((await scanPendingInputs(file)).askUserQuestions).toHaveLength(1)
  })
})
