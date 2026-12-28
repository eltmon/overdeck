/**
 * "My questions" (PAN-7670): what the operator asked in a conversation, the
 * answer to each, and what is new or still open. The server matches questions
 * and answers with fixed rules (`src/lib/overdeck/conversation-questions/`).
 */

/** A finished text of the agent: one that ends a turn. */
export interface QuestionAnswer {
  readonly messageId: string
  /** The `sequence` of the message, for a jump to it. */
  readonly position: number
  readonly at: string
  /** Its first sentence, or the first one below the heading of a part. */
  readonly sentence: string
}

export interface QuestionRow {
  /** The message id, or `<message id>#<part index>`. */
  readonly id: string
  readonly messageId: string
  readonly position: number
  readonly at: string
  /** The whole message in one line. The parts of a message have the same one. With `asks`, the first sentence of the report. */
  readonly label: string
  /** One question of a message that asks several, named by the heading of its answer. Absent for a whole message. */
  readonly part?: { readonly heading: string }
  readonly answer: QuestionAnswer | null
  readonly isNew: boolean
  /** The sentence of the answer that promises more. */
  readonly promise?: string
  /** What probably keeps that promise. It is always a guess. */
  readonly later?: QuestionAnswer & { readonly isNew: boolean }
  /** What the agent asked back and nobody answered yet, and the text that asks it. */
  readonly waits?: { readonly question: string; readonly messageId: string; readonly position: number; readonly at: string }
  /** The agent asked this in a text that answers no message. Such a row is listed only while it waits. */
  readonly asks?: true
  /** `part`: the heading matches nothing in the message. `shared`: one answer to several messages, without a word of this one. */
  readonly doubt?: "part" | "shared"
}

/** The answer of `GET /api/conversations/:name/questions`. */
export interface ConversationQuestions {
  /** False while the transcript is still being read: ask again. */
  readonly complete: boolean
  /** False where nothing is marked as new, such as an agent session. */
  readonly tracksSeen: boolean
  /** Oldest first. */
  readonly rows: readonly QuestionRow[]
}

/** A row is new until both its answer and the later one were on screen. */
export function isNewQuestion(row: QuestionRow): boolean {
  return row.isNew || row.later?.isNew === true
}

/** The counts of the button and of the conversation row: they count rows, so each part counts. */
export function countQuestions(rows: readonly QuestionRow[]): { readonly fresh: number; readonly waiting: number } {
  let fresh = 0
  let waiting = 0
  for (const row of rows) {
    if (isNewQuestion(row)) fresh += 1
    if (row.waits) waiting += 1
  }
  return { fresh, waiting }
}
