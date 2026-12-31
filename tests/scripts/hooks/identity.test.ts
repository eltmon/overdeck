import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { resolveIdentity } from '../../../sync-sources/hooks/lib/identity.js'

const AGENT = 'planning-pan-1'
const SELF = { agentId: AGENT, childSession: false }
const CHILD = { agentId: null, childSession: true }
const NOBODY = { agentId: null, childSession: false }
/** Two processes that live, and one that has ended. */
const LIVE = String(process.pid)
const OTHER_LIVE = String(process.ppid)
const DEAD = String(spawnSync(process.execPath, ['-e', '']).pid)

let home: string
let owner: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'overdeck hook '))
  owner = join(home, 'agents', AGENT, 'harness-owner')
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

const who = (env: NodeJS.ProcessEnv) => resolveIdentity(env, home)
const session = (pid: string, launch?: string) => who({ OVERDECK_AGENT_ID: AGENT, CLAUDE_PID: pid, ...(launch ? { OVERDECK_LAUNCH_ID: launch } : {}) })

describe('the agent of a session', () => {
  it('is OVERDECK_AGENT_ID, without characters that do not belong in a file name', async () => {
    expect(await who({ OVERDECK_AGENT_ID: 'agent-pan-1' })).toEqual({ agentId: 'agent-pan-1', childSession: false })
    expect(await who({ OVERDECK_AGENT_ID: 'a/../b c$é_1.x' })).toEqual({ agentId: 'a..bc_1.x', childSession: false })
    expect(await who({ OVERDECK_AGENT_ID: '/ /' })).toEqual(NOBODY)
  })

  it('is nobody without an id and without tmux', async () => {
    expect(await who({})).toEqual(NOBODY)
    expect(existsSync(join(home, 'agents'))).toBe(false)
  })

  it('is the tmux session when TMUX is set, and nobody when tmux does not run', async () => {
    const bin = join(home, 'bin')
    mkdirSync(bin)
    const env = { TMUX: '/tmp/tmux-1/default,1,0', PATH: bin }
    expect(await who(env)).toEqual(NOBODY)
    writeFileSync(join(bin, 'tmux'), '#!/bin/sh\necho conv-7\n')
    chmodSync(join(bin, 'tmux'), 0o755)
    expect(await who({ ...env, PATH: [bin, process.env.PATH].join(delimiter) })).toEqual({ agentId: 'conv-7', childSession: false })
  })
})

describe('a claude that an agent starts from its own shell (PAN-7478)', () => {
  it('is a child session beside the living first session of the launch', async () => {
    expect(await session(LIVE, 'launch-1')).toEqual(SELF)
    expect(readFileSync(owner, 'utf8')).toBe(`launch-1 ${LIVE}\n`)
    expect(await session(OTHER_LIVE, 'launch-1')).toEqual(CHILD)
    expect(await session(LIVE, 'launch-1')).toEqual(SELF)
  })

  it('is the agent itself after a relaunch, while the process before still lives', async () => {
    await session(LIVE, 'launch-1')
    expect(await session(OTHER_LIVE, 'launch-2')).toEqual(SELF)
    expect(readFileSync(owner, 'utf8')).toBe(`launch-2 ${OTHER_LIVE}\n`)
  })

  it('is the agent itself when the recorded process has ended', async () => {
    await session(DEAD, 'launch-1')
    expect(await session(LIVE, 'launch-1')).toEqual(SELF)
    expect(readFileSync(owner, 'utf8')).toBe(`launch-1 ${LIVE}\n`)
  })

  it('works without a launch id', async () => {
    expect(await session(LIVE)).toEqual(SELF)
    expect(readFileSync(owner, 'utf8')).toBe(`- ${LIVE}\n`)
    expect(await session(OTHER_LIVE)).toEqual(CHILD)
  })

  it('is the agent itself when Claude Code names no process, also beside a recorded session', async () => {
    await session(LIVE, 'launch-1')
    expect(await session('', 'launch-1')).toEqual(SELF)
    expect(await session('12x', 'launch-1')).toEqual(SELF)
  })

  it.each(['', 'launch-1', 'launch-1 x y\n', 'launch-1 0\n', `launch-1 ${'9'.repeat(30)}\n`])('is the agent itself when the mark is damaged: %j', async (content) => {
    mkdirSync(join(home, 'agents', AGENT), { recursive: true })
    writeFileSync(owner, content)
    expect(await session(LIVE, 'launch-1')).toEqual(SELF)
  })
})
