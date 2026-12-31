/**
 * PAN-7178, PAN-8130: Overdeck's hooks run on every tool call of every agent. One Bash call started
 * 94 processes once, and 12 before the hooks became one Node program. This runs the registered
 * entries of one Bash call and records every program that they start.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildHookBundles } from '../../scripts/check-hook-bundles.mjs'
import { applyOverdeckHookRegistrations, type ClaudeSettings } from '../../src/lib/claude-hooks-registration.js'

let root: string
let log: string
let settings: ClaudeSettings

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'hook process count '))
  log = join(root, 'starts.log')
  const bin = join(root, 'bin')
  expect(buildHookBundles(bin)).toMatchObject({ ok: true })
  // Every child process of the hook program goes through this method.
  writeFileSync(join(root, 'record.cjs'), `
    const { appendFileSync } = require('node:fs')
    const { ChildProcess } = require('node:child_process')
    const { spawn } = ChildProcess.prototype
    appendFileSync(${JSON.stringify(log)}, 'node ' + process.argv.slice(2).join(' ') + '\\n')
    ChildProcess.prototype.spawn = function (options) {
      appendFileSync(${JSON.stringify(log)}, 'child ' + options.args.slice(2).join(' ') + '\\n')
      return spawn.call(this, options)
    }
  `)
  settings = {}
  applyOverdeckHookRegistrations(settings, bin, { platform: 'linux', resolveNode: () => process.execPath })
}, 120_000)

afterAll(() => { rmSync(root, { recursive: true, force: true }) })

function run(event: 'PreToolUse' | 'PostToolUse', home: string): string[] {
  rmSync(log, { force: true })
  const commands = settings.hooks![event]!.flatMap((group) => group.hooks.map((hook) => hook.command))
  expect(commands).toHaveLength(1)
  const result = spawnSync('/bin/sh', ['-c', commands[0]!], {
    input: JSON.stringify({ session_id: 's1', hook_event_name: event, tool_name: 'Bash', tool_input: { command: 'ls -la', description: 'List files' } }),
    env: {
      // An empty PATH: a hook that needs any other program would fail.
      PATH: join(root, 'no-programs'),
      HOME: home,
      OVERDECK_HOME: home,
      OVERDECK_AGENT_ID: 'agent-pan-1',
      OVERDECK_DASHBOARD_URL: 'http://127.0.0.1:9',
      OVERDECK_FLYWHEEL_RUN_ID: 'RUN-1',
      OVERDECK_COST_DELAY_SECONDS: '0',
      NODE_OPTIONS: `--require ${JSON.stringify(join(root, 'record.cjs'))}`,
    },
    encoding: 'utf8',
  })
  expect(result).toMatchObject({ status: 0, stderr: '' })
  return readFileSync(log, 'utf8').split('\n').filter((line) => line && !line.includes('cost-later') || line.startsWith('child'))
}

describe('the hooks of one Bash call', () => {
  it('start one Node for each event, and beside it only the cost run', () => {
    const home = join(root, 'home')
    mkdirSync(home)
    expect(run('PreToolUse', home)).toEqual(['node PreToolUse'])
    expect(run('PostToolUse', home)).toEqual(['node PostToolUse', 'child cost-later s1'])
  })
})

it('sync-sources/hooks holds no shell program for Claude Code', () => {
  const dir = join(process.cwd(), 'sync-sources', 'hooks')
  const programs = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.endsWith('.ts')).map(({ name }) => name)
  expect(programs.sort()).toEqual(['agent-isolation-guard', 'codex-notify-hook'])
  for (const name of programs) expect(spawnSync(process.execPath, ['--check', '--input-type=module'], { input: readFileSync(join(dir, name), 'utf8') }).status, name).toBe(0)
  expect(existsSync(join(dir, 'pan-hook-lib.sh'))).toBe(false)
})
