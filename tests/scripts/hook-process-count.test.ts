/**
 * PAN-7178: Overdeck's hooks run on every tool call of every agent. One Bash
 * call started 94 processes and took 0.3 s, mostly one jq for each field a hook
 * read. This counts the programs the hooks start for one Bash call.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Each case starts real processes, which is slow on a loaded CI runner.
vi.setConfig({ testTimeout: 30_000 })

const HOOKS = join(process.cwd(), 'sync-sources', 'hooks')
const PROGRAMS = ['awk', 'cat', 'date', 'dirname', 'flock', 'git', 'grep', 'head', 'jq', 'mkdir', 'node', 'python3', 'rm', 'sed', 'tr', 'wc']
const BASH_CALL_HOOKS = {
  PreToolUse: ['pre-tool-hook', 'auto-approve-hook', 'gh-issue-trailer-hook', 'tmux-send-keys-guard'],
  PostToolUse: ['heartbeat-hook', 'permission-event-hook'],
}

let root: string
let bin: string
let log: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hook-process-count-'))
  bin = join(root, 'bin')
  log = join(root, 'starts.log')
  mkdirSync(bin)
  mkdirSync(join(root, 'home', '.overdeck'), { recursive: true })
  for (const name of PROGRAMS) {
    const real = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim()
    if (real) writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> '${log}'\nexec '${real}' "$@"\n`)
  }
  writeFileSync(join(bin, 'curl'), `#!/bin/sh\necho curl >> '${log}'\nprintf 200\n`)
  // Cost recording waits in the background; the test ends before it would run.
  writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n')
  for (const name of [...PROGRAMS, 'curl', 'sleep']) if (existsSync(join(bin, name))) chmodSync(join(bin, name), 0o755)
  for (const name of ['pan-hook-lib.sh', ...BASH_CALL_HOOKS.PreToolUse, ...BASH_CALL_HOOKS.PostToolUse]) {
    copyFileSync(join(HOOKS, name), join(root, name))
  }
  // Present, so the trailer shim would start node if it did not check first.
  writeFileSync(join(root, 'gh-issue-trailer-hook.js'), '')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

it('starts at most two programs besides curl in each hook, and one jq at most', () => {
  for (const [event, hooks] of Object.entries(BASH_CALL_HOOKS)) {
    for (const hook of hooks) {
      rmSync(log, { force: true })
      const result = spawnSync('bash', [join(root, hook)], {
        input: JSON.stringify({
          hook_event_name: event,
          transcript_path: join(root, 'transcript.jsonl'),
          tool_name: 'Bash',
          tool_input: { command: 'ls -la', description: 'List files' },
        }),
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: join(root, 'home'),
          OVERDECK_HOME: join(root, 'home', '.overdeck'),
          OVERDECK_AGENT_ID: 'agent-pan-1',
          OVERDECK_DASHBOARD_URL: 'http://127.0.0.1:9',
          OVERDECK_FLYWHEEL_RUN_ID: 'RUN-1',
        },
      })
      const starts = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []

      expect(result.status, hook).toBe(0)
      expect(starts.filter((name) => name === 'jq').length, `${hook}: ${starts.join(' ')}`).toBeLessThanOrEqual(1)
      // mkdir runs only on an agent's first call.
      expect(starts.filter((name) => name !== 'curl' && name !== 'mkdir').length, `${hook}: ${starts.join(' ')}`).toBeLessThanOrEqual(2)
    }
  }
})
