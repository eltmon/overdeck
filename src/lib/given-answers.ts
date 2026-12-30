/**
 * PAN-7905: the answers that were given to a question or a permission request outside a chat, so that the
 * closed message of the chat ask can name them.
 *
 * A door that delivered an answer notes it, and the chat asks look it up when they close an ask that was
 * answered somewhere else. A note that is missing only means that the message claims no answer.
 *
 * Memory only and bounded: at most 500 notes and 24 h of age, the oldest out first. Nothing is written to
 * disk or to a log. Lives in `src/lib/` so `src/lib/overdeck/` doors can import it without importing
 * dashboard server code.
 */

const MAX_NOTES = 500;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type GivenAnswerNote =
  { readonly answers: readonly string[] } | { readonly message: string } | { readonly behavior: 'allow' | 'deny' };

interface Noted {
  readonly subject: string;
  readonly ref: string;
  readonly note: GivenAnswerNote;
  readonly at: number;
}

/** Oldest first. */
const notes: Noted[] = [];

/** `subject`: agent id or conversation name. `ref`: the question's tool id, the request id or the prompt's signature. */
export function noteGivenAnswer(subject: string, ref: string, note: GivenAnswerNote, now: number = Date.now()): void {
  notes.push({ subject, ref, note, at: now });
  while (notes.length > MAX_NOTES || (notes[0] !== undefined && notes[0].at < now - MAX_AGE_MS)) notes.shift();
}

/** The newest note at or after `since`. */
export function givenAnswerSince(subject: string, ref: string, since: number, now: number = Date.now()): GivenAnswerNote | null {
  const from = Math.max(since, now - MAX_AGE_MS);
  for (let index = notes.length - 1; index >= 0; index -= 1) {
    const noted = notes[index]!;
    if (noted.subject === subject && noted.ref === ref && noted.at >= from) return noted.note;
  }
  return null;
}

/** Tests only. */
export function resetGivenAnswers(): void {
  notes.length = 0;
}
