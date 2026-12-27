import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT_PATH = join(process.cwd(), 'sync-sources', 'hooks', 'session-start-hook')
const HOOK_LIB_PATH = join(process.cwd(), 'sync-sources', 'hooks', 'pan-hook-lib.sh')

function writeStubHookLib(dir: string, eventLog: string): void {
  const lib = `${readFileSync(HOOK_LIB_PATH, 'utf-8')}
set +e
pan_resolve_agent_id() {
  AGENT_ID="\${OVERDECK_AGENT_ID:-\${STUB_TMUX_SESSION:-}}"
  [ -n "$AGENT_ID" ]
}
pan_emit_event() {
  echo "$1|$2" >> "${eventLog}"
}
`
  writeFileSync(join(dir, 'pan-hook-lib.sh'), lib, 'utf-8')
  chmodSync(join(dir, 'pan-hook-lib.sh'), 0o755)
}

function writeStubCurl(dir: string): void {
  const curl = `#!/bin/bash
printf '%s\n' "$@" >> "$CURL_LOG"
[ -n "$STUB_BRIEFING" ] && printf '{"briefing":"%s"}' "$STUB_BRIEFING"
exit 0
`
  writeFileSync(join(dir, 'curl'), curl, 'utf-8')
  chmodSync(join(dir, 'curl'), 0o755)
}

function runHook(scriptDir: string, stdin: string, env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(join(scriptDir, 'session-start-hook'), [], {
      env: {
        ...process.env,
        // Agents run these tests with their own OVERDECK_* values set.
        HOME: join(scriptDir, 'user-home'),
        OVERDECK_AGENT_ID: '',
        OVERDECK_ISSUE_ID: '',
        OVERDECK_SESSION_TYPE: '',
        OVERDECK_BARE_CONTEXT: '',
        ...env,
        PATH: `${scriptDir}:${process.env.PATH ?? ''}`,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf-8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8') })
    child.on('close', (code) => resolve({ stdout, stderr, code: code ?? 0 }))
    child.on('error', () => resolve({ stdout, stderr, code: 1 }))
    // A hook that exits before reading stdin makes this write EPIPE; the exit code is the answer.
    child.stdin.on('error', () => {})
    child.stdin.write(stdin)
    child.stdin.end()
  })
}

describe('session-start-hook compaction repair (PAN-2884)', () => {
  let tempDir: string
  let eventLog: string
  let curlLog: string
  let overdeckHome: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'overdeck-session-start-hook-'))
    eventLog = join(tempDir, 'events.log')
    curlLog = join(tempDir, 'curl.log')
    overdeckHome = join(tempDir, 'home')
    mkdirSync(overdeckHome, { recursive: true })

    writeFileSync(join(tempDir, 'session-start-hook'), readFileSync(SCRIPT_PATH, 'utf-8'), 'utf-8')
    chmodSync(join(tempDir, 'session-start-hook'), 0o755)
    writeStubHookLib(tempDir, eventLog)
    writeStubCurl(tempDir)
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('emits corrective context after compaction and preserves lifecycle side effects', async () => {
    const input = JSON.stringify({
      session_id: 'session-2884',
      model: 'gpt-5.6-sol',
      source: 'compact',
      transcript_path: '/fixture/transcripts/session-2884.jsonl',
    })

    const { stdout, code } = await runHook(tempDir, input, {
      OVERDECK_AGENT_ID: 'agent-pan-2884',
      OVERDECK_HOME: overdeckHome,
      OVERDECK_DASHBOARD_URL: 'http://dashboard.test',
      PAN_DASHBOARD_URL: 'http://dashboard.test',
      CURL_LOG: curlLog,
    })

    expect(code).toBe(0)
    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: {
        hookEventName?: string
        additionalContext?: string
      }
    }
    expect(parsed.hookSpecificOutput?.hookEventName).toBe('SessionStart')
    expect(parsed.hookSpecificOutput?.additionalContext).toContain('harness-only instructions')
    expect(parsed.hookSpecificOutput?.additionalContext).toContain('use tools normally')

    const events = readFileSync(eventLog, 'utf-8')
    expect(events).toContain('"kind":"activity","activity":"idle"')
    expect(events).toContain('"kind": "model_set"')
    expect(events).toContain('"model": "gpt-5.6-sol"')

    const ready = JSON.parse(readFileSync(join(overdeckHome, 'agents', 'agent-pan-2884', 'ready.json'), 'utf-8'))
    expect(ready).toMatchObject({
      ready: true,
      agentId: 'agent-pan-2884',
      sessionId: 'session-2884',
      reason: 'session-start',
    })
    const indexEntry = JSON.parse(readFileSync(
      join(overdeckHome, 'agents', 'agent-pan-2884', 'sessions.json'),
      'utf-8',
    ))
    expect(indexEntry).toMatchObject({
      sessionId: 'session-2884',
      source: 'session-start-hook',
      harness: 'claude-code',
      model: 'gpt-5.6-sol',
      path: '/fixture/transcripts/session-2884.jsonl',
    })

    const curlArgs = readFileSync(curlLog, 'utf-8')
    expect(curlArgs).toContain('http://dashboard.test/api/memory/session/start')
    expect(curlArgs).toContain('"source":"compact"')
    expect(curlArgs).toContain('"agentId":"agent-pan-2884"')
  })

  it.each([
    ['startup', { source: 'startup' }],
    ['resume', { source: 'resume' }],
    ['clear', { source: 'clear' }],
    ['missing source', {}],
  ])('emits no stdout context for %s SessionStart events', async (_label, source) => {
    const { stdout, code } = await runHook(tempDir, JSON.stringify({ session_id: 'session-2884', ...source }), {
      OVERDECK_AGENT_ID: 'agent-pan-2884',
      OVERDECK_HOME: overdeckHome,
      PAN_DASHBOARD_URL: 'http://dashboard.test',
      CURL_LOG: curlLog,
    })

    expect(code).toBe(0)
    expect(stdout.trim()).toBe('')
  })

  it('injects nothing in a bare conversation but still observes the session (PAN-4185)', async () => {
    const { stdout, code } = await runHook(tempDir, JSON.stringify({
      session_id: 'session-4185',
      model: 'claude-opus-5-5',
      source: 'compact',
      transcript_path: '/fixture/transcripts/session-4185.jsonl',
    }), {
      OVERDECK_AGENT_ID: 'conv-4185',
      OVERDECK_HOME: overdeckHome,
      PAN_DASHBOARD_URL: 'http://dashboard.test',
      CURL_LOG: curlLog,
      OVERDECK_BARE_CONTEXT: '1',
    })

    expect(code).toBe(0)
    // No compaction note, no memory briefing: nothing reaches the model.
    expect(stdout.trim()).toBe('')
    // No memory retrieval round-trip either.
    let curlArgs = ''
    try { curlArgs = readFileSync(curlLog, 'utf-8') } catch { /* curl never ran */ }
    expect(curlArgs).not.toContain('/api/memory/session/start')

    // The observing half still runs: activity, model, ready signal, session index.
    const events = readFileSync(eventLog, 'utf-8')
    expect(events).toContain('"kind":"activity","activity":"idle"')
    expect(events).toContain('"model": "claude-opus-5-5"')
    const ready = JSON.parse(readFileSync(join(overdeckHome, 'agents', 'conv-4185', 'ready.json'), 'utf-8'))
    expect(ready).toMatchObject({ ready: true, agentId: 'conv-4185', sessionId: 'session-4185' })
    const indexEntry = JSON.parse(readFileSync(join(overdeckHome, 'agents', 'conv-4185', 'sessions.json'), 'utf-8'))
    expect(indexEntry).toMatchObject({ sessionId: 'session-4185', path: '/fixture/transcripts/session-4185.jsonl' })
  })
})

describe('session-start-hook after a compaction (PAN-7458)', () => {
  const NOTE_END = 'use tools normally.'
  const PROMISE = 'Keep every promise the summary lists as open, or tell the person that you cannot.'
  const CHECKLIST = 'Your checklist: "pan task next PAN-7458" lists the open items you can work on'
  const FLYWHEEL_STATUS = 'Run "pan flywheel status --json": your next tick is lastTick.tick + 1.'

  let tempDir: string
  let overdeckHome: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'overdeck-session-start-compact-'))
    overdeckHome = join(tempDir, 'home')
    mkdirSync(overdeckHome, { recursive: true })
    writeFileSync(join(tempDir, 'session-start-hook'), readFileSync(SCRIPT_PATH, 'utf-8'), 'utf-8')
    chmodSync(join(tempDir, 'session-start-hook'), 0o755)
    writeStubHookLib(tempDir, join(tempDir, 'events.log'))
    writeStubCurl(tempDir)
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  function writePrompt(agentId: string, name: string): string {
    const dir = join(overdeckHome, 'agents', agentId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), 'assignment')
    return join(dir, name)
  }

  function writeFlywheelSkill(): string {
    const dir = join(tempDir, 'user-home', '.claude', 'skills', 'pan-flywheel')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), '## Phase 4')
    return join(dir, 'SKILL.md')
  }

  async function run(env: Record<string, string>, source = 'compact'): Promise<string> {
    const { stdout, code } = await runHook(tempDir, JSON.stringify({ session_id: 'session-7458', source }), {
      OVERDECK_HOME: overdeckHome,
      PAN_DASHBOARD_URL: 'http://dashboard.test',
      CURL_LOG: join(tempDir, 'curl.log'),
      ...env,
    })
    expect(code).toBe(0)
    return stdout
  }

  // JSON.parse fails on two objects, so this also proves the hook prints one.
  function contextOf(stdout: string): string {
    return (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext
  }

  const added = (context: string): string => context.slice(context.indexOf(NOTE_END) + NOTE_END.length)

  const WORK = { OVERDECK_AGENT_ID: 'agent-pan-7458', OVERDECK_SESSION_TYPE: 'work', OVERDECK_ISSUE_ID: 'PAN-7458' }

  it('points a work agent at its assignment and checklist, before the briefing', async () => {
    const prompt = writePrompt('agent-pan-7458', 'initial-prompt.md')

    const context = contextOf(await run({ ...WORK, STUB_BRIEFING: 'BRIEFING-MARKER' }))

    expect(context).toContain('harness-only instructions')
    expect(context).toContain(PROMISE)
    expect(context).toContain(`Your full assignment is in ${prompt}. Read it again if the summary leaves out a part.`)
    expect(context).toContain(CHECKLIST)
    expect(context).toContain('"pan task show PAN-7458 <item>" shows one with its criteria.')
    expect(context).toContain('Check git status and git log before you repeat work.')
    expect(context).not.toContain('pan flywheel')
    expect(context.indexOf(PROMISE)).toBeGreaterThan(context.indexOf(NOTE_END))
    expect(context.endsWith('BRIEFING-MARKER')).toBe(true)
    expect(added(context).replace('BRIEFING-MARKER', '').length).toBeLessThan(2000)
  })

  it('leaves out the assignment line when no prompt file exists', async () => {
    const context = contextOf(await run(WORK))

    expect(context).toContain(PROMISE)
    expect(context).not.toContain('Your full assignment')
  })

  it('names the planning prompt of a planning session and no checklist', async () => {
    const planning = writePrompt('planning-pan-7458', 'planning-prompt.md')
    writePrompt('planning-pan-7458', 'initial-prompt.md')

    const context = contextOf(await run({
      OVERDECK_AGENT_ID: 'planning-pan-7458',
      OVERDECK_SESSION_TYPE: 'plan',
      OVERDECK_ISSUE_ID: 'PAN-7458',
    }))

    expect(context).toContain(`Your full assignment is in ${planning}.`)
    expect(context).not.toContain('initial-prompt.md')
    expect(context).not.toContain('Your checklist')
  })

  it('gives the Flywheel its tick rule and the end of its skill', async () => {
    const skill = writeFlywheelSkill()

    const context = contextOf(await run({ OVERDECK_AGENT_ID: 'conv-flywheel' }))

    expect(context).toContain(PROMISE)
    expect(context).toContain(FLYWHEEL_STATUS)
    expect(context).toContain(`Read ${skill} from "## Phase 4" to its end; a compaction cuts it off.`)
    expect(context).not.toContain('Your checklist')
  })

  it('leaves out the skill line when the Flywheel skill is not installed', async () => {
    const context = contextOf(await run({ OVERDECK_AGENT_ID: 'conv-flywheel' }))

    expect(context).toContain(FLYWHEEL_STATUS)
    expect(context).not.toContain('## Phase 4')
  })

  it('gives a plain conversation the promise line only', async () => {
    writeFlywheelSkill()

    const context = contextOf(await run({ OVERDECK_AGENT_ID: 'conv-7458' }))

    expect(added(context).trim()).toBe(PROMISE)
  })

  it.each(['startup', 'resume', 'clear'])('adds nothing on %s', async (source) => {
    writePrompt('agent-pan-7458', 'initial-prompt.md')

    expect((await run(WORK, source)).trim()).toBe('')
  })

  it('adds nothing in a bare session', async () => {
    writePrompt('agent-pan-7458', 'initial-prompt.md')

    expect((await run({ ...WORK, OVERDECK_BARE_CONTEXT: '1' })).trim()).toBe('')
  })

  it('adds nothing to a session that only has a tmux name', async () => {
    const context = contextOf(await run({ STUB_TMUX_SESSION: 'my-own-session' }))

    expect(added(context)).toBe('')
  })
})
