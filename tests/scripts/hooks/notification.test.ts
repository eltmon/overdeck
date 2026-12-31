import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { notification } from '../../../sync-sources/hooks/events/notification.js'
import { hookBench, type HookBench } from '../support/hook-server.js'

let bench: HookBench
beforeEach(async () => { bench = await hookBench() })
afterEach(() => bench.end())

const notify = async (message: string, env: NodeJS.ProcessEnv = { OVERDECK_AGENT_ID: 'agent-pan-1' }) =>
  notification(await bench.context('Notification', { message }, env))
const logPath = () => join(bench.home, 'logs', 'notifications.jsonl')
const logged = () => readFileSync(logPath(), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)

it.each([
  ['Claude needs your permission to use Bash', 'tool_permission'],
  ['Claude needs your input', 'user_question'],
  ['Claude is waiting for your input: which branch?', 'user_question'],
  ['Select a file', 'disambiguation'],
])('"%s" is a wait: %s', async (message, reason) => {
  expect(await notify(message)).toBeUndefined()
  expect(bench.heartbeats()).toMatchObject([{ kind: 'hook_fired', hookName: 'Notification' }, { kind: 'waiting_start', reason, message }])
})

it.each(['Claude is waiting for your input', 'Done'])('"%s" is no wait (PAN-3253)', async (message) => {
  await notify(message)
  expect(bench.heartbeats().map(({ kind }) => kind)).toEqual(['hook_fired'])
})

it('keeps the last 500 payloads', async () => {
  await notify('Done')
  expect(logged()).toEqual([{ ts: expect.any(String), agent: 'agent-pan-1', payload: { message: 'Done' } }])
  mkdirSync(join(bench.home, 'logs'), { recursive: true })
  writeFileSync(logPath(), Array.from({ length: 500 }, (_, n) => `{"n":${n}}\n`).join(''))
  await notify('Done')
  expect(logged()).toHaveLength(500)
  expect(logged()[0]).toEqual({ n: 1 })
})

it('does nothing for a session of no agent', async () => {
  await notify('Claude needs your permission', {})
  expect(bench.requests).toEqual([])
})
