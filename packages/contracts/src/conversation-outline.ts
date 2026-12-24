/**
 * The outline of a conversation (PAN-7204): the small list of places the
 * message bars can jump to, and the one preview text that both sides use. The
 * preview is also the join between a delivered text and its transcript text, so
 * it removes every wrapper a harness or Overdeck puts around a message.
 */
import { splitContextEnvelope } from "./context-envelope"

/** Who put a user message into the transcript. */
export type UserMessageKind = "typed" | "agent" | "system" | "handoff"
/** What a mark stands for. System messages have no mark. */
export type OutlineKind = "typed" | "agent" | "handoff" | "compaction"

export const OUTLINE_PREVIEW_CHARS = 120

export interface OutlineTurnEnd {
  readonly at: string
  readonly position: number
  readonly messageId: string
}

export interface OutlineRow {
  /** The message's `sequence`; 0 for a compaction. */
  readonly position: number
  /** For a compaction: `CompactBoundary.id`. */
  readonly messageId: string
  readonly at: string
  readonly kind: OutlineKind
  readonly preview: string
  /** Agent rows only; absent when nobody recorded it. */
  readonly senderName?: string
  /** The next user row of any kind; null for the last turn. */
  readonly turnEnd: OutlineTurnEnd | null
}

export interface ConversationOutline {
  /** `<dev>:<ino>` of the transcript file. */
  readonly transcript: string | null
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
const LEADING_ATTACHMENT_LINES = /^(?:@\/[^\n]*(?:\n\s*|$))+/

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

/** The first 120 characters a reader would call the message, without any wrapper. */
export function userMessagePreview(text: string): string {
  const unwrapped = insideKimiTask(text).replace(MEMORY_PREFIX, "").replace(PASTE_TAGS, "")
  const message = withoutInlineAttachments(splitContextEnvelope(unwrapped).text.trimStart())
  return cutToPreview(message.trimStart().replace(LEADING_ATTACHMENT_LINES, "").replace(/\s+/g, " ").trim())
}
