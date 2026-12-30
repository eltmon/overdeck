import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { emitEvents, toolDescription } from '../../../sync-sources/hooks/lib/events.js'
import { preToolUse } from '../../../sync-sources/hooks/events/pre-tool-use.js'
import { deadUrl, hookBench, type HookBench } from '../support/hook-server.js'

const AGENT = { OVERDECK_AGENT_ID: 'agent-pan-1' }
const HEARTBEAT = '/api/agents/agent-pan-1/heartbeat'

let bench: HookBench
let pending: string

beforeEach(async () => {
  bench = await hookBench()
  pending = join(bench.home, 'agents', 'agent-pan-1', 'pending-events.jsonl')
  mkdirSync(join(bench.home, 'agents', 'agent-pan-1'), { recursive: true })
})

afterEach(() => bench.end())

const stored = (): unknown[] => (existsSync(pending) ? readFileSync(pending, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown) : [])
const emit = async (env: NodeJS.ProcessEnv, ...names: string[]) => emitEvents(await bench.context('PreToolUse', {}, { ...AGENT, ...env }), ...names.map((n) => ({ n })))

describe('events of an agent', () => {
  it('are kept while the dashboard does not answer, and the next hook sends them first and in order', async () => {
    const down = { OVERDECK_DASHBOARD_URL: await deadUrl() }
    const call = { tool_name: 'Bash', tool_input: { command: 'ls', description: 'one' } }

    // The tool call goes on: the answer is the same as with a dashboard.
    expect(await preToolUse(await bench.context('PreToolUse', call, { ...AGENT, ...down }))).toContain('"permissionDecision":"allow"')
    await emit(down, 'two', 'three')
    expect(stored()).toMatchObject([{ kind: 'activity', toolDescription: 'one' }, { n: 'two' }, { n: 'three' }])

    await emit({}, 'four')
    expect(bench.heartbeats()).toMatchObject([{ toolDescription: 'one' }, { n: 'two' }, { n: 'three' }, { n: 'four' }])
    expect(existsSync(pending)).toBe(false)
  })

  it('stay in order behind the first one that a server error stops', async () => {
    writeFileSync(pending, '{"n":"one"}\n{"n":"two"}\n')
    bench.responses[HEARTBEAT] = { status: 503 }
    await emit({}, 'three')
    expect(bench.heartbeats()).toEqual([{ n: 'one' }])
    expect(stored()).toEqual([{ n: 'one' }, { n: 'two' }, { n: 'three' }])
  })

  it('hold a tool call for two seconds at most; the next hook goes on where this one stopped', async () => {
    writeFileSync(pending, '{"n":"one"}\n{"n":"two"}\n{"n":"three"}\n')
    // Each look at the clock is one second later than the one before.
    let clock = Date.parse('2026-12-30T12:00:00Z')
    const slow = { ...(await bench.context('PreToolUse', {}, AGENT)), now: () => new Date((clock += 1000)) }
    await emitEvents(slow, { n: 'four' })
    expect(bench.heartbeats()).toEqual([{ n: 'one' }])
    expect(stored()).toEqual([{ n: 'two' }, { n: 'three' }, { n: 'four' }])

    await emit({}, 'five')
    expect(bench.heartbeats()).toEqual(['one', 'two', 'three', 'four', 'five'].map((n) => ({ n })))
    expect(existsSync(pending)).toBe(false)
  })

  it('are dropped when the server says they are wrong', async () => {
    writeFileSync(pending, 'half a li\n{"n":"two"}\n')
    bench.responses[HEARTBEAT] = { status: 400 }
    await emit({}, 'three')
    expect(bench.heartbeats()).toHaveLength(3)
    expect(stored()).toEqual([])
  })

  it('are not sent for a session that speaks for no agent', async () => {
    await emit({ OVERDECK_AGENT_ID: '' }, 'one')
    expect(bench.requests).toEqual([])
  })

  it('never stop the hook when they cannot be kept', async () => {
    writeFileSync(join(bench.home, 'agents', 'agent-pan-2'), 'a file, not a folder')
    await expect(emit({ OVERDECK_AGENT_ID: 'agent-pan-2', OVERDECK_DASHBOARD_URL: await deadUrl() }, 'one')).resolves.toBeUndefined()
  })
})

describe('toolDescription', () => {
  it.each([
    ['the description', { description: 'Commit', file_path: '/a/b.ts' }, 'Commit'],
    ['the name of the file', { description: '', file_path: '/a/b/live-model.ts', pattern: 'x' }, 'live-model.ts'],
    ['the pattern', { pattern: '*.ts', url: 'http://x' }, '*.ts'],
    ['the address', { url: 'https://example.com', skill: 's' }, 'https://example.com'],
    ['the skill', { skill: 'pan-help' }, 'pan-help'],
    ['the first line, trimmed', { description: '  first \nsecond' }, 'first'],
    ['at most 120 characters', { description: '😀'.repeat(130) }, '😀'.repeat(120)],
    ['nothing for other fields', { command: 'ls', description: 7 }, ''],
    ['nothing for an input that is a text', 'text', ''],
  ])('gives %s', (_name, input, expected) => {
    expect(toolDescription({ tool_input: input })).toBe(expected)
  })
})
