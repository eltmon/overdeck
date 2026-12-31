import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { postToolUse } from '../../../sync-sources/hooks/events/post-tool-use.js'
import { postToolUseFailure } from '../../../sync-sources/hooks/events/post-tool-use-failure.js'
import { hookBench, type HookBench } from '../support/hook-server.js'

const PERMISSION = '/api/hooks/permission-event'
const NOTE = 'Overdeck: this Bash call waited 22 h for permission.'
const AGENT = { OVERDECK_AGENT_ID: 'agent-pan-1' }
const call = (more: Record<string, unknown> = {}) => ({ tool_name: 'Bash', tool_input: { command: 'ls', description: 'List files' }, ...more })

let bench: HookBench
beforeEach(async () => { bench = await hookBench() })
afterEach(async () => {
  vi.restoreAllMocks()
  await bench.end()
})

const agentFile = (name: string): string => join(bench.home, 'agents', 'agent-pan-1', name)
const linesOf = (name: string): Array<Record<string, unknown>> => readFileSync(agentFile(name), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
const after = async (payload: unknown, env: NodeJS.ProcessEnv = AGENT) => postToolUse(await bench.context('PostToolUse', payload, env))

describe('after a tool call', () => {
  it('sends the activity event and the raw payload', async () => {
    const payload = call({ tool_response: { stdout: 'x'.repeat(300_000) } })
    expect(await after(payload)).toBeUndefined()
    expect(bench.heartbeats()).toMatchObject([{ kind: 'activity', tool: 'Bash', toolDescription: 'List files', hookName: 'PostToolUse' }])
    expect(bench.requests.find(({ path }) => path === PERMISSION)?.body).toEqual(payload)
  })

  it('sends only the raw payload in a session without an agent id, and writes no agent file', async () => {
    await after(call({ session_id: 's1' }), {})
    expect(bench.requests.map(({ path }) => path)).toEqual([PERMISSION])
    expect(existsSync(join(bench.home, 'agents'))).toBe(false)
  })
})

describe('the note about a long wait for permission (PAN-7057)', () => {
  const handlers = { PostToolUse: postToolUse, PostToolUseFailure: postToolUseFailure } as const
  const note = async (event: keyof typeof handlers, env: NodeJS.ProcessEnv = {}) => handlers[event](await bench.context(event, call(), env))

  it('is printed beside the tool result', async () => {
    bench.responses[PERMISSION] = { body: { ok: true, note: NOTE } }
    for (const event of ['PostToolUse', 'PostToolUseFailure'] as const) {
      expect(JSON.parse((await note(event)) ?? '')).toEqual({ hookSpecificOutput: { hookEventName: event, additionalContext: NOTE } })
    }
  })

  it('is not printed in a bare conversation, without a note, or for an error', async () => {
    bench.responses[PERMISSION] = { body: { ok: true, note: NOTE } }
    expect(await note('PostToolUse', { OVERDECK_BARE_CONTEXT: '1' })).toBeUndefined()
    bench.responses[PERMISSION] = { body: { ok: true, waiting: false } }
    expect(await note('PostToolUse')).toBeUndefined()
    bench.responses[PERMISSION] = { status: 401, body: { note: NOTE } }
    expect(await note('PostToolUse')).toBeUndefined()
  })
})

describe('activity.jsonl', () => {
  it('gets one line for each call', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9)
    await after(call())
    await after({ tool_name: 'apply_patch', tool_input: '😀'.repeat(150) })
    await after({ tool_name: 'TaskList' })
    expect(linesOf('activity.jsonl').map(({ tool, action }) => [tool, action])).toEqual([
      ['Bash', '{"command":"ls","description":"List files"}'], ['apply_patch', '😀'.repeat(100)], ['TaskList', 'null'],
    ])
  })

  it('keeps the last 100 when it is cut', async () => {
    await after(call())
    writeFileSync(agentFile('activity.jsonl'), Array.from({ length: 150 }, (_, n) => `{"n":${n}}\n`).join(''))
    vi.spyOn(Math, 'random').mockReturnValue(0)
    await after(call())
    const lines = linesOf('activity.jsonl')
    expect(lines).toHaveLength(100)
    expect(lines[0]).toEqual({ n: 51 })
    expect(lines.at(-1)).toMatchObject({ tool: 'Bash' })
  })
})

describe('the session index', () => {
  const sessions = () => linesOf('sessions.json').map(({ sessionId, model }) => [sessionId, model])
  /** `at` in seconds. */
  const callAt = async (at: number, more: Record<string, unknown>) => {
    const ctx = await bench.context('PostToolUse', call(more), AGENT)
    await postToolUse({ ...ctx, now: () => new Date(at * 1000) })
  }

  it('gets a line when the session, model or transcript changes, and else once a minute', async () => {
    await callAt(1000, { session_id: 's1', model: 'opus' })
    await callAt(1059, { session_id: 's1', model: 'opus' })
    expect(sessions()).toEqual([['s1', 'opus']])
    await callAt(1060, { session_id: 's1', model: 'opus' })
    await callAt(1061, { session_id: 's1', model_name: 'sonnet' })
    await callAt(1062, { session_id: 's2', model: 'sonnet', transcript_path: '/p/s2.jsonl' })
    expect(sessions()).toEqual([['s1', 'opus'], ['s1', 'opus'], ['s1', 'sonnet'], ['s2', 'sonnet']])
    expect(linesOf('sessions.json').at(-1)).toEqual({ sessionId: 's2', at: expect.any(String), source: 'heartbeat-hook', harness: 'claude-code', model: 'sonnet', path: '/p/s2.jsonl' })
  })

  it('takes the model of the agent when the payload names none, and leaves out a line that is too long', async () => {
    await after(call())
    writeFileSync(agentFile('state.json'), '{"model":"claude-opus-5-6"}')
    await after(call({ session_id: 's1' }))
    await after(call({ session_id: 's2', transcript_path: 'ü'.repeat(2048) }))
    expect(sessions()).toEqual([['s1', 'claude-opus-5-6']])
  })
})
