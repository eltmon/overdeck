import { afterEach, beforeEach, expect, it } from 'vitest'

import { userPromptSubmit } from '../../../sync-sources/hooks/events/user-prompt-submit.js'
import { hookBench, type HookBench } from '../support/hook-server.js'

const SUBMIT = '/api/hooks/user-prompt-submit'
const INJECT = '/api/memory/inject'
const AGENT = { OVERDECK_AGENT_ID: 'agent-pan-1' }

let bench: HookBench
beforeEach(async () => { bench = await hookBench() })
afterEach(() => bench.end())

const submit = async (payload: Record<string, unknown> = { session_id: 's1', prompt: 'Hello' }, env: NodeJS.ProcessEnv = AGENT) =>
  userPromptSubmit(await bench.context('UserPromptSubmit', payload, env))

it('sends the three events, the prompt, and the question for memory, in this order', async () => {
  bench.responses[INJECT] = { body: { ok: true, context: '<memory>\nfact\n</memory>' } }
  expect(await submit()).toBe('<memory>\nfact\n</memory>')
  expect(bench.heartbeats()).toMatchObject([
    { kind: 'waiting_clear', clearedBy: 'user_response' },
    { kind: 'message_received', direction: 'to_agent', source: 'user' },
    // Never idle: that looked like a stopped agent, and the message to it cut its thinking (PAN-1024).
    { kind: 'thinking_start' },
  ])
  expect(bench.requests.slice(3)).toMatchObject([
    { path: SUBMIT, body: { session_id: 's1', prompt: 'Hello' } },
    { path: INJECT, body: { sessionId: 's1', prompt: 'Hello', agentId: 'agent-pan-1' } },
  ])
})

it('ends only after the server has answered about the prompt (PAN-6022)', async () => {
  await submit({ session_id: 's1', message: 'By another name' })
  expect(bench.requests.find(({ path }) => path === SUBMIT)?.body).toEqual({ session_id: 's1', prompt: 'By another name' })
})

it('prints nothing for an answer without a context', async () => {
  for (const body of [{ ok: false, context: 'x' }, { ok: true, context: '' }, { ok: true }, 'text']) {
    bench.responses[INJECT] = { body }
    expect(await submit()).toBeUndefined()
  }
})

it('asks for no memory in a bare conversation (PAN-4185)', async () => {
  await submit(undefined, { ...AGENT, OVERDECK_BARE_CONTEXT: '1' })
  expect(bench.requests.map(({ path }) => path).slice(3)).toEqual([SUBMIT])
})

it('does nothing for a session of no agent', async () => {
  expect(await submit(undefined, {})).toBeUndefined()
  expect(bench.requests).toEqual([])
})
