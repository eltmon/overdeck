import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { subagentStop } from '../../../sync-sources/hooks/events/subagent-stop.js'
import { childSessionOf, hookBench, type HookBench } from '../support/hook-server.js'

const PAYLOAD = JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 's1', transcript_path: '/p/s1.jsonl', agent_id: 'a1', agent_transcript_path: '/p/s1/subagents/agent-a1.jsonl' })

let bench: HookBench
let input: string
beforeEach(async () => {
  bench = await hookBench()
  input = join(bench.home, 'input.json')
  mkdirSync(join(bench.home, 'bin'))
  writeFileSync(join(bench.home, 'bin', 'record-cost-event.js'), `require('fs').writeFileSync(${JSON.stringify(input)}, require('fs').readFileSync(0))`)
})
afterEach(() => bench.end())

describe('a subagent that has finished (PAN-6221)', () => {
  it.each([
    ['an agent', () => ({ OVERDECK_AGENT_ID: 'agent-pan-1' })],
    ['a child session', () => childSessionOf(bench.home, 'agent-pan-1')],
  ])('of %s: its cost is recorded from the exact payload before the hook ends, and nothing is sent', async (_name, env) => {
    expect(await subagentStop(await bench.context('SubagentStop', PAYLOAD, env()))).toBeUndefined()
    expect(readFileSync(input, 'utf8')).toBe(PAYLOAD)
    expect(bench.requests).toEqual([])
    const files = existsSync(join(bench.home, 'agents', 'agent-pan-1')) ? readdirSync(join(bench.home, 'agents', 'agent-pan-1')) : []
    expect(files.filter((name) => name !== 'harness-owner')).toEqual([])
  })

  it('starts nothing for a session of no agent, or without a session id', async () => {
    await subagentStop(await bench.context('SubagentStop', PAYLOAD))
    await subagentStop(await bench.context('SubagentStop', {}, { OVERDECK_AGENT_ID: 'agent-pan-1' }))
    expect(existsSync(input)).toBe(false)
  })

  it('ends well when the recorder is missing or fails', async () => {
    writeFileSync(join(bench.home, 'bin', 'record-cost-event.js'), 'process.exit(3)')
    await expect(subagentStop(await bench.context('SubagentStop', PAYLOAD, { OVERDECK_AGENT_ID: 'agent-pan-1' }))).resolves.toBeUndefined()
  })
})
