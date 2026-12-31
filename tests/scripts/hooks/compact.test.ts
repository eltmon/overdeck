import { afterEach, beforeEach, expect, it } from 'vitest'

import { postCompact } from '../../../sync-sources/hooks/events/post-compact.js'
import { preCompact } from '../../../sync-sources/hooks/events/pre-compact.js'
import { hookBench, type HookBench } from '../support/hook-server.js'

let bench: HookBench
beforeEach(async () => { bench = await hookBench() })
afterEach(() => bench.end())

const before = async (env: NodeJS.ProcessEnv) => preCompact(await bench.context('PreCompact', { trigger: 'auto' }, env))

it('shows the compaction from its begin to its end', async () => {
  const env = { OVERDECK_AGENT_ID: 'agent-pan-1' }
  await before(env)
  expect(await postCompact(await bench.context('PostCompact', {}, env))).toBeUndefined()
  expect(bench.heartbeats()).toMatchObject([
    { kind: 'activity', activity: 'working', tool: 'compact', hookName: 'PreCompact' },
    { kind: 'activity', activity: 'idle', hookName: 'PostCompact' },
  ])
})

it('tells a managed session what its summary must keep (PAN-7458)', async () => {
  const text = await before({ OVERDECK_AGENT_ID: 'agent-pan-1' })
  expect(text).toMatch(/^In addition to any other instructions, .*"Open work":\n/)
  expect(text?.split('\n- ')).toHaveLength(6)
  expect(text).toContain('"flywheel-tick:" line')
})

it('prints nothing for a bare conversation or a session of no agent', async () => {
  expect(await before({ OVERDECK_AGENT_ID: 'agent-pan-1', OVERDECK_BARE_CONTEXT: '1' })).toBeUndefined()
  expect(await before({})).toBeUndefined()
  expect(bench.heartbeats()).toHaveLength(1)
})
