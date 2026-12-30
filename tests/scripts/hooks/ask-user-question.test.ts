import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { preToolUse } from '../../../sync-sources/hooks/events/pre-tool-use.js'
import { isAskUserQuestionHookDenyToolResult } from '../../../src/lib/ask-user-question-signals.js'
import { hookBench, type HookBench } from '../support/hook-server.js'

interface Decision {
  permissionDecision: string
  permissionDecisionReason: string
  additionalContext?: string
}

const AGENT = { OVERDECK_AGENT_ID: 'agent-pan-1520' }
const OPTIONS = [{ label: 'Fast path', description: 'Skip the deep scan.' }, { label: 'Safe path', description: 'Scan first.' }]
const ONE = { question: 'Which strategy should we use?', header: 'Strategy', options: OPTIONS }

let bench: HookBench
beforeEach(async () => { bench = await hookBench() })
afterEach(() => bench.end())

async function ask(questions: unknown, env: NodeJS.ProcessEnv = AGENT): Promise<Decision> {
  const output = await preToolUse(await bench.context('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions } }, env))
  expect(output).not.toContain('"allow"')
  return (JSON.parse(output ?? '') as { hookSpecificOutput: Decision }).hookSpecificOutput
}

/** The dashboard shows a dialog for a question whose refusal carries one of these signals. */
const pending = ({ permissionDecisionReason }: Decision): boolean => isAskUserQuestionHookDenyToolResult({ is_error: true, content: permissionDecisionReason })

describe('AskUserQuestion (PAN-1520)', () => {
  it.each([
    ['an agent', AGENT],
    ['a conversation', { OVERDECK_AGENT_ID: 'conv-1' }],
    ['a session of no agent', {}],
  ])('is denied in the session of %s, and the text asks to restate it', async (_name, env) => {
    const answer = await ask([ONE], env)
    expect(answer.permissionDecision).toBe('deny')
    expect(answer.permissionDecisionReason).toContain('(PAN-1520)')
    expect(answer.permissionDecisionReason).toContain('surfaced to the operator')
    expect(pending(answer)).toBe(true)
    expect(answer.additionalContext).toContain('Question: Which strategy should we use?\nHeader: Strategy\nOptions:\n  - Fast path: Skip the deep scan.\n  - Safe path: Scan first.')
  })

  it('tells the dashboard after the activity event', async () => {
    await ask([ONE])
    expect(bench.heartbeats()).toMatchObject([{ kind: 'activity', tool: 'AskUserQuestion' }, { kind: 'ask_user_question_blocked', questions: [ONE] }])
  })

  it('is denied too when a question has a shape that nobody knows', async () => {
    for (const questions of [['text'], [{ ...ONE, options: 'none' }], [{ ...ONE, options: [1, 2] }]]) {
      const answer = await ask(questions)
      expect(pending(answer)).toBe(true)
      expect(answer.additionalContext).toContain('failed to parse questions payload')
    }
  })
})

describe('a call that is no decision (PAN-4514)', () => {
  it.each([
    ['no questions', []],
    ['no questions', undefined],
    ['placeholder question text', [{ ...ONE, question: 'placeholder' }]],
    ['placeholder question text', [{ ...ONE, question: ' Hm? ' }]],
    ['placeholder header', [{ ...ONE, header: 'x' }]],
    ['fewer than two options', [{ ...ONE, options: OPTIONS.slice(1) }]],
    ['duplicate option labels', [{ ...ONE, options: [{ label: 'Option A' }, { label: 'option a' }] }]],
    ['single-letter options with no descriptions', [{ ...ONE, options: [{ label: 'A' }, { label: 'B' }] }]],
    ['status-only text, not a decision', [ONE, { ...ONE, question: 'No action needed, just an update' }]],
  ])('is refused without a dialog: %s', async (why, questions) => {
    const answer = await ask(questions)
    expect(answer.permissionDecision).toBe('deny')
    expect(answer.permissionDecisionReason).toContain(`Rejected: ${why}.`)
    expect(answer.permissionDecisionReason).toContain('end your turn')
    expect(pending(answer)).toBe(false)
    expect(bench.heartbeats()).toMatchObject([{ kind: 'activity' }])
  })

  it.each([
    ['letters with descriptions', { ...ONE, options: [{ label: 'A', description: 'Fast.' }, { label: 'B', description: 'Safe.' }] }],
    ['the word informational', { ...ONE, question: 'Should the log level be informational or debug?' }],
  ])('is not one with %s', async (_name, question) => {
    expect(pending(await ask([question]))).toBe(true)
  })
})

describe('a question with a link to this machine (PAN-7838)', () => {
  it.each([
    [{ ...ONE, question: 'Is http://localhost:3000 right?' }],
    [{ ...ONE, header: 'localhost:3011/' }],
    [{ ...ONE, options: [...OPTIONS, { label: 'Open it', description: 'See http://127.0.0.1/x' }] }],
  ])('is refused without a dialog', async (question) => {
    const answer = await ask([question])
    expect(answer.permissionDecisionReason).toContain('AskUserQuestion has a link to localhost.')
    expect(pending(answer)).toBe(false)
  })
})
