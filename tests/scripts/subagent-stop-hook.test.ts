/**
 * Runs subagent-stop-hook and heartbeat-hook with the real pan-hook-lib.sh and
 * a stub record-cost-event.js, and checks that pan_record_cost_event hands the
 * hook payload to the cost script only under the per-session lock (PAN-6221).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventually } from '../helpers/eventually.js'
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Each case starts real processes, which is slow on a loaded CI runner.
vi.setConfig({ testTimeout: 30_000 })

const HOOKS_DIR = join(process.cwd(), 'sync-sources', 'hooks')
const SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

let tempDir: string
let binDir: string
let home: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'subagent-stop-hook-'))
  binDir = join(tempDir, 'bin')
  home = join(tempDir, 'home')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(join(home, '.overdeck', 'bin'), { recursive: true })
  for (const name of ['pan-hook-lib.sh', 'subagent-stop-hook', 'heartbeat-hook']) {
    copyFileSync(join(HOOKS_DIR, name), join(binDir, name))
    chmodSync(join(binDir, name), 0o755)
  }
  // Stub cost script: writes its stdin to $HOME/stub-input.json.
  writeFileSync(
    join(home, '.overdeck', 'bin', 'record-cost-event.js'),
    "require('fs').writeFileSync(require('path').join(process.env.HOME, 'stub-input.json'), require('fs').readFileSync(0));\n",
  )
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function stubInput(): string {
  return join(home, 'stub-input.json')
}

/** Inherited env minus OVERDECK_* and TMUX, pointed at the temp home and a closed dashboard port. */
function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('OVERDECK_') || name === 'TMUX') continue
    env[name] = value
  }
  return {
    ...env,
    HOME: home,
    OVERDECK_HOME: join(home, '.overdeck'),
    OVERDECK_DASHBOARD_URL: 'http://127.0.0.1:9',
    ...extra,
  }
}

function runHook(script: string, stdin: string, env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [join(binDir, script)], { cwd: tempDir, env, stdio: ['pipe', 'ignore', 'ignore'] })
    child.on('close', (code) => resolve(code ?? 1))
    child.on('error', reject)
    // A hook that exits before reading stdin makes this write EPIPE; the exit code is the answer.
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
  })
}

function subagentStopPayload(): string {
  return JSON.stringify({
    hook_event_name: 'SubagentStop',
    session_id: SESSION,
    transcript_path: `/p/${SESSION}.jsonl`,
    agent_id: 'a1',
    agent_transcript_path: `/p/${SESSION}/subagents/agent-a1.jsonl`,
  })
}

describe('subagent-stop-hook (PAN-6221)', () => {
  it('passes the exact payload to the cost script under the session lock and writes no agent state', async () => {
    const payload = subagentStopPayload()

    const code = await runHook('subagent-stop-hook', payload, hookEnv({ OVERDECK_AGENT_ID: 'agent-test' }))

    expect(code).toBe(0)
    expect(readFileSync(stubInput(), 'utf-8')).toBe(payload)
    expect(existsSync(join(home, '.overdeck', 'costs', 'state', `${SESSION}.lock`))).toBe(true)
    const agentDir = join(home, '.overdeck', 'agents', 'agent-test')
    for (const name of ['sessions.json', 'activity.jsonl', 'pending-events.jsonl']) {
      expect(existsSync(join(agentDir, name))).toBe(false)
    }
  })

  it('exits 0 without running the cost script when the agent cannot be resolved', async () => {
    const code = await runHook('subagent-stop-hook', subagentStopPayload(), hookEnv({}))

    expect(code).toBe(0)
    expect(existsSync(stubInput())).toBe(false)
  })

  it('records nothing when another process holds the session lock', async () => {
    const stateDir = join(home, '.overdeck', 'costs', 'state')
    mkdirSync(stateDir, { recursive: true })
    const holder: ChildProcessWithoutNullStreams = spawn('flock', [join(stateDir, `${SESSION}.lock`), '-c', 'echo locked; cat'])
    const holderExited = new Promise<void>((resolve) => holder.on('close', () => resolve()))
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('locked')) resolve()
        })
        holder.on('error', reject)
      })

      const code = await runHook(
        'subagent-stop-hook',
        subagentStopPayload(),
        hookEnv({ OVERDECK_AGENT_ID: 'agent-test', OVERDECK_COST_LOCK_WAIT_SECONDS: '0' }),
      )

      expect(code).toBe(0)
      expect(existsSync(stubInput())).toBe(false)
    } finally {
      holder.stdin.end()
      await holderExited
    }
  })
})

describe('pan_record_cost_event without a flock binary (PAN-6221)', () => {
  it('still runs the cost script when flock is not on PATH', async () => {
    // A PATH holding only bash, node, jq and the coreutils the hooks use, without flock.
    const toolDir = join(tempDir, 'tools')
    mkdirSync(toolDir)
    for (const tool of ['bash', 'node', 'jq', 'cat', 'dirname', 'mkdir', 'tr', 'git']) {
      const found = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf-8' }).stdout.trim()
      if (found) symlinkSync(found, join(toolDir, tool))
    }
    const payload = subagentStopPayload()

    const code = await runHook(
      'subagent-stop-hook',
      payload,
      { ...hookEnv({ OVERDECK_AGENT_ID: 'agent-test' }), PATH: toolDir },
    )

    expect(code).toBe(0)
    expect(readFileSync(stubInput(), 'utf-8')).toBe(payload)
  })
})

describe('heartbeat-hook cost path (PAN-6221, PAN-7178)', () => {
  const toolCall = (id: string) => JSON.stringify({
    hook_event_name: 'PostToolUse',
    session_id: SESSION,
    transcript_path: `/p/${SESSION}.jsonl`,
    tool_name: 'Bash',
    tool_use_id: id,
    tool_input: { command: 'true' },
    tool_response: { stdout: 'x'.repeat(1000) },
  })
  const pendingFile = () => join(home, '.overdeck', 'costs', 'state', `${SESSION}.pending`)

  /** Counts cost runs, and holds each scheduled run until `release` exists. */
  function stubs(): { env: NodeJS.ProcessEnv; release: () => void; runs: () => string[] } {
    const tools = join(tempDir, 'stub-tools')
    const gate = join(tempDir, 'release')
    const log = join(home, 'runs.log')
    mkdirSync(tools)
    writeFileSync(join(tools, 'sleep'), `#!/bin/bash\nwhile [ ! -e '${gate}' ]; do /bin/sleep 0.02; done\n`)
    chmodSync(join(tools, 'sleep'), 0o755)
    writeFileSync(
      join(home, '.overdeck', 'bin', 'record-cost-event.js'),
      "const fs = require('fs'); fs.appendFileSync(require('path').join(process.env.HOME, 'runs.log'), fs.readFileSync(0, 'utf8').trim() + '\\n');\n",
    )
    return {
      env: { ...hookEnv({ OVERDECK_AGENT_ID: 'agent-test' }), PATH: `${tools}:${process.env.PATH}` },
      release: () => writeFileSync(gate, ''),
      runs: () => (existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean) : []),
    }
  }

  it('returns before the cost script runs, and records a burst of tool calls with one run', async () => {
    const { env, release, runs } = stubs()

    for (const id of ['t1', 't2', 't3']) expect(await runHook('heartbeat-hook', toolCall(id), env)).toBe(0)

    expect(runs()).toEqual([])
    expect(existsSync(pendingFile())).toBe(true)

    release()
    await eventually(() => expect(runs()).toHaveLength(1))
    expect(JSON.parse(runs()[0]!)).toEqual({
      hook_event_name: 'PostToolUse',
      session_id: SESSION,
      transcript_path: `/p/${SESSION}.jsonl`,
      tool_name: 'Bash',
      tool_use_id: 't1',
    })
    expect(existsSync(pendingFile())).toBe(false)

    expect(await runHook('heartbeat-hook', toolCall('t4'), env)).toBe(0)
    await eventually(() => expect(runs()).toHaveLength(2))
  })

  it('replaces a pending mark that a killed run left behind', async () => {
    const { env, release, runs } = stubs()
    release()
    mkdirSync(join(home, '.overdeck', 'costs', 'state'), { recursive: true })
    writeFileSync(pendingFile(), `${Math.floor(Date.now() / 1000) - 3600}\n`)

    expect(await runHook('heartbeat-hook', toolCall('t1'), env)).toBe(0)

    await eventually(() => expect(runs()).toHaveLength(1))
  })

  it('writes one session index line for repeated calls and a new one when the session changes', async () => {
    const { env, release } = stubs()
    release()
    const index = () => readFileSync(join(home, '.overdeck', 'agents', 'agent-test', 'sessions.json'), 'utf-8')
      .split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { sessionId: string }).sessionId)

    for (const id of ['t1', 't2', 't3']) await runHook('heartbeat-hook', toolCall(id), env)
    expect(index()).toEqual([SESSION])

    await runHook('heartbeat-hook', toolCall('t4').replaceAll(SESSION, 'other-session'), env)
    expect(index()).toEqual([SESSION, 'other-session'])
  })
})
