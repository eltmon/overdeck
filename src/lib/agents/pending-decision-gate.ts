import { Effect } from 'effect'

import { countPendingAskUserQuestionsForCurrentAgentSession as countPendingAskUserQuestionsForCurrentAgentSessionDefault } from '../agent-enrichment.js'
import {
  detectAwaitingInputForAgent as detectAwaitingInputForAgentDefault,
  type AwaitingInputDetection,
  type AwaitingInputReason,
} from '../agent-input-detection.js'
import { TmuxError } from '../errors.js'
import { sessionExists as sessionExistsEffect } from '../tmux.js'
import { probeAgentPane } from '../terminal-backends/agent-pane-io.js'
import { hostTerminalBackendName } from '../terminal-backends/select.js'

export interface PendingOperatorDecision {
  source: 'pane' | 'jsonl-auq'
  reason: AwaitingInputReason | 'ask_user_question'
  prompt?: string
}

/** What a route answers when it would discard the decision that an agent waits for. */
export function pendingDecisionError(agentId: string, issueId: string, decision: PendingOperatorDecision): string {
  const reason = decision.reason.replaceAll('_', ' ')
  return `Agent ${agentId} is waiting on an operator decision (${reason}). Answer it with 'pan answer ${issueId}' or open the Decisions panel; pass {force:true} to discard it deliberately.`
}

export const DESTRUCTIVE_RECOVERY_BLOCKING_REASONS: ReadonlySet<AwaitingInputReason> = new Set([
  'tool_permission',
  'user_question',
  'disambiguation',
  'confirmation',
  'planning_done',
  'session_resume',
])

export interface PendingOperatorDecisionDeps {
  sessionExists?: (agentId: string) => Promise<boolean>
  detectAwaitingInputForAgent?: (agentId: string) => Promise<AwaitingInputDetection | null>
  countPendingAskUserQuestionsForCurrentAgentSession?: (agentId: string) => Promise<number>
  warn?: (message: string) => void
}

export async function detectPendingOperatorDecision(
  agentId: string,
  deps: PendingOperatorDecisionDeps = {},
): Promise<PendingOperatorDecision | null> {
  // Not an agent check (PAN-5652): it gates the pane read below. Presence and
  // the read both follow the host backend: on Herdr, probeAgentPane 'present'
  // or 'unknown' counts as live, and a 'gone' probe still asks tmux for a
  // legacy tmux agent on a Herdr host (PAN-5685). The transcript AskUserQuestion
  // check after it is backend-independent.
  const sessionExists = deps.sessionExists
    ?? (async (id: string) => {
      try {
        if ((await hostTerminalBackendName()) === 'herdr' && (await probeAgentPane(id)) !== 'gone') return true
        return await Effect.runPromise(sessionExistsEffect(id))
      } catch (cause) {
        if (cause instanceof TmuxError) throw cause
        throw new TmuxError({ command: 'has-session', message: `failed to probe the pane of ${id}`, cause })
      }
    })
  const detectAwaitingInputForAgent = deps.detectAwaitingInputForAgent
    // A failed pane read surfaces as TmuxError, which the check below fails open on.
    // `cache: false`: this guard just confirmed the session live, so it always
    // reads the pane fresh, never through the 2 s session snapshot (PAN-5812).
    ?? ((id: string) => detectAwaitingInputForAgentDefault(id, { cache: false }).catch((cause: unknown) => {
      throw new TmuxError({ command: 'capture-pane', message: `failed to detect awaiting input for ${id}`, cause })
    }))
  const countPendingAskUserQuestionsForCurrentAgentSession = deps.countPendingAskUserQuestionsForCurrentAgentSession
    ?? ((id: string) => countPendingAskUserQuestionsForCurrentAgentSessionDefault(id))
  const warn = deps.warn ?? console.warn

  let liveSession = false
  try {
    liveSession = await sessionExists(agentId)
  } catch (error) {
    if (!(error instanceof TmuxError)) throw error
    warn(`[agents] Pending operator decision pane check failed open for ${agentId}: ${error.message}`)
  }

  if (liveSession) {
    try {
      const detection = await detectAwaitingInputForAgent(agentId)
      if (detection && DESTRUCTIVE_RECOVERY_BLOCKING_REASONS.has(detection.reason)) {
        return {
          source: 'pane',
          reason: detection.reason,
          prompt: detection.prompt,
        }
      }
    } catch (error) {
      if (!(error instanceof TmuxError)) throw error
      warn(`[agents] Pending operator decision pane check failed open for ${agentId}: ${error.message}`)
    }
  }

  const pendingAskUserQuestions = await countPendingAskUserQuestionsForCurrentAgentSession(agentId)
  if (pendingAskUserQuestions > 0) {
    return {
      source: 'jsonl-auq',
      reason: 'ask_user_question',
    }
  }

  return null
}
