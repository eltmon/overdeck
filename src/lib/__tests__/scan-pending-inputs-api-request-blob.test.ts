/**
 * PAN-6640 — Claude Code writes `api-request-blob` records: timestamp-less
 * copies of a past model request's `message.content`, which can repeat old
 * `AskUserQuestion` / `ExitPlanMode` / `EnterPlanMode` tool_use blocks and old
 * tool_result blocks. `scanPendingInputs` must read tool_use only from
 * `assistant` records and tool_result only from `user` records, so a blob
 * copy — whatever its `message.role` — never registers or answers anything.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { scanPendingInputs } from '../agent-enrichment.js'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scan-blob-'))
  file = join(dir, 'session.jsonl')
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function writeLines(lines: unknown[]): void {
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
}

function askToolUse(id: string): unknown {
  return {
    type: 'tool_use',
    id,
    name: 'AskUserQuestion',
    input: {
      questions: [{
        question: 'pick one',
        header: 'Choice',
        multiSelect: false,
        options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }],
      }],
    },
  }
}

function exitPlanModeToolUse(id: string, plan = 'the plan'): unknown {
  return { type: 'tool_use', id, name: 'ExitPlanMode', input: { plan } }
}

function enterPlanModeToolUse(id: string): unknown {
  return { type: 'tool_use', id, name: 'EnterPlanMode', input: {} }
}

function toolResult(toolUseId: string, opts: { content?: string; is_error?: boolean } = {}): unknown {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: opts.content ?? 'ok',
    ...(opts.is_error !== undefined ? { is_error: opts.is_error } : {}),
  }
}

/** `api-request-blob` copy of a past request message — no timestamp. */
function blob(role: 'assistant' | 'user', content: unknown[]): unknown {
  return { type: 'api-request-blob', sessionId: 's1', hash: 'h1', message: { role, content } }
}

describe('scanPendingInputs — api-request-blob copies (PAN-6640)', () => {
  it('ignores an api-request-blob copy of an AskUserQuestion when the original is outside the scanned text', async () => {
    writeLines([
      blob('assistant', [askToolUse('t1')]),
    ])
    const scan = await scanPendingInputs(file)
    expect(scan.askUserQuestions).toEqual([])
  })

  it('ignores an api-request-blob copy of an answered AskUserQuestion', async () => {
    const T1 = '2026-12-15T14:33:49.913Z'
    writeLines([
      { timestamp: T1, type: 'assistant', message: { content: [askToolUse('t1')] } },
      { timestamp: '2026-12-15T14:33:50.000Z', type: 'user', message: { content: [toolResult('t1', { content: 'See PAN-1520 — restate the question.', is_error: true })] } },
      { timestamp: '2026-12-15T14:34:00.000Z', type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'A' } },
      blob('assistant', [askToolUse('t1')]),
    ])
    const scan = await scanPendingInputs(file)
    expect(scan.askUserQuestions).toEqual([])
  })

  it('still reports a real unanswered AskUserQuestion with its record timestamp', async () => {
    const T1 = '2026-12-15T14:33:49.913Z'
    writeLines([
      { timestamp: T1, type: 'assistant', message: { content: [askToolUse('t1')] } },
      blob('assistant', [askToolUse('t1')]),
    ])
    const scan = await scanPendingInputs(file)
    expect(scan.askUserQuestions).toHaveLength(1)
    expect(scan.askUserQuestions[0]?.toolId).toBe('t1')
    expect(scan.askUserQuestions[0]?.timestamp).toBe(T1)
  })

  it('ignores an api-request-blob copy of an ExitPlanMode', async () => {
    writeLines([
      blob('assistant', [exitPlanModeToolUse('p1')]),
    ])
    const scan = await scanPendingInputs(file)
    expect(scan.exitPlanModePending).toBe(false)
    expect(scan.pendingProposedPlan).toBeUndefined()
  })

  it('ignores an api-request-blob copy of an answered ExitPlanMode', async () => {
    writeLines([
      { timestamp: '2026-12-15T14:33:49.913Z', type: 'assistant', message: { content: [exitPlanModeToolUse('p1')] } },
      { timestamp: '2026-12-15T14:33:50.000Z', type: 'user', message: { content: [toolResult('p1')] } },
      blob('assistant', [exitPlanModeToolUse('p1')]),
    ])
    const scan = await scanPendingInputs(file)
    expect(scan.exitPlanModePending).toBe(false)
    expect(scan.pendingProposedPlan).toBeUndefined()
  })

  it('ignores an api-request-blob copy of an EnterPlanMode', async () => {
    writeLines([
      blob('assistant', [enterPlanModeToolUse('e1')]),
    ])
    const scan = await scanPendingInputs(file)
    expect(scan.enterPlanModeOpen).toBe(false)
  })

  it('a blob copy of a tool_result does not answer a real pending question', async () => {
    writeLines([
      { timestamp: '2026-12-15T14:33:49.913Z', type: 'assistant', message: { content: [askToolUse('t1')] } },
      blob('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'A' }]),
    ])
    const scan = await scanPendingInputs(file)
    expect(scan.askUserQuestions).toHaveLength(1)
    expect(scan.askUserQuestions[0]?.toolId).toBe('t1')
  })
})
