/**
 * The terminal a panel shows, kept after its session ends (PAN-7454).
 *
 * The session list can report the end before the terminal has read it from its
 * socket. Without this, the terminal and its last output vanished before it
 * could say that the session ended and offer the conversation.
 */
import { useState } from 'react';

export function useKeptTerminal(sessionId: string, showing: boolean, liveName: string | null): string | null {
  const [kept, setKept] = useState<{ sessionId: string; name: string } | null>(null);
  const valid = showing && kept?.sessionId === sessionId ? kept : null;
  const next = showing && liveName ? (valid?.name === liveName ? valid : { sessionId, name: liveName }) : valid;
  if (next !== kept) setKept(next);
  return next?.name ?? null;
}
