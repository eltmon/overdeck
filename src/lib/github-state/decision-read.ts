/**
 * PAN-7396: the live read a timer makes right before it acts.
 *
 * It goes out in the foreground lane, so low-data mode does not stop it. That
 * lane also passes a breaker that holds everything else back, and a patrol
 * comes again every minute: so after a read that GitHub did not answer, no
 * patrol asks again for `DECISION_RETRY_MS`, or until GitHub answers somebody.
 *
 * After a start it waits, as background reads do, until it is known what
 * changed: a decision taken before that rests on old facts (PAN-7441).
 */
import { hostOutage, hostReachability, onHostReachabilityChange } from '../network/breaker.js';
import { withGitHubEvent, type GitHubWork } from '../github-quota/event.js';
import { isNoAnswer } from '../github-quota/no-answer.js';
import { firstAnswer } from '../network/first-answer.js';
import { NetworkPausedError, untilFirstAnswer, withNetworkLane } from '../network/network-call.js';

const GITHUB_HOST = 'api.github.com';
export const DECISION_RETRY_MS = 10 * 60_000;

let waitUntil = 0;
let listening = false;

export function resetDecisionReadsForTests(): void {
  waitUntil = 0;
  listening = false;
}

/** Runs `read` in the foreground as part of `work` (PAN-7520), or throws `NetworkPausedError` while asking is pointless. The caller then does nothing. */
export async function decisionRead<T>(work: GitHubWork, read: () => Promise<T>): Promise<T> {
  if (!listening) {
    listening = true;
    onHostReachabilityChange((host, reachability) => { if (host === GITHUB_HOST && reachability === 'online') waitUntil = 0; });
  }
  const first = firstAnswer(GITHUB_HOST);
  if (first) await untilFirstAnswer(GITHUB_HOST, first);
  const now = Date.now();
  const retryAt = Math.max(waitUntil, hostOutage(GITHUB_HOST)?.retryAt ?? 0);
  if (retryAt > now) throw new NetworkPausedError(GITHUB_HOST, 'offline', retryAt);
  try {
    return await withGitHubEvent(work.kind, work.subject, () => withNetworkLane('foreground', read));
  } finally {
    // Many readers turn a lost answer into a value, so the host's own record is asked.
    if (hostReachability(GITHUB_HOST) !== 'online') waitUntil = Date.now() + DECISION_RETRY_MS;
  }
}

/**
 * As `decisionRead`, for an answer that may also be a refusal: null when GitHub
 * gave none. The readers turn a lost answer into a refusal, so a refusal counts
 * only while the host answers.
 */
export async function decisionAnswer<T>(work: GitHubWork, read: () => Promise<T>, refused: (answer: T) => boolean): Promise<T | null> {
  try {
    const answer = await decisionRead(work, read);
    return refused(answer) && hostReachability(GITHUB_HOST) !== 'online' ? null : answer;
  } catch (error) {
    if (isNoAnswer(error)) return null;
    throw error;
  }
}
