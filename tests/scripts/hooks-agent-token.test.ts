/**
 * PAN-5754 WI-13: hook scripts authenticate with the agent token when
 * OVERDECK_AGENT_TOKEN_FILE is set and never read or create internal-token;
 * without it they send the internal-token header as before. A stub curl on PATH
 * records the arguments each hook sends.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const HOOKS = join(process.cwd(), 'sync-sources', 'hooks')
const AGENT_TOKEN = `odk_${'c'.repeat(64)}`
const INTERNAL = 'f'.repeat(64)

let dir: string
let bin: string
let home: string
let overdeckHome: string
let curlLog: string
let tokenFile: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pan-5754-hooks-'))
  bin = join(dir, 'bin')
  home = join(dir, 'home')
  overdeckHome = join(home, '.overdeck')
  curlLog = join(dir, 'curl.log')
  tokenFile = join(dir, 'mcp-token')
  mkdirSync(bin, { recursive: true })
  mkdirSync(overdeckHome, { recursive: true })
  writeFileSync(tokenFile, `${AGENT_TOKEN}\n`, { mode: 0o600 })
  // The stub answers 200 for -w '%{http_code}' callers and records every argument.
  writeFileSync(join(bin, 'curl'), `#!/bin/bash\nprintf '%s\\n' "$@" >> '${curlLog}'\nprintf '200'\n`)
  chmodSync(join(bin, 'curl'), 0o755)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function run(script: string, stdin: string, env: Record<string, string>): { status: number | null; curl: string } {
  const result = spawnSync('bash', ['-c', script], {
    input: stdin,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      OVERDECK_HOME: overdeckHome,
      OVERDECK_DASHBOARD_URL: 'http://dashboard.test',
      PAN_DASHBOARD_URL: 'http://dashboard.test',
      OVERDECK_INTERNAL_TOKEN: '',
      OVERDECK_AGENT_TOKEN_FILE: '',
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      ...env,
    },
  })
  return { status: result.status, curl: existsSync(curlLog) ? readFileSync(curlLog, 'utf8') : '' }
}

const SESSION_START = JSON.stringify({ session_id: 'session-5754', source: 'startup' })
const sessionStart = `bash ${JSON.stringify(join(HOOKS, 'session-start-hook'))}`

describe('hook scripts and the agent token (PAN-5754 WI-13)', () => {
  it('session-start-hook sends the Bearer agent token and no internal-token header when isolated', () => {
    writeFileSync(join(overdeckHome, 'internal-token'), INTERNAL)
    const { status, curl } = run(sessionStart, SESSION_START, { OVERDECK_AGENT_ID: 'agent-pan-5754', OVERDECK_AGENT_TOKEN_FILE: tokenFile })
    expect(status).toBe(0)
    expect(curl).toContain('http://dashboard.test/api/memory/session/start')
    expect(curl).toContain(`Authorization: Bearer ${AGENT_TOKEN}`)
    expect(curl).not.toContain('x-overdeck-internal-token')
    expect(curl).not.toContain(INTERNAL)
  })

  it('session-start-hook keeps the internal-token header when not isolated', () => {
    writeFileSync(join(overdeckHome, 'internal-token'), INTERNAL)
    const { curl } = run(sessionStart, SESSION_START, { OVERDECK_AGENT_ID: 'agent-pan-5754' })
    expect(curl).toContain(`x-overdeck-internal-token: ${INTERNAL}`)
    expect(curl).not.toContain('Authorization: Bearer')
  })

  it("pan-hook-lib.sh's event emit sends Bearer and never creates internal-token", () => {
    const script = `. ${JSON.stringify(join(HOOKS, 'pan-hook-lib.sh'))}; pan_emit_event agent-pan-5754 '{"kind":"activity","activity":"idle"}'`
    const { curl } = run(script, '', { OVERDECK_AGENT_TOKEN_FILE: tokenFile })
    expect(curl).toContain('http://dashboard.test/api/agents/agent-pan-5754/heartbeat')
    expect(curl).toContain(`Authorization: Bearer ${AGENT_TOKEN}`)
    expect(existsSync(join(overdeckHome, 'internal-token'))).toBe(false)
  })

  it('permission-event-hook sends Bearer only when isolated', () => {
    const hook = `bash ${JSON.stringify(join(HOOKS, 'permission-event-hook'))}`
    expect(run(hook, '{}', { OVERDECK_AGENT_TOKEN_FILE: tokenFile }).curl).toContain(`Authorization: Bearer ${AGENT_TOKEN}`)
    rmSync(curlLog, { force: true })
    expect(run(hook, '{}', {}).curl).not.toContain('Authorization')
  })

  it('permission-event-hook sends a payload too large for a command argument (PAN-7178)', () => {
    const body = join(dir, 'body.json')
    writeFileSync(join(bin, 'curl'), `#!/bin/bash\ncat > '${body}'\n`)
    const payload = JSON.stringify({ hook_event_name: 'PostToolUse', tool_response: 'x'.repeat(300_000) })

    expect(run(`bash ${JSON.stringify(join(HOOKS, 'permission-event-hook'))}`, payload, {}).status).toBe(0)

    expect(readFileSync(body, 'utf8').trimEnd()).toBe(payload)
  })

  describe('permission-event-hook output (PAN-7057)', () => {
    const NOTE = 'Overdeck: this Bash call waited 22 h for permission.'
    const stdout = (event: string, env: Record<string, string> = {}, body: unknown = { ok: true, note: NOTE }) => {
      writeFileSync(join(bin, 'curl'), `#!/bin/bash\nprintf '%s' '${JSON.stringify(body)}'\n`)
      return spawnSync('bash', [join(HOOKS, 'permission-event-hook')], {
        input: JSON.stringify({ hook_event_name: event }),
        encoding: 'utf8',
        env: { ...process.env, HOME: home, OVERDECK_AGENT_TOKEN_FILE: '', OVERDECK_BARE_CONTEXT: '', PATH: `${bin}:${process.env.PATH ?? ''}`, ...env },
      }).stdout
    }

    it('passes the note to the agent beside the tool result', () => {
      for (const event of ['PostToolUse', 'PostToolUseFailure']) {
        expect(JSON.parse(stdout(event))).toEqual({ hookSpecificOutput: { hookEventName: event, additionalContext: NOTE } })
      }
    })

    it('prints nothing that could read as a decision, and nothing without a note or in a bare conversation', () => {
      expect(stdout('PermissionRequest')).toBe('')
      expect(stdout('Stop')).toBe('')
      expect(stdout('PostToolUse', {}, { ok: true, waiting: false })).toBe('')
      expect(stdout('PostToolUse', { OVERDECK_BARE_CONTEXT: '1' })).toBe('')
    })
  })
})
