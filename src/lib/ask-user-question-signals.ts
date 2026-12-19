// PAN-6682 shared transcript signals
export interface QuestionOption { label: string; description: string }
export interface Question { question: string; context?: string; header: string; options: QuestionOption[]; multiSelect: boolean }
export interface PendingQuestion { toolId: string; timestamp: string; questions: Question[] }

/**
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

export function isAskUserQuestionHookDenyToolResult(item: { content?: unknown; is_error?: unknown }): boolean {
  if (item.is_error !== true) return false
  return askUserQuestionDenySignalPresent(item.content)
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
export function isUserTextEntry(entry: unknown): boolean {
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
