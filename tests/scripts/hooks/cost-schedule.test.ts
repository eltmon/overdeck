import type * as ChildProcess from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The starts of `cost-later`. They only count here; every other program starts for real. */
const later = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcess>()
  const spawn = (command: string, args: string[], options: object) => {
    if (args[1] !== 'cost-later') return real.spawn(command, args, options)
    later(args[2], options)
    return { on: () => undefined, unref: () => undefined }
  }
  return { ...real, spawn }
})

import { postToolUse } from '../../../sync-sources/hooks/events/post-tool-use.js'
import { runCostLater } from '../../../sync-sources/hooks/lib/cost.js'
import { hookBench, type HookBench } from '../support/hook-server.js'

let bench: HookBench
let pending: string
let transcript: string
let runs: string

beforeEach(async () => {
  bench = await hookBench()
  later.mockClear()
  pending = join(bench.home, 'costs', 'state', 's1.pending')
  transcript = join(bench.home, 's1.jsonl')
  runs = join(bench.home, 'runs.jsonl')
  mkdirSync(join(bench.home, 'bin'))
  writeFileSync(transcript, '')
  // Stands for the recorder: notes its input and what the transcript holds now.
  writeFileSync(join(bench.home, 'bin', 'record-cost-event.js'), `
    const fs = require('fs')
    const input = JSON.parse(fs.readFileSync(0, 'utf8'))
    fs.appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ input, cwd: process.cwd(), read: fs.readFileSync(input.transcript_path, 'utf8').trim().split('\\n') }) + '\\n')
  `)
})

afterEach(async () => {
  vi.useRealTimers()
  await bench.end()
})

const env = () => ({ PATH: process.env.PATH, OVERDECK_HOME: bench.home })
const recorded = () => (existsSync(runs) ? readFileSync(runs, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { input: object; cwd: string; read: string[] }) : [])

/** One tool call, `at` seconds. Its request is in the transcript when the hook runs. */
async function call(id: string, at: number): Promise<void> {
  appendFileSync(transcript, `${id}\n`)
  const payload = { hook_event_name: 'PostToolUse', session_id: 's1', transcript_path: transcript, tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'x' }, tool_response: 'x' }
  await postToolUse({ ...(await bench.context('PostToolUse', payload, { OVERDECK_AGENT_ID: 'agent-pan-1' })), now: () => new Date(at * 1000) })
}

async function runLater(): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  const run = runCostLater('s1', env())
  await vi.advanceTimersByTimeAsync(9_999)
  expect(existsSync(pending)).toBe(true)
  await vi.advanceTimersByTimeAsync(1)
  await run
  vi.useRealTimers()
}

describe('the cost of a burst of tool calls (PAN-7178)', () => {
  it('is recorded by one run, 10 seconds after the first call, which reads every request', async () => {
    for (const [index, id] of ['t1', 't2', 't3'].entries()) await call(id, 1000 + index * 4)
    expect(later).toHaveBeenCalledOnce()
    expect(recorded()).toEqual([])

    await runLater()
    expect(recorded()).toEqual([{
      input: { session_id: 's1', transcript_path: transcript, tool_name: 'Bash', tool_use_id: 't1', hook_event_name: 'PostToolUse' },
      cwd: process.cwd(),
      read: ['t1', 't2', 't3'],
    }])
    expect(existsSync(pending)).toBe(false)

    await call('t4', 1020)
    expect(later).toHaveBeenCalledTimes(2)
  })

  it('starts beside the hook: detached, and with none of its outputs', async () => {
    await call('t1', 1000)
    expect(later).toHaveBeenCalledWith('s1', expect.objectContaining({ detached: true, stdio: 'ignore', windowsHide: true, cwd: bench.home }))
  })

  it('starts again when the run before was killed', async () => {
    await call('t1', 1000)
    await call('t2', 1060)
    expect(later).toHaveBeenCalledOnce()
    await call('t3', 1061)
    expect(later).toHaveBeenCalledTimes(2)
  })

  it('is recorded also when the folder of the session is gone', async () => {
    mkdirSync(join(bench.home, 'costs', 'state'), { recursive: true })
    writeFileSync(pending, `1000\n${JSON.stringify({ cwd: join(bench.home, 'gone'), payload: JSON.stringify({ transcript_path: transcript }) })}\n`)
    await runLater()
    expect(recorded()).toMatchObject([{ cwd: bench.home }])
  })
})
