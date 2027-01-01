/** What Home and a waiting conversation say alike about a sign-in (PAN-8317). */
import type { SignInRun, SignInState } from '@overdeck/contracts';

export const NO_INTERNET = 'There is no internet connection right now.';

/** A code from the page that the program, or the form of a code, refused (PAN-8447). */
export const CODE_DID_NOT_WORK = 'This code did not work.';

/** The button that starts over: a page, or a new code. */
export const againLabel = (way: SignInState['way'] | undefined): string => (way === 'code' || way === 'paste' ? 'Get a new code' : 'Open the page again');

/** Null with a connection. The last words name the button that stands beside them. */
export function offlineLine(run: SignInRun, again: string): string | null {
  if (!run.offline) return null;
  return run.state === 'asks' ? NO_INTERNET : `${NO_INTERNET} When it is back, ${again[0]!.toLowerCase()}${again.slice(1)}.`;
}
