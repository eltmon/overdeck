import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import overdeckPiExtension, {
  handleSessionStart,
  handleToolExecutionEnd,
  handleTurnEnd,
  handleTurnCompletion,
  handlePanDone,
  dispatchControlCommand,
  normalizePiSessionStart,
  normalizePiTurnEnd,
  handleSessionBriefingContext,
  handleConversationControlSessionStart,
  handleWorkspaceContext,
  overdeckPathsFor,
  drainConversationControlCommands,
  processControlCommandFile,
  probePiExtensionCapabilities,
  setThinkingLevelIfSupported,
  type PiExtensionAPI,
  type PiCommand,
  type ThinkingLevel,
} from '../index.js'

function makeFakeHome(): { home: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'pan-pi-ext-'))
  return {
    home,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
}

const fixedTime = '2026-05-07T05:00:00.000Z'
const now = () => fixedTime

// Track fetch calls and control responses per test.
type FetchResponse = { status: number; body?: Record<string, unknown>; reject?: boolean }
let fetchCalls: { url: string; body: unknown; headers: Record<string, string> }[] = []
let fetchResponse: FetchResponse = { status: 200 }
let fetchResponses = new Map<string, FetchResponse>()

beforeEach(() => {
  fetchCalls = []
  fetchResponse = { status: 200 }
  fetchResponses = new Map()
  // Neutralize any ambient OVERDECK_DASHBOARD_URL (set on developer machines
  // running a live `pan dev`) so the default-host tests assert against the
  // production fallback (http://localhost:3011), not the host's value. Tests
  // that exercise the env var stub it explicitly; afterEach unstubs.
  vi.stubEnv('OVERDECK_DASHBOARD_URL', undefined)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const url = _url
      const body = init?.body ? JSON.parse(init.body as string) : undefined
      fetchCalls.push({ url, body, headers: init?.headers as Record<string, string> })
      const response = fetchResponses.get(url) ?? fetchResponse
      if (response.reject) throw new Error('dashboard unavailable')
      return {
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        json: async () => response.body ?? {},
      } as Response
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('handleSessionStart', () => {
  let h: ReturnType<typeof makeFakeHome>
  beforeEach(() => { h = makeFakeHome() })
  afterEach(() => h.cleanup())

  it('writes ~/.overdeck/agents/<id>/ready.json with sessionId and pid', async () => {
    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-abc' },
    )
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    expect(existsSync(paths.readyPath)).toBe(true)
    const body = JSON.parse(readFileSync(paths.readyPath, 'utf8'))
    expect(body).toEqual({
      agentId: 'agent-pan-636',
      sessionId: 'sess-abc',
      reason: 'new',
      timestamp: fixedTime,
      pid: 4242,
    })
  })

  it('appends the Pi session id to sessions.json', async () => {
    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-resume-target' },
    )
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    expect(JSON.parse(readFileSync(paths.sessionsIndexPath, 'utf8').trim())).toEqual({
      sessionId: 'sess-resume-target',
      at: fixedTime,
      source: 'session-start',
      harness: 'pi',
      model: 'unknown',
    })
  })

  it('appends the recorded transcript path when a matching session log file exists (PAN-3959)', async () => {
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    const sessionDir = join(paths.agentDir, 'sessions', 'bucket-1')
    mkdirSync(sessionDir, { recursive: true })
    const logPath = join(sessionDir, 'sess-with-log.jsonl')
    writeFileSync(logPath, '{}\n')

    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-with-log' },
    )

    expect(JSON.parse(readFileSync(paths.sessionsIndexPath, 'utf8').trim())).toEqual({
      sessionId: 'sess-with-log',
      at: fixedTime,
      source: 'session-start',
      harness: 'pi',
      model: 'unknown',
      path: logPath,
    })
  })

  it('finds a prefixed session log file nested under a bucket subdirectory (PAN-3959)', async () => {
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    const nestedDir = join(paths.agentDir, 'sessions', 'bucket-2', 'agents')
    mkdirSync(nestedDir, { recursive: true })
    const logPath = join(nestedDir, 'main_sess-nested.jsonl')
    writeFileSync(logPath, '{}\n')

    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-nested' },
    )

    expect(JSON.parse(readFileSync(paths.sessionsIndexPath, 'utf8').trim()).path).toBe(logPath)
  })

  it('records no path key when no matching session log file exists (PAN-3959)', async () => {
    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-no-log' },
    )
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    expect(JSON.parse(readFileSync(paths.sessionsIndexPath, 'utf8').trim())).toEqual({
      sessionId: 'sess-no-log',
      at: fixedTime,
      source: 'session-start',
      harness: 'pi',
      model: 'unknown',
    })
  })

  it('does not create a session index when Pi reports no session id', async () => {
    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new' /* sessionId omitted */ },
    )
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    expect(existsSync(paths.sessionsIndexPath)).toBe(false)
  })

  it('PAN-1134: POSTs model_set + activity idle to the dashboard', async () => {
    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-abc' },
    )
    expect(fetchCalls.length).toBe(2)
    expect(fetchCalls[0]!.url).toBe('http://localhost:3011/api/agents/agent-pan-636/heartbeat')
    expect(fetchCalls[0]!.body).toEqual({
      kind: 'model_set',
      model: 'pi',
      claudeSessionId: 'sess-abc',
      // PAN-5223: the extension indexed this session itself; the server must not add a second row.
      sessionIndexed: true,
      timestamp: fixedTime,
    })
    expect(fetchCalls[1]!.body).toEqual({
      kind: 'activity',
      activity: 'idle',
      timestamp: fixedTime,
    })
  })

  it('attaches the internal token when one is available', async () => {
    mkdirSync(join(h.home, '.overdeck'), { recursive: true })
    writeFileSync(join(h.home, '.overdeck', 'internal-token'), 'test-token\n')

    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-abc' },
    )

    expect(fetchCalls[0]!.headers['x-overdeck-internal-token']).toBe('test-token')
  })

  it('PAN-5754: sends the Bearer agent token and no internal-token header when OVERDECK_AGENT_TOKEN_FILE is set', async () => {
    mkdirSync(join(h.home, '.overdeck'), { recursive: true })
    writeFileSync(join(h.home, '.overdeck', 'internal-token'), 'test-token\n')
    const tokenFile = join(h.home, 'mcp-token')
    writeFileSync(tokenFile, `odk_${'9'.repeat(64)}\n`)
    const previous = process.env['OVERDECK_AGENT_TOKEN_FILE']
    process.env['OVERDECK_AGENT_TOKEN_FILE'] = tokenFile
    try {
      await handleSessionStart(
        { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
        { reason: 'new', sessionId: 'sess-abc' },
      )
    } finally {
      if (previous === undefined) delete process.env['OVERDECK_AGENT_TOKEN_FILE']
      else process.env['OVERDECK_AGENT_TOKEN_FILE'] = previous
    }
    expect(fetchCalls[0]!.headers['authorization']).toBe(`Bearer odk_${'9'.repeat(64)}`)
    expect(fetchCalls[0]!.headers['x-overdeck-internal-token']).toBeUndefined()
  })

  it('buffers to pending-events.jsonl when dashboard returns 503', async () => {
    fetchResponse = { status: 503 }
    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-abc' },
    )
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    expect(existsSync(paths.pendingEventsPath)).toBe(true)
    const lines = readFileSync(paths.pendingEventsPath, 'utf8').trim().split('\n')
    expect(lines.length).toBe(2)
    expect(JSON.parse(lines[0]!).kind).toBe('model_set')
    expect(JSON.parse(lines[1]!).kind).toBe('activity')
  })

  it('caps pending event replay to a bounded tail when dashboard remains unavailable', async () => {
    fetchResponse = { status: 503 }
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    mkdirSync(join(h.home, '.overdeck', 'agents', 'agent-pan-636'), { recursive: true })
    const lines = Array.from({ length: 350 }, (_, index) => JSON.stringify({ kind: 'activity', activity: 'idle', sequence: index }))
    writeFileSync(paths.pendingEventsPath, `${lines.join('\n')}\n`)

    await handleToolExecutionEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 99, now },
      { toolName: 'Bash', isError: false },
    )

    const remaining = readFileSync(paths.pendingEventsPath, 'utf8').trim().split('\n')
    expect(remaining.length).toBeLessThanOrEqual(202)
    expect(JSON.parse(remaining[0]!).sequence).toBeGreaterThanOrEqual(150)
  })

  it('flushes pending events on the next successful POST', async () => {
    // First call fails.
    fetchResponse = { status: 503 }
    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-abc' },
    )
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    expect(existsSync(paths.pendingEventsPath)).toBe(true)

    // Second call succeeds — should drain pending first, then POST new events.
    fetchResponse = { status: 200 }
    fetchCalls = []
    await handleToolExecutionEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 99, now },
      { toolName: 'Bash', isError: false },
    )

    // 2 buffered + activity + cost = 4 POSTs total.
    expect(fetchCalls.length).toBe(4)
    expect(fetchCalls[0]!.body).toEqual({ kind: 'model_set', model: 'pi', claudeSessionId: 'sess-abc', sessionIndexed: true, timestamp: fixedTime })
    expect(fetchCalls[1]!.body).toEqual({ kind: 'activity', activity: 'idle', timestamp: fixedTime })
    expect(fetchCalls[2]!.body).toEqual({ kind: 'activity', activity: 'working', tool: 'Bash', timestamp: fixedTime })
    expect(fetchCalls[3]!.body).toMatchObject({ kind: 'cost-event', tool: 'Bash', costUsd: null })

    // Pending file should be gone after successful drain.
    expect(existsSync(paths.pendingEventsPath)).toBe(false)
  })

  it('drops events on 4xx (client error) without buffering', async () => {
    fetchResponse = { status: 422 }
    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-abc' },
    )
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    expect(existsSync(paths.pendingEventsPath)).toBe(false)
  })

  it('respects OVERDECK_DASHBOARD_URL env var', async () => {
    vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://dashboard.local:9999')
    await handleSessionStart(
      { agentId: 'agent-pan-636', home: h.home, pid: 4242, now },
      { reason: 'new', sessionId: 'sess-abc' },
    )
    expect(fetchCalls[0]!.url).toBe('http://dashboard.local:9999/api/agents/agent-pan-636/heartbeat')
    vi.unstubAllEnvs()
  })
})

describe('Pi system prompt context', () => {
  let h: ReturnType<typeof makeFakeHome>
  beforeEach(() => { h = makeFakeHome() })
  afterEach(() => h.cleanup())

  it('appends workspace context and session briefing in order', async () => {
    const cwd = join(h.home, 'workspace')
    mkdirSync(join(cwd, '.pan', 'context'), { recursive: true })
    writeFileSync(join(cwd, '.pan', 'context', 'workspace.md'), 'workspace context')
    writeFileSync(join(h.home, 'session-context.md'), 'live briefing context')
    const appended: string[] = []
    const ctx = { appendSystemPrompt: vi.fn(async (text: string) => { appended.push(text) }) }

    await handleWorkspaceContext(ctx, cwd)
    await handleSessionBriefingContext(ctx, h.home)

    expect(appended).toEqual(['workspace context', 'live briefing context'])
    expect(ctx.appendSystemPrompt).toHaveBeenCalledTimes(2)
  })
})

describe('extension control capabilities', () => {
  it('reports supported runtime control methods', () => {
    const runtime = {
      on: () => {},
      registerCommand: () => {},
      sendUserMessage: () => {},
      setThinkingLevel: () => {},
      getThinkingLevel: () => 'high' as ThinkingLevel,
      setModel: () => {},
      exec: () => {},
    } satisfies PiExtensionAPI
    const ctx = { compact: () => {} }

    expect(probePiExtensionCapabilities(runtime, ctx)).toEqual({
      sendUserMessage: true,
      setThinkingLevel: true,
      getThinkingLevel: true,
      setModel: true,
      exec: true,
      compact: true,
    })
  })

  it('no-ops instead of throwing when setThinkingLevel is unsupported', async () => {
    const runtime = {
      on: () => {},
      registerCommand: () => {},
      sendUserMessage: () => {},
      setModel: () => {},
    } satisfies PiExtensionAPI

    await expect(setThinkingLevelIfSupported(runtime, 'high')).resolves.toBe(false)
  })

  it('dispatches setThinkingLevel when the runtime supports it', async () => {
    const setThinkingLevel = vi.fn()
    const runtime = {
      on: () => {},
      registerCommand: () => {},
      setThinkingLevel,
    } satisfies PiExtensionAPI

    await expect(setThinkingLevelIfSupported(runtime, 'low')).resolves.toBe(true)
    expect(setThinkingLevel).toHaveBeenCalledWith('low')
  })

  it('skips malformed control files without crashing later command processing', async () => {
    const h = makeFakeHome()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const paths = overdeckPathsFor('conv-one', h.home)
      mkdirSync(paths.controlDir, { recursive: true })
      const badFile = join(paths.controlDir, 'bad.json')
      const goodFile = join(paths.controlDir, 'good.json')
      writeFileSync(badFile, 'not json')
      writeFileSync(goodFile, JSON.stringify({ id: 'cmd-good', type: 'steer', message: 'pivot', source: 'operator' }))
      const sendUserMessage = vi.fn()
      const runtime: PiExtensionAPI = {
        on: () => {},
        registerCommand: () => {},
        sendUserMessage,
      }

      await expect(processControlCommandFile({ agentId: 'conv-one', home: h.home, now }, runtime, {}, badFile)).resolves.toBeUndefined()
      await processControlCommandFile({ agentId: 'conv-one', home: h.home, now }, runtime, {}, goodFile)

      expect(warn).toHaveBeenCalled()
      expect(existsSync(badFile)).toBe(false)
      expect(sendUserMessage).toHaveBeenCalledWith('pivot', { deliverAs: 'steer' })
    } finally {
      warn.mockRestore()
      h.cleanup()
    }
  })

  it('silently ignores watcher events for already-processed (missing) command files', async () => {
    const h = makeFakeHome()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const paths = overdeckPathsFor('conv-gone', h.home)
      mkdirSync(paths.controlDir, { recursive: true })
      const sendUserMessage = vi.fn()
      const runtime: PiExtensionAPI = {
        on: () => {},
        registerCommand: () => {},
        sendUserMessage,
      }

      // The directory watcher also fires for the unlink of a processed file;
      // that late event must not warn or dispatch anything.
      await expect(processControlCommandFile({ agentId: 'conv-gone', home: h.home, now }, runtime, {}, join(paths.controlDir, 'gone.json'))).resolves.toBeUndefined()

      expect(sendUserMessage).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      h.cleanup()
    }
  })

  it('removes stale .claimed leftovers at drain time without re-dispatching them', async () => {
    const h = makeFakeHome()
    try {
      const paths = overdeckPathsFor('conv-stale', h.home)
      mkdirSync(paths.controlDir, { recursive: true })
      const stale = join(paths.controlDir, 'old.json.claimed')
      writeFileSync(stale, JSON.stringify({ id: 'cmd-stale', type: 'prompt', message: 'zombie', source: 'operator' }))
      const sendUserMessage = vi.fn()
      const runtime: PiExtensionAPI = {
        on: () => {},
        registerCommand: () => {},
        sendUserMessage,
      }

      await drainConversationControlCommands({ agentId: 'conv-stale', home: h.home, now }, runtime, {})

      expect(sendUserMessage).not.toHaveBeenCalled()
      expect(existsSync(stale)).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  it('dispatches steer command files, unlinks them, and posts an ack', async () => {
    const h = makeFakeHome()
    try {
      const paths = overdeckPathsFor('conv-steer', h.home)
      mkdirSync(paths.controlDir, { recursive: true })
      const file = join(paths.controlDir, 'cmd.json')
      writeFileSync(file, JSON.stringify({ id: 'cmd-steer', type: 'steer', message: 'adjust', source: 'operator' }))
      const sendUserMessage = vi.fn()
      const runtime: PiExtensionAPI = {
        on: () => {},
        registerCommand: () => {},
        sendUserMessage,
      }

      await processControlCommandFile({ agentId: 'conv-steer', home: h.home, now }, runtime, {}, file)

      expect(sendUserMessage).toHaveBeenCalledWith('adjust', { deliverAs: 'steer' })
      expect(existsSync(file)).toBe(false)
      expect(fetchCalls.at(-1)).toMatchObject({
        url: 'http://localhost:3011/api/conversations/conv-steer/control-ack',
        body: { id: 'cmd-steer', ok: true },
      })
    } finally {
      h.cleanup()
    }
  })

  it('drains pre-existing command files before starting the session watcher', async () => {
    const h = makeFakeHome()
    try {
      const paths = overdeckPathsFor('conv-backlog', h.home)
      mkdirSync(paths.controlDir, { recursive: true })
      const file = join(paths.controlDir, 'cmd.json')
      writeFileSync(file, JSON.stringify({ id: 'cmd-backlog', type: 'prompt', message: 'queued', source: 'operator' }))
      const sendUserMessage = vi.fn()
      const runtime: PiExtensionAPI = {
        on: () => {},
        registerCommand: () => {},
        sendUserMessage,
      }

      const watcher = await handleConversationControlSessionStart({ agentId: 'conv-backlog', home: h.home, now }, runtime, {})
      watcher.close()

      expect(sendUserMessage).toHaveBeenCalledWith('queued')
      expect(existsSync(file)).toBe(false)
      expect(fetchCalls.at(-1)?.body).toEqual({ id: 'cmd-backlog', ok: true })
    } finally {
      h.cleanup()
    }
  })
})

describe('handleToolExecutionEnd', () => {
  let h: ReturnType<typeof makeFakeHome>
  beforeEach(() => { h = makeFakeHome() })
  afterEach(() => h.cleanup())

  it('writes ~/.overdeck/heartbeats/<id>.json with tool name', async () => {
    await handleToolExecutionEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 99, now },
      { toolName: 'Bash', isError: false },
    )
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    const body = JSON.parse(readFileSync(paths.heartbeatPath, 'utf8'))
    expect(body).toEqual({
      agent_id: 'agent-pan-636',
      timestamp: fixedTime,
      tool_name: 'Bash',
      last_action: 'tool_end',
      pid: 99,
    })
  })

  it('records tool_error when isError is true', async () => {
    await handleToolExecutionEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 1, now },
      { toolName: 'Bash', isError: true },
    )
    const body = JSON.parse(
      readFileSync(overdeckPathsFor('agent-pan-636', h.home).heartbeatPath, 'utf8'),
    )
    expect(body.last_action).toBe('tool_error')
  })

  it('PAN-1134: POSTs activity working with the tool name and a cost event', async () => {
    await handleToolExecutionEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 99, now, issueId: 'PAN-636', role: 'work' },
      { toolName: 'Bash', isError: false, usage: { inputTokens: 10, outputTokens: 3 }, costUsd: 0.001 },
    )
    expect(fetchCalls.length).toBe(2)
    expect(fetchCalls[0]!.body).toEqual({
      kind: 'activity',
      activity: 'working',
      tool: 'Bash',
      timestamp: fixedTime,
    })
    expect(fetchCalls[1]!.body).toMatchObject({
      kind: 'cost-event',
      issueId: 'PAN-636',
      tool: 'Bash',
      usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: 0.001,
    })
  })
})

describe('handleTurnEnd', () => {
  let h: ReturnType<typeof makeFakeHome>
  beforeEach(() => { h = makeFakeHome() })
  afterEach(() => h.cleanup())

  it('refreshes the heartbeat file with turn_end marker', async () => {
    await handleTurnEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 7, now },
      {},
    )
    const body = JSON.parse(
      readFileSync(overdeckPathsFor('agent-pan-636', h.home).heartbeatPath, 'utf8'),
    )
    expect(body.last_action).toBe('turn_end')
    expect(body.tool_name).toBe('turn_end')
    expect(body.pid).toBe(7)
  })

  it('PAN-1134: POSTs activity idle and a turn cost event', async () => {
    await handleTurnEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 7, now, issueId: 'PAN-636', role: 'conversation' },
      {},
    )
    expect(fetchCalls.length).toBe(2)
    expect(fetchCalls[0]!.body).toEqual({
      kind: 'activity',
      activity: 'idle',
      timestamp: fixedTime,
    })
    expect(fetchCalls[1]!.body).toMatchObject({ kind: 'cost-event', issueId: 'PAN-636', tool: 'turn_end' })
  })

  it('records the session log path once on turn_end and dedupes a repeat (PAN-3959)', async () => {
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    mkdirSync(paths.agentDir, { recursive: true })
    writeFileSync(paths.sessionsIndexPath, `${JSON.stringify(
      { sessionId: 'sess-turn-end-upgrade', at: fixedTime, source: 'session-start', harness: 'pi', model: 'unknown' },
    )}\n`)
    const sessionLogPath = '/tmp/pi-turn-end-upgrade-fixture.jsonl'

    await handleTurnEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 7, now },
      { sessionLogPath },
    )
    await handleTurnEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 7, now },
      { sessionLogPath },
    )

    const lines = readFileSync(paths.sessionsIndexPath, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1]!)).toEqual({
      sessionId: 'sess-turn-end-upgrade',
      at: fixedTime,
      source: 'turn-end',
      harness: 'pi',
      model: 'unknown',
      path: sessionLogPath,
    })
  })

  it('posts work-complete when the dashboard plan checklist is complete', async () => {
    const checklistUrl = 'http://localhost:3011/api/agents/agent-pan-636/plan-checklist'
    fetchResponses.set(checklistUrl, { status: 200, body: { success: true, complete: true, incomplete: [] } })

    await handleTurnEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 7, now, role: 'work', issueId: 'PAN-636', workspace: '/workspace' },
      {},
    )

    expect(fetchCalls.find(call => call.url === checklistUrl)?.body).toEqual({ issueId: 'PAN-636' })
    expect(fetchCalls.map(call => call.url)).toContain('http://localhost:3011/api/agents/agent-pan-636/work-complete')
    expect(fetchCalls.some(call => (call.body as any).resolution === 'done')).toBe(true)
  })

  it('does not post evidence-clean completion when the dashboard plan checklist is incomplete', async () => {
    const checklistUrl = 'http://localhost:3011/api/agents/agent-pan-636/plan-checklist'
    fetchResponses.set(checklistUrl, {
      status: 200,
      body: { success: true, complete: false, incomplete: ['    - item-one First item (pending)'] },
    })

    await handleTurnEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 7, now, role: 'work', issueId: 'PAN-636', workspace: '/workspace' },
      {},
    )

    expect(fetchCalls.map(call => call.url)).toContain(checklistUrl)
    expect(fetchCalls.map(call => call.url)).not.toContain('http://localhost:3011/api/agents/agent-pan-636/work-complete')
    expect(fetchCalls.some(call => (call.body as any).resolution === 'done')).toBe(false)
  })

  it('falls back to a structured completion marker when the plan checklist request fails', async () => {
    const checklistUrl = 'http://localhost:3011/api/agents/agent-pan-636/plan-checklist'
    fetchResponses.set(checklistUrl, { status: 503, reject: true })

    await handleTurnEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 7, now, role: 'work', issueId: 'PAN-636', workspace: '/workspace' },
      { output: 'OVERDECK_WORK_COMPLETE' },
    )

    expect(fetchCalls.map(call => call.url)).toContain(checklistUrl)
    expect(fetchCalls).toContainEqual(expect.objectContaining({
      url: 'http://localhost:3011/api/agents/agent-pan-636/work-complete',
      body: expect.objectContaining({ reason: 'structured-reply' }),
    }))
  })

  it('routes work turn-end completion from launcher session type env', async () => {
    vi.stubEnv('OVERDECK_SESSION_TYPE', 'work')
    fetchResponses.set('http://localhost:3011/api/agents/agent-pan-636/plan-checklist', {
      status: 200,
      body: { success: true, complete: true, incomplete: [] },
    })

    await handleTurnEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 7, now, issueId: 'PAN-636', workspace: '/workspace' },
      {},
    )

    expect(fetchCalls.map(call => call.url)).toContain('http://localhost:3011/api/agents/agent-pan-636/work-complete')
    expect(fetchCalls.some(call => (call.body as any).resolution === 'done')).toBe(true)
  })

  it('does not auto-complete work on negated ready-for-review output', async () => {
    await handleTurnEnd(
      { agentId: 'agent-pan-636', home: h.home, pid: 7, now, role: 'work', issueId: 'PAN-636' },
      { output: 'Blocked on failing tests; not ready for review.' },
    )

    expect(fetchCalls.map(call => call.url)).not.toContain('http://localhost:3011/api/agents/agent-pan-636/work-complete')
    expect(fetchCalls.some(call => (call.body as any).resolution === 'done')).toBe(false)
  })

  it('routes specialist auto-completion from launcher session type env', async () => {
    vi.stubEnv('OVERDECK_SESSION_TYPE', 'review')

    await handleTurnEnd(
      { agentId: 'agent-pan-636-review', home: h.home, pid: 7, now, issueId: 'PAN-636' },
      { output: 'OVERDECK_SPECIALIST_RESULT: review-agent passed' },
    )

    expect(fetchCalls.map(call => call.url)).toContain('http://localhost:3011/api/specialists/review-agent/auto-complete')
    expect(fetchCalls.at(-1)!.body).toMatchObject({ agentId: 'agent-pan-636-review', issueId: 'PAN-636', role: 'review', sessionId: null, status: 'passed' })
  })

  it('does not auto-complete specialist output from loose pass phrases', async () => {
    await handleTurnEnd(
      { agentId: 'agent-pan-636-review', home: h.home, pid: 7, now, role: 'review', issueId: 'PAN-636' },
      { output: 'Quoted reviewer text said LGTM and CODE APPROVED, but no final sentinel exists.' },
    )

    expect(fetchCalls.map(call => call.url)).not.toContain('http://localhost:3011/api/specialists/review-agent/auto-complete')
  })

  it('gives structured failure evidence precedence over specialist pass sentinels', async () => {
    await handleTurnEnd(
      { agentId: 'agent-pan-636-review', home: h.home, pid: 7, now, role: 'review', issueId: 'PAN-636' },
      { output: '## Verdict: CHANGES REQUESTED\n\nOVERDECK_SPECIALIST_RESULT: review-agent passed' },
    )

    expect(fetchCalls.map(call => call.url)).toContain('http://localhost:3011/api/specialists/review-agent/auto-complete')
    expect(fetchCalls.at(-1)!.body).toMatchObject({ issueId: 'PAN-636', status: 'failed' })
  })

  it('posts specialist auto-complete with trusted runtime metadata when a specialist marker appears', async () => {
    const paths = overdeckPathsFor('agent-pan-636-review', h.home)
    mkdirSync(paths.agentDir, { recursive: true })
    writeFileSync(paths.sessionsIndexPath, `{malformed\n${JSON.stringify(
      { sessionId: 'pi-session-123', at: fixedTime, source: 'session-start' },
    )}\n`)

    await handleTurnEnd(
      { agentId: 'agent-pan-636-review', home: h.home, pid: 7, now, role: 'review', issueId: 'PAN-636' },
      { output: 'OVERDECK_SPECIALIST_RESULT: review-agent passed' },
    )

    expect(fetchCalls.map(call => call.url)).toContain('http://localhost:3011/api/specialists/review-agent/auto-complete')
    expect(fetchCalls.at(-1)!.body).toMatchObject({ agentId: 'agent-pan-636-review', issueId: 'PAN-636', role: 'review', sessionId: 'pi-session-123', status: 'passed' })
  })
})

describe('handlePanDone', () => {
  let h: ReturnType<typeof makeFakeHome>
  beforeEach(() => { h = makeFakeHome() })
  afterEach(() => h.cleanup())

  it('writes the completed marker with the trimmed summary', async () => {
    await handlePanDone(
      { agentId: 'agent-pan-636', home: h.home, now },
      '   Implementation complete   ',
    )
    const paths = overdeckPathsFor('agent-pan-636', h.home)
    const body = JSON.parse(readFileSync(paths.completedPath, 'utf8'))
    expect(body).toEqual({
      agentId: 'agent-pan-636',
      timestamp: fixedTime,
      summary: 'Implementation complete',
    })
  })

  it('writes summary=null when args is empty', async () => {
    await handlePanDone({ agentId: 'agent-pan-636', home: h.home, now }, '')
    const body = JSON.parse(
      readFileSync(overdeckPathsFor('agent-pan-636', h.home).completedPath, 'utf8'),
    )
    expect(body.summary).toBeNull()
  })
})

describe('two extension instances with different agent IDs do not collide', () => {
  let h: ReturnType<typeof makeFakeHome>
  beforeEach(() => { h = makeFakeHome() })
  afterEach(() => h.cleanup())

  it('writes to disjoint files under the same HOME (AC3)', async () => {
    await handleSessionStart(
      { agentId: 'agent-A', home: h.home, pid: 1, now },
      { sessionId: 'sess-A' },
    )
    await handleSessionStart(
      { agentId: 'agent-B', home: h.home, pid: 2, now },
      { sessionId: 'sess-B' },
    )
    await handleToolExecutionEnd(
      { agentId: 'agent-A', home: h.home, pid: 1, now },
      { toolName: 'Read' },
    )
    await handleToolExecutionEnd(
      { agentId: 'agent-B', home: h.home, pid: 2, now },
      { toolName: 'Bash' },
    )

    const a = overdeckPathsFor('agent-A', h.home)
    const b = overdeckPathsFor('agent-B', h.home)
    expect(a.readyPath).not.toBe(b.readyPath)
    expect(a.heartbeatPath).not.toBe(b.heartbeatPath)
    expect(JSON.parse(readFileSync(a.readyPath, 'utf8')).sessionId).toBe('sess-A')
    expect(JSON.parse(readFileSync(b.readyPath, 'utf8')).sessionId).toBe('sess-B')
    expect(JSON.parse(readFileSync(a.heartbeatPath, 'utf8')).tool_name).toBe('Read')
    expect(JSON.parse(readFileSync(b.heartbeatPath, 'utf8')).tool_name).toBe('Bash')
  })
})

describe('default export — Pi extension wiring', () => {
  let h: ReturnType<typeof makeFakeHome>
  let originalHome: string | undefined
  let originalAgentId: string | undefined

  beforeEach(() => {
    h = makeFakeHome()
    originalHome = process.env['HOME']
    originalAgentId = process.env['OVERDECK_AGENT_ID']
    process.env['HOME'] = h.home
  })

  afterEach(() => {
    if (originalHome === undefined) delete process.env['HOME']
    else process.env['HOME'] = originalHome
    if (originalAgentId === undefined) delete process.env['OVERDECK_AGENT_ID']
    else process.env['OVERDECK_AGENT_ID'] = originalAgentId
    h.cleanup()
  })

  it('returns silently and registers nothing when OVERDECK_AGENT_ID is unset', () => {
    delete process.env['OVERDECK_AGENT_ID']
    const handlers: Record<string, unknown> = {}
    const commands: Record<string, PiCommand> = {}
    const pi: PiExtensionAPI = {
      on: (event: string, handler) => { handlers[event] = handler },
      registerCommand: (name, command) => { commands[name] = command },
    }
    overdeckPiExtension(pi)
    expect(Object.keys(handlers)).toHaveLength(0)
    expect(Object.keys(commands)).toHaveLength(0)
  })

  it('registers lifecycle hooks and input source tracking when OVERDECK_AGENT_ID is set', () => {
    process.env['OVERDECK_AGENT_ID'] = 'agent-pan-636'
    const handlers: Record<string, unknown> = {}
    const commands: Record<string, PiCommand> = {}
    const pi: PiExtensionAPI = {
      on: (event: string, handler) => { handlers[event] = handler },
      registerCommand: (name, command) => { commands[name] = command },
    }
    overdeckPiExtension(pi)
    expect(Object.keys(handlers).sort()).toEqual(['agent_settled', 'input', 'session_start', 'tool_execution_end', 'turn_end'])
    expect(Object.keys(commands)).toEqual(['pan-done'])
  })

  it('PAN-5212: runs work completion on agent_settled, not on every pi turn_end', async () => {
    process.env['OVERDECK_AGENT_ID'] = 'agent-pan-5212'
    vi.stubEnv('OVERDECK_SESSION_TYPE', 'work')
    vi.stubEnv('OVERDECK_ISSUE_ID', 'PAN-5212')
    vi.stubEnv('OVERDECK_WORKSPACE', '/workspace')
    const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {}
    const pi: PiExtensionAPI = {
      on: (event: string, handler) => { handlers[event] = handler as (event: unknown, ctx: unknown) => Promise<void> },
      registerCommand: () => {},
    }
    overdeckPiExtension(pi)
    const checklistUrl = 'http://localhost:3011/api/agents/agent-pan-5212/plan-checklist'
    const toolTurn = { type: 'turn_end', turnIndex: 0, message: { role: 'assistant', content: [{ type: 'toolCall' }], provider: 'openrouter', model: 'openai/gpt-oss-20b' }, toolResults: [] }
    const finalTurn = { type: 'turn_end', turnIndex: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], provider: 'openrouter', model: 'openai/gpt-oss-20b' }, toolResults: [] }

    const idlePosts = () => fetchCalls.filter(call => (call.body as Record<string, unknown> | undefined)?.['activity'] === 'idle').length
    await handlers['turn_end']!(toolTurn, {})
    await handlers['turn_end']!(finalTurn, {})
    expect(fetchCalls.some(call => call.url === checklistUrl)).toBe(false)
    // No idle flap between tool calls: idle waits for agent_settled.
    expect(idlePosts()).toBe(0)

    await handlers['agent_settled']!({ type: 'agent_settled' }, {})
    expect(fetchCalls.filter(call => call.url === checklistUrl)).toHaveLength(1)
    expect(idlePosts()).toBe(1)
  })
})

describe('pi 0.85 event shapes (PAN-5212)', () => {
  // Shapes captured from a live `pi --mode rpc` run (.pan/pi-vs-omp.md).
  const ctx = {
    sessionManager: {
      getSessionId: () => '01a1d70d-f4cd-756e-8144-4ef301d3ed82',
      getSessionFile: () => '/agents/a/sessions/2026-11-13T22-36-18-509Z_01a1d70d-f4cd-756e-8144-4ef301d3ed82.jsonl',
    },
    model: { provider: 'openrouter', id: 'openai/gpt-oss-20b' },
  }

  it('fills session_start ({ reason } only) from the context', () => {
    const start = normalizePiSessionStart({ reason: 'startup' }, ctx)
    expect(start.event).toEqual({ reason: 'startup', sessionId: '01a1d70d-f4cd-756e-8144-4ef301d3ed82', model: 'openrouter/openai/gpt-oss-20b' })
    expect(start.transcriptFile).toBe('/agents/a/sessions/2026-11-13T22-36-18-509Z_01a1d70d-f4cd-756e-8144-4ef301d3ed82.jsonl')
  })

  it('fills turn_end output, usage, cost, model and session file from the message', () => {
    const event = normalizePiTurnEnd({
      message: {
        role: 'assistant',
        content: [{ type: 'thinking' }, { type: 'text', text: 'hi' }, { type: 'text', text: 'BANANA' }],
        provider: 'openrouter',
        model: 'openai/gpt-oss-20b',
        usage: { input: 28274, output: 7, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0005 } },
      },
    }, ctx)
    expect(event.output).toBe('hi\nBANANA')
    expect(event.cost).toBe(0.0005)
    expect(event.model).toBe('openrouter/openai/gpt-oss-20b')
    expect(event.sessionLogPath).toBe(ctx.sessionManager.getSessionFile())
    expect(event.usage).toMatchObject({ input: 28274, output: 7 })
  })

  it('records pi usage field names in the turn cost event', async () => {
    const h = makeFakeHome()
    try {
      await handleTurnEnd(
        { agentId: 'agent-pan-5212', home: h.home, pid: 7, now },
        normalizePiTurnEnd({ message: { role: 'assistant', content: [], usage: { input: 10, output: 3, cacheRead: 2, cacheWrite: 1 } } }, {}),
      )
      const cost = fetchCalls.map(call => call.body as Record<string, unknown>).find(body => body?.['kind'] === 'cost-event')
      expect(cost?.['usage']).toEqual({ inputTokens: 10, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 })
    } finally {
      h.cleanup()
    }
  })

  it('records the transcript path pi reports at session start', async () => {
    const h = makeFakeHome()
    try {
      const start = normalizePiSessionStart({ reason: 'startup' }, ctx)
      await handleSessionStart({ agentId: 'agent-pan-5212', home: h.home, pid: 7, now }, start.event, start.transcriptFile)
      const index = readFileSync(overdeckPathsFor('agent-pan-5212', h.home).sessionsIndexPath, 'utf8')
      expect(JSON.parse(index.trim())).toMatchObject({ sessionId: '01a1d70d-f4cd-756e-8144-4ef301d3ed82', harness: 'pi', path: start.transcriptFile })
    } finally {
      h.cleanup()
    }
  })

  it('resolves set_model through the model registry and reports missing auth', async () => {
    const model = { provider: 'xai', id: 'grok-4.3' }
    const find = vi.fn((provider: string, id: string) => (provider === 'xai' && id === 'grok-4.3' ? model : undefined))
    const setModel = vi.fn(async () => true)
    const pi = { on: () => {}, registerCommand: () => {}, setModel } satisfies PiExtensionAPI
    const env = { agentId: 'agent-pan-5212' }

    await expect(dispatchControlCommand(env, pi, { modelRegistry: { find } }, { id: '1', type: 'set_model', model: 'xai/grok-4.3' })).resolves.toEqual({ id: '1', ok: true })
    expect(setModel).toHaveBeenCalledWith(model)

    await expect(dispatchControlCommand(env, pi, { modelRegistry: { find } }, { id: '2', type: 'set_model', model: 'xai/nope' })).resolves.toMatchObject({ id: '2', ok: false })

    setModel.mockResolvedValueOnce(false)
    await expect(dispatchControlCommand(env, pi, { modelRegistry: { find } }, { id: '3', type: 'set_model', model: 'xai/grok-4.3' })).resolves.toMatchObject({ id: '3', ok: false, error: 'no auth configured for xai/grok-4.3' })
  })

  it('handleTurnCompletion is what handleTurnEnd skips with runCompletion:false', async () => {
    const h = makeFakeHome()
    try {
      const env = { agentId: 'agent-pan-5212', home: h.home, pid: 7, now, role: 'work', issueId: 'PAN-5212', workspace: '/workspace' }
      const checklistUrl = 'http://localhost:3011/api/agents/agent-pan-5212/plan-checklist'
      await handleTurnEnd(env, {}, { runCompletion: false })
      expect(fetchCalls.some(call => call.url === checklistUrl)).toBe(false)
      await handleTurnCompletion(env, {})
      expect(fetchCalls.some(call => call.url === checklistUrl)).toBe(true)
    } finally {
      h.cleanup()
    }
  })
})
