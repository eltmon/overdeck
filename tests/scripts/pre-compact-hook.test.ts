/**
 * PAN-7458: Claude Code reads a PreCompact hook's stdout as instructions for the
 * summary. The script runs in place with stub `curl` and `tmux` on PATH.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = join(process.cwd(), 'sync-sources', 'hooks', 'pre-compact-hook')

const INSTRUCTIONS = `In addition to any other instructions, keep these in the summary under the heading "Open work":
- this session's role, its issue ID, the task in progress and the next step;
- every promise to a person or another agent that is not kept yet: what, to whom, by when;
- questions that wait for an answer, and what was approved or refused, in the words used;
- background commands, workers and scheduled messages this session still waits for;
- in the Flywheel conversation, the last "flywheel-tick:" line, copied exactly.
`

let dir: string
let bin: string
let curlLog: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-7458-pre-compact-'))
  bin = join(dir, 'bin')
  curlLog = join(dir, 'curl.log')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'curl'), `#!/bin/bash\nprintf '%s\\n' "$@" >> '${curlLog}'\nprintf '200'\n`)
  writeFileSync(join(bin, 'tmux'), "#!/bin/bash\necho 'my-own-session'\n")
  chmodSync(join(bin, 'curl'), 0o755)
  chmodSync(join(bin, 'tmux'), 0o755)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function run(env: Record<string, string>): { status: number | null; stdout: string; curl: string } {
  const result = spawnSync('bash', [SCRIPT], {
    input: JSON.stringify({ session_id: 'session-7458', trigger: 'auto' }),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: join(dir, 'home'),
      OVERDECK_HOME: join(dir, 'home', '.overdeck'),
      OVERDECK_DASHBOARD_URL: 'http://dashboard.test',
      OVERDECK_INTERNAL_TOKEN: '',
      OVERDECK_AGENT_TOKEN_FILE: '',
      // Agents run these tests with their own OVERDECK_* values set.
      OVERDECK_AGENT_ID: '',
      OVERDECK_BARE_CONTEXT: '',
      TMUX: '',
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      ...env,
    },
  })
  return { status: result.status, stdout: result.stdout, curl: existsSync(curlLog) ? readFileSync(curlLog, 'utf8') : '' }
}

describe('pre-compact-hook (PAN-7458)', () => {
  it('prints the summary instructions and nothing else, and still reports the compaction', () => {
    const { status, stdout, curl } = run({ OVERDECK_AGENT_ID: 'agent-pan-7458' })

    expect(status).toBe(0)
    expect(stdout).toBe(INSTRUCTIONS)
    expect(curl).toContain('http://dashboard.test/api/agents/agent-pan-7458/heartbeat')
    expect(curl).toContain('"tool": "compact"')
  })

  it('prints nothing in a bare conversation but still reports the compaction', () => {
    const { status, stdout, curl } = run({ OVERDECK_AGENT_ID: 'conv-7458', OVERDECK_BARE_CONTEXT: '1' })

    expect(status).toBe(0)
    expect(stdout).toBe('')
    expect(curl).toContain('/api/agents/conv-7458/heartbeat')
  })

  it("prints nothing in a person's own tmux session, which has no agent id", () => {
    const { status, stdout, curl } = run({ TMUX: '/tmp/tmux-1000/default,1,0' })

    expect(status).toBe(0)
    expect(stdout).toBe('')
    expect(curl).toContain('/api/agents/my-own-session/heartbeat')
  })
})
