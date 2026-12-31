import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface Call { command: string; args: string[]; input: string; at: number }
type Done = (error: Error | null, stdout: string) => void

/** No test here starts a program or opens a connection, so the pauses can run on fake timers. */
const world = vi.hoisted(() => ({
  calls: [] as Call[],
  posts: [] as Array<[path: string, body: unknown]>,
  /** What a program prints; null for one that fails or does not exist. */
  answer: (_command: string, _args: string[]): string | null => null,
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  execFile: (command: string, args: string[], _options: object, done: Done) => {
    const call: Call = { command, args, input: '', at: Date.now() }
    world.calls.push(call)
    const answer = world.answer(command, args)
    queueMicrotask(() => done(answer === null ? new Error('failed') : null, answer ?? ''))
    return { stdin: { on: () => undefined, end: (input: string) => { call.input = input } } }
  },
}))

vi.mock('../../../sync-sources/hooks/lib/http.js', () => ({
  post: async (_ctx: unknown, path: string, body: string) => {
    world.posts.push([path, JSON.parse(body)])
    return { status: 200, body: '{}' }
  },
}))

import { stop } from '../../../sync-sources/hooks/events/stop.js'
import { createContext } from '../../../sync-sources/hooks/lib/context.js'
import { childSessionOf } from '../support/hook-server.js'

const PERMISSION = '/api/hooks/permission-event'
const TURN = '/api/hooks/turn-complete'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'overdeck hook '))
  world.calls.length = 0
  world.posts.length = 0
  world.answer = () => null
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(home, { recursive: true, force: true })
})

const agentPath = (agentId: string, name: string): string => join(home, 'agents', agentId, name)
const log = (): string => readFileSync(join(home, 'logs', 'hooks.log'), 'utf8')
const commands = (): string[] => world.calls.map(({ command, args }) => [command, ...args].join(' '))

function place(agentId: string, name: string, text: string): void {
  mkdirSync(dirname(agentPath(agentId, name)), { recursive: true })
  writeFileSync(agentPath(agentId, name), text)
}

/** Runs the handler, and the clock with it. */
async function endTurn(agentId: string | null, payload: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const ctx = await createContext('Stop', JSON.stringify({ session_id: 's1', ...payload }), { OVERDECK_HOME: home, ...(agentId ? { OVERDECK_AGENT_ID: agentId } : {}), ...env })
  let ended = false
  const run = stop(ctx).finally(() => { ended = true })
  while (!ended) await vi.advanceTimersByTimeAsync(50)
  expect(await run).toBeUndefined()
}

const heartbeats = () => world.posts.filter(([path]) => path.endsWith('/heartbeat')).map(([, body]) => body)

describe('the end of a turn', () => {
  it('sends idle, the raw payload and the finished turn', async () => {
    await endTurn('agent-pan-1')
    expect(heartbeats()).toEqual([{ kind: 'activity', activity: 'idle', hookName: 'Stop', timestamp: expect.any(String) }])
    expect(world.posts).toContainEqual([PERMISSION, { session_id: 's1' }])
    expect(world.posts).toContainEqual([TURN, { session_id: 's1' }])
    expect(log()).toMatch(/stop-hook: invoked .*\n.*resolved AGENT_ID=agent-pan-1/)
  })

  it('stays working while a subagent of the turn runs, but not for a background shell (PAN-7478)', async () => {
    await endTurn('agent-pan-1', { background_tasks: [{ type: 'subagent', status: 'running' }] })
    await endTurn('agent-pan-1', { background_tasks: [{ type: 'shell', status: 'running' }, { type: 'subagent', status: 'completed' }] })
    expect(heartbeats()).toMatchObject([{ activity: 'working', tool: 'Agent' }, { activity: 'idle' }])
  })

  it('takes the session id of the environment when the payload has none', async () => {
    await endTurn('agent-pan-1', { session_id: '' }, { CLAUDE_SESSION_ID: 's9' })
    expect(world.posts).toContainEqual([TURN, { session_id: 's9' }])
  })

  it('sends only the raw payload from a session of no agent, and nothing for the agent from a child session', async () => {
    await endTurn(null)
    expect(world.posts).toEqual([[PERMISSION, { session_id: 's1' }]])
    expect(log()).toContain('no agent id')

    world.posts.length = 0
    await endTurn('agent-pan-1', {}, childSessionOf(home, 'agent-pan-1'))
    expect(world.posts.map(([path]) => path)).toEqual([])
    expect(log()).toContain('child session of agent-pan-1')
    expect(commands()).toEqual([])
  })

  it('completes the planning of a planning agent', async () => {
    await endTurn('planning-pan-7')
    expect(world.posts.at(-1)).toEqual(['/api/issues/PAN-7/complete-planning', { skipKill: true }])
  })
})

describe('a turn that an API error ended', () => {
  beforeEach(() => { world.answer = (_command, args) => (args.includes('capture-pane') ? 'x\nAPI Error: Overloaded\n' : '') })
  const nudges = () => world.calls.filter(({ input }) => input.startsWith('You stopped due to a transient API error.'))

  it('is not reported as finished; the agent is asked to go on, and Enter comes 300 ms after the text', async () => {
    await endTurn('agent-pan-1')
    expect(world.posts.map(([path]) => path)).not.toContain(TURN)
    expect(nudges()).toHaveLength(1)
    const [paste, enter] = world.calls.slice(-2)
    expect(paste?.args).toEqual(['paste-buffer', '-d', '-b', expect.any(String), '-t', 'agent-pan-1'])
    expect(enter?.args).toEqual(['send-keys', '-t', 'agent-pan-1', 'C-m'])
    expect(enter!.at - paste!.at).toBeGreaterThanOrEqual(300)
  })

  it('is followed by one request in 5 minutes', async () => {
    await endTurn('agent-pan-1')
    vi.setSystemTime(Date.now() + 290_000)
    await endTurn('agent-pan-1')
    expect(nudges()).toHaveLength(1)
    vi.setSystemTime(Date.now() + 10_000)
    await endTurn('agent-pan-1')
    expect(nudges()).toHaveLength(2)
  })
})

describe('a reviewer of a convoy (PAN-1557)', () => {
  const REVIEWER = 'agent-pan-1-review-security'
  const report = () => join(home, 'security.md')
  const typed = () => world.calls.filter(({ input }) => input)
  beforeEach(() => {
    world.answer = () => ''
    place(REVIEWER, 'state.json', JSON.stringify({ reviewOutputPath: report(), reviewSubRole: 'security', reviewSynthesisAgentId: 'agent-pan-1-review' }))
  })

  it('tells the synthesis agent once that its report is there', async () => {
    writeFileSync(report(), '# Report')
    await endTurn(REVIEWER)
    await endTurn(REVIEWER)
    expect(typed().map(({ input }) => input)).toEqual([`REVIEWER_READY security ${report()}`])
    expect(typed()[0]?.args.slice(0, 2)).toEqual(['-L', 'overdeck'])
    expect(commands()).toContain('tmux -L overdeck send-keys -t agent-pan-1-review C-m')
    expect(existsSync(agentPath(REVIEWER, 'reviewer-signaled'))).toBe(true)
  })

  it('stays silent without a report', async () => {
    writeFileSync(report(), '')
    await endTurn(REVIEWER)
    expect(typed()).toEqual([])
    expect(existsSync(agentPath(REVIEWER, 'reviewer-signaled'))).toBe(false)
  })
})

describe('the synthesis agent of a review (PAN-1059)', () => {
  const EXITED = 'pan admin agents exited agent-pan-1-review-security --code 0'
  const CLOSED = 'tmux -L overdeck kill-session -t agent-pan-1-review-security'
  const closing = () => commands().filter((command) => command.startsWith('pan ') || command.includes('kill-session'))
  beforeEach(() => {
    place('agent-pan-1-review-security', 'reviewer-signaled', '')
    place('agent-pan-1-review-performance', 'state.json', '{}')
  })

  it('records the exit of each reviewer that has signaled, and then closes it', async () => {
    world.answer = () => ''
    await endTurn('agent-pan-1-review')
    expect(closing()).toEqual([EXITED, CLOSED])
    expect(log()).toContain('convoy reaped for pan-1')
  })

  it('tries the record three times, 2 s apart, and closes the reviewer also without it', async () => {
    world.answer = (command) => (command === 'pan' ? null : '')
    await endTurn('agent-pan-1-review')
    expect(closing()).toEqual([EXITED, EXITED, EXITED, CLOSED])
    const [first, second] = world.calls.filter(({ command }) => command === 'pan')
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(2_000)
    expect(log()).toContain('WARNING failed to record reviewer exit for agent-pan-1-review-security after 3 attempts')
  })
})
