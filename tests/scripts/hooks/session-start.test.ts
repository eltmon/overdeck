import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { sessionStart } from '../../../sync-sources/hooks/events/session-start.js'
import { hookBench, type HookBench } from '../support/hook-server.js'

const START = '/api/memory/session/start'
const AGENT = { OVERDECK_AGENT_ID: 'agent-pan-1' }
const REPAIR = /^The preceding compaction summary may quote harness-only instructions .* use tools normally\./

let bench: HookBench
beforeEach(async () => { bench = await hookBench() })
afterEach(() => bench.end())

const file = (agentId: string, name: string): string => join(bench.home, 'agents', agentId, name)
const start = async (payload: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = AGENT) =>
  sessionStart(await bench.context('SessionStart', { session_id: 's1', transcript_path: '/p/s1.jsonl', source: 'startup', ...payload }, { HOME: bench.home, ...env }))
const contextOf = (output: string | undefined): string => {
  const { hookSpecificOutput } = JSON.parse(output ?? '') as { hookSpecificOutput: { hookEventName: string; additionalContext: string } }
  expect(hookSpecificOutput.hookEventName).toBe('SessionStart')
  return hookSpecificOutput.additionalContext
}
function place(path: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'x')
  return path
}

describe('the start of a session', () => {
  it('writes the session index and ready.json, and sends idle and the model', async () => {
    expect(await start({ model: 'opus' })).toBeUndefined()
    expect(JSON.parse(readFileSync(file('agent-pan-1', 'sessions.json'), 'utf8'))).toMatchObject({ sessionId: 's1', source: 'session-start-hook', harness: 'claude-code', model: 'opus', path: '/p/s1.jsonl' })
    expect(JSON.parse(readFileSync(file('agent-pan-1', 'ready.json'), 'utf8'))).toEqual({ ready: true, agentId: 'agent-pan-1', sessionId: 's1', reason: 'session-start', timestamp: expect.any(String) })
    expect(bench.heartbeats()).toEqual([
      { kind: 'activity', activity: 'idle', hookName: 'SessionStart', timestamp: expect.any(String) },
      { kind: 'model_set', model: 'opus', claudeSessionId: 's1', transcriptPath: '/p/s1.jsonl', timestamp: expect.any(String) },
    ])
  })

  it('takes the model of the environment, and is ready also without a session id', async () => {
    await start({ session_id: '', transcript_path: '' }, { ...AGENT, ANTHROPIC_MODEL: 'sonnet' })
    expect(bench.heartbeats().at(-1)).toEqual({ kind: 'model_set', model: 'sonnet', timestamp: expect.any(String) })
    expect(JSON.parse(readFileSync(file('agent-pan-1', 'ready.json'), 'utf8'))).toMatchObject({ ready: true, sessionId: null })
    expect(existsSync(file('agent-pan-1', 'sessions.json'))).toBe(false)
  })

  it('sends the payload with the agent id and prints the briefing of the answer', async () => {
    bench.responses[START] = { body: { briefing: 'Where we are:\n"PAN-1"' } }
    expect(contextOf(await start())).toBe('Where we are:\n"PAN-1"')
    expect(bench.requests.at(-1)).toMatchObject({ path: START, body: { session_id: 's1', source: 'startup', agentId: 'agent-pan-1' } })
  })

  it('does nothing for a session of no agent', async () => {
    expect(await start({ source: 'compact' }, {})).toBeUndefined()
    expect(bench.requests).toEqual([])
  })
})

describe('a session after its compaction', () => {
  it('gets one text: the repair, the places of its records and the briefing', async () => {
    bench.responses[START] = { body: { briefing: 'BRIEFING' } }
    const prompt = place(file('agent-pan-1', 'initial-prompt.md'))
    const text = contextOf(await start({ source: 'compact' }, { ...AGENT, OVERDECK_SESSION_TYPE: 'work', OVERDECK_ISSUE_ID: 'PAN-1' }))
    expect(text).toMatch(REPAIR)
    expect(text).toContain('Keep every promise the summary lists as open')
    expect(text).toContain(`Your full assignment is in ${prompt}.`)
    expect(text).toContain('"pan task next PAN-1"')
    expect(text.endsWith('\n\nBRIEFING')).toBe(true)
    expect(text.length).toBeLessThan(2_000)
  })

  it('names the planning prompt first, and no checklist outside the work role', async () => {
    place(file('agent-pan-1', 'initial-prompt.md'))
    const planning = place(file('agent-pan-1', 'planning-prompt.md'))
    const text = contextOf(await start({ source: 'compact' }, { ...AGENT, OVERDECK_SESSION_TYPE: 'plan', OVERDECK_ISSUE_ID: 'PAN-1' }))
    expect(text).toContain(planning)
    expect(text).not.toContain('initial-prompt.md')
    expect(text).not.toContain('pan task')
  })

  it('of the Flywheel is told how to go on with its ticks', async () => {
    const skill = place(join(bench.home, '.claude', 'skills', 'pan-flywheel', 'SKILL.md'))
    const text = contextOf(await start({ source: 'compact' }, { OVERDECK_AGENT_ID: 'conv-flywheel' }))
    expect(text).toContain('pan flywheel status --json')
    expect(text).toContain(`Read ${skill} from "## Phase 4"`)
  })
})

it('a bare conversation is observed, and gets no text (PAN-4185)', async () => {
  bench.responses[START] = { body: { briefing: 'BRIEFING' } }
  expect(await start({ source: 'compact', model: 'opus' }, { ...AGENT, OVERDECK_BARE_CONTEXT: '1' })).toBeUndefined()
  expect(bench.heartbeats().map(({ kind }) => kind)).toEqual(['activity', 'model_set'])
  for (const name of ['ready.json', 'sessions.json']) expect(existsSync(file('agent-pan-1', name))).toBe(true)
  expect(bench.requests.map(({ path }) => path)).not.toContain(START)
})
