import { parsePermissionPrompt } from './agents/permission-prompt.js'
import { capturePane } from './tmux.js'
import { tmuxSessionNameSnapshot } from './tmux-session-snapshot.js'
import { parsePaneChoiceMenu, usageLimitOfMenu } from './pane-choice-menu.js'
import { hostTerminalBackendName } from './terminal-backends/select.js'

export type AwaitingInputReason = 'tool_permission' | 'user_question' | 'disambiguation' | 'confirmation' | 'planning_done' | 'session_resume' | 'rate_limit' | 'usage_limit' | 'startup_blocked' | 'other'

export interface AwaitingInputDetection {
  reason: AwaitingInputReason
  prompt: string
}

const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const MAX_PROMPT_CHARS = 2_000
const PANE_DETECTION_CACHE_TTL_MS = 10_000
const MAX_PANE_DETECTION_CACHE_ENTRIES = 256
const MAX_CONCURRENT_PANE_DETECTIONS = 4
const MAX_MENU_FOOTER_LINES = 4

type PaneDetectionCacheEntry = {
  expiresAt: number
  detection: AwaitingInputDetection | null
}

const paneDetectionCache = new Map<string, PaneDetectionCacheEntry>()
const paneDetectionInFlight = new Map<string, Promise<AwaitingInputDetection | null>>()
const paneDetectionWaiters: Array<() => void> = []
let activePaneDetections = 0

function getPaneDetectionCacheKey(agentId: string, options: { isPlanning?: boolean; lines?: number }): string {
  return `${agentId}:${options.isPlanning === true ? 'planning' : 'agent'}:${options.lines ?? 90}`
}

function sweepPaneDetectionCache(now = Date.now()): void {
  for (const [key, entry] of paneDetectionCache) {
    if (entry.expiresAt <= now) {
      paneDetectionCache.delete(key)
    }
  }

  while (paneDetectionCache.size > MAX_PANE_DETECTION_CACHE_ENTRIES) {
    const oldestKey = paneDetectionCache.keys().next().value
    if (!oldestKey) break
    paneDetectionCache.delete(oldestKey)
  }
}

async function withPaneDetectionSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activePaneDetections >= MAX_CONCURRENT_PANE_DETECTIONS) {
    await new Promise<void>((resolve) => paneDetectionWaiters.push(resolve))
  }
  activePaneDetections += 1
  try {
    return await fn()
  } finally {
    activePaneDetections = Math.max(0, activePaneDetections - 1)
    paneDetectionWaiters.shift()?.()
  }
}

function cleanPaneLine(line: string): string {
  return line
    .replace(ANSI_PATTERN, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+$/g, '')
}

function compactPrompt(prompt: string): string {
  const compact = prompt
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim()

  if (compact.length <= MAX_PROMPT_CHARS) return compact
  return `${compact.slice(0, MAX_PROMPT_CHARS - 1)}…`
}

export function normalizeAwaitingInputPrompt(prompt: string): string {
  return compactPrompt(prompt)
}

function snippetAround(lines: string[], index: number, before = 8, after = 4): string {
  const start = Math.max(0, index - before)
  const end = Math.min(lines.length, index + after + 1)
  return compactPrompt(lines.slice(start, end).join('\n'))
}

function lastIndexMatching(lines: string[], predicate: (line: string, index: number) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (predicate(lines[i]!, i)) return i
  }
  return -1
}

function isRecentPromptIndex(lines: string[], index: number): boolean {
  if (index < 0) return false
  return lines.length - index <= 25
}

function isCurrentPromptIndex(lines: string[], index: number, maxTrailingLines = 0): boolean {
  if (index < 0) return false
  return lines.length - index <= maxTrailingLines + 1
}

/**
 * PAN-3068 — a harness footer hint line: key/action pairs separated by "·",
 * e.g. "Esc to cancel · Tab to amend · ctrl+e to explain". Every segment must
 * open with a key name, so real post-answer output ("● Bash(git status)") never
 * qualifies.
 */
function looksLikeHarnessFooterHint(line: string): boolean {
  const segments = line.split('·').map((segment) => segment.trim()).filter(Boolean)
  if (segments.length === 0) return false
  return segments.every((segment) =>
    /^(?:esc(?:ape)?|tab|enter|return|space|backspace|shift\+\S+|ctrl\+\S+|alt\+\S+|\?)\b/i.test(segment)
    || /^press\s+\S+/i.test(segment),
  )
}

/**
 * PAN-3068 — the permission menu is still on screen when nothing but harness
 * footer chrome follows its final option. Claude Code renders "Esc to cancel ·
 * Tab to amend · ctrl+e to explain" below "3. No", so the old rule (the option
 * must be the literal last pane line) meant Claude permission prompts were
 * *never* detected — agents froze on a permission gate while the dashboard
 * reported them healthy and working. Real output below the menu means the
 * prompt was answered and scrolled, so it still clears.
 */
function isPermissionMenuStillOnScreen(lines: string[], menuEndIndex: number): boolean {
  if (menuEndIndex < 0) return false
  const trailing = lines.slice(menuEndIndex + 1)
  if (trailing.length > MAX_MENU_FOOTER_LINES) return false
  return trailing.every(looksLikeHarnessFooterHint)
}

function findPermissionMenuEndIndex(lines: string[], menuStartIndex: number): number {
  if (menuStartIndex < 0) return -1
  const end = Math.min(lines.length, menuStartIndex + 8)
  for (let i = menuStartIndex; i < end; i += 1) {
    if (/\s*3\.\s*No\b/i.test(lines[i]!)) return i
  }
  return menuStartIndex
}

function looksLikeClaudePermissionMenu(text: string): boolean {
  return /(?:^|\n)\s*❯?\s*1\.\s*Yes\b/i.test(text)
    && /(?:^|\n)\s*2\.\s*Yes,?\s*(?:and\s*)?(?:allow|don't ask|always)/i.test(text)
    && /(?:^|\n)\s*3\.\s*No\b/i.test(text)
}

function looksLikePermissionText(text: string): boolean {
  return /permission|allow(?:\s+this)?|tool use|bash command|mcp tool|do you want to proceed|do you want to continue/i.test(text)
}

function looksLikeGenericConfirmation(line: string): boolean {
  return /(?:\?|:)\s*(?:\[[Yy]\/[Nn]\]|\[[Nn]\/[Yy]\]|\([Yy]\/[Nn]\)|\([Nn]\/[Yy]\)|\[y\/N\]|\[Y\/n\])\s*$/i.test(line)
    || /\b(?:continue|proceed|confirm|approve|allow|run|execute|overwrite|delete|remove)\b.*(?:\[[Yy]\/[Nn]\]|\([Yy]\/[Nn]\)|\[y\/N\]|\[Y\/n\])/i.test(line)
}

function looksLikePiPermission(text: string): boolean {
  return /(?:permission|approval|approve|allow).{0,80}(?:required|request|prompt|action|command)/i.test(text)
    || /(?:allow|approve|run|execute)\s+(?:this\s+)?(?:command|tool|action)/i.test(text)
}

/**
 * PAN-3766 — ohmypi `ask` modal footer. Pi renders a blocking multiple-choice
 * question in a box-drawn frame whose footer hint reads "Enter select · n note
 * · ↑/↓ move · Esc cancel". The modal sits at the bottom of the pane while open
 * and disappears when answered. The JSONL scan (scanPendingInputsPromise)
 * carries the question payload for conversations; this pane signal covers
 * sessions whose transcript is not wired into that scan (pi work agents).
 */
function looksLikePiAskFooter(line: string): boolean {
  return /Enter\s+select\b/i.test(line) && /Esc\s+cancel/i.test(line)
}

/** Box-drawing chrome lines that may follow the ask modal's footer (╰───╯). */
function looksLikePiBoxChrome(line: string): boolean {
  return /^[\s╰╯╭╮─│├┤┌┐└┘┬┴┼]*$/.test(line)
}

/** The modal's header line: plain ("Ask  1 questions") or boxed ("╭─ Ask ─╮"). */
function looksLikePiAskHeader(line: string): boolean {
  return /^\s*(?:╭\s*─*\s*)?Ask\b/.test(line)
}

function looksLikePlanningDone(text: string): boolean {
  return /planning finalized\s*[—-]\s*click done/i.test(text)
    || /click Done in the dashboard/i.test(text)
    || /planning (?:is )?complete.{0,120}(?:click|press|select) Done/i.test(text)
}

/**
 * PAN-1520 (covers #1197) — Claude Code session-resume dialog. Fires when an
 * agent is resumed via `claude --resume <session>` and a prior session is
 * still considered active or interrupted. The dialog blocks tool execution
 * until acknowledged. Conservative patterns — we want false-negatives over
 * false-positives, so we only match strings that clearly indicate a resume
 * choice point.
 */
function looksLikeSessionResumeDialog(text: string): boolean {
  return /this session (?:is|was)\s+(?:still\s+)?(?:active|interrupted|running)/i.test(text)
    || /resume (?:the\s+)?previous session/i.test(text)
    || /(?:continue|resume) (?:this\s+)?session\??.{0,40}(?:\[[Yy]\/[Nn]\]|\([Yy]\/[Nn]\)|press\s+enter)/i.test(text)
    || /press enter to (?:continue|resume)/i.test(text)
}

/**
 * PAN-1834 — Codex/gpt-5.5 rate-limit / model-switch modal. The harness shows a
 * choice between keeping the current model and switching to an alternative.
 * To avoid matching prose that merely mentions rate limits, require BOTH option
 * lines to be present near the bottom of the pane.
 */
function looksLikeRateLimitModelSwitchModal(text: string): boolean {
  return /keep current model/i.test(text) && /switch to\s+\S+/i.test(text)
}

/**
 * PAN-1690 — Codex TUI approval prompt header. Codex asks for approval with a
 * distinctive "Would you like to …?" prompt box (command run, edits, network/
 * host grants) followed by a numbered Yes/…/No menu. Unlike Claude's menu,
 * Codex renders option descriptions and a footer hint *below* "3. No", so the
 * trailing-line heuristics the Claude path relies on never fire — we key on the
 * header instead. Verb list pulled from the codex binary; see PAN-1690.
 */
function looksLikeCodexApprovalHeader(line: string): boolean {
  return /Would you like to (?:run the following command|grant these permissions?|make the following edits|allow|apply)\b/i.test(line)
    || isCodexHooksReviewPrompt(line)
}

/**
 * PAN-6975 — Codex's full-screen hook trust prompt, captured from codex-cli
 * 0.179 in a fresh CODEX_HOME:
 *
 *   Hooks need review
 *   2 hooks are new or changed.
 *   Hooks can run outside the sandbox after you trust them.
 *
 *   › 1. Review hooks
 *     2. Trust all and continue
 *     3. Continue without trusting (hooks won't run)
 *
 *   enter confirm · esc skip
 */
export function isCodexHooksReviewPrompt(header: string): boolean {
  return /^\s*Hooks need review\s*$/.test(header)
}

/** The hook prompt is full-screen: after its numbered options only its footer hint may follow. */
function hooksReviewIsCurrent(lines: string[], firstOptionIndex: number): boolean {
  let index = firstOptionIndex
  while (index + 1 < lines.length && /^[^\w]*\d\.\s/.test(lines[index + 1]!)) index += 1
  return lines.slice(index + 1).every((line) => looksLikeHarnessFooterHint(line.trim()))
}

export function detectAwaitingInputFromPane(
  pane: string,
  options: { isPlanning?: boolean } = {},
): AwaitingInputDetection | null {
  const lines = pane
    .split('\n')
    .map(cleanPaneLine)
    .filter((line) => line.trim().length > 0)
  if (lines.length === 0) return null

  const recentLines = lines.slice(-45)
  const recentText = recentLines.join('\n')

  // PAN-5681 — Claude Code's usage-limit menu. The pane-choice parser decides
  // the menu is still the current surface; the headline says it is the limit.
  const usageLimitMenu = parsePaneChoiceMenu(pane)
  const usageLimit = usageLimitMenu ? usageLimitOfMenu(usageLimitMenu, pane) : null
  if (usageLimitMenu && usageLimit) {
    return {
      reason: 'usage_limit',
      prompt: [usageLimit.headline, ...usageLimitMenu.options.map((o) => `${o.number}. ${o.label}`)].join('\n'),
    }
  }

  if (looksLikeClaudePermissionMenu(recentText) && looksLikePermissionText(recentText)) {
    const menuIndex = lastIndexMatching(lines, (line) => /❯?\s*1\.\s*Yes\b/i.test(line))
    const menuEndIndex = findPermissionMenuEndIndex(lines, menuIndex)
    if (isRecentPromptIndex(lines, menuIndex) && isPermissionMenuStillOnScreen(lines, menuEndIndex)) {
      return {
        reason: 'tool_permission',
        prompt: snippetAround(lines, menuIndex, 10, 3),
      }
    }
  }

  // PAN-1690 — Codex TUI approval prompt. Key on the distinctive header plus a
  // still-visible numbered option list near the bottom (so an answered prompt
  // that scrolled into history doesn't re-fire). Tolerates the option
  // descriptions / footer hint Codex renders below "3. No".
  const codexHeaderIndex = lastIndexMatching(lines, looksLikeCodexApprovalHeader)
  if (codexHeaderIndex >= 0 && isRecentPromptIndex(lines, codexHeaderIndex)) {
    // Tolerate whatever selection-cursor glyph Codex renders (❯ › > ▶ •) — or
    // none — by consuming any leading non-word characters before "1. Yes"
    // (PAN-6975: "1. Review hooks" on the hook trust prompt).
    const hooksReview = isCodexHooksReviewPrompt(lines[codexHeaderIndex]!)
    const firstOption = hooksReview ? /^[^\w]*1\.\s*Review hooks\b/i : /^[^\w]*1\.\s*Yes\b/i
    const optionIndex = lastIndexMatching(lines, (line) => firstOption.test(line))
    if (optionIndex > codexHeaderIndex && lines.length - optionIndex <= 12 && (!hooksReview || hooksReviewIsCurrent(lines, optionIndex))) {
      return {
        reason: 'tool_permission',
        prompt: snippetAround(lines, codexHeaderIndex, 1, 14),
      }
    }
  }

  // PAN-7875 — what the branches above miss: Claude Code prompts with only Yes
  // and No, above the border with a session's name, or clipped at the top. The
  // text ends at the "No" row, which keeps the key hint and the name out.
  if (parsePermissionPrompt(pane)) {
    const yesIndex = lastIndexMatching(lines, (line) => /^\s*[❯›]?\s*1[.)]\s+Yes\b/i.test(line))
    const noIndex = lastIndexMatching(lines, (line) => /^\s*[❯›]?\s*\d[.)]\s+No\b/i.test(line))
    return {
      reason: 'tool_permission',
      prompt: snippetAround(lines, yesIndex, 10, noIndex - yesIndex),
    }
  }

  const piIndex = lastIndexMatching(lines, (line) => looksLikePiPermission(line) || looksLikeGenericConfirmation(line))
  if (isRecentPromptIndex(lines, piIndex) && isCurrentPromptIndex(lines, piIndex)) {
    const snippet = snippetAround(lines, piIndex, 6, 2)
    const reason = looksLikeGenericConfirmation(lines[piIndex]!) ? 'confirmation' : 'tool_permission'
    return { reason, prompt: snippet }
  }

  // PAN-3766 — ohmypi `ask` modal. Key on the footer; only box-drawing chrome
  // (the frame's bottom border) may follow it. Anchor the snippet at the
  // modal's "Ask" header when present.
  const piAskIndex = lastIndexMatching(lines, looksLikePiAskFooter)
  if (piAskIndex >= 0 && isRecentPromptIndex(lines, piAskIndex)) {
    const trailing = lines.slice(piAskIndex + 1)
    const stillOnScreen = trailing.length <= 3 && trailing.every(looksLikePiBoxChrome)
    if (stillOnScreen) {
      let headerIndex = -1
      for (let i = piAskIndex - 1; i >= 0 && i >= piAskIndex - 30; i--) {
        if (looksLikePiAskHeader(lines[i]!)) { headerIndex = i; break }
      }
      return {
        reason: 'user_question',
        prompt: snippetAround(lines, headerIndex >= 0 ? headerIndex : piAskIndex, 0, 12),
      }
    }
  }

  if (options.isPlanning && looksLikePlanningDone(recentText)) {
    const doneIndex = lastIndexMatching(lines, (line) => /done|planning/i.test(line))
    return {
      reason: 'planning_done',
      prompt: snippetAround(lines, doneIndex >= 0 ? doneIndex : lines.length - 1, 8, 2),
    }
  }

  // PAN-1520 (covers #1197) — Claude Code session-resume dialog.
  if (looksLikeSessionResumeDialog(recentText)) {
    const resumeIndex = lastIndexMatching(lines, (line) => looksLikeSessionResumeDialog(line))
    return {
      reason: 'session_resume',
      prompt: snippetAround(lines, resumeIndex >= 0 ? resumeIndex : lines.length - 1, 8, 2),
    }
  }

  // PAN-1834 — Codex/gpt-5.5 rate-limit / model-switch modal.
  if (looksLikeRateLimitModelSwitchModal(recentText)) {
    const rateLimitIndex = lastIndexMatching(lines, (line) => /keep current model|switch to\s+\S+/i.test(line))
    if (isRecentPromptIndex(lines, rateLimitIndex)) {
      return {
        reason: 'rate_limit',
        prompt: snippetAround(lines, rateLimitIndex >= 0 ? rateLimitIndex : lines.length - 1, 8, 2),
      }
    }
  }

  return null
}

/** Reads the agent's screen; `null` = unreadable this time (never cached). */
type PaneRead = (lines: number) => Promise<string | null>

/**
 * PAN-5685: the polled read. tmux host: the PAN-5812 snapshot gate, then
 * capture-pane. Herdr host: strict (PAN-5169) — only a pane the shared live
 * inventory lists, read `visible`; never tmux, never a per-agent lookup.
 */
async function polledPaneRead(agentId: string): Promise<PaneRead | null> {
  if ((await hostTerminalBackendName()) !== 'herdr') {
    if (!(await tmuxSessionNameSnapshot()).has(agentId)) return null
    return (lines) => capturePane(agentId, lines)
  }
  const { listLiveAgentPanes } = await import('./terminal-backends/inventory.js')
  const pane = (await listLiveAgentPanes())?.find((p) => p.backend === 'herdr' && p.agentId === agentId)
  if (!pane) return null
  const { readHerdrPaneText } = await import('./terminal-backends/herdr.js')
  return (lines) => readHerdrPaneText(pane.paneId, lines, 'visible').catch(() => null)
}

/** PAN-5685: an action read — Herdr when Herdr holds the pane, else tmux (the default legacy fallback). */
function actionPaneRead(agentId: string): PaneRead {
  return async (lines) => {
    const { resolveAgentPaneIo } = await import('./terminal-backends/agent-pane-io.js')
    return (await resolveAgentPaneIo(agentId)).read(lines)
  }
}

/**
 * Detect whether an agent's pane is waiting for input (question, menu, rate
 * limit, …). Concurrent calls for the same pane share one detection unless
 * `cache: false`. With caching on, a tmux host returns null without a capture
 * when the shared session snapshot does not name the agent (PAN-5812); a
 * Herdr host returns null without a read when the live agent inventory does
 * not list the agent, and returns an uncached null (never written to the 10 s
 * cache) when the inventory or the Herdr read fails (PAN-5685). `cache: false`
 * reads through `resolveAgentPaneIo`, which falls back to tmux for a legacy
 * agent Herdr does not hold, and rejects when that read fails.
 */
export async function detectAwaitingInputForAgent(
  agentId: string,
  options: { isPlanning?: boolean; lines?: number; cache?: boolean } = {},
): Promise<AwaitingInputDetection | null> {
  const cacheEnabled = options.cache !== false
  const cacheKey = getPaneDetectionCacheKey(agentId, options)
  const now = Date.now()

  if (cacheEnabled) {
    sweepPaneDetectionCache(now)

    const cached = paneDetectionCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      paneDetectionCache.delete(cacheKey)
      paneDetectionCache.set(cacheKey, cached)
      return cached.detection
    }

    const inFlight = paneDetectionInFlight.get(cacheKey)
    if (inFlight) return inFlight
  }

  // Created and registered in-flight synchronously, so concurrent cached
  // callers share it even while the snapshot gate below is pending.
  const detectionPromise = (async (): Promise<AwaitingInputDetection | null> => {
    const read = cacheEnabled ? await polledPaneRead(agentId) : actionPaneRead(agentId)
    if (read === null) return null
    return withPaneDetectionSlot(async () => {
      const pane = await read(options.lines ?? 90)
      if (pane === null) return null // unreadable Herdr pane: not cached (PAN-5685)
      const detection = detectAwaitingInputFromPane(pane, options)
      if (cacheEnabled) {
        paneDetectionCache.set(cacheKey, {
          expiresAt: Date.now() + PANE_DETECTION_CACHE_TTL_MS,
          detection,
        })
        sweepPaneDetectionCache()
      }
      return detection
    })
  })()

  if (!cacheEnabled) return detectionPromise

  paneDetectionInFlight.set(cacheKey, detectionPromise)
  try {
    return await detectionPromise
  } finally {
    paneDetectionInFlight.delete(cacheKey)
  }
}

export interface CodexApprovalPrompt {
  /** The "Would you like to …?" header line. */
  header: string
  /** Lines between the header and the first option (command, reason, etc.). */
  detail: string
  /** The numbered menu options, in order. */
  options: Array<{ number: number; label: string }>
  /** PAN-6975: the option the menu's cursor (❯ › > ▶) is on, when one is shown. */
  selectedNumber?: number
}

/**
 * PAN-1690 — parse a Codex approval prompt (as captured by the codex-aware
 * branch of detectAwaitingInputFromPaneSync) into its header, detail, and
 * numbered options, so the dashboard can render the menu and answer it without
 * the terminal. Returns null when the text doesn't contain a usable menu
 * (fewer than two numbered options). Option lines tolerate a leading selection
 * cursor (❯ › > etc.); the footer hint and other non-numbered lines are
 * naturally excluded.
 */
export function parseCodexApprovalPrompt(text: string): CodexApprovalPrompt | null {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0)
  if (lines.length === 0) return null

  const headerIndex = lines.findIndex((l) => looksLikeCodexApprovalHeader(l))
  if (headerIndex < 0) return null

  const optionRe = /^[^\w]*(\d+)\.\s*(.+?)\s*$/
  const options: Array<{ number: number; label: string }> = []
  const detailLines: string[] = []
  let firstOptionSeen = false
  let selectedNumber: number | undefined
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    const m = optionRe.exec(lines[i]!)
    if (m) {
      firstOptionSeen = true
      options.push({ number: Number(m[1]), label: m[2]!.trim() })
      if (/^[❯›>▶]/.test(lines[i]!)) selectedNumber = Number(m[1])
    } else if (!firstOptionSeen) {
      detailLines.push(lines[i]!)
    }
    // Lines after the first option that aren't options (footer hints, blanks)
    // are ignored.
  }

  if (options.length < 2) return null
  return {
    header: lines[headerIndex]!,
    detail: detailLines.join('\n'),
    options,
    ...(selectedNumber !== undefined ? { selectedNumber } : {}),
  }
}
