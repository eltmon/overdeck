/**
 * Sign-ins in the person's own browser (PAN-7838 WI-2).
 *
 * The agent gives a public address and the person opens it where they are signed in already.
 * Overdeck cannot see that browser, so nothing here looks at a page: Done or Decline, 24 hours, or
 * the end of the asker ends the request. `SignInWatch` (`watch.ts`) does the same for a tab of
 * Overdeck's browser.
 *
 * One interval looks at all pending requests, and none runs without one. Nothing here holds, logs or
 * passes on the address, because it may carry state: a request arrives without it.
 */
import { SIGN_IN_ASKER_CHECK_MS, SIGN_IN_TELL_AFTER_MS, signInMessage, type WatchedSignIn } from './watch.js';

export type OwnSignIn = Omit<WatchedSignIn, 'facts'>;
export type OwnSignInOutcome = 'done' | 'declined' | 'expired';

export interface OwnSignInsDeps {
  /** The pending requests; also marks overdue ones `expired`. */
  readonly pending: () => readonly OwnSignIn[];
  /** False when the request had already ended. */
  readonly settle: (id: string, outcome: OwnSignInOutcome) => boolean;
  readonly askerEnded: (request: OwnSignIn) => Promise<boolean>;
  /** Sends the result to an agent that is not waiting for it. */
  readonly notify: (request: OwnSignIn, text: string) => Promise<void>;
  readonly warn?: (message: string) => void;
}

/** What the agent is told, by `sign_in_wait` or by message. */
export function ownSignInMessage(outcome: OwnSignInOutcome, site: string): string {
  if (outcome !== 'done') return signInMessage(outcome, site, '');
  return `The operator says the sign-in to ${site} is done, in their own browser. To go on there, start a helper: delegate_task with chrome: true (pan worker run --chrome) and a task that names the pages. If the helper meets the sign-in page again, the sign-in was on another device: ask once more with browser 'overdeck'.`;
}

export class OwnSignIns {
  /** The requests whose end the agent has not been told yet. */
  private readonly open = new Map<string, OwnSignIn>();
  /** Results nobody has collected yet, each with the timer that sends it. */
  private readonly untold = new Map<string, ReturnType<typeof setTimeout>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private looking = false;

  constructor(private readonly deps: OwnSignInsDeps) {}

  /** Takes over every pending request: after one was stored, and at the start of the dashboard. */
  resume(): void {
    for (const request of this.deps.pending()) this.open.set(request.id, request);
    this.keepLooking();
  }

  /** The person's answer. False when the request is not pending. */
  end(id: string, outcome: 'done' | 'declined'): boolean {
    const request = this.deps.pending().find((candidate) => candidate.id === id);
    if (!request || !this.deps.settle(id, outcome)) return false;
    this.forget(id);
    this.tellLater(request, outcome);
    return true;
  }

  /** The agent has read the result, so no message follows. */
  collected(id: string): void {
    this.forget(id);
    clearTimeout(this.untold.get(id));
    this.untold.delete(id);
  }

  private forget(id: string): void {
    this.open.delete(id);
    this.keepLooking();
  }

  private keepLooking(): void {
    if (this.open.size === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
    } else if (!this.timer) {
      this.timer = setInterval(() => void this.look(), SIGN_IN_ASKER_CHECK_MS);
      this.timer.unref?.();
    }
  }

  private async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      await Promise.all([...this.open.values()].map((request) => this.lookAt(request)));
    } finally {
      this.looking = false;
    }
  }

  private async lookAt(request: OwnSignIn): Promise<void> {
    const ended = await this.deps.askerEnded(request).catch((error: unknown) => {
      this.warn('could not look at the asker', error);
      return false;
    });
    // The person or the agent may have ended it while the check ran.
    if (!this.open.has(request.id)) return;
    const pending = this.deps.pending().some(({ id }) => id === request.id);
    if (pending && !ended) return;
    if (pending) this.deps.settle(request.id, 'expired');
    this.forget(request.id);
    // A message would start an agent again that somebody stopped.
    if (!ended) this.tellLater(request, 'expired');
  }

  private tellLater(request: OwnSignIn, outcome: OwnSignInOutcome): void {
    const timer = setTimeout(() => {
      this.untold.delete(request.id);
      this.deps.notify(request, ownSignInMessage(outcome, request.site)).catch((error: unknown) => this.warn('could not tell the agent', error));
    }, SIGN_IN_TELL_AFTER_MS);
    timer.unref?.();
    this.untold.set(request.id, timer);
  }

  private warn(what: string, error: unknown): void {
    const warn = this.deps.warn ?? ((message: string) => console.warn(message));
    warn(`[sign-in] ${what}: ${error instanceof Error ? error.name : 'error'}`);
  }
}
