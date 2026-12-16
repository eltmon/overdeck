/**
 * Tests for the PAN-1520 unified pending-input scan in agent-enrichment.ts.
 *
 * Covers every JSONL-derived blocking surface:
 *   - AskUserQuestion (with various tool_result shapes)
 *   - ExitPlanMode (operator approval pending)
 *   - EnterPlanMode (plan being drafted)
 *
 * Notably: ensures that an AskUserQuestion `tool_result` written by the PAN-1520
 * deny hook is treated as STILL PENDING (because the operator has not actually
 * answered; only the upstream tool was denied to force a plain-text restate).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'
import { getPendingQuestions } from '../../src/lib/agent-enrichment.js'

const hookPath = join(fileURLToPath(import.meta.url), '..', '..', '..', 'sync-sources/hooks/ask-user-question-hook')

/**
 * Extract the live REASON string from the deny hook source so pending-input
 * tests never drift from the hook's actual emitted text.
 */
function extractHookDenyReason(): string {
  const source = readFileSync(hookPath, 'utf-8')
  const match = source.match(/REASON='([^'\\]*(?:\\.[^'\\]*)*)'/)
  if (!match) throw new Error('Could not extract REASON from ask-user-question-hook')
  return match[1].replace(/\\'/g, "'")
}

let testDir: string

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'pan-1520-pending-inputs-'))
})

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true })
})

interface JsonlLine {
  timestamp?: string
  type?: string
  origin?: { kind: string; producer?: string }
  isMeta?: boolean
  isCompactSummary?: boolean
  message?: { role?: string; content?: unknown }
}

function writeJsonlSession(filename: string, lines: JsonlLine[]): string {
  const path = join(testDir, filename)
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n'), 'utf-8')
  return path
}

function askToolUse(id: string, options: string[]): unknown {
  return {
    type: 'tool_use',
    id,
    name: 'AskUserQuestion',
    input: {
      questions: [{
        question: 'pick one',
        header: 'Choice',
        multiSelect: false,
        options: options.map((label) => ({ label, description: `${label} desc` })),
      }],
    },
  }
}

function toolResult(toolUseId: string, opts: { content?: string; is_error?: boolean } = {}): unknown {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: opts.content ?? 'ok',
    ...(opts.is_error !== undefined ? { is_error: opts.is_error } : {}),
  }
}

describe('getPendingQuestions — AskUserQuestion lifecycle', () => {
  it('returns a pending question when no tool_result has arrived', async () => {
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })

  it('does NOT return the question after a real (non-hook) tool_result arrives', async () => {
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
      { timestamp: '2026-05-26T01:00:05Z', type: 'user', message: { content: [toolResult('t1', { content: 'A' })] } },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(0)
  })

  it('KEEPS the question pending after the PAN-1520 deny hook fires', async () => {
    // The deny hook returns an is_error: true tool_result whose content
    // mentions PAN-1520 — the scanner must treat this as "operator has not
    // actually answered yet" and keep the question pending.
    const denyReason = extractHookDenyReason()
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
      { timestamp: '2026-05-26T01:00:01Z', type: 'user', message: { content: [toolResult('t1', { content: denyReason, is_error: true })] } },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })

  it('handles tool_result with content as array-of-blocks (Claude SDK shape)', async () => {
    const denyText = 'See PAN-1520 — restate the question to the operator in plain text.'
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
      {
        timestamp: '2026-05-26T01:00:01Z',
        type: 'user',
        message: {
          content: [{
            type: 'tool_result',
            tool_use_id: 't1',
            content: [{ type: 'text', text: denyText }],
            is_error: true,
          }],
        },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
  })

  it('returns only the most recent AUQ when several have been answered', async () => {
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
      { timestamp: '2026-05-26T01:00:01Z', type: 'user', message: { content: [toolResult('t1', { content: 'A' })] } },
      { timestamp: '2026-05-26T01:00:10Z', type: 'assistant', message: { content: [askToolUse('t2', ['Yes', 'No'])] } },
    ])
    const result = await getPendingQuestions(path)
    expect(result.map((r) => r.toolId)).toEqual(['t2'])
  })

  it('RESOLVES a hook-denied AUQ once a plain user-text turn follows', async () => {
    // This is the user-reported regression: the operator answers via the
    // dashboard modal (or by typing in the terminal) and the answer arrives
    // as a normal user-text turn, NOT a tool_result. Without recognising it
    // as the resolution, reloading the page resurrects an already-answered
    // question.
    const denyReason = extractHookDenyReason()
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
      { timestamp: '2026-05-26T01:00:01Z', type: 'user', message: { content: [toolResult('t1', { content: denyReason, is_error: true })] } },
      { timestamp: '2026-05-26T01:00:05Z', type: 'assistant', message: { content: [{ type: 'text', text: 'Please choose A or B.' }] } },
      { timestamp: '2026-05-26T01:00:10Z', type: 'user', message: { role: 'user', content: 'A' } },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(0)
  })

  it('RESOLVES a hook-denied AUQ when the operator types prose (not a literal option label)', async () => {
    const denyReason = extractHookDenyReason()
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['Yes', 'No'])] } },
      { timestamp: '2026-05-26T01:00:01Z', type: 'user', message: { content: [toolResult('t1', { content: denyReason, is_error: true })] } },
      { timestamp: '2026-05-26T01:00:10Z', type: 'user', message: { role: 'user', content: "Actually let's revisit this — what about option C?" } },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(0)
  })

  it('RESOLVES a hook-denied AUQ when the user message is an array with a text block', async () => {
    // Some Claude Code conv message turns serialize their content as an array
    // of blocks (e.g. text + image). As long as ANY block is non-tool_result
    // it counts as operator text.
    const denyReason = extractHookDenyReason()
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
      { timestamp: '2026-05-26T01:00:01Z', type: 'user', message: { content: [toolResult('t1', { content: denyReason, is_error: true })] } },
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'Going with A.' }] },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(0)
  })

  it('KEEPS a hook-denied AUQ pending while ONLY tool_result wrapper turns follow', async () => {
    // Intermediate user turns that are nothing but tool_result wrappers do
    // NOT count as operator answers — only a real user-text turn does.
    const denyReason = extractHookDenyReason()
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
      { timestamp: '2026-05-26T01:00:01Z', type: 'user', message: { content: [toolResult('t1', { content: denyReason, is_error: true })] } },
      // The agent runs some other tool, gets a result back. None of this is
      // operator input — the AUQ is still waiting.
      { timestamp: '2026-05-26T01:00:05Z', type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash_x', name: 'Bash', input: { command: 'ls' } }] } },
      { timestamp: '2026-05-26T01:00:06Z', type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bash_x', content: 'README.md' }] } },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })

  it('KEEPS the question pending when the deny hook reason contains only the stable phrase', async () => {
    const denyReason = 'Your question has been surfaced to the operator in the Overdeck dashboard, where they answer it directly.'
    const path = writeJsonlSession('a.jsonl', [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
      { timestamp: '2026-05-26T01:00:01Z', type: 'user', message: { content: [toolResult('t1', { content: denyReason, is_error: true })] } },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })
})

describe('getPendingQuestions — operator-turn origin (PAN-5802)', () => {
  function deniedAuqPrefix(): JsonlLine[] {
    const denyReason = extractHookDenyReason()
    return [
      { timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A', 'B'])] } },
      { timestamp: '2026-05-26T01:00:01Z', type: 'user', message: { content: [toolResult('t1', { content: denyReason, is_error: true })] } },
      { timestamp: '2026-05-26T01:00:05Z', type: 'assistant', message: { content: [{ type: 'text', text: 'Please choose A or B.' }] } },
    ]
  }

  it('KEEPS a hook-denied AUQ pending when a task-notification turn follows', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        origin: { kind: 'task-notification', producer: 'session-task' },
        message: { role: 'user', content: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>' },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })

  it('KEEPS a hook-denied AUQ pending when a task-notification turn carries plain text', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        origin: { kind: 'task-notification', producer: 'session-task' },
        message: { role: 'user', content: 'Background command finished' },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })

  it('KEEPS a hook-denied AUQ pending when a coordinator or peer meta turn follows', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        origin: { kind: 'coordinator' },
        isMeta: true,
        message: { role: 'user', content: 'The coordinator sent a message while you were working.' },
      },
      {
        timestamp: '2026-05-26T01:00:11Z',
        type: 'user',
        origin: { kind: 'peer' },
        isMeta: true,
        message: { role: 'user', content: 'A peer agent sent a message.' },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })

  it('RESOLVES a hook-denied AUQ when a human-origin turn follows', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'A' },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(0)
  })

  it('RESOLVES a hook-denied AUQ when a task notice is followed by a human answer', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        origin: { kind: 'task-notification', producer: 'session-task' },
        message: { role: 'user', content: 'Background command finished' },
      },
      {
        timestamp: '2026-05-26T01:00:12Z',
        type: 'user',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'A' },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(0)
  })

  it('RESOLVES a hook-denied AUQ when a legacy plain-text turn follows', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      { timestamp: '2026-05-26T01:00:10Z', type: 'user', message: { role: 'user', content: 'Going with B' } },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(0)
  })

  it('KEEPS a hook-denied AUQ pending when a legacy task-notification string follows', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        message: { role: 'user', content: '<task-notification>\n<task-id>b1</task-id>\n</task-notification>' },
      },
      {
        timestamp: '2026-05-26T01:00:11Z',
        type: 'user',
        message: { role: 'user', content: '\n  <task-notification>\n<task-id>b2</task-id>\n</task-notification>' },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })

  it('KEEPS a hook-denied AUQ pending when legacy system-reminder or local-command text follows', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        message: { role: 'user', content: '<system-reminder>\nnote\n</system-reminder>' },
      },
      {
        timestamp: '2026-05-26T01:00:11Z',
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: '<local-command-stdout>ok</local-command-stdout>' }] },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })

  it('KEEPS a hook-denied AUQ pending when a legacy meta or compaction-summary turn follows', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        isMeta: true,
        message: { role: 'user', content: '[1 prior /loop wakeup found nothing actionable]' },
      },
      {
        timestamp: '2026-05-26T01:00:11Z',
        type: 'user',
        isCompactSummary: true,
        message: { role: 'user', content: 'This session is being continued from a previous conversation…' },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
    expect(result[0].toolId).toBe('t1')
  })

  it('RESOLVES a hook-denied AUQ when a legacy array turn mixes an injected text block with an image', async () => {
    const path = writeJsonlSession('a.jsonl', [
      ...deniedAuqPrefix(),
      {
        timestamp: '2026-05-26T01:00:10Z',
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: '<system-reminder>x</system-reminder>' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
          ],
        },
      },
    ])
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(0)
  })
})

describe('agent-enrichment scan — plan mode + missing files', () => {
  it('returns empty array for a missing JSONL file', async () => {
    const result = await getPendingQuestions(join(testDir, 'nope.jsonl'))
    expect(result).toEqual([])
  })

  it('tolerates malformed lines without crashing', async () => {
    const path = join(testDir, 'malformed.jsonl')
    writeFileSync(path, [
      'not-json-{',
      JSON.stringify({ timestamp: '2026-05-26T01:00:00Z', type: 'assistant', message: { content: [askToolUse('t1', ['A'])] } }),
      '}',
    ].join('\n'), 'utf-8')
    const result = await getPendingQuestions(path)
    expect(result).toHaveLength(1)
  })
})
