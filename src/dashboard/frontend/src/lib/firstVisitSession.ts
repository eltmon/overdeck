/**
 * The session of a first visit (PAN-7515).
 *
 * A browser without the session cookie is refused until the mint has answered, and
 * then asks again. So a read of the page start that needs the session waits for the
 * mint, unless this browser had a session before: then the read leaves at once, and
 * an expired cookie costs one refused request. `wsTransport.ts` sends the mint and
 * notes it here. A leaf, so that a client of one route does not load the transport.
 */
const MINTED_KEY = 'overdeck.session-minted';

let mint: Promise<void> | null = null;

/** The mint that is under way, or the last one. */
export function noteSessionMint(session: Promise<void>): void {
  mint = session;
}

/** This browser has the session cookie now. */
export function markSessionMinted(): void {
  try {
    window.localStorage.setItem(MINTED_KEY, '1');
  } catch {
    // Without storage every page start counts as a first visit.
  }
}

function hadSession(): boolean {
  try {
    return window.localStorage.getItem(MINTED_KEY) === '1';
  } catch {
    return false;
  }
}

/** Settles when a read that needs the session can leave. Never rejects: after a failed mint the read itself shows the refusal. */
export function firstVisitSession(): Promise<void> {
  if (mint === null || hadSession()) return Promise.resolve();
  return mint.catch(() => {});
}
