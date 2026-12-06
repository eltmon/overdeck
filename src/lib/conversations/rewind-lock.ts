/**
 * PAN-5852 D-17: one rewind at a time per conversation. While a rewind holds the
 * lock, a second rewind, a fork-from-here of the same conversation and every
 * message send are refused with 409 `rewinding`. In-memory: a dashboard restart
 * ends every rewind, so a stale lock cannot outlive one.
 */
const rewinding = new Set<string>();

/** Takes the lock; false when a rewind of this conversation is already running. */
export function tryLockRewind(conversationName: string): boolean {
  if (rewinding.has(conversationName)) return false;
  rewinding.add(conversationName);
  return true;
}

export function unlockRewind(conversationName: string): void {
  rewinding.delete(conversationName);
}

export function isRewinding(conversationName: string): boolean {
  return rewinding.has(conversationName);
}
