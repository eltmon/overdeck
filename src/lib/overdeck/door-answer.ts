/**
 * What an answer of the message door (`handleConversationMessage`) says about
 * the terminal (PAN-8045). Without imports, so that a sender can ask without
 * loading the door.
 */

/**
 * True when the text was certainly not typed, so sending it again cannot
 * duplicate it. `deliveryUnknown: false` alone does not say that: a text that
 * was pasted and not submitted has it too, together with `mayHaveTyped`.
 */
export function knownNotTyped(body: unknown): boolean {
  const answer = body as { readonly deliveryUnknown?: unknown; readonly mayHaveTyped?: unknown } | null;
  return answer?.deliveryUnknown === false && answer.mayHaveTyped !== true;
}
