/**
 * The outline of a conversation (PAN-7204): the small list of places the
 * message bars can jump to, and the one preview text that both sides use. The
 * preview is also the join between a delivered text and its transcript text, so
 * it removes every wrapper a harness or Overdeck puts around a message.
 */
import { LEADING_ATTACHMENT_LINES } from "./attachment-mentions"
import { splitContextEnvelope } from "./context-envelope"

/** Who put a user message into the transcript. */
export type UserMessageKind = "typed" | "agent" | "system" | "handoff"
/** `injected` is a row of the user side that no person and no agent sent; it has no mark. */
export type OutlineKind = "typed" | "agent" | "handoff" | "injected" | "compaction"

export const OUTLINE_PREVIEW_CHARS = 120

/** What a Resume button sends to a stopped agent. It is Overdeck's text, not the operator's. */
export const DASHBOARD_RESUME_NOTE = "Resumed from dashboard"

/** One message of the user side, or one compaction, of the stored transcript index (PAN-7161). */
export interface OutlineRow {
  /** Byte offset of the record: the `sequence` of its message. */
  readonly position: number
  /** For a compaction: `CompactBoundary.id`. */
  readonly messageId: string
  readonly at: string | null
  readonly kind: OutlineKind
  readonly preview: string
  /** Agent rows only; absent when nobody recorded it. */
  readonly senderName?: string
}

/** The answer of `GET /api/conversations/:name/outline?after=<position>`. */
export interface ConversationOutline {
  /** False for a harness whose transcripts are not indexed. */
  readonly supported: boolean
  /** `<dev>:<ino>` of the transcript file. */
  readonly transcript: string | null
  /** False while there is more: ask again with the last position. */
  readonly complete: boolean
  readonly rows: readonly OutlineRow[]
}

// Mirrors src/lib/runtimes/kimi-context-envelope.ts.
const KIMI_TASK_START = "<overdeck-user-task>"
const KIMI_TASK_END = "</overdeck-user-task>"
// Mirrors injectPiConversationMemory in src/lib/agents/runtime-command.ts.
const MEMORY_PREFIX = /^\s*<overdeck-memory-context\b[^>]*>[\s\S]*?<\/overdeck-memory-context>\s*(?:---[^\S\n]*(?:\n|$))?/
// Mirrors src/lib/pasted-content.ts.
const PASTE_TAGS = /<\/?pasted_content(?: id="[^"]*")?>/g
// Mirrors transformMessageForHarness in src/lib/overdeck/conversation-attachment-stage.ts.
const INLINE_ATTACHMENTS = "Use the Read tool to inspect these attached files"
const INLINE_MESSAGE_MARKER = "\n\nMessage:\n"

function insideKimiTask(text: string): string {
  const start = text.indexOf(KIMI_TASK_START)
  if (start === -1) return text
  const end = text.lastIndexOf(KIMI_TASK_END)
  return end > start ? text.slice(start + KIMI_TASK_START.length, end) : text
}

function withoutInlineAttachments(text: string): string {
  if (!text.startsWith(INLINE_ATTACHMENTS)) return text
  const marker = text.indexOf(INLINE_MESSAGE_MARKER)
  return marker === -1 ? "Attached files" : text.slice(marker + INLINE_MESSAGE_MARKER.length)
}

function cutToPreview(text: string): string {
  if (text.length <= OUTLINE_PREVIEW_CHARS) return text
  const last = text.charCodeAt(OUTLINE_PREVIEW_CHARS - 1)
  const splitsPair = last >= 0xd800 && last <= 0xdbff
  return text.slice(0, splitsPair ? OUTLINE_PREVIEW_CHARS - 1 : OUTLINE_PREVIEW_CHARS).trimEnd()
}

/** What a reader would call the message, without any wrapper or attachment line, uncut. */
export function userMessageText(text: string): string {
  const unwrapped = insideKimiTask(text).replace(MEMORY_PREFIX, "").replace(PASTE_TAGS, "")
  const message = withoutInlineAttachments(splitContextEnvelope(unwrapped).text.trimStart())
  return message.trimStart().replace(LEADING_ATTACHMENT_LINES, "").trim()
}

// The message that gives an AI what a person answered: pendingInputAnswer.ts, permissions.ts, tools-approve.ts,
// chat-ask-sources.ts and agent-questions.ts write it. A message that begins otherwise names who answered.
const ANSWER_HEAD = /^Operator answered (the pending questions?|your (?:question|decision request)(?: \([^)\n]*\))?):\n\n/
/** What stands for a question whose words the writer did not have. */
const UNNAMED_QUESTION = /^Question \d+$/
/** What a picked choice of `ask_operator` does, on its own line under the answer. */
const CHOICE_EFFECT = /\n\([^\n]*\)$/

export interface AnsweredQuestion {
  /** Null when the message does not have the words of the question. */
  readonly question: string | null
  /** What the person picked or wrote. */
  readonly answer: string
}

/** The questions and answers of a message that answers one (PAN-8537); null for any other message. */
export function answeredQuestions(text: string): AnsweredQuestion[] | null {
  const message = userMessageText(text)
  const head = ANSWER_HEAD.exec(message)
  if (!head) return null
  const body = message.slice(head[0].length)
  const parts = head[1] === "the pending questions" ? body.split(/\n\n(?=Q: )/) : [body]
  const pairs: { question: string; answer: string }[] = []
  for (const part of parts) {
    const pair = /^Q: ([\s\S]*?)\nA: ([\s\S]*)$/.exec(part)
    const before = pairs.at(-1)
    if (pair) pairs.push({ question: pair[1]!, answer: pair[2]! })
    // An answer of several paragraphs can have one that begins with "Q: ".
    else if (before) before.answer += `\n\n${part}`
    else return null
  }
  return pairs.map(({ question, answer }) => ({
    question: UNNAMED_QUESTION.test(question) ? null : question,
    answer: head[1]!.startsWith("your question") ? answer.replace(CHOICE_EFFECT, "") : answer,
  }))
}

/** The first 120 characters of the message in one line. Of an answer to a question, what the person answered. */
export function userMessagePreview(text: string): string {
  const shown = answeredQuestions(text)?.map(({ answer }) => answer).join(" ") ?? userMessageText(text)
  return cutToPreview(shown.replace(/\s+/g, " "))
}
