/**
 * Which answers for the restart-recovery offer still count (PAN-7512).
 *
 * A person answers for a session as it stopped. One that stops again is asked
 * about again; one a new incident only carries along is not.
 */

/** The answers without the sessions that stopped again. */
export function answersWithout(answered: ReadonlySet<string> | undefined, stoppedAgain: Iterable<string>): Set<string> {
  const kept = new Set(answered);
  for (const id of stoppedAgain) kept.delete(id);
  return kept;
}

/**
 * True when the session wrote after `sinceMs`, or nothing says when it last
 * wrote. The work-agent scan of a backend loss also finds what the previous
 * loss stopped minutes ago, which was only carried along.
 */
export function wroteSince(lastActivityAt: string | null | undefined, sinceMs: number): boolean {
  const wroteAt = lastActivityAt ? Date.parse(lastActivityAt) : Number.NaN;
  return !(wroteAt <= sinceMs);
}
