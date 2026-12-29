/**
 * The message that a chat message quotes (PAN-8023): its text and the name of its writer. It is background from
 * another person, never a request. The readers of Google Chat and Slack build it here, so both clean it the same way.
 *
 * Imports nothing, uses no Node API and never throws: the Worker imports this file by path.
 */

/** `text: null`: there is a quote, and it cannot be passed on. `writer: null`: nobody says who wrote it. */
export interface ChatQuote {
  readonly text: string | null
  readonly writer: string | null
}

/** What a message says about its quote; no field when it quotes nothing. */
export interface ChatQuoteFacts {
  readonly quote?: ChatQuote
}

const TEXT_MAX_CHARS = 8_000
const NAME_MAX_CHARS = 80
/** Control characters, line separators, and the marks that turn the direction of text. */
// eslint-disable-next-line no-control-regex -- a name must not carry control characters
const NAME_CONTROL = /[\s\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g
/** A cut can leave the first half of a pair. */
const HALF_PAIR_END = /[\ud800-\udbff]$/

function cut(text: string, max: number): string | null {
  return text.trim().slice(0, max).replace(HALF_PAIR_END, "").trimEnd() || null
}

/**
 * Trims, cuts the text at 8,000 characters, and makes the name one line of at most 80 without control characters.
 * Reading a quote again gives the same quote.
 */
export function chatQuote(text: unknown, writer: unknown): ChatQuote {
  return {
    text: typeof text === "string" ? cut(text, TEXT_MAX_CHARS) : null,
    writer: typeof writer === "string" ? cut(writer.replace(NAME_CONTROL, " "), NAME_MAX_CHARS) : null,
  }
}

/**
 * The message that a Slack message shares, from the `attachments` of its event. Other apps and links make attachments
 * too, and those are no quote. Slack does not document this for `app_mention`.
 */
export function slackQuoteFacts(attachments: unknown): ChatQuoteFacts {
  if (!Array.isArray(attachments)) return {}
  const shared = (attachments as readonly (Readonly<Record<string, unknown>> | null | undefined)[]).find(
    (entry) => entry?.["is_share"] === true || entry?.["is_msg_unfurl"] === true,
  )
  return shared ? { quote: chatQuote(shared["text"], shared["author_name"]) } : {}
}
