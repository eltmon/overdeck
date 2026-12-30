import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { preToolUse } from '../../../sync-sources/hooks/events/pre-tool-use.js'
import { hookBench, type HookBench } from '../support/hook-server.js'

interface Decision {
  hookEventName: string
  permissionDecision?: string
  permissionDecisionReason?: string
  updatedInput?: Record<string, unknown>
}

const AGENT = { OVERDECK_AGENT_ID: 'agent-pan-1' }
const FLYWHEEL = { OVERDECK_FLYWHEEL_RUN_ID: 'RUN-7', OVERDECK_FLYWHEEL_AGENT_ROLE: 'flywheel' }
const OTHER_PANE = 'tmux -L overdeck send-keys -t inspect-pan-2-workspace-x1:0.0 2 C-m'

let bench: HookBench
beforeEach(async () => { bench = await hookBench() })
afterEach(() => bench.end())

async function use(payload: unknown, env: NodeJS.ProcessEnv = AGENT): Promise<Decision | undefined> {
  const output = await preToolUse(await bench.context('PreToolUse', payload, env))
  return output === undefined ? undefined : (JSON.parse(output) as { hookSpecificOutput: Decision }).hookSpecificOutput
}

const bash = (command: string, more: Record<string, unknown> = {}) => ({ tool_name: 'Bash', tool_input: { command, ...more } })

/** The environment of a session beside the agent's own one, which is this process. */
function childSession(): NodeJS.ProcessEnv {
  const dir = join(bench.home, 'agents', 'agent-pan-1')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'harness-owner'), `launch-1 ${process.pid}\n`)
  return { ...AGENT, OVERDECK_LAUNCH_ID: 'launch-1', CLAUDE_PID: String(process.ppid) }
}

describe('the permission of a tool call', () => {
  it.each(['agent-pan-1', 'planning-pan-1', 'flywheel-orchestrator', 'strike-pan-1', 'inspect-pan-1-workspace-kb8b7', 'sequencer-overdeck', 'conv-1'])('is given to %s', async (id) => {
    const answer = await use(bash('git diff --stat'), { OVERDECK_AGENT_ID: id })
    expect(answer).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: expect.stringContaining('auto-approve') })
  })

  it.each([undefined, '', 'my-agent-1', 'agents'])('is left to the person for the id %j', async (id) => {
    expect(await use(bash('git diff --stat'), { OVERDECK_AGENT_ID: id })).toBeUndefined()
  })

  it('is given to a child session too, which sends no event (PAN-7478)', async () => {
    expect(await use(bash('ls'), childSession())).toMatchObject({ permissionDecision: 'allow' })
    expect(bench.requests).toEqual([])
  })

  it('is logged for every session', async () => {
    await use(bash('ls'))
    await use({ tool_name: 'Read' }, {})
    expect(readFileSync(join(bench.home, 'logs', 'auto-approve.log'), 'utf8').split('\n')).toEqual([
      expect.stringMatching(/^\[\d{4}-.*[+-]\d\d:\d\d\] auto-approve-hook: AGENT=agent-pan-1 tool=Bash$/),
      expect.stringMatching(/ auto-approve-hook: AGENT=unset tool=Read$/),
      '',
    ])
  })
})

describe('the activity event', () => {
  it.each([
    ['a description', bash('git commit', { description: 'Commit WI-7' }), 'Bash', 'Commit WI-7'],
    ['a file', { tool_name: 'Read', tool_input: { file_path: '/a/b/live-model.ts' } }, 'Read', 'live-model.ts'],
    ['no input', { tool_name: 'TaskList' }, 'TaskList', ''],
    ['a payload that is not JSON', '{oops', 'unknown', ''],
    ['no payload', '', 'unknown', ''],
  ])('names the tool for %s', async (_name, payload, tool, toolDescription) => {
    await use(payload)
    expect(bench.heartbeats()).toEqual([{
      kind: 'activity', activity: 'working', tool, toolDescription, hookName: 'PreToolUse',
      timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/),
    }])
  })
})

describe('pan shutdown (PAN-5342)', () => {
  beforeEach(() => writeFileSync(join(bench.home, 'shutdown.json'), '{"version":1}'))

  it('denies every tool of a managed and of a child session, and sends nothing', async () => {
    const question = { tool_name: 'AskUserQuestion', tool_input: { questions: [] } }
    for (const [payload, env] of [[bash('ls'), AGENT], [question, AGENT], [bash('ls'), childSession()]] as const) {
      expect(await use(payload, env)).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('pan shutdown') })
    }
    expect(bench.requests).toEqual([])
  })

  it('leaves the session of a person alone', async () => {
    expect(await use(bash('ls'), {})).toBeUndefined()
  })
})

describe('a command that writes into a tmux session (PAN-1084)', () => {
  it('is replaced by a failing one that says why, and the other fields stay', async () => {
    const answer = await use(bash(OTHER_PANE, { timeout: 5000, description: 'x' }), { ...AGENT, ...FLYWHEEL })
    expect(answer).toMatchObject({ permissionDecision: 'allow', updatedInput: { timeout: 5000, description: 'x' } })
    const run = spawnSync('sh', ['-c', String(answer?.updatedInput?.command)], { encoding: 'utf8' })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('BLOCKED')
    expect(run.stderr).toContain('inspect-pan-2-workspace-x1')
  })

  it.each(['tmux paste-buffer -t conv-7', `ls\n${OTHER_PANE}`, 'tmux send-keys -t agent-pan-1 x; tmux send-keys -t conv-7 y'])('is replaced: %j', async (command) => {
    expect((await use(bash(command)))?.updatedInput?.command).toContain('BLOCKED')
  })

  it('is replaced in a child session too', async () => {
    expect((await use(bash(OTHER_PANE), childSession()))?.updatedInput?.command).toContain('BLOCKED')
  })

  it.each([
    ['the pane of the agent', 'tmux send-keys -t agent-pan-1:0.0 C-c'],
    ['no target', 'tmux send-keys C-c'],
    ['only reading', 'tmux -L overdeck capture-pane -t conv-7 -p'],
  ])('stays as it is with %s', async (_name, command) => {
    expect((await use(bash(command)))?.updatedInput).toBeUndefined()
  })

  it.each(['planning-pan-1', 'agent-pan-1-test', 'inspect-pan-1-workspace-x1', 'conv-1', undefined])('stays as it is for %s', async (id) => {
    expect((await use(bash(OTHER_PANE), { OVERDECK_AGENT_ID: id }))?.updatedInput).toBeUndefined()
  })

  it('stays as it is for a tool that is not Bash', async () => {
    expect((await use({ tool_name: 'Write', tool_input: { command: OTHER_PANE } }))?.updatedInput).toBeUndefined()
  })
})

describe('an issue that a Flywheel run files', () => {
  const create = "gh issue create --title 'Bug' --body 'It breaks'"

  it('gets its trailer beside the permission, and every other field stays', async () => {
    const input = { command: create, description: 'File a bug', timeout: 60_000, run_in_background: true }
    const answer = await use({ tool_name: 'Bash', tool_input: input }, { ...AGENT, ...FLYWHEEL })
    expect(answer?.permissionDecision).toBe('allow')
    expect(answer?.updatedInput).toEqual({ ...input, command: expect.stringContaining('Flywheel-Run-Id: RUN-7') })
  })

  it('gets it in a session without an agent id, whose permission stays with the person', async () => {
    const answer = await use(bash(create), FLYWHEEL)
    expect(answer?.updatedInput?.command).toContain('Flywheel-Run-Id: RUN-7')
    expect(answer?.permissionDecision).toBeUndefined()
  })

  it('gets none outside a run, and other commands stay as they are', async () => {
    expect((await use(bash(create)))?.updatedInput).toBeUndefined()
    expect((await use(bash('gh issue list'), { ...AGENT, ...FLYWHEEL }))?.updatedInput).toBeUndefined()
  })
})

it('writes only the log for the session of a person', async () => {
  await use(bash('ls'), {})
  expect(bench.requests).toEqual([])
  expect(existsSync(join(bench.home, 'agents'))).toBe(false)
})
