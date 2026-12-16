/**
 * Agent read-model enrichment and synchronous transcript resolution.
 * Transcript candidates mirror the dashboard's asynchronous adapter so every
 * consumer observes the same harness-aware session authority.
 */
import { existsSync, readFileSync } from 'fs'
import { readdir, readFile, stat } from 'fs/promises'
import { homedir } from 'os'
import { basename, join } from 'path'
import { claudeProjectDir } from './runtimes/storage/claude-code.js'
import { promisify } from 'util'
import { execFile } from 'child_process'
import { Effect } from 'effect'
import { getAgentState } from './agents/agent-state.js'
import { deftEscalationQuestions, deftMenuQuestion } from './deft/pending.js'
import { plannerHasHandedOff } from './planning/planner-handoff.js'
import { getAgentRuntimeState } from './agents/runtime-state.js'
import { detectStartupStall } from './agents/startup-stall.js'
import {
  detectAwaitingInputForAgent,
  normalizeAwaitingInputPrompt,
  type AwaitingInputDetection,
} from './agent-input-detection.js'
import { resolveProjectFromIssueSync } from './projects.js'
import { getGitHubConfig } from '../dashboard/server/services/tracker-config.js'
import { extractPrefix } from './issue-id.js'
import { getCachedScan, setCachedScan } from './pending-inputs-cache.js'
import { getLatestSessionId } from './agents/activity.js'
import { resolveAgentTranscriptCandidate } from './agents/transcript-resolver.js'
import {
  operatorDecisionAsPendingQuestion,
  readOpenOperatorDecision,
  type OperatorDecision,
} from './cloister/operator-decision.js'

const execFileAsync = promisify(execFile)

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Structural mirror of jev/turn-end.ts's TurnEndAssessment — deliberately not
 * imported. jev/turn-end.ts -> jev/client.ts -> .../pending-decision-gate.ts
 * imports back into this file, so importing the type here (even `import type`,
 * which madge's cycle detector still counts as an edge) creates a new import
 * cycle. TypeScript's structural typing accepts a real TurnEndAssessment value
 * wherever this shape is expected.
 */
export interface TurnEndAssessment { kind: string; confidence: number; needsAnswer: boolean; model: string }

export interface QuestionOption { label: string; description: string }
export interface Question { question: string; context?: string; header: string; options: QuestionOption[]; multiSelect: boolean }
export interface PendingQuestion { toolId: string; timestamp: string; questions: Question[] }

/**
 * PAN-1520 — every "agent is blocked waiting on operator" surface we detect.
 * Used to drive the unified pending-input indicator and notifications.
 */
export type PendingInputKind =
  | 'askUserQuestion'
  | 'permissionRequest'
  | 'exitPlanMode'
  | 'enterPlanMode'
  | 'sessionResume'
  | 'rateLimit'
  // PAN-3113 — a blocking numbered-choice menu parsed from a claude-code
  // conversation's pane (session-resume gate et al.). Carries parsed options
  // and is answerable from the dashboard via /api/conversations/:id/pane-choice.
  | 'paneChoice'
  // PAN-5681 — Claude Code's usage-limit menu ("You've hit your weekly limit ·
  // resets …") on the pane. Same answer path as paneChoice; its own kind so
  // the row and Needs-you say "blocked on a usage limit", not "choice menu".
  | 'usageLimit'
  // An interactive session ended its turn — the operator's move. This is the
  // only kind for a question asked in prose, which carries no tool call and no
  // modal, and is therefore invisible to every other detector.
  | 'agentTurnEnded'
  // PAN-3233 — a question/confirmation/disambiguation prompt detected from the
  // pane or runtime state, with no structured payload. Answered in the
  // terminal, not through a dashboard control.
  | 'paneQuestion'

export interface PendingAskUserQuestionSnapshot {
  toolUseId: string
  askedAt: string
  questions: Array<{
    question: string
    context?: string
    header?: string
    multiSelect?: boolean
    options: Array<{ label: string; description?: string }>
  }>
}

export interface AgentEnrichment {
  role: 'plan' | 'work' | 'review' | 'test' | 'ship' | 'flywheel' | undefined
  hasPendingQuestion: boolean
  pendingQuestionCount: number
  pendingQuestionPrompt?: string
  pendingQuestionReason?: string
  // PAN-1520 — unified pending-input surfaces.
  pendingInputCount: number
  pendingInputKinds: PendingInputKind[]
  pendingAskUserQuestion?: PendingAskUserQuestionSnapshot
  /**
   * Payload for an outstanding ExitPlanMode. The scan has always produced this
   * and the poller has always emitted `enrichment.pendingProposedPlan`, but the
   * field was never on this interface — so it read `undefined` forever and no
   * plan ever reached the store from the agent path. It compiled because the
   * root tsconfig excluded the dashboard from typecheck.
   */
  pendingProposedPlan?: { toolUseId: string; askedAt: string; plan: string }
  resolution: string
  resolutionCount: number
  /**
   * The JSONL scan this enrichment was derived from. The poller caches it per
   * agent and replays it while the file's mtime is unchanged, so a static
   * session costs no I/O without anyone having to fabricate an empty scan.
   */
  jsonlScan?: PendingInputsScan
  /** PAN-4371 — advisory Jev reading of why a bare turn end happened. Only present alongside pendingInputKinds:['agentTurnEnded']. */
  turnEndAssessment?: TurnEndAssessment
  /** PAN-4849 — open Deft escalations of type external: a quiet indicator, never pending input. */
  deftExternalEscalations?: number
}

// PAN-1520 / PAN-1834 — promote pane-detected blocking surfaces into the
// unified pending-input set so the indicator / needs-you list fires.
export function appendPaneDetectionKind(detection: AwaitingInputDetection | null, kinds: PendingInputKind[]): void {
  if (detection?.reason === 'session_resume' && !kinds.includes('sessionResume')) {
    kinds.push('sessionResume')
  }
  if (detection?.reason === 'rate_limit' && !kinds.includes('rateLimit')) {
    kinds.push('rateLimit')
  }
  if (detection?.reason === 'usage_limit' && !kinds.includes('usageLimit')) {
    kinds.push('usageLimit')
  }
  // PAN-3070 — the same promotion for a detected tool-permission prompt. The
  // Decisions surface already derives `permissionRequest` from this detection at
  // read time (PAN-3051), but nothing folded it in here, so every other consumer
  // of pendingInputKinds/pendingInputCount saw an empty set and described a
  // frozen agent as working. Folding it in once makes the surfaces agree.
  if (detection?.reason === 'tool_permission' && !kinds.includes('permissionRequest')) {
    kinds.push('permissionRequest')
  }
  // PAN-3233 — question-family detections previously yielded NO kind, making
  // the agent invisible to Decisions (kinds.length > 0 gate) and unreapable
  // (pendingInputCount > 0 gate). Guarded so a JSONL-backed AskUserQuestion is
  // not double-represented.
  if (
    (detection?.reason === 'user_question' || detection?.reason === 'confirmation'
      || detection?.reason === 'disambiguation' || detection?.reason === 'planning_done'
      || detection?.reason === 'startup_blocked')
    && !kinds.includes('askUserQuestion') && !kinds.includes('paneQuestion')
  ) {
    kinds.push('paneQuestion')
  }
}

/**
 * PAN-3070 — the reasons that mean the agent is parked and cannot advance a
 * single tool call until a human answers. An agent in this state must never be
 * reported as `resolution: working` / `status: healthy`.
 *
 * `other` is deliberately excluded. PAN-1591 showed it is set by the generic
 * pane/runtime/fallback detections that carry no answerable prompt — trusting it
 * here would report agents as blocked while they are working normally.
 */
const BLOCKING_AWAITING_INPUT_REASONS: ReadonlySet<string> = new Set<AwaitingInputDetection['reason']>([
  'tool_permission',
  'user_question',
  'disambiguation',
  'confirmation',
  'planning_done',
  'session_resume',
  'rate_limit',
  'usage_limit',
  'startup_blocked',
])

/**
 * PAN-3070 — the single predicate every "is this agent stuck?" surface consults.
 * Takes the detection fields rather than a whole enrichment so the REST listing,
 * the enrichment itself, and tests all judge from the same two values.
 */
export function isBlockedOnPendingInput(agent: {
  hasPendingQuestion?: boolean
  pendingQuestionReason?: string
}): boolean {
  return agent.hasPendingQuestion === true
    && BLOCKING_AWAITING_INPUT_REASONS.has(agent.pendingQuestionReason ?? '')
}

// PAN-1834 — an agent that IS the active specialist (review/test/ship) must
// still surface its own pending-input. Only suppress the parked work/plan agent
// when another specialist is active on the same issue.
export function isOwnActiveSpecialist(role: AgentEnrichment['role']): boolean {
  return role === 'review' || role === 'test' || role === 'ship'
}

/**
 * Interactive roles idle at a live prompt as their steady state — plan agents
 * after finalize (skipKill) and conversation sessions. For these,
 * stopped-but-session-alive is deliberate, never stale (PAN-3338).
 */
export function isInteractiveRoleAgent(agentId: string, role?: string): boolean {
  return role === 'plan' || agentId.startsWith('conv-')
}

// ─── JSONL path helpers ───────────────────────────────────────────────────────

export function getClaudeProjectDir(workspacePath: string): string {
  return claudeProjectDir(workspacePath)
}

function getProjectPathByPrefix(issuePrefix: string): string {
  const issueId = `${issuePrefix}-1`
  const resolved = resolveProjectFromIssueSync(issueId)
  if (resolved) return resolved.projectPath
  const config = getGitHubConfig()
  if (config) {
    for (const { owner, repo, prefix } of config.repos) {
      const repoPrefix = prefix || repo.toUpperCase().replace(/-CLI$/, '').replace(/-/g, '')
      if (repoPrefix.toUpperCase() === issuePrefix.toUpperCase()) {
        const possiblePaths = [
          join(homedir(), 'Projects', repo),
          join(homedir(), 'Projects', repo.replace(/-cli$/, '')),
          join(homedir(), 'Projects', owner, repo),
        ]
        for (const path of possiblePaths) {
          if (existsSync(path)) return path
        }
      }
    }
  }
  return join(homedir(), 'Projects')
}

/** Resolve the workspace path for an agent (null when unknown). */
export async function getAgentWorkspace(agentId: string): Promise<string | null> {
  const workspace = getAgentState(agentId)?.workspace;
  if (workspace) return workspace;
  try {
    // PAN-5702: the agent id comes from a route param; argv, never a shell string.
    const { stdout: paneCwd } = await execFileAsync('tmux', ['display-message', '-t', agentId, '-p', '#{pane_current_path}'], { encoding: 'utf-8' })
    const trimmed = paneCwd.trim()
    if (trimmed && existsSync(trimmed)) return trimmed
  } catch {}
  const isStrikeAgent = agentId.startsWith('strike-')
  const issueId = agentId.replace(/^(agent-|planning-|strike-)/, '').toUpperCase()
  const prefix = extractPrefix(issueId)
  if (!prefix) return null
  try {
    const projectPath = getProjectPathByPrefix(prefix)
    const workspaceNames = isStrikeAgent
      ? [`feature-${issueId.toLowerCase()}-strike`, `feature-${issueId.toLowerCase()}`]
      : [`feature-${issueId.toLowerCase()}`]
    for (const workspaceName of workspaceNames) {
      const workspacePath = join(projectPath, 'workspaces', workspaceName)
      if (existsSync(workspacePath)) return workspacePath
    }
    return projectPath
  } catch {
    return null
  }
}

/** Resolve the active JSONL session path for an agent (null when unknown). */
export async function getAgentJsonlPath(agentId: string): Promise<string | null> {
  const workspace = await getAgentWorkspace(agentId)
  if (!workspace) return null
  return (await resolveAgentTranscriptCandidate(agentId, workspace))?.path ?? null
}

/**
 * Count outstanding AskUserQuestions across ALL of an agent's workspace JSONL
 * session files — not just the newest one. Claude Code rotates session files,
 * so an open AskUserQuestion can sit in a file that is not the most-recently-
 * modified. The complete-planning guard MUST be robust to that: scanning only
 * the active file let TIN-1 complete planning while the operator's question was
 * still open. Returns 0 only when no file has an unanswered AUQ.
 */
export async function countPendingAskUserQuestionsForAgent(agentId: string): Promise<number> {
  const workspace = await getAgentWorkspace(agentId)
  if (!workspace) return 0
  const projectDir = getClaudeProjectDir(workspace)
  if (!existsSync(projectDir)) return 0
  let files: string[]
  try {
    files = (await readdir(projectDir)).filter(f => f.endsWith('.jsonl'))
  } catch {
    return 0
  }
  let total = 0
  for (const f of files) {
    try {
      const scan = await scanPendingInputs(join(projectDir, f))
      total += scan.askUserQuestions.length
    } catch {
      // A file vanishing mid-scan (rotation) is not "no question" — but we
      // can't read it, so skip it; other files still contribute.
    }
  }
  return total
}

/**
 * Count pending AskUserQuestions only in the current agent session generation.
 * A forced fresh start preserves historical JSONLs while replacing the agent
 * state directory, so an unpinned fallback transcript older than startedAt
 * belongs to the discarded generation and must not recreate the decision gate.
 */
export async function countPendingAskUserQuestionsForCurrentAgentSession(
  agentId: string,
): Promise<number> {
  const jsonlPath = await getAgentJsonlPath(agentId)
  if (!jsonlPath) return 0

  const currentSessionId = getLatestSessionId(agentId)
  const isPinnedCurrentSession = currentSessionId !== null
    && basename(jsonlPath) === `${currentSessionId}.jsonl`
  if (!isPinnedCurrentSession) {
    const startedAtMs = Date.parse(getAgentState(agentId)?.startedAt ?? '')
    if (Number.isFinite(startedAtMs)) {
      try {
        if ((await stat(jsonlPath)).mtimeMs < startedAtMs) return 0
      } catch {
        return 0
      }
    }
  }

  try {
    const scan = await scanPendingInputs(jsonlPath)
    return scan.askUserQuestions.length
  } catch {
    return 0
  }
}

// ─── JSONL scanning ───────────────────────────────────────────────────────────

/**
 * Read the last `maxBytes` from a file. Efficient for large JSONL files where
 * only recent entries (at the end) are relevant.
 */
async function readFileTail(filePath: string, maxBytes: number): Promise<string> {
  // PAN-6440: a failed read throws into scanPendingInputs' catch, so it is never cached as empty.
  const fileStat = await stat(filePath)
  const start = Math.max(0, fileStat.size - maxBytes)
  // For fs/promises readFile we can't specify start offset directly,
  // so use a stream approach for large files.
  if (start === 0) {
    return readFile(filePath, 'utf-8')
  }
  const { createReadStream } = await import('node:fs')
  return new Promise((resolve, reject) => {
    const stream = createReadStream(filePath, { start, encoding: 'utf-8' })
    let data = ''
    stream.on('data', chunk => { data += chunk })
    stream.on('end', () => resolve(data))
    stream.on('error', reject)
  })
}/**
 * PAN-1520 — the hook (`sync-sources/hooks/ask-user-question-hook`) returns a
 * deny verdict with this reason string. When we see a tool_result whose content
 * matches this, treat it as a "still pending" — the operator has NOT actually
 * answered; the upstream tool was denied to force a plain-text restate.
 */
const ASK_USER_QUESTION_HOOK_DENY_MARKER = 'PAN-1520'
const ASK_USER_QUESTION_HOOK_DENY_PHRASE = 'surfaced to the operator'

function askUserQuestionDenySignalPresent(content: unknown): boolean {
  const checkString = (text: string) =>
    text.includes(ASK_USER_QUESTION_HOOK_DENY_MARKER) ||
    text.includes(ASK_USER_QUESTION_HOOK_DENY_PHRASE)

  if (typeof content === 'string') return checkString(content)
  if (Array.isArray(content)) {
    return content.some((part: unknown) => {
      if (typeof part === 'string') return checkString(part)
      if (part && typeof part === 'object' && 'text' in part) {
        const text = (part as { text?: unknown }).text
        return typeof text === 'string' && checkString(text)
      }
      return false
    })
  }
  return false
}

function isAskUserQuestionHookDenyToolResult(item: { content?: unknown; is_error?: unknown }): boolean {
  if (item.is_error !== true) return false
  return askUserQuestionDenySignalPresent(item.content)
}

/** Parse pending questions from a JSONL session file. */
export async function getPendingQuestions(jsonlPath: string): Promise<PendingQuestion[]> {
  const detection = await scanPendingInputs(jsonlPath)
  return detection.askUserQuestions
}

export const EMPTY_PENDING_INPUTS_SCAN: PendingInputsScan = Object.freeze({
  askUserQuestions: [],
  enterPlanModeOpen: false,
  exitPlanModePending: false,
})

export interface PendingInputsScan {
  readonly askUserQuestions: PendingQuestion[]
  /** Outstanding EnterPlanMode tool_use ids without a matching ExitPlanMode (plan being drafted). */
  readonly enterPlanModeOpen: boolean
  /** Outstanding ExitPlanMode tool_use without a matching tool_result (operator approval pending). */
  readonly exitPlanModePending: boolean
  /** Payload for the outstanding ExitPlanMode, when its plan text is available. */
  readonly pendingProposedPlan?: { toolUseId: string; askedAt: string; plan: string }
  /** PAN-4515 — timestamp of the last `user`/`assistant` record in the scanned tail; absent when none parses. */
  readonly lastRecordAt?: string
}

/** PAN-5802 — content prefixes of origin-less user turns that Claude Code injected. */
const INJECTED_USER_TEXT_PREFIXES = ['<task-notification>', '<system-reminder>', '<local-command'] as const

function isInjectedUserText(text: string): boolean {
  const trimmed = text.trimStart()
  return INJECTED_USER_TEXT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

/**
 * PAN-1520 — does this user-message entry carry operator text (i.e. an answer)
 * rather than just being a wrapper for a tool_result? When the hook denies an
 * AskUserQuestion the agent restates the question as plain text; the operator's
 * next user message — whether typed in the terminal, sent from the conversation
 * composer, or delivered by the answer-question route — is the actual answer.
 * The presence of that user-text turn after the deny is what resolves the AUQ.
 * Only a turn Claude Code marks `origin.kind: 'human'` counts; records without
 * `origin` fall back to the content rule (PAN-5802).
 */
function isUserTextEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  const e = entry as {
    type?: unknown
    origin?: unknown
    isMeta?: unknown
    isCompactSummary?: unknown
    message?: { content?: unknown }
  }
  if (e.type !== 'user') return false
  // PAN-5802 — Claude Code stamps who produced a user turn in `origin.kind`.
  // Only 'human' is the operator; task notifications, coordinator and peer
  // messages are injected by the harness and never answer a question.
  const hasOrigin = !!e.origin && typeof e.origin === 'object'
  if (hasOrigin && (e.origin as { kind?: unknown }).kind !== 'human') return false
  // Older transcripts carry no origin: drop meta and compaction-summary turns,
  // and text that starts with a known injected-turn prefix.
  if (!hasOrigin && (e.isMeta === true || e.isCompactSummary === true)) return false
  const content = e.message?.content
  if (typeof content === 'string') {
    if (content.trim().length === 0) return false
    return hasOrigin || !isInjectedUserText(content)
  }
  if (Array.isArray(content)) {
    return content.some((item: unknown) => {
      if (!item || typeof item !== 'object') return false
      const block = item as { type?: unknown; text?: unknown }
      // Anything that's not a tool_result counts as operator text (text blocks,
      // image blocks pasted by the operator, etc.).
      if (block.type === 'tool_result') return false
      if (!hasOrigin && block.type === 'text' && typeof block.text === 'string') {
        return !isInjectedUserText(block.text)
      }
      return true
    })
  }
  return false
}

// ─── ohmypi transcript shapes (PAN-3766) ─────────────────────────────────────
//
// Pi's `ask` tool is the AskUserQuestion analogue: the assistant turn carries a
// `toolCall` content item (name 'ask') whose `arguments.questions` match
// AskUserQuestion's input.questions shape, and the operator's answer — or pi's
// own synthetic interrupt-skip when a queued message arrives — lands as a
// `role: 'toolResult'` message carrying the matching toolCallId. Pi lines are
// distinguished by the `{type: 'message', message: {role, ...}}` envelope, so
// one scan pass handles claude and pi transcripts (and stale-harness files)
// without threading the harness through every caller.

function isPiMessageEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  const e = entry as { type?: unknown; message?: { role?: unknown } }
  return e.type === 'message' && typeof e.message?.role === 'string'
}

function piAskQuestions(raw: unknown): Question[] {
  if (!Array.isArray(raw)) return []
  const questions: Question[] = []
  for (const q of raw) {
    if (!q || typeof q !== 'object') continue
    const r = q as Record<string, unknown>
    const options: QuestionOption[] = Array.isArray(r['options'])
      ? r['options']
          .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
          .map((o) => ({
            label: typeof o['label'] === 'string' ? o['label'] : '',
            description: typeof o['description'] === 'string' ? o['description'] : '',
          }))
      : []
    questions.push({
      question: typeof r['question'] === 'string' ? r['question'] : '',
      header: typeof r['header'] === 'string' ? r['header'] : '',
      options,
      multiSelect: r['multiSelect'] === true,
    })
  }
  return questions
}

interface AskScanState {
  askToolCalls: Map<string, PendingQuestion>
  askAnswered: Set<string>
  askDeniedAwaitingUser: Set<string>
}

function scanPiEntry(entry: unknown, state: AskScanState): void {
  const e = entry as {
    timestamp?: unknown
    message?: { role?: unknown; toolCallId?: unknown; content?: unknown }
  }
  const message = e.message
  if (!message) return
  const timestamp = typeof e.timestamp === 'string' ? e.timestamp : new Date().toISOString()

  if (message.role === 'assistant' && Array.isArray(message.content)) {
    for (const item of message.content) {
      if (!item || typeof item !== 'object') continue
      const c = item as { type?: unknown; name?: unknown; id?: unknown; arguments?: { questions?: unknown } }
      if (c.type === 'toolCall' && c.name === 'ask' && typeof c.id === 'string') {
        state.askToolCalls.set(c.id, {
          toolId: c.id,
          timestamp,
          questions: piAskQuestions(c.arguments?.questions),
        })
      }
    }
    return
  }

  // Any toolResult resolves the ask — including pi's synthetic interrupt-skip
  // (details.source 'interrupt_skipped'): either way the modal is gone from the
  // pane. If the agent still needs the answer it re-asks, creating a fresh
  // pending entry.
  if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
    if (state.askToolCalls.has(message.toolCallId)) {
      state.askAnswered.add(message.toolCallId)
      state.askDeniedAwaitingUser.delete(message.toolCallId)
    }
  }
}

// PAN-4515 — a turn record's timestamp. Claude Code's housekeeping touches a
// running transcript hourly without writing a record, so the mtime is not activity.
function turnRecordTimestamp(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const e = entry as { type?: unknown; timestamp?: unknown }
  if (e.type !== 'user' && e.type !== 'assistant') return undefined
  if (typeof e.timestamp !== 'string') return undefined
  const ms = Date.parse(e.timestamp)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

/**
 * Scan a session transcript for inputs waiting on the operator: outstanding
 * AskUserQuestion tool calls (claude) or `ask` tool calls (ohmypi, PAN-3766),
 * and claude plan-mode state. Format is detected per line, so a transcript
 * resolves correctly even when the recorded harness is stale.
 */
export async function scanPendingInputs(jsonlPath: string): Promise<PendingInputsScan> {
  // PAN-6440: async stat, and a cached result while the transcript's (size, mtimeMs) hold.
  let info: { size: number; mtimeMs: number }
  try { info = await stat(jsonlPath) } catch { return { askUserQuestions: [], enterPlanModeOpen: false, exitPlanModePending: false } }
  const hit = getCachedScan<PendingInputsScan>(jsonlPath, info.size, info.mtimeMs)
  if (hit) return hit
  try {
    // Only read the last 512KB — pending inputs are always recent.
    const content = await readFileTail(jsonlPath, 512_000)
    const lines = content.split('\n').filter(line => line.trim())
    const askToolCalls = new Map<string, PendingQuestion>()
    const askAnswered = new Set<string>()
    // PAN-1520 — AUQs the hook denied but the operator hasn't yet answered as
    // plain text. The next user-text turn resolves all of them.
    const askDeniedAwaitingUser = new Set<string>()
    const exitPlanModeIds = new Set<string>()
    const exitPlanModeAnswered = new Set<string>()
    const exitPlanModeCalls = new Map<string, { timestamp: string; plan: string }>()
    let pendingExitPlanId: string | undefined
    const enterPlanModeIds = new Set<string>()
    const exitPlanModeFiredAfterEnter = new Set<string>() // tracks any ExitPlanMode (signals plan-mode session ended)
    let lastRecordAt: string | undefined

    for (const line of lines) {
      try {
        const entry = JSON.parse(line)
        lastRecordAt = turnRecordTimestamp(entry) ?? lastRecordAt

        // PAN-3766 — ohmypi transcript line; pi's `ask` tool feeds the same
        // pending-question bookkeeping as claude's AskUserQuestion.
        if (isPiMessageEntry(entry)) {
          scanPiEntry(entry, { askToolCalls, askAnswered, askDeniedAwaitingUser })
          continue
        }

        // PAN-1520 — a user-text turn resolves any AUQs still in the "denied
        // but awaiting operator response" state. Without this check, an AUQ
        // that was hook-denied and then answered via the dashboard modal (or
        // by the operator typing in the terminal) would appear pending forever.
        if (isUserTextEntry(entry)) {
          for (const id of askDeniedAwaitingUser) askAnswered.add(id)
          askDeniedAwaitingUser.clear()
        }

        const messageContent = entry.message?.content
        if (!Array.isArray(messageContent)) continue
        // PAN-6640 — Claude Code writes real tool calls only in `assistant`
        // records and real tool results only in `user` records. Other record
        // types, such as `api-request-blob` (a timestamp-less copy of a past
        // request), repeat old blocks and must not register or answer anything.
        const readsToolUse = entry.type === 'assistant'
        const readsToolResult = entry.type === 'user'
        if (!readsToolUse && !readsToolResult) continue
        for (const item of messageContent) {
          if (readsToolUse && item.type === 'tool_use') {
            if (item.name === 'AskUserQuestion' && typeof item.id === 'string') {
              askToolCalls.set(item.id, {
                toolId: item.id,
                timestamp: entry.timestamp || new Date().toISOString(),
                questions: item.input?.questions || [],
              })
            } else if (item.name === 'ExitPlanMode' && typeof item.id === 'string') {
              exitPlanModeIds.add(item.id)
              exitPlanModeFiredAfterEnter.add(item.id)
              const planText = typeof item.input?.plan === 'string' ? item.input.plan : ''
              exitPlanModeCalls.set(item.id, { timestamp: entry.timestamp || new Date().toISOString(), plan: planText })
              pendingExitPlanId = item.id
            } else if (item.name === 'EnterPlanMode' && typeof item.id === 'string') {
              enterPlanModeIds.add(item.id)
            }
          }
          if (readsToolResult && item.type === 'tool_result' && typeof item.tool_use_id === 'string') {
            if (askToolCalls.has(item.tool_use_id)) {
              if (isAskUserQuestionHookDenyToolResult(item)) {
                // Hook deny — mark as "waiting on operator text" so the very
                // next user-text turn clears it.
                askDeniedAwaitingUser.add(item.tool_use_id)
              } else {
                askAnswered.add(item.tool_use_id)
                askDeniedAwaitingUser.delete(item.tool_use_id)
              }
            }
            if (exitPlanModeIds.has(item.tool_use_id)) {
              exitPlanModeAnswered.add(item.tool_use_id)
            }
          }
        }
      } catch { /* malformed JSONL line — skip */ }
    }

    const askUserQuestions = Array.from(askToolCalls.entries())
      .filter(([id]) => !askAnswered.has(id))
      .map(([, question]) => question)

    const exitPlanModePending = Array.from(exitPlanModeIds).some(id => !exitPlanModeAnswered.has(id))

    // FR-1 — carry the plan payload so the dashboard can promote it to an
    // approval modal (instead of the plan being visible only in the terminal).
    const pendingCall = pendingExitPlanId && !exitPlanModeAnswered.has(pendingExitPlanId)
      ? exitPlanModeCalls.get(pendingExitPlanId)
      : undefined
    const pendingProposedPlan = pendingCall
      ? { toolUseId: pendingExitPlanId!, askedAt: pendingCall.timestamp, plan: pendingCall.plan }
      : undefined

    // EnterPlanMode is "open" only if no ExitPlanMode has fired since the last
    // EnterPlanMode. Approximation: if there are EnterPlanMode ids AND no
    // ExitPlanMode has fired, we're still in plan mode.
    const enterPlanModeOpen = enterPlanModeIds.size > 0 && exitPlanModeFiredAfterEnter.size === 0

    const result: PendingInputsScan = {
      askUserQuestions, enterPlanModeOpen, exitPlanModePending,
      ...(pendingProposedPlan ? { pendingProposedPlan } : {}),
      ...(lastRecordAt ? { lastRecordAt } : {}),
    }
    setCachedScan(jsonlPath, info.size, info.mtimeMs, result)
    return result
  } catch {
    return { askUserQuestions: [], enterPlanModeOpen: false, exitPlanModePending: false }
  }
}

/**
 * PAN-4383: the open `pan ask` decision in the agent's workspace journal, when
 * this agent asked it. Read on every poll: the JSONL mtime cache must not hide
 * a new request, because `pan ask` writes the journal, not the transcript.
 */
function openDecisionForAgent(agentId: string): OperatorDecision | null {
  const workspace = getAgentState(agentId)?.workspace
  if (!workspace) return null
  const decision = readOpenOperatorDecision(workspace)
  return decision && decision.agentId === agentId ? decision : null
}

const NO_DEFT_QUESTIONS = { questions: [] as PendingQuestion[], externalCount: 0 }

function toPendingAskUserQuestion(q: PendingQuestion): PendingAskUserQuestionSnapshot {
  return {
    toolUseId: q.toolId,
    askedAt: q.timestamp,
    questions: q.questions.map(question => ({
      question: question.question,
      ...(question.context ? { context: question.context } : {}),
      header: question.header,
      multiSelect: question.multiSelect,
      options: question.options.map(o => ({ label: o.label, description: o.description })),
    })),
  }
}

/** Get the pending questions for an agent by id: transcript questions, then its open operator decision. */
export async function getAgentPendingQuestions(agentId: string): Promise<PendingQuestion[]> {
  const jsonlPath = await getAgentJsonlPath(agentId)
  const questions = jsonlPath ? [...(await getPendingQuestions(jsonlPath))] : []
  const menu = questions.length === 0 ? await deftMenuQuestion(agentId, jsonlPath).catch(() => null) : null
  if (menu) questions.push(menu)
  const decision = openDecisionForAgent(agentId)
  if (decision) questions.push(operatorDecisionAsPendingQuestion(decision))
  questions.push(...(await deftEscalationQuestions(agentId).catch(() => NO_DEFT_QUESTIONS)).questions)
  return questions
}

/** Get the mtime of the agent's active JSONL session file (null when unknown). */
export async function getAgentJsonlMtime(agentId: string): Promise<number | null> {
  const jsonlPath = await getAgentJsonlPath(agentId)
  if (!jsonlPath || !existsSync(jsonlPath)) return null
  try {
    return (await stat(jsonlPath)).mtime.getTime()
  } catch {
    return null
  }
}

/**
 * Compute an agent's enrichment (pending input, runtime resolution, JSONL scan).
 * Rejects only when a filesystem read fails outside the swallowed branches.
 */
export async function computeAgentEnrichment(
  agentId: string,
  startedAt?: string,
  hasActiveSpecialist?: boolean,
  cachedScan?: PendingInputsScan | null,
  turnEndAssessment?: TurnEndAssessment,
): Promise<AgentEnrichment> {
  const isPlanning = agentId.startsWith('planning-')

  // Read persisted role for enrichment projection.
  const agentState = getAgentState(agentId)
  const stateRole = agentState?.role

  const role: AgentEnrichment['role'] =
    (stateRole === 'plan' || stateRole === 'work' || stateRole === 'review' ||
     stateRole === 'test' || stateRole === 'ship' || stateRole === 'flywheel')
      ? stateRole
      : (isPlanning ? 'plan' : undefined)

  // Get runtime state for resolution + explicit waiting signals.
  const runtimeState = await Effect.runPromise(getAgentRuntimeState(agentId))

  // Get pending questions + other blocking surfaces, filtered by agent start time.
  // The caller (the enrichment poller) hands back the previous scan while the
  // JSONL's mtime is unchanged — an unchanged file cannot produce a different
  // scan, so replaying it costs no I/O and stays truthful. It must never be
  // replaced by an empty scan: an agent blocked on a question writes nothing,
  // so its mtime never moves again, and a fabricated "nothing is pending" would
  // latch permanently and strand the operator's dialog.
  let scan: PendingInputsScan = EMPTY_PENDING_INPUTS_SCAN
  let jsonlPath: string | null | undefined
  if (cachedScan) {
    scan = cachedScan
  } else {
    jsonlPath = await getAgentJsonlPath(agentId)
    if (jsonlPath) scan = await scanPendingInputs(jsonlPath)
  }

  let pendingQuestions: PendingQuestion[] = [...scan.askUserQuestions]
  // PAN-4849: a Deft menu in the last assistant message, re-read on every call (keyed on the last record).
  if (pendingQuestions.length === 0) {
    const menu = await deftMenuQuestion(agentId, jsonlPath ?? (() => getAgentJsonlPath(agentId))).catch(() => null)
    if (menu) pendingQuestions.push(menu)
  }
  const enterPlanModeOpen = scan.enterPlanModeOpen
  const exitPlanModePending = scan.exitPlanModePending
  if (pendingQuestions.length > 0 && startedAt) {
    const agentStartTime = new Date(startedAt).getTime()
    pendingQuestions = pendingQuestions.filter(q => {
      const qTime = new Date(q.timestamp).getTime()
      return !isNaN(qTime) && qTime >= agentStartTime
    })
  }
  // PAN-4383: an open `pan ask` decision. No startedAt filter: a restarted
  // agent still owes the answer.
  const operatorDecision = openDecisionForAgent(agentId)
  const specialistActive = hasActiveSpecialist === true && !isOwnActiveSpecialist(role)
  if (operatorDecision) {
    const decisionQuestion = operatorDecisionAsPendingQuestion(operatorDecision)
    // PAN-4383: a decision request is fresh evidence, exempt from PAN-1834 suppression;
    // while a specialist is active only the decision shows, never stale transcript questions.
    pendingQuestions = specialistActive ? [decisionQuestion] : [...pendingQuestions, decisionQuestion]
  }
  // PAN-4849: open Deft escalations, read on every poll like the decision and exempt from suppression.
  const deft = await deftEscalationQuestions(agentId).catch(() => NO_DEFT_QUESTIONS)
  if (deft.questions.length > 0) {
    pendingQuestions = [...(specialistActive && !operatorDecision ? [] : pendingQuestions), ...deft.questions]
  }
  const freshOperatorQuestion = operatorDecision !== null || deft.questions.length > 0

  const questionDetection: AwaitingInputDetection | null = pendingQuestions.length > 0
    ? {
        reason: 'user_question',
        prompt: normalizeAwaitingInputPrompt(
          pendingQuestions[0]?.questions
            .map(q => q.question)
            .filter(Boolean)
            .join('\n') || 'Agent is waiting for a user answer',
        ),
      }
    : null

  const runtimeDetection: AwaitingInputDetection | null = runtimeState?.state === 'waiting-on-human'
    ? {
        reason: (runtimeState.waitingReason as AwaitingInputDetection['reason']) || 'other',
        prompt: normalizeAwaitingInputPrompt(
          runtimeState.waitingNotification || 'Agent is waiting for human input',
        ),
      }
    : null

  const paneDetection = !questionDetection && !runtimeDetection
    ? (await detectAwaitingInputForAgent(agentId, { isPlanning })) ?? (await detectStartupStall(agentId, startedAt, { transcriptMtime: getAgentJsonlMtime }))
    : null

  // Resolution is a stop-hook verdict and can outlive the stop that produced it.
  // Once tool activity resumes, the current activity is stronger evidence: do
  // not keep projecting the old needs_input verdict as an actionable decision.
  const fallbackDetection: AwaitingInputDetection | null =
    runtimeState?.resolution === 'needs_input' && runtimeState.state !== 'active'
      ? {
          reason: 'other',
          prompt: normalizeAwaitingInputPrompt('Agent stopped because it needs human input or hit a blocker'),
        }
      : null

  // An interactive session does not finish — it yields the turn. The Stop hook
  // reports that as `activity: idle`, which until now carried no operator
  // signal, so an agent that asked its question in prose sat silent: a prose
  // question writes no AskUserQuestion tool_use and puts no modal in the pane,
  // so questionDetection, paneDetection and runtimeDetection all miss it.
  //
  // Scoped to interactive roles deliberately. A work/review/test agent's idle
  // can mean between-items or complete; flagging those would flood the surface
  // and destroy the signal this exists to carry.
  const isInteractiveRole = isInteractiveRoleAgent(agentId, role)
  // PAN-6144 — a planner rests at a live prompt after finalize (skipKill, PAN-3338).
  // That rest is not a question, so a planner that handed off raises no turn end.
  // Real questions (AskUserQuestion, pane modal, waiting-on-human, pan ask) are
  // detected above and are unaffected.
  const turnEndedWaiting = isInteractiveRole
    && runtimeState?.state === 'idle'
    && !(role === 'plan' && agentState != null
      && await plannerHasHandedOff(agentState, { getAgentState }))
  const turnEndedDetection: AwaitingInputDetection | null = turnEndedWaiting
    ? {
        reason: 'other',
        prompt: normalizeAwaitingInputPrompt('Agent finished its turn and is waiting for your reply'),
      }
    : null

  // turnEndedDetection is last: a real question or modal describes the wait far
  // better than the generic turn-end phrasing, so it only speaks when nothing
  // more specific did.
  const detection = questionDetection ?? runtimeDetection ?? paneDetection ?? fallbackDetection ?? turnEndedDetection
  // PAN-1834 — suppresses every surface derived from the parked agent's stale
  // JSONL/runtime/fallback/turn-end state while a specialist is active.
  const isSpecialistSuppressed = specialistActive
  // PAN-3233 — a live blocking pane modal (tool_permission foremost) is fresh
  // evidence the agent is frozen RIGHT NOW, unlike the stale surfaces above, so
  // it bypasses suppression. Review fix: this exemption is scoped to ONLY the
  // pane detection's own fingerprint/kind (below) — it must never also expose
  // unrelated stale JSONL state (a pending ExitPlanMode, an old AskUserQuestion)
  // that happens to be sitting in the same scan.
  const hasBlockingPaneDetection = paneDetection !== null && BLOCKING_AWAITING_INPUT_REASONS.has(paneDetection.reason)
  const shouldSuppressPendingInput = isSpecialistSuppressed && !hasBlockingPaneDetection && !freshOperatorQuestion
  const hasPendingQuestion = !shouldSuppressPendingInput && detection !== null

  // PAN-1520 — fold every blocking surface into a uniform set.
  // PermissionRequest is tracked server-side in channelPermissionRequestsById and
  // is contributed at the read-model layer (server merges it in). The enrichment
  // here owns the JSONL-derived kinds plus pane/runtime fallbacks.
  const pendingInputKinds: PendingInputKind[] = []
  let pendingAskUserQuestion: PendingAskUserQuestionSnapshot | undefined
  // PAN-3233 review fix — gated on isSpecialistSuppressed, NOT the pane-exempt
  // shouldSuppressPendingInput: these are all derived from the JSONL scan, which
  // describes the parked agent's stale state regardless of what the live pane
  // currently shows. The pane exemption must not leak them.
  if (!isSpecialistSuppressed) {
    if (pendingQuestions.length > 0) {
      pendingInputKinds.push('askUserQuestion')
      pendingAskUserQuestion = toPendingAskUserQuestion(pendingQuestions[0])
    }
    if (exitPlanModePending) pendingInputKinds.push('exitPlanMode')
    if (enterPlanModeOpen && !exitPlanModePending) pendingInputKinds.push('enterPlanMode')
    // Only when nothing more specific is open — an agent parked on a permission
    // prompt is idle too, and must read as the permission, not as a bare turn-end.
    if (turnEndedWaiting && pendingInputKinds.length === 0) pendingInputKinds.push('agentTurnEnded')
  }
  // PAN-4383/PAN-4849: under specialist suppression pendingQuestions holds only the decision and Deft questions.
  if (isSpecialistSuppressed && freshOperatorQuestion && pendingQuestions.length > 0) {
    pendingInputKinds.push('askUserQuestion')
    pendingAskUserQuestion = toPendingAskUserQuestion(pendingQuestions[0])
  }
  // PAN-1520 (covers #1197) — promote pane-detected session-resume dialogs
  // into the unified pending-input set so the indicator fires.
  // PAN-1834 — also promote pane-detected rate-limit / model-switch modals.
  // PAN-3233 — gated on the pane-exempt shouldSuppressPendingInput (not
  // isSpecialistSuppressed): this is the one surface the exemption exists for.
  if (!shouldSuppressPendingInput) {
    appendPaneDetectionKind(detection, pendingInputKinds)
  }

  return {
    role,
    hasPendingQuestion,
    // PAN-3233 — pane/runtime blocking detections carry no JSONL AskUserQuestion
    // entries, so this used to report count 0 even when hasPendingQuestion was
    // true. Fold them in: JSONL count when present, else 1 for a blocking
    // detection, else 0 (including when suppressed).
    pendingQuestionCount: shouldSuppressPendingInput
      ? 0
      : pendingQuestions.length > 0
        ? pendingQuestions.length
        : (isBlockedOnPendingInput({ hasPendingQuestion, pendingQuestionReason: detection?.reason }) ? 1 : 0),
    pendingQuestionPrompt: shouldSuppressPendingInput ? undefined : detection?.prompt,
    pendingQuestionReason: shouldSuppressPendingInput ? undefined : detection?.reason,
    pendingInputCount: pendingInputKinds.length,
    pendingInputKinds,
    pendingAskUserQuestion,
    // Suppressed alongside every other JSONL-derived surface: when a specialist
    // owns the issue the work agent is parked, not asking. PAN-3233 review fix —
    // gated on isSpecialistSuppressed, not the pane exemption: a live blocking
    // pane prompt is not evidence that a stale proposed plan is still relevant.
    pendingProposedPlan: isSpecialistSuppressed ? undefined : scan.pendingProposedPlan,
    // PAN-3070 — an agent holding an unanswered blocking prompt is not working.
    // The runtime resolution is written by the stop hook and stays at whatever
    // it last was, so a frozen agent kept reporting `working` for hours; the
    // detection we just computed is the fresher evidence and wins.
    resolution: isBlockedOnPendingInput({ hasPendingQuestion, pendingQuestionReason: detection?.reason })
      ? 'needs_input'
      : (runtimeState?.resolution || 'working'),
    resolutionCount: runtimeState?.resolutionCount || 0,
    jsonlScan: scan,
    ...(turnEndAssessment && pendingInputKinds.includes('agentTurnEnded') ? { turnEndAssessment } : {}),
    ...(deft.externalCount > 0 ? { deftExternalEscalations: deft.externalCount } : {}),
  }
}
