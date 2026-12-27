/**
 * The terminal a panel shows, kept after its session ends (PAN-7454).
 *
 * The session list can report the end before the terminal has read it from its
 * socket. Without this, the terminal and its last output vanished before it
 * could say that the session ended and offer the conversation.
 *
 * An ended terminal has stopped trying, so it must not outlive the end: when
 * the session is live again (Resume session, the next review cycle), `run`
 * rises. Use it as the `key` of `XTerminal`, so a fresh one attaches.
 */
import { useState } from 'react';

export interface KeptTerminal {
  readonly name: string;
  readonly run: number;
}

export function useKeptTerminal(sessionId: string, showing: boolean, liveName: string | null): KeptTerminal | null {
  const [kept, setKept] = useState<(KeptTerminal & { sessionId: string; live: boolean }) | null>(null);
  const prior = showing && kept?.sessionId === sessionId ? kept : null;
  const live = liveName !== null;
  const name = liveName ?? prior?.name;
  let next = prior;
  if (!showing || name === undefined) next = null;
  else if (!prior || prior.live !== live || prior.name !== name) {
    next = { sessionId, name, live, run: prior ? prior.run + (live && !prior.live ? 1 : 0) : 0 };
  }
  if (next !== kept) setKept(next);
  return next;
}
