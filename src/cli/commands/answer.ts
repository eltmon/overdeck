import { exitCli } from '../exit.js'
import { LATE_PERMISSION_ANSWER_CODE } from '@overdeck/contracts'

import {
  answerSessionPaneChoice,
  captureSessionPaneChoice,
  PERMISSION_PROMPT_CODE,
  type PendingPaneChoice,
  type SessionPaneChoiceDeps,
  type SessionPaneChoiceResult,
} from '../../lib/session-pane-choice.js'
import {
  resolveAgentPaneIo,
  type AgentPaneIo,
  type SelectorKey,
} from '../../lib/terminal-backends/agent-pane-io.js'
import { sessionExistsSync } from '../../lib/tmux.js'
import { callDashboard, isDashboardUnreachable } from './dashboard-call.js'

export interface AnswerCommandDeps {
  captureSessionPaneChoice?: (sessionName: string) => Promise<PendingPaneChoice | null>
  answerSessionPaneChoice?: (
    sessionName: string,
    body: { selectedIndex: number; signature: string },
  ) => Promise<SessionPaneChoiceResult>
  /** PAN-7057: answer a permission prompt through the dashboard, which knows its age and records the answer. */
  answerThroughDashboard?: (
    sessionName: string,
    body: { selectedIndex: number; signature: string; confirmedSince?: string },
  ) => Promise<SessionPaneChoiceResult>
  log?: (message: string) => void
  error?: (message: string) => void
  exit?: (code: number) => Promise<void>
}

export function normalizeAnswerSessionId(id: string): string {
  const normalized = id.trim().toLowerCase()
  if (/^(?:agent|planning|strike|review|test|ship|inspect|conv)-/.test(normalized)) {
    return normalized
  }
  // Named singleton sessions (flywheel-orchestrator, sequencer-runner, …)
  // carry no role prefix — use the exact name when a session exists for it.
  if (sessionExistsSync(normalized)) return normalized
  return `agent-${normalized}`
}

/**
 * PAN-4242: read and key the pane through the host's terminal backend (Herdr,
 * or tmux), not tmux alone: on a Herdr host tmux sees no pane, so every menu
 * read as "No pending choice menu". The pane is resolved once per command. A
 * pane no backend holds makes the read throw, which the capture reports as no
 * menu.
 */
function backendPaneChoiceDeps(): SessionPaneChoiceDeps {
  let io: Promise<AgentPaneIo> | undefined
  const paneIo = (sessionName: string) => (io ??= resolveAgentPaneIo(sessionName))
  return {
    capture: async (sessionName, lines) => (await paneIo(sessionName)).read(lines),
    // buildChoiceKeystrokes only emits Up, Down and Enter.
    sendKey: async (sessionName, key) => (await paneIo(sessionName)).sendKey(key as SelectorKey),
    sessionExists: async () => true,
  }
}

/**
 * PAN-7057: a two-option permission prompt also reads as a menu. Allowing one
 * is the dashboard's to check and record, so it is never keyed from here.
 */
async function answerPermissionThroughDashboard(
  sessionName: string,
  body: { selectedIndex: number; signature: string; confirmedSince?: string },
): Promise<SessionPaneChoiceResult> {
  const path = sessionName.startsWith('conv-')
    ? `/api/conversations/${encodeURIComponent(sessionName.slice('conv-'.length))}/pane-choice`
    : `/api/agents/${encodeURIComponent(sessionName)}/pane-choice`
  try {
    const response = await callDashboard(path, { method: 'POST', body })
    const json = await response.json().catch(() => ({})) as Record<string, unknown>
    return response.ok ? { body: json } : { body: json, status: response.status }
  } catch (error) {
    if (!isDashboardUnreachable(error)) throw error
    return {
      body: { error: 'This is a permission prompt, and the dashboard that checks its age is not running. Start it with pan up, or answer in the terminal.' },
      status: 503,
    }
  }
}

function paneChoiceErrorMessage(result: SessionPaneChoiceResult): string {
  const code = result.body['code']
  if (code === 'menu-gone') return 'The pending choice menu is no longer on screen.'
  if (code === 'menu-changed') return 'The pending choice menu changed before it was answered. Run pan answer again to inspect the current options.'
  if (code === 'delivery-unconfirmed') return 'The answer keystrokes were sent, but the menu did not dismiss. Open the terminal and answer it there.'
  const error = result.body['error']
  return typeof error === 'string' ? error : 'The pending choice could not be answered.'
}

export async function answerCommand(
  id: string,
  option: string | undefined,
  options: { confirmWait?: string } = {},
  deps: AnswerCommandDeps = {},
): Promise<void> {
  const sessionName = normalizeAnswerSessionId(id)
  const paneDeps = backendPaneChoiceDeps()
  const capture = deps.captureSessionPaneChoice
    ?? ((name: string) => captureSessionPaneChoice(name, paneDeps.capture))
  const answer = deps.answerSessionPaneChoice
    ?? ((name: string, body: { selectedIndex: number; signature: string }) => answerSessionPaneChoice(name, body, paneDeps))
  const log = deps.log ?? console.log
  const error = deps.error ?? console.error
  const exit = deps.exit ?? (async (code: number) => { await exitCli(code) })

  const paneChoice = await capture(sessionName)
  if (!paneChoice) {
    error(`No pending choice menu for ${id}`)
    await exit(1)
    return
  }

  if (option === undefined) {
    log(paneChoice.title)
    for (const line of paneChoice.contextLines) log(line)
    for (const item of paneChoice.options) {
      log(`${item.number}. ${item.label}${item.recommended ? ' (recommended)' : ''}`)
    }
    if (paneChoice.footerHint) log(paneChoice.footerHint)
    return
  }

  const optionNumber = Number(option)
  if (!Number.isInteger(optionNumber)) {
    error(`Option must be one of the numbered choices shown by 'pan answer ${id}'.`)
    await exit(1)
    return
  }
  const selectedIndex = paneChoice.options.findIndex((item) => item.number === optionNumber)
  if (selectedIndex < 0) {
    error(`Option ${option} is not present in the pending choice menu for ${id}.`)
    await exit(1)
    return
  }

  const body = { selectedIndex, signature: paneChoice.signature }
  let result = await answer(sessionName, body)
  if (result.body['code'] === PERMISSION_PROMPT_CODE) {
    result = await (deps.answerThroughDashboard ?? answerPermissionThroughDashboard)(sessionName, {
      ...body,
      ...(options.confirmWait ? { confirmedSince: options.confirmWait } : {}),
    })
  }
  if (result.body['code'] === LATE_PERMISSION_ANSWER_CODE) {
    error(String(result.body['error']))
    error(`To allow it anyway: pan answer ${id} ${option} --confirm-wait ${String(result.body['since'])}`)
    await exit(1)
    return
  }
  if (result.status !== undefined || result.body['ok'] !== true) {
    error(paneChoiceErrorMessage(result))
    await exit(1)
    return
  }

  log(`Answered ${id}: ${String(result.body['answeredLabel'])}`)
}
