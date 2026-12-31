/**
 * Session-scoped pane-choice capture and answer (PAN-3228), shared by
 * conversations, agents, `pan answer` and the MCP `answer_pane_choice` tool.
 *
 * Without injected deps the screen is read and keyed through the host's
 * terminal backend (`resolveAgentPaneIo`): Herdr's `pane.read` and
 * `pane.send_keys` on a Herdr host, tmux otherwise (PAN-5681). The answer
 * always re-reads the screen and refuses on any signature drift before it
 * sends a key.
 *
 * A two-option permission prompt ("1. Yes / 2. No") also reads as a menu. It is
 * answered only when the caller passes `permissionGuard`, which checks the
 * prompt's age and records the answer (PAN-7057); without one it is refused, so
 * no menu path can approve a tool call unchecked.
 */
import {
  buildChoiceKeystrokes,
  paneChoiceMenuSignature,
  parsePaneChoiceMenu,
  usageLimitOfMenu,
  type PaneChoiceConfidence,
  type PaneChoiceUsageLimit,
} from './pane-choice-menu.js'
import { Effect } from 'effect'

import { parsePermissionPrompt, type PermissionChoice, type PermissionPrompt } from './agents/permission-prompt.js'
import { resolveAgentPaneIo, type SelectorKey } from './terminal-backends/agent-pane-io.js'
import { sessionExists } from './tmux.js'

export const PANE_CAPTURE_LINES = 90
/** The refusal code for a permission prompt answered as a menu by a caller with no permission guard. */
export const PERMISSION_PROMPT_CODE = 'permission-prompt'
const KEYSTROKE_GAP_MS = 60
const DELIVERY_CONFIRM_WAIT_MS = 700

export interface PendingPaneChoiceOption {
  number: number
  label: string
  recommended: boolean
}

export interface PendingPaneChoice {
  /** Stable identity of the parsed menu — answers must match what is on screen. */
  signature: string
  title: string
  contextLines: string[]
  options: PendingPaneChoiceOption[]
  selectedIndex: number
  footerHint: string | null
  confidence: PaneChoiceConfidence
  /** PAN-5681: set when the menu is Claude Code's usage-limit menu. */
  usageLimit?: PaneChoiceUsageLimit
}

export interface SessionPaneChoiceDeps {
  capture?: (sessionName: string, lines: number) => Promise<string>
  sendKey?: (sessionName: string, key: string) => Promise<void>
  sleep?: (ms: number) => Promise<void>
  sessionExists?: (sessionName: string) => Promise<boolean>
  permissionGuard?: (
    sessionName: string,
    prompt: PermissionPrompt,
    choice: PermissionChoice,
    confirmedSince: unknown,
  ) => Promise<{
    refusal: { body: Record<string, unknown>; status: number } | null
    answered: () => void
    failed: () => void
  }>
}

export interface SessionPaneChoiceAnswer {
  selectedIndex: number
  signature: string
}

export interface SessionPaneChoiceResult {
  body: Record<string, unknown>
  status?: number
}

/** The session's screen through the host's terminal backend (Herdr or tmux). */
export async function readSessionPane(sessionName: string, lines: number): Promise<string> {
  return (await resolveAgentPaneIo(sessionName)).read(lines)
}

export async function captureSessionPaneChoice(
  sessionName: string,
  capture: (sessionName: string, lines: number) => Promise<string> = readSessionPane,
): Promise<PendingPaneChoice | null> {
  let pane: string
  try {
    pane = await capture(sessionName, PANE_CAPTURE_LINES)
  } catch {
    return null
  }
  return paneChoiceFromText(pane)
}

/** The choice menu on a captured screen, or null when there is none. */
export function paneChoiceFromText(pane: string): PendingPaneChoice | null {
  const menu = parsePaneChoiceMenu(pane)
  if (!menu) return null
  const usageLimit = usageLimitOfMenu(menu, pane)
  return {
    signature: paneChoiceMenuSignature(menu),
    title: menu.title,
    contextLines: menu.contextLines,
    options: menu.options.map((option) => ({
      number: option.number,
      label: option.label,
      recommended: option.recommended,
    })),
    selectedIndex: menu.selectedIndex,
    footerHint: menu.footerHint,
    confidence: menu.confidence,
    ...(usageLimit ? { usageLimit } : {}),
  }
}

export async function answerSessionPaneChoice(
  sessionName: string,
  body: Record<string, unknown> | SessionPaneChoiceAnswer,
  deps: SessionPaneChoiceDeps = {},
): Promise<SessionPaneChoiceResult> {
  try {
    const selectedIndex = Number(body.selectedIndex)
    const signature = typeof body.signature === 'string' ? body.signature : ''
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex > 8) {
      return { body: { error: 'selectedIndex must be an integer 0-8' }, status: 400 }
    }
    if (!signature) {
      return { body: { error: 'signature is required' }, status: 400 }
    }

    // One backend resolution serves every read and key of this answer. A Herdr
    // pane resolves only when Herdr holds it; otherwise (a tmux host, or a
    // legacy tmux session on a Herdr host) the tmux session must exist.
    const io = deps.capture && deps.sendKey ? null : await resolveAgentPaneIo(sessionName)
    const isSessionRunning = deps.sessionExists
      ?? (async (name: string) => io?.backend === 'herdr' || Effect.runPromise(sessionExists(name)))
    if (!(await isSessionRunning(sessionName))) {
      return { body: { error: 'Conversation session is not running' }, status: 409 }
    }

    const capture = deps.capture ?? ((_name: string, lines: number) => io!.read(lines))
    const sendKey = deps.sendKey ?? ((_name: string, key: string) => io!.sendKey(key as SelectorKey))
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

    const pane = await capture(sessionName, PANE_CAPTURE_LINES)
    const menu = parsePaneChoiceMenu(pane)
    if (!menu) {
      return { body: { error: 'The choice menu is no longer on screen', code: 'menu-gone' }, status: 409 }
    }
    if (paneChoiceMenuSignature(menu) !== signature) {
      return { body: { error: 'The choice menu changed since the card was rendered — refresh and re-answer', code: 'menu-changed' }, status: 409 }
    }
    if (selectedIndex >= menu.options.length) {
      return { body: { error: `selectedIndex out of range (0-${menu.options.length - 1})` }, status: 400 }
    }

    const prompt = parsePermissionPrompt(pane)
    const choice = prompt?.options[selectedIndex]?.choice
    if (prompt && !(deps.permissionGuard && choice)) {
      return { body: { error: 'This is a permission prompt, not a menu', code: PERMISSION_PROMPT_CODE }, status: 409 }
    }
    const guard = prompt && choice
      ? await deps.permissionGuard!(sessionName, prompt, choice, 'confirmedSince' in body ? body.confirmedSince : undefined)
      : null
    if (guard?.refusal) return guard.refusal

    const keys = buildChoiceKeystrokes(menu, selectedIndex)
    for (const key of keys) {
      await sendKey(sessionName, key)
      await sleep(KEYSTROKE_GAP_MS)
    }

    await sleep(DELIVERY_CONFIRM_WAIT_MS)
    const after = parsePaneChoiceMenu(await capture(sessionName, PANE_CAPTURE_LINES))
    if (after && paneChoiceMenuSignature(after) === signature) {
      guard?.failed()
      return { body: { error: 'Keystrokes were sent but the menu is still on screen — answer it from the terminal', code: 'delivery-unconfirmed' }, status: 409 }
    }
    guard?.answered()
    return { body: { ok: true, answeredLabel: menu.options[selectedIndex]!.label } }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[sessions] pane-choice answer failed:', message)
    return { body: { error: 'Internal server error' }, status: 500 }
  }
}
