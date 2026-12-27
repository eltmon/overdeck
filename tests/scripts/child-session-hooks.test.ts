/**
 * PAN-7478: a `claude` that an agent starts from its own shell inherits the
 * agent's id. Its hooks must not speak for the agent. Runs the real hooks with
 * the real pan-hook-lib.sh; only `curl`, `sleep` and the cost script are stubs,
 * and two live processes stand for the two sessions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eventually } from '../helpers/eventually.js'

// Each case starts real processes, which is slow on a loaded CI runner.
vi.setConfig({ testTimeout: 30_000 })

const HOOKS_DIR = join(process.cwd(), 'sync-sources', 'hooks')
const HOOKS = ['session-start-hook', 'user-prompt-submit-hook', 'pre-tool-hook', 'heartbeat-hook', 'subagent-stop-hook', 'stop-hook']
const AGENT = 'planning-pan-1'

let root: string
let home: string
let agentDir: string
let requests: string
let costs: string
let sessions: ChildProcess[]

function write(path: string, content: string): void {
  writeFileSync(path, content)
  chmodSync(path, 0o755)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'child-session-hooks-'))
  home = join(root, 'home')
  agentDir = join(home, '.overdeck', 'agents', AGENT)
  requests = join(root, 'requests.log')
  costs = join(root, 'costs.log')
  mkdirSync(join(root, 'bin'))
  mkdirSync(join(home, '.overdeck', 'bin'), { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  for (const name of ['pan-hook-lib.sh', ...HOOKS]) copyFileSync(join(HOOKS_DIR, name), join(root, name))
  // One line for each request: its arguments, which hold the URL and the body.
  write(join(root, 'bin', 'curl'), `#!/bin/bash\nprintf '%s\\n' "\${*//$'\\n'/ }" >> '${requests}'\nprintf 200\n`)
  write(join(root, 'bin', 'sleep'), '#!/bin/sh\nexit 0\n')
  write(join(root, 'bin', 'tmux'), '#!/bin/sh\nexit 1\n')
  writeFileSync(join(home, '.overdeck', 'bin', 'record-cost-event.js'), `require('fs').appendFileSync(${JSON.stringify(costs)}, JSON.parse(require('fs').readFileSync(0)).session_id + '\\n');\n`)
  sessions = []
})

afterEach(async () => {
  await Promise.all(sessions.map(end))
  rmSync(root, { recursive: true, force: true })
})

/** A live process that stands for a Claude Code session. */
function session(): ChildProcess {
  const child = spawn('/bin/sleep', ['600'], { stdio: 'ignore' })
  sessions.push(child)
  return child
}

async function end(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const closed = new Promise((resolve) => child.once('close', resolve))
  child.kill('SIGKILL')
  await closed
}

interface Who { pid?: number; launch?: string }

/** Runs one hook for a session, and gives what it sent and printed. */
async function fire(hook: string, { pid, launch = 'launch-1' }: Who, input: Record<string, unknown> = {}): Promise<{ sent: string[]; stdout: string }> {
  rmSync(requests, { force: true })
  // Built from scratch: this test itself runs inside a managed session.
  const env = {
    PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
    HOME: home,
    OVERDECK_HOME: join(home, '.overdeck'),
    OVERDECK_DASHBOARD_URL: 'http://127.0.0.1:9',
    OVERDECK_AGENT_ID: AGENT,
    ...(launch ? { OVERDECK_LAUNCH_ID: launch } : {}),
    ...(pid ? { CLAUDE_PID: String(pid) } : {}),
  }
  const child = spawn('bash', [join(root, hook)], { cwd: root, env, stdio: ['pipe', 'pipe', 'ignore'] })
  let stdout = ''
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
  // A hook that exits before reading stdin makes this write EPIPE; the exit code is the answer.
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify({ session_id: `session-of-${pid}`, transcript_path: `/p/${pid}.jsonl`, tool_name: 'Bash', tool_input: { command: 'ls' }, ...input }))
  const code = await new Promise((resolve) => child.once('close', resolve))
  expect(code).toBe(0)
  return { sent: existsSync(requests) ? readFileSync(requests, 'utf8').trim().split('\n') : [], stdout }
}

const read = (name: string): string | null => (existsSync(join(agentDir, name)) ? readFileSync(join(agentDir, name), 'utf8') : null)
const costOf = (): string[] => (existsSync(costs) ? readFileSync(costs, 'utf8').trim().split('\n') : [])
const heartbeats = (sent: string[]): string[] => sent.filter((line) => line.includes(`/api/agents/${AGENT}/heartbeat`))

describe('a claude that an agent starts from its own shell (PAN-7478)', () => {
  it('sends nothing for the agent, finishes no plan, and leaves its sessions and readiness alone', async () => {
    const own = session().pid
    const child = session().pid
    expect(heartbeats((await fire('session-start-hook', { pid: own })).sent).length).toBeGreaterThan(0)
    const before = [read('sessions.json'), read('ready.json')]
    expect(before[0]).toContain(`session-of-${own}`)

    for (const hook of ['session-start-hook', 'user-prompt-submit-hook', 'pre-tool-hook', 'heartbeat-hook', 'stop-hook']) {
      expect(await fire(hook, { pid: child }), hook).toEqual({ sent: [], stdout: '' })
    }
    expect([read('sessions.json'), read('ready.json'), read('activity.jsonl')]).toEqual([...before, null])

    // The agent itself goes on as before.
    expect(heartbeats((await fire('heartbeat-hook', { pid: own })).sent)).toHaveLength(1)
    const stopped = await fire('stop-hook', { pid: own })
    expect(heartbeats(stopped.sent)[0]).toContain('"activity":"idle"')
    // Sent in the background, after the hook has returned.
    await eventually(() => expect(readFileSync(requests, 'utf8')).toContain('/api/issues/PAN-1/complete-planning'))
  })

  it('still records what the child and its subagents cost', async () => {
    const own = session().pid
    const child = session().pid
    await fire('pre-tool-hook', { pid: own })
    await fire('heartbeat-hook', { pid: child })
    await eventually(() => expect(costOf()).toEqual([`session-of-${child}`]))
    await fire('subagent-stop-hook', { pid: child })
    expect(costOf()).toHaveLength(2)
  })

  it('refuses the tool calls of the child too while pan shutdown drains', async () => {
    const own = session().pid
    const child = session().pid
    await fire('pre-tool-hook', { pid: own })
    writeFileSync(join(home, '.overdeck', 'shutdown.json'), '{"version":1}')
    for (const pid of [own, child]) {
      const { sent, stdout } = await fire('pre-tool-hook', { pid })
      expect(JSON.parse(stdout)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
      expect(sent).toEqual([])
    }
  })
})

describe("the agent's own session keeps its events (PAN-7478)", () => {
  const speaks = async (who: Who): Promise<boolean> => heartbeats((await fire('pre-tool-hook', who)).sent).length === 1

  it('when Claude Code sets no CLAUDE_PID, also beside a recorded session', async () => {
    expect(await speaks({})).toBe(true)
    expect(read('harness-owner')).toBeNull()
    await speaks({ pid: session().pid })
    expect(await speaks({})).toBe(true)
  })

  it('after a relaunch, while the process of the launch before still lives', async () => {
    const [before, after] = [session().pid, session().pid]
    expect(await speaks({ pid: before })).toBe(true)
    expect(await speaks({ pid: after, launch: 'launch-2' })).toBe(true)
    expect(read('harness-owner')).toBe(`launch-2 ${after}\n`)
    expect(await speaks({ pid: session().pid, launch: 'launch-2' })).toBe(false)
  })

  it('after its recorded process died, as when it is resumed in the same pane', async () => {
    const first = session()
    const second = session().pid
    expect(await speaks({ pid: first.pid })).toBe(true)
    expect(await speaks({ pid: second })).toBe(false)
    await end(first)
    expect(await speaks({ pid: second })).toBe(true)
    expect(read('harness-owner')).toBe(`launch-1 ${second}\n`)
  })

  it('under a launcher from before the launch id', async () => {
    const own = session().pid
    expect(await speaks({ pid: own, launch: '' })).toBe(true)
    expect(read('harness-owner')).toBe(`- ${own}\n`)
    expect(await speaks({ pid: own, launch: '' })).toBe(true)
    expect(await speaks({ pid: session().pid, launch: '' })).toBe(false)
  })

  it('when the mark is damaged', async () => {
    for (const content of ['', 'launch-1', 'launch-1 x y\n', 'launch-1 0\n']) {
      writeFileSync(join(agentDir, 'harness-owner'), content)
      expect(await speaks({ pid: session().pid }), JSON.stringify(content)).toBe(true)
    }
  })
})

describe('a turn that ended while something still runs (PAN-7478)', () => {
  const task = (type: string, status: string) => ({ id: 't', type, status, description: 'x' })
  it.each([
    ['a running subagent', [task('shell', 'running'), task('subagent', 'running')], '"activity":"working","tool":"Agent"'],
    ['a subagent that ended', [task('subagent', 'completed')], '"activity":"idle"'],
    ['only a background shell', [task('shell', 'running')], '"activity":"idle"'],
    ['nothing', [], '"activity":"idle"'],
    ['no such field', undefined, '"activity":"idle"'],
    ['a field of another shape', 'none', '"activity":"idle"'],
  ])('%s', async (_, background_tasks, activity) => {
    const { sent } = await fire('stop-hook', { pid: session().pid }, { background_tasks })
    expect(heartbeats(sent)).toHaveLength(1)
    expect(heartbeats(sent)[0]).toContain(activity)
  })
})
