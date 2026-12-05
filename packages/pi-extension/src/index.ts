/**
 * @overdeck/pi-extension (PAN-636, PAN-1134, PAN-5212)
 *
 * Vendored extension loaded by the Pi Coding Agent (`pi --extension <path>`)
 * to emit Overdeck lifecycle signals via filesystem markers and HTTP POSTs.
 */

import { appendFileSync, watch, type FSWatcher } from 'node:fs'
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { matchSpecialistCompletion, normalizeSpecialistCompletionName } from './specialist-completion-patterns.js'

export interface PiExtensionAPI {
  on(event: 'session_start', handler: (event: SessionStartEvent, ctx: unknown) => void | Promise<void>): void
  on(event: 'tool_execution_end', handler: (event: ToolExecutionEndEvent, ctx: unknown) => void | Promise<void>): void
  on(event: 'turn_end', handler: (event: TurnEndEvent, ctx: unknown) => void | Promise<void>): void
  on(event: 'input', handler: (event: InputEvent, ctx: unknown) => void | Promise<void>): void
  on(event: string, handler: (event: unknown, ctx: unknown) => void | Promise<void>): void
  registerCommand(name: string, command: PiCommand): void
  sendUserMessage?(content: string, options?: SendUserMessageOptions): void | Promise<void>
  setThinkingLevel?(level: ThinkingLevel): void | Promise<void>
  getThinkingLevel?(): ThinkingLevel | Promise<ThinkingLevel>
  /** pi 0.85 takes a Model object (resolve it with ctx.modelRegistry.find) and returns false without auth. */
  setModel?(model: unknown): boolean | void | Promise<boolean | void>
  exec?(command: string, args?: string[], options?: Record<string, unknown>): unknown | Promise<unknown>
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

export interface SendUserMessageOptions {
  deliverAs?: 'steer' | 'followUp'
}

export interface InputEvent {
  source?: 'interactive' | 'rpc' | 'extension'
  text?: string
}

export interface ExtensionContext {
  compact?(options?: Record<string, unknown>): void | Promise<void>
}

export interface PiExtensionCapabilities {
  sendUserMessage: boolean
  setThinkingLevel: boolean
  getThinkingLevel: boolean
  setModel: boolean
  exec: boolean
  compact: boolean
}

export type ControlCommand =
  | {
      id: string
      type: 'prompt' | 'steer' | 'follow_up'
      message: string
      source: 'operator' | 'orchestrator'
    }
  | {
      id: string
      type: 'set_thinking_level'
      level: ThinkingLevel
    }
  | {
      id: string
      type: 'set_model'
      model: string
    }
  | {
      id: string
      type: 'compact'
    }

export interface ControlAck {
  id: string
  ok: boolean
  error?: string
}

function hasFunction(value: unknown, name: string): boolean {
  return typeof (value as Record<string, unknown> | null | undefined)?.[name] === 'function'
}

export function probePiExtensionCapabilities(runtime: unknown, ctx?: unknown): PiExtensionCapabilities {
  return {
    sendUserMessage: hasFunction(runtime, 'sendUserMessage'),
    setThinkingLevel: hasFunction(runtime, 'setThinkingLevel'),
    getThinkingLevel: hasFunction(runtime, 'getThinkingLevel'),
    setModel: hasFunction(runtime, 'setModel'),
    exec: hasFunction(runtime, 'exec'),
    compact: hasFunction(ctx, 'compact'),
  }
}

export async function setThinkingLevelIfSupported(runtime: unknown, level: ThinkingLevel): Promise<boolean> {
  const setThinkingLevel = (runtime as PiExtensionAPI | null | undefined)?.setThinkingLevel
  if (typeof setThinkingLevel !== 'function') return false
  await setThinkingLevel.call(runtime, level)
  return true
}

export interface SessionStartEvent {
  reason?: string
  sessionId?: string
  model?: string
}

/**
 * The parts of pi 0.85's ExtensionContext this extension reads (verified in
 * .pan/pi-vs-omp.md). pi's session_start event carries only `{ reason }`; the
 * session id, transcript file and model come from the context.
 */
export interface PiContextLike {
  sessionManager?: {
    getSessionId?(): string | undefined
    getSessionFile?(): string | undefined
  }
  model?: { provider?: string; id?: string } | null
  modelRegistry?: { find?(provider: string, id: string): unknown }
}

/** pi 0.85's assistant message as carried by turn_end (`event.message`). */
export interface PiAssistantMessageLike {
  role?: string
  content?: Array<{ type?: string; text?: string }>
  provider?: string
  model?: string
  usage?: (UsageLike & { cost?: { total?: number } }) | null
}

export interface UsageLike {
  /** pi 0.85 assistant-message usage field names. */
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  cache_write_tokens?: number
}

export interface ToolExecutionEndEvent {
  toolCallId?: string
  toolName?: string
  isError?: boolean
  usage?: UsageLike | null
  costUsd?: number | null
  cost?: number | null
  model?: string
}

export interface TurnEndEvent {
  /** pi 0.85: the assistant message this turn produced. */
  message?: PiAssistantMessageLike
  reason?: string
  output?: string
  transcript?: string
  sessionLogPath?: string
  usage?: UsageLike | null
  costUsd?: number | null
  cost?: number | null
  model?: string
}

export interface PiCommand {
  description?: string
  handler: (args: string, ctx: unknown) => void | Promise<void>
}

export interface OverdeckPaths {
  agentDir: string
  heartbeatsDir: string
  readyPath: string
  completedPath: string
  heartbeatPath: string
  sessionsIndexPath: string
  pendingEventsPath: string
  costEventsPath: string
  progressStatePath: string
  controlDir: string
}

export function overdeckPathsFor(agentId: string, home: string = homedir()): OverdeckPaths {
  const agentDir = join(home, '.overdeck', 'agents', agentId)
  const heartbeatsDir = join(home, '.overdeck', 'heartbeats')
  return {
    agentDir,
    heartbeatsDir,
    readyPath: join(agentDir, 'ready.json'),
    completedPath: join(agentDir, 'completed'),
    heartbeatPath: join(heartbeatsDir, `${agentId}.json`),
    sessionsIndexPath: join(agentDir, 'sessions.json'),
    pendingEventsPath: join(agentDir, 'pending-events.jsonl'),
    costEventsPath: join(agentDir, 'cost-events.jsonl'),
    progressStatePath: join(agentDir, 'pi-progress.json'),
    controlDir: join(agentDir, 'control'),
  }
}

async function writeJson(path: string, body: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
}

const POST_TIMEOUT_MS = 1_000
const MAX_PENDING_EVENTS = 200
const MAX_PENDING_EVENT_BYTES = 256_000
const MAX_PENDING_DRAIN_EVENTS = 25
const MAX_TURN_OUTPUT_BYTES = 64_000
const INTERNAL_TOKEN_HEADER = 'x-overdeck-internal-token'
const HEARTBEAT_PATH = (agentId: string) => `/api/agents/${agentId}/heartbeat`
const CONVERSATION_CONTROL_ACK_PATH = (agentId: string) => `/api/conversations/${encodeURIComponent(agentId)}/control-ack`

function getDashboardUrl(): string {
  return process.env['OVERDECK_DASHBOARD_URL'] ?? 'http://localhost:3011'
}

async function readInternalToken(env: HookEnv): Promise<string | null> {
  const fromEnv = process.env['OVERDECK_INTERNAL_TOKEN']
  if (fromEnv?.trim()) return fromEnv.trim()
  const overdeckHome = env.home ? join(env.home, '.overdeck') : (process.env['OVERDECK_HOME'] || join(homedir(), '.overdeck'))
  try {
    const token = (await readFile(join(overdeckHome, 'internal-token'), 'utf8')).trim()
    return token.length > 0 ? token : null
  } catch {
    return null
  }
}

/**
 * PAN-5754 D-19: an isolated agent (OVERDECK_AGENT_TOKEN_FILE set by its launcher) sends its own
 * agent token and never reads internal-token; otherwise the internal-token header as before.
 */
async function dashboardAuthHeaders(env: HookEnv): Promise<Record<string, string>> {
  const tokenFile = process.env['OVERDECK_AGENT_TOKEN_FILE']
  if (tokenFile) {
    const token = (await readFile(tokenFile, 'utf8').catch(() => '')).trim()
    return token ? { authorization: `Bearer ${token}` } : {}
  }
  const token = await readInternalToken(env)
  return token ? { [INTERNAL_TOKEN_HEADER]: token } : {}
}

async function postEvent(env: HookEnv, body: Record<string, unknown>): Promise<void> {
  await postDashboard(env, HEARTBEAT_PATH(env.agentId), body)
}

async function postDashboard(env: HookEnv, path: string, body: Record<string, unknown>): Promise<void> {
  const url = `${getDashboardUrl()}${path}`
  const paths = overdeckPathsFor(env.agentId, env.home)
  await drainPendingEvents(env, paths.pendingEventsPath)

  const ok = await postWithTimeout(env, url, body)
  if (ok) return

  if (ok === false) {
    await mkdir(paths.agentDir, { recursive: true })
    await appendFile(paths.pendingEventsPath, `${JSON.stringify(path === HEARTBEAT_PATH(env.agentId) ? body : { __overdeckPath: path, body })}\n`, 'utf8').catch(() => {})
  }
}

async function postWithTimeout(env: HookEnv, url: string, body: Record<string, unknown>): Promise<boolean | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS)
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(await dashboardAuthHeaders(env)) }
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (res.status >= 200 && res.status < 300) return true
    if (res.status >= 400 && res.status < 500) return null
    return false
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function postJsonWithTimeout(env: HookEnv, url: string, body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS)
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(await dashboardAuthHeaders(env)) }
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) return null
    return await res.json() as Record<string, unknown>
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function readPendingEventLines(pendingPath: string): Promise<string[]> {
  let raw: string
  try {
    const info = await stat(pendingPath)
    if (info.size <= MAX_PENDING_EVENT_BYTES) {
      raw = await readFile(pendingPath, 'utf8')
    } else {
      const bytesToRead = Math.min(info.size, MAX_PENDING_EVENT_BYTES)
      const file = await open(pendingPath, 'r')
      try {
        const buffer = Buffer.alloc(bytesToRead)
        await file.read(buffer, 0, bytesToRead, info.size - bytesToRead)
        raw = buffer.toString('utf8')
        const firstNewline = raw.indexOf('\n')
        if (firstNewline >= 0) raw = raw.slice(firstNewline + 1)
      } finally {
        await file.close()
      }
    }
  } catch {
    return []
  }

  return raw
    .split('\n')
    .filter((line) => line.trim())
    .slice(-MAX_PENDING_EVENTS)
}

async function writePendingEventLines(pendingPath: string, lines: string[], env: HookEnv): Promise<void> {
  if (lines.length === 0) return
  const paths = overdeckPathsFor(env.agentId, env.home)
  await mkdir(paths.agentDir, { recursive: true })
  await writeFile(pendingPath, lines.slice(-MAX_PENDING_EVENTS).map((line) => `${line}\n`).join(''), 'utf8').catch(() => {})
}

async function drainPendingEvents(env: HookEnv, pendingPath: string): Promise<void> {
  const lines = await readPendingEventLines(pendingPath)
  await unlink(pendingPath).catch(() => {})
  if (lines.length === 0) return

  const remaining: string[] = []
  const limit = Math.min(lines.length, MAX_PENDING_DRAIN_EVENTS)

  for (let i = 0; i < limit; i++) {
    const line = lines[i]!
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const path = typeof parsed['__overdeckPath'] === 'string'
      ? parsed['__overdeckPath'] as string
      : HEARTBEAT_PATH(env.agentId)
    const body = parsed['body'] && typeof parsed['body'] === 'object'
      ? parsed['body'] as Record<string, unknown>
      : parsed

    const ok = await postWithTimeout(env, `${getDashboardUrl()}${path}`, body)
    if (ok || ok === null) continue
    remaining.push(line, ...lines.slice(i + 1))
    break
  }

  if (remaining.length === 0 && limit < lines.length) {
    remaining.push(...lines.slice(limit))
  }

  await writePendingEventLines(pendingPath, remaining, env)
}

export interface HookEnv {
  agentId: string
  home?: string
  pid?: number
  now?: () => string
  role?: string
  issueId?: string
  workspace?: string
  sessionLogPath?: string
  stuckTurnThreshold?: number
}

function envFor(env: HookEnv): {
  paths: OverdeckPaths
  pid: number
  now: () => string
} {
  return {
    paths: overdeckPathsFor(env.agentId, env.home),
    pid: env.pid ?? process.pid,
    now: env.now ?? (() => new Date().toISOString()),
  }
}

async function readAgentState(env: HookEnv): Promise<Record<string, unknown>> {
  const { paths } = envFor(env)
  try {
    return JSON.parse(await readFile(join(paths.agentDir, 'state.json'), 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

async function issueIdFor(env: HookEnv): Promise<string | null> {
  if (env.issueId) return env.issueId.toUpperCase()
  if (process.env['OVERDECK_ISSUE_ID']) return process.env['OVERDECK_ISSUE_ID']!.toUpperCase()
  const state = await readAgentState(env)
  const fromState = state['issueId'] ?? state['currentIssue']
  if (typeof fromState === 'string' && fromState.trim()) return fromState.toUpperCase()
  const match = env.agentId.match(/(?:agent-)?([a-z]+)-(\d+)/i)
  return match ? `${match[1]!.toUpperCase()}-${match[2]}` : null
}

async function workspaceFor(env: HookEnv): Promise<string | null> {
  if (env.workspace) return env.workspace
  if (process.env['OVERDECK_WORKSPACE']) return process.env['OVERDECK_WORKSPACE']!
  const state = await readAgentState(env)
  return typeof state['workspace'] === 'string' && state['workspace'].trim() ? state['workspace'] : null
}

async function sessionIdFor(env: HookEnv): Promise<string | null> {
  const { paths } = envFor(env)
  try {
    const contents = await readFile(paths.sessionsIndexPath, 'utf8')
    const trimmed = contents.trimStart()
    const values: unknown[] = []
    let lines = contents
    if (trimmed.startsWith('[')) {
      const end = trimmed.lastIndexOf(']')
      if (end < 0) return null
      const legacy: unknown = JSON.parse(trimmed.slice(0, end + 1))
      if (Array.isArray(legacy)) values.push(...legacy)
      lines = trimmed.slice(end + 1)
    }
    for (const line of lines.split(/\r?\n/)) {
      try { if (line.trim()) values.push(JSON.parse(line)) } catch { /* skip malformed lines */ }
    }
    const ids = new Map<string, string>()
    for (const value of values) {
      const id = typeof value === 'string' ? value : (value as { sessionId?: unknown } | null)?.sessionId
      if (typeof id === 'string' && id.trim()) {
        ids.delete(id.trim())
        ids.set(id.trim(), id.trim())
      }
    }
    return [...ids.values()].at(-1) ?? null
  } catch {
    return null
  }
}

async function appendSessionIndexEntry(
  path: string,
  sessionId: string,
  at: string,
  model: string,
  source: 'session-start' | 'turn-end' = 'session-start',
  transcriptPath?: string,
): Promise<void> {
  const line = `${JSON.stringify({ sessionId, at, source, harness: 'pi', model, ...(transcriptPath ? { path: transcriptPath } : {}) })}\n`
  if (Buffer.byteLength(line) > 4096) throw new Error('sessions.json entry exceeds PIPE_BUF')
  appendFileSync(path, line, { flag: 'a' })
}

const SESSION_LOG_SCAN_MAX_DEPTH = 3

/** Recursively scan <agentDir>/sessions (depth <= 3) for this session's log file. */
async function findPiSessionLogFile(agentDir: string, sessionId: string): Promise<string | null> {
  const target = `${sessionId}.jsonl`
  async function walk(dir: string, level: number): Promise<string | null> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const entry of entries) {
      if (entry.isFile() && (entry.name === target || entry.name.endsWith(`_${target}`))) {
        return join(dir, entry.name)
      }
    }
    if (level >= SESSION_LOG_SCAN_MAX_DEPTH) return null
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const found = await walk(join(dir, entry.name), level + 1)
        if (found) return found
      }
    }
    return null
  }
  return walk(join(agentDir, 'sessions'), 1)
}

function roleFor(env: HookEnv): string {
  return env.role ?? process.env['OVERDECK_AGENT_ROLE'] ?? process.env['OVERDECK_SESSION_TYPE'] ?? ''
}

function usageNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function extractUsage(event: { usage?: UsageLike | null }): { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | null {
  const usage = event.usage
  if (!usage) return null
  return {
    inputTokens: usageNumber(usage.inputTokens ?? usage.input_tokens ?? usage.input),
    outputTokens: usageNumber(usage.outputTokens ?? usage.output_tokens ?? usage.output),
    cacheReadTokens: usageNumber(usage.cacheReadTokens ?? usage.cache_read_tokens ?? usage.cacheRead),
    cacheWriteTokens: usageNumber(usage.cacheWriteTokens ?? usage.cache_write_tokens ?? usage.cacheWrite),
  }
}

async function recordCostEvent(env: HookEnv, event: ToolExecutionEndEvent | TurnEndEvent, tool: string, timestamp: string): Promise<void> {
  const { paths } = envFor(env)
  const issueId = await issueIdFor(env)
  const usage = extractUsage(event)
  const costUsd = typeof event.costUsd === 'number'
    ? event.costUsd
    : typeof event.cost === 'number'
      ? event.cost
      : null
  const body = {
    kind: 'cost-event',
    agentId: env.agentId,
    issueId,
    agentRole: roleFor(env) || undefined,
    tool,
    model: event.model ?? 'pi',
    usage,
    costUsd,
    timestamp,
  }

  await mkdir(paths.agentDir, { recursive: true })
  await appendFile(paths.costEventsPath, `${JSON.stringify(body)}\n`, 'utf8').catch(() => {})
  await postEvent(env, body)
}

async function evidenceClean(env: HookEnv): Promise<boolean> {
  const issueId = await issueIdFor(env)
  const workspace = await workspaceFor(env)
  if (!issueId || !workspace) return false
  const result = await postJsonWithTimeout(env, `${getDashboardUrl()}/api/agents/${env.agentId}/plan-checklist`, { issueId })
  return result?.['complete'] === true
}

async function readTurnOutput(env: HookEnv, event: TurnEndEvent): Promise<string> {
  if (event.output?.trim()) return event.output.slice(-MAX_TURN_OUTPUT_BYTES)
  if (event.transcript?.trim()) return event.transcript.slice(-MAX_TURN_OUTPUT_BYTES)
  const path = event.sessionLogPath ?? env.sessionLogPath ?? process.env['OVERDECK_PI_SESSION_LOG']
  if (!path) return ''
  try {
    const contents = await readFile(path, 'utf8')
    return contents.slice(-MAX_TURN_OUTPUT_BYTES)
  } catch {
    return ''
  }
}

async function postWorkComplete(env: HookEnv, reason: string, summary: string): Promise<void> {
  const issueId = await issueIdFor(env)
  await postDashboard(env, `/api/agents/${env.agentId}/work-complete`, { issueId, reason, summary })
  await postEvent(env, { kind: 'resolution_set', resolution: 'done', resolutionCount: 1 })
}

async function classifyCompletion(env: HookEnv, output: string): Promise<string | null> {
  const issueId = await issueIdFor(env)
  const result = await postJsonWithTimeout(env, `${getDashboardUrl()}/api/agents/${env.agentId}/classify-completion`, { issueId, output })
  return typeof result?.['verdict'] === 'string' ? result['verdict'] as string : null
}

async function markStuck(env: HookEnv, reason: string): Promise<void> {
  const issueId = await issueIdFor(env)
  await postDashboard(env, `/api/agents/${env.agentId}/stuck`, { issueId, reason })
  await postEvent(env, { kind: 'resolution_set', resolution: 'stuck', resolutionCount: 1 })
}

const COMPLETION_PHRASES = [
  'Implementation complete',
  'all tasks closed',
  'ready for review',
  'work complete',
]

function hasStructuredCompletionMarker(output: string): boolean {
  if (/\bOVERDECK_WORK_COMPLETE\b/i.test(output)) return true

  for (const phrase of COMPLETION_PHRASES) {
    const pattern = new RegExp(phrase.replace(/ /g, '\\s+'), 'ig')
    for (const match of output.matchAll(pattern)) {
      const index = match.index ?? 0
      const prefix = output.slice(Math.max(0, index - 48), index).toLowerCase()
      if (/\b(not|never|no|cannot|can't|blocked|waiting|needs input|not yet|isn't|aren't)\b/.test(prefix)) {
        continue
      }
      return true
    }
  }

  return false
}

async function updateProgress(env: HookEnv, kind: 'tool' | 'turn', timestamp: string, extra: Record<string, unknown> = {}): Promise<number> {
  const { paths } = envFor(env)
  let previous: Record<string, unknown> = {}
  try {
    previous = JSON.parse(await readFile(paths.progressStatePath, 'utf8')) as Record<string, unknown>
  } catch {}
  const previousCount = typeof previous['progresslessTurns'] === 'number' ? previous['progresslessTurns'] : 0
  const nextCount = kind === 'tool' ? 0 : previousCount + 1
  await mkdir(paths.agentDir, { recursive: true })
  await writeJson(paths.progressStatePath, { ...previous, ...extra, lastEvent: kind, lastUpdated: timestamp, progresslessTurns: nextCount })
  return nextCount
}

export async function handleWorkAgentTurnEnd(env: HookEnv, event: TurnEndEvent): Promise<void> {
  const output = await readTurnOutput(env, event)
  if (await evidenceClean(env)) {
    await postWorkComplete(env, 'evidence-clean', 'All xBRIEF plan items are complete')
    return
  }

  if (hasStructuredCompletionMarker(output)) {
    await postWorkComplete(env, 'structured-reply', output.slice(-1000))
    return
  }

  const verdict = output.trim() ? await classifyCompletion(env, output) : null
  if (verdict === 'FORGOT_COMPLETION' || verdict === 'done') {
    await postWorkComplete(env, 'classifier', output.slice(-1000))
    return
  }
  if (verdict === 'STOPPED_FOR_INPUT' || verdict === 'needs_input') {
    await postEvent(env, { kind: 'resolution_set', resolution: 'needs_input', resolutionCount: 1 })
    return
  }

  const turns = await updateProgress(env, 'turn', envFor(env).now())
  const threshold = env.stuckTurnThreshold ?? Number(process.env['OVERDECK_PI_STUCK_TURN_THRESHOLD'] ?? 3)
  if (turns >= threshold) {
    await markStuck(env, `No completion or progress detected after ${turns} Pi turn_end events`)
  }
}

export async function handleSpecialistTurnEnd(env: HookEnv, event: TurnEndEvent): Promise<void> {
  const role = roleFor(env)
  const output = await readTurnOutput(env, event)
  const match = matchSpecialistCompletion(role, output)
  if (!match) return
  const issueId = await issueIdFor(env)
  if (!issueId) return
  await postDashboard(env, `/api/specialists/${match.name}/auto-complete`, {
    agentId: env.agentId,
    issueId,
    role,
    sessionId: await sessionIdFor(env),
    status: match.status,
    notes: match.summary,
  })
}

export async function handleSessionStart(env: HookEnv, event: SessionStartEvent, transcriptFile?: string): Promise<void> {
  const { paths, now } = envFor(env)
  const ts = now()
  await mkdir(paths.agentDir, { recursive: true })
  await writeJson(paths.readyPath, {
    agentId: env.agentId,
    sessionId: event.sessionId ?? null,
    reason: event.reason ?? 'unknown',
    timestamp: ts,
    pid: env.pid ?? process.pid,
  })
  if (event.sessionId) {
    const state = await readAgentState(env)
    const model = event.model ?? (typeof state['model'] === 'string' ? state['model'] : 'unknown')
    const transcriptPath = transcriptFile ?? await findPiSessionLogFile(paths.agentDir, event.sessionId)
    await appendSessionIndexEntry(paths.sessionsIndexPath, event.sessionId, ts, model, 'session-start', transcriptPath ?? undefined)
  }
  // sessionIndexed: the session-start row above is already in sessions.json (PAN-5223).
  await postEvent(env, { kind: 'model_set', model: 'pi', claudeSessionId: event.sessionId ?? undefined, sessionIndexed: event.sessionId ? true : undefined, timestamp: ts })
  await postEvent(env, { kind: 'activity', activity: 'idle', timestamp: ts })
}

export async function handleToolExecutionEnd(env: HookEnv, event: ToolExecutionEndEvent): Promise<void> {
  const { paths, pid, now } = envFor(env)
  const ts = now()
  await mkdir(paths.heartbeatsDir, { recursive: true })
  await writeJson(paths.heartbeatPath, {
    agent_id: env.agentId,
    timestamp: ts,
    tool_name: event.toolName ?? 'unknown',
    last_action: event.isError ? 'tool_error' : 'tool_end',
    pid,
  })
  await updateProgress(env, 'tool', ts, { lastToolCallId: event.toolCallId ?? null })
  await postEvent(env, { kind: 'activity', activity: 'working', tool: event.toolName ?? 'unknown', timestamp: ts })
  await recordCostEvent(env, event, event.toolName ?? 'unknown', ts)
}

let lastRecordedSessionPath: string | undefined

export async function handleTurnEnd(env: HookEnv, event: TurnEndEvent, options: { runCompletion?: boolean; postIdle?: boolean } = {}): Promise<void> {
  const { paths, pid, now } = envFor(env)
  const ts = now()
  await mkdir(paths.heartbeatsDir, { recursive: true })
  await writeJson(paths.heartbeatPath, {
    agent_id: env.agentId,
    timestamp: ts,
    tool_name: 'turn_end',
    last_action: 'turn_end',
    pid,
  })
  if (options.postIdle !== false) await postEvent(env, { kind: 'activity', activity: 'idle', timestamp: ts })
  await recordCostEvent(env, event, 'turn_end', ts)

  if (event.sessionLogPath && event.sessionLogPath !== lastRecordedSessionPath) {
    const sessionId = await sessionIdFor(env)
    if (sessionId) {
      const state = await readAgentState(env)
      const model = event.model ?? (typeof state['model'] === 'string' ? state['model'] : 'unknown')
      await appendSessionIndexEntry(paths.sessionsIndexPath, sessionId, ts, model, 'turn-end', event.sessionLogPath)
    }
    lastRecordedSessionPath = event.sessionLogPath
  }

  if (options.runCompletion !== false) await handleTurnCompletion(env, event)
}

/**
 * pi settled (no retry, compaction or queued follow-up left): report idle and
 * run the completion checks on the last turn. pi fires turn_end once per LLM
 * response, tool-call responses included, so idle is not posted there (PAN-5212).
 */
export async function handleAgentSettled(env: HookEnv, lastTurn: TurnEndEvent | undefined): Promise<void> {
  const ts = envFor(env).now()
  await postEvent(env, { kind: 'activity', activity: 'idle', timestamp: ts })
  if (lastTurn) await handleTurnCompletion(env, lastTurn)
}

/**
 * Role completion checks for a finished reply: work agents (plan checklist,
 * completion marker, classifier, stuck counter) and specialists. pi fires
 * turn_end once per LLM response, tool-call responses included, so the pi
 * wiring runs this on agent_settled with the last turn instead (PAN-5212).
 */
export async function handleTurnCompletion(env: HookEnv, event: TurnEndEvent): Promise<void> {
  const role = roleFor(env)
  if (role === 'work') {
    await handleWorkAgentTurnEnd(env, event)
  } else if (normalizeSpecialistCompletionName(role)) {
    await handleSpecialistTurnEnd(env, event)
  }
}

function piModelLabel(provider: string | undefined, id: string | undefined): string | undefined {
  if (!id) return undefined
  return provider ? `${provider}/${id}` : id
}

/** Fill a pi 0.85 session_start (`{ reason }` only) from the context. */
export function normalizePiSessionStart(event: SessionStartEvent, ctx: unknown): { event: SessionStartEvent; transcriptFile?: string } {
  const c = (ctx ?? {}) as PiContextLike
  const sessionManager = c.sessionManager
  return {
    event: {
      ...event,
      sessionId: event.sessionId ?? sessionManager?.getSessionId?.(),
      model: event.model ?? piModelLabel(c.model?.provider, c.model?.id),
    },
    transcriptFile: sessionManager?.getSessionFile?.(),
  }
}

/** Fill a pi 0.85 turn_end (`{ turnIndex, message, toolResults }`) into the shared TurnEndEvent fields. */
export function normalizePiTurnEnd(event: TurnEndEvent, ctx: unknown): TurnEndEvent {
  const message = event.message
  const assistant = message?.role === 'assistant' ? message : undefined
  const text = assistant?.content
    ?.filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
  return {
    ...event,
    output: event.output ?? (text || undefined),
    sessionLogPath: event.sessionLogPath ?? ((ctx ?? {}) as PiContextLike).sessionManager?.getSessionFile?.(),
    usage: event.usage ?? assistant?.usage ?? undefined,
    cost: event.cost ?? assistant?.usage?.cost?.total ?? undefined,
    model: event.model ?? piModelLabel(assistant?.provider, assistant?.model),
  }
}

/** pi's setModel takes a Model object: resolve `provider/id` through the context's model registry. */
function resolvePiModel(ctx: unknown, model: string): unknown {
  const find = ((ctx ?? {}) as PiContextLike).modelRegistry?.find
  if (typeof find !== 'function') return model
  const slash = model.indexOf('/')
  if (slash <= 0) return null
  return find.call(((ctx ?? {}) as PiContextLike).modelRegistry, model.slice(0, slash), model.slice(slash + 1)) ?? null
}

export async function handlePanDone(env: HookEnv, args: string): Promise<void> {
  const { paths, now } = envFor(env)
  await mkdir(paths.agentDir, { recursive: true })
  await writeJson(paths.completedPath, {
    agentId: env.agentId,
    timestamp: now(),
    summary: args.trim() || null,
  })
}

export async function handleWorkspaceContext(ctx: unknown, cwd: string = process.cwd()): Promise<void> {
  await appendSystemPromptFile(ctx, join(cwd, '.pan', 'context', 'workspace.md'))
}

export async function handleSessionBriefingContext(
  ctx: unknown,
  home: string = process.env['OVERDECK_HOME'] || join(homedir(), '.overdeck'),
): Promise<void> {
  await appendSystemPromptFile(ctx, join(home, 'session-context.md'))
}

/**
 * Load the rendered global context layer (PAN-1566) and fold it into the
 * Pi session's system prompt.
 *
 * `pan sync` renders the global layer (~/.overdeck/context/global.md +
 * bundled engineering rules) into ~/.overdeck/context/pi-global.md so Pi
 * sessions receive the same engineering rules that Claude Code gets via
 * ~/.claude/CLAUDE.md.
 */
export async function handleGlobalContext(ctx: unknown): Promise<void> {
  const home = process.env['OVERDECK_HOME'] || join(homedir(), '.overdeck')
  await appendSystemPromptFile(ctx, join(home, 'context', 'pi-global.md'))
}

async function postControlAck(env: HookEnv, ack: ControlAck): Promise<void> {
  await postDashboard(env, CONVERSATION_CONTROL_ACK_PATH(env.agentId), { ...ack })
}

function isControlCommand(value: unknown): value is ControlCommand {
  const record = value as Record<string, unknown> | null
  if (!record || typeof record !== 'object') return false
  if (typeof record['id'] !== 'string' || typeof record['type'] !== 'string') return false
  switch (record['type']) {
    case 'prompt':
    case 'steer':
    case 'follow_up':
      return typeof record['message'] === 'string' &&
        (record['source'] === 'operator' || record['source'] === 'orchestrator')
    case 'set_thinking_level':
      return record['level'] === 'off' ||
        record['level'] === 'minimal' ||
        record['level'] === 'low' ||
        record['level'] === 'medium' ||
        record['level'] === 'high' ||
        record['level'] === 'xhigh'
    case 'set_model':
      return typeof record['model'] === 'string'
    case 'compact':
      return true
    default:
      return false
  }
}

export async function dispatchControlCommand(
  env: HookEnv,
  pi: PiExtensionAPI,
  ctx: unknown,
  command: ControlCommand,
): Promise<ControlAck> {
  try {
    switch (command.type) {
      case 'prompt':
        if (typeof pi.sendUserMessage !== 'function') return { id: command.id, ok: false, error: 'sendUserMessage unsupported' }
        await pi.sendUserMessage(command.message)
        return { id: command.id, ok: true }
      case 'steer':
        if (typeof pi.sendUserMessage !== 'function') return { id: command.id, ok: false, error: 'sendUserMessage unsupported' }
        await pi.sendUserMessage(command.message, { deliverAs: 'steer' })
        return { id: command.id, ok: true }
      case 'follow_up':
        if (typeof pi.sendUserMessage !== 'function') return { id: command.id, ok: false, error: 'sendUserMessage unsupported' }
        await pi.sendUserMessage(command.message, { deliverAs: 'followUp' })
        return { id: command.id, ok: true }
      case 'set_thinking_level': {
        const ok = await setThinkingLevelIfSupported(pi, command.level)
        return ok ? { id: command.id, ok: true } : { id: command.id, ok: false, error: 'setThinkingLevel unsupported' }
      }
      case 'set_model': {
        if (typeof pi.setModel !== 'function') return { id: command.id, ok: false, error: 'setModel unsupported' }
        const target = resolvePiModel(ctx, command.model)
        if (target === null) return { id: command.id, ok: false, error: `unknown model ${command.model}` }
        const result = await pi.setModel(target)
        if (result === false) return { id: command.id, ok: false, error: `no auth configured for ${command.model}` }
        return { id: command.id, ok: true }
      }
      case 'compact': {
        const compact = (ctx as ExtensionContext | null | undefined)?.compact
        if (typeof compact !== 'function') return { id: command.id, ok: false, error: 'compact unsupported' }
        await compact.call(ctx)
        return { id: command.id, ok: true }
      }
    }
  } catch (err) {
    return { id: command.id, ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function processControlCommandFile(
  env: HookEnv,
  pi: PiExtensionAPI,
  ctx: unknown,
  file: string,
): Promise<void> {
  // Claim the file by renaming it before reading. The directory watcher fires
  // for creations, renames, AND deletions, so a second event for a file that
  // has already been processed (and unlinked) is normal — losing the rename
  // race means another invocation owns the command, not an error.
  const claimed = `${file}.claimed`
  try {
    await rename(file, claimed)
  } catch {
    return
  }
  let idForAck: string | null = null
  try {
    const raw = await readFile(claimed, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!isControlCommand(parsed)) {
      console.warn(`[overdeck-pi-extension] malformed control command ignored: ${file}`)
      return
    }
    idForAck = parsed.id
    const ack = await dispatchControlCommand(env, pi, ctx, parsed)
    await postControlAck(env, ack)
  } catch (err) {
    console.warn(`[overdeck-pi-extension] failed to process control command ${file}:`, err)
    if (idForAck) {
      await postControlAck(env, { id: idForAck, ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  } finally {
    await unlink(claimed).catch(() => {})
  }
}

export async function drainConversationControlCommands(
  env: HookEnv,
  pi: PiExtensionAPI,
  ctx: unknown,
): Promise<void> {
  const paths = overdeckPathsFor(env.agentId, env.home)
  await mkdir(paths.controlDir, { recursive: true, mode: 0o700 })
  const entries = await readdir(paths.controlDir).catch(() => [])
  for (const entry of entries.filter((name) => name.endsWith('.claimed')).sort()) {
    // Leftover claim from a session that died mid-processing. The server's
    // ack timeout already surfaced the failure, and the command may or may
    // not have been dispatched — never re-deliver, just clean up.
    await unlink(join(paths.controlDir, entry)).catch(() => {})
  }
  for (const entry of entries.filter((name) => name.endsWith('.json')).sort()) {
    await processControlCommandFile(env, pi, ctx, join(paths.controlDir, entry))
  }
}

export async function handleInputEvent(env: HookEnv, event: InputEvent): Promise<void> {
  await postEvent(env, {
    kind: 'conversation_input',
    source: event.source ?? 'unknown',
    timestamp: env.now ? env.now() : new Date().toISOString(),
  })
}

export async function handleConversationControlSessionStart(
  env: HookEnv,
  pi: PiExtensionAPI,
  ctx: unknown,
): Promise<FSWatcher> {
  const paths = overdeckPathsFor(env.agentId, env.home)
  await mkdir(paths.controlDir, { recursive: true, mode: 0o700 })
  await drainConversationControlCommands(env, pi, ctx)
  const watcher = watch(paths.controlDir, (_event, filename) => {
    if (!filename || !filename.endsWith('.json')) return
    void processControlCommandFile(env, pi, ctx, join(paths.controlDir, filename)).catch((err) => {
      console.warn(`[overdeck-pi-extension] control watcher failed for ${filename}:`, err)
    })
  })
  return watcher
}

async function appendSystemPromptFile(ctx: unknown, file: string): Promise<void> {
  const content = await readFile(file, 'utf8').catch(() => '')
  if (!content.trim()) return
  const append = (ctx as { appendSystemPrompt?: unknown } | null | undefined)?.appendSystemPrompt
  if (typeof append === 'function') {
    try {
      await append.call(ctx, content)
    } catch {}
  }
}

export default function overdeckPiExtension(pi: PiExtensionAPI): void {
  const agentId = process.env['OVERDECK_AGENT_ID']
  if (!agentId) return

  const env: HookEnv = { agentId }

  pi.on('session_start', async (event, ctx) => {
    try {
      const start = normalizePiSessionStart(event, ctx)
      await handleSessionStart(env, start.event, start.transcriptFile)
      // The launcher already passes the rendered context layers and session
      // briefing via --append-system-prompt, so they are not folded in again
      // here (pi has no ctx.appendSystemPrompt; PAN-5212).
      await handleConversationControlSessionStart(env, pi, ctx)
    } catch {}
  })

  pi.on('input', async event => {
    try {
      await handleInputEvent(env, event)
    } catch {}
  })

  pi.on('tool_execution_end', async event => {
    try {
      await handleToolExecutionEnd(env, event)
    } catch {}
  })

  // pi fires turn_end per LLM response; completion checks wait for
  // agent_settled (pi will not continue on its own) and use the last turn.
  let lastTurn: TurnEndEvent | undefined
  pi.on('turn_end', async (event, ctx) => {
    try {
      lastTurn = normalizePiTurnEnd(event, ctx)
      await handleTurnEnd(env, lastTurn, { runCompletion: false, postIdle: false })
    } catch {}
  })

  pi.on('agent_settled', async () => {
    const turn = lastTurn
    lastTurn = undefined
    try {
      await handleAgentSettled(env, turn)
    } catch {}
  })

  pi.registerCommand('pan-done', {
    description: 'Signal Overdeck that this agent has completed its work.',
    handler: async args => {
      try {
        await handlePanDone(env, typeof args === 'string' ? args : '')
      } catch {}
    },
  })
}
