/**
 * PAN-7441: whether it is known what changed at a host since the last start.
 *
 * From a start until the reader's first answer, automatic reads wait: what the
 * answer says makes most of them needless. The network door (`network-call.ts`)
 * holds them, and the reader (`github-state/reader.ts`) reports how its first
 * request went. A process that starts no hold, such as the CLI, waits for nothing.
 *
 * A leaf module: it asks for nothing, and imports nothing of the project.
 */

/** From the moment the reader asked. All readers share it, so thirty in a row wait no longer than one. */
export const FIRST_ANSWER_WAIT_MS = 10_000;
const RETRY_MS = 30_000;

/** `retryAt` (ms): asking again before it is pointless. */
export type FirstAnswer = { came: true } | { came: false; retryAt: number };

interface Hold {
  timer: NodeJS.Timeout | null;
  /** The wait is over without an answer. `retryAt` is the reader's next try, when it named one. */
  gaveUp: { retryAt: number } | null;
  waiting: Array<(answer: FirstAnswer) => void>;
}

const holds = new Map<string, Hold>();
/** The first answer came, or never will. A hold does not begin a second time. */
const ended = new Set<string>();

function settle(hold: Hold, answer: FirstAnswer): void {
  if (hold.timer) clearTimeout(hold.timer);
  hold.timer = null;
  for (const resolve of hold.waiting.splice(0)) resolve(answer);
}

function giveUp(hold: Hold, retryAt: number): void {
  hold.gaveUp = { retryAt };
  settle(hold, notYet(hold.gaveUp));
}

const notYet = ({ retryAt }: { retryAt: number }): FirstAnswer => ({ came: false, retryAt: retryAt > Date.now() ? retryAt : Date.now() + RETRY_MS });

/** Begins the hold. Nothing happens when it already began, or already ended. */
export function holdForFirstAnswer(host: string): void {
  if (!ended.has(host) && !holds.has(host)) holds.set(host, { timer: null, gaveUp: null, waiting: [] });
}

/** The reader asks now. Starts the wait, once. */
export function firstAnswerAsked(host: string): void {
  const hold = holds.get(host);
  if (!hold || hold.timer || hold.gaveUp) return;
  hold.timer = setTimeout(() => giveUp(hold, 0), FIRST_ANSWER_WAIT_MS);
  hold.timer.unref?.();
}

/** The answer was applied, or none will ever come. Ends the hold for this process. */
export function firstAnswerCame(host: string): void {
  ended.add(host);
  const hold = holds.get(host);
  holds.delete(host);
  if (hold) settle(hold, { came: true });
}

/** The reader got no answer. Nobody waits any longer, but the hold lasts until an answer comes. */
export function firstAnswerFailed(host: string, retryAt: number): void {
  const hold = holds.get(host);
  if (hold) giveUp(hold, retryAt);
}

/** Null when nothing is held. Never rejects, and resolves at once when the wait is over. */
export function firstAnswer(host: string): Promise<FirstAnswer> | null {
  const hold = holds.get(host);
  if (!hold) return null;
  if (hold.gaveUp) return Promise.resolve(notYet(hold.gaveUp));
  return new Promise((resolve) => { hold.waiting.push(resolve); });
}

export function resetFirstAnswerForTests(): void {
  for (const { timer } of holds.values()) if (timer) clearTimeout(timer);
  holds.clear();
  ended.clear();
}
