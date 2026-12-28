/**
 * PAN-7575: what events said about an open pull request, for whoever would read its reviews and comments again.
 *
 * Any change moves the time of a pull request, but only a verdict changes what stands on it. By the rules of
 * `issue-events.ts`: an event explains a change and confirms nothing, so 15 minutes after the first change that no read
 * confirmed, GitHub is asked. What came before this process listened, or while there was no network, is not known.
 */
import { ISSUE_CHECK_MS } from './issue-events.js';

export interface PrEvent {
  updatedAt: string;
  /** A review, or a comment that carries a verdict: what stands on the pull request may be another now. */
  touchesVerdict: boolean;
  /** The event brought a new commit, or the pull request itself. */
  newHead?: string | undefined;
  /** The commit that somebody who may approve approved with it, as they wrote it: it can be shortened (PAN-7499). */
  approves?: string | undefined;
  /** Somebody who may approve said otherwise, or an approval was dismissed. */
  takesBack?: boolean | undefined;
}

interface Said {
  /** `decision`: the review decision when the pass first asked about this commit. */
  events: Array<PrEvent & { at: number; decision?: string | null }>;
  since: number;
}

const KEPT_MS = 60 * 60_000;
/** GitHub can answer a moment behind its own events, so only a look that was asked for this much later has seen one. */
export const SEEN_AFTER_MS = 10_000;
const MAX_PULL_REQUESTS = 500;
let listeningSince = Date.now();
const pullRequests = new Map<string, Said>();
const keyOf = (repository: string, number: number): string => `${repository}#${number}`.toLowerCase();

export function notePrEvent(repository: string, number: number, event: PrEvent, now: number = Date.now()): void {
  const key = keyOf(repository, number);
  const said = pullRequests.get(key) ?? { events: [], since: listeningSince };
  // Last in the order of the map, so the one that was quiet the longest goes first.
  pullRequests.delete(key);
  pullRequests.set(key, said);
  if (pullRequests.size > MAX_PULL_REQUESTS) {
    pullRequests.delete(pullRequests.keys().next().value!);
    // What was said of it is forgotten, so an entry that starts later cannot claim to know it.
    listeningSince = now + 1;
  }
  if (said.events[0] && now - said.events[0].at >= KEPT_MS) {
    said.events = said.events.filter(({ at }) => now - at < KEPT_MS);
    said.since = Math.max(said.since, now - KEPT_MS);
  }
  said.events.push({ ...event, at: now });
}

/** There was no network, so events may be missing. */
export function doubtPrEvents(now: number = Date.now()): void {
  listeningSince = now + 1;
  pullRequests.clear();
}

/**
 * Whether what was asked for at `askedAt` still stands, although the pull request changed at `updatedAt`. The pulse often
 * names a change only after a look has seen it: an approval is looked at once, and not again when its time comes in.
 */
export function verdictStands(repository: string, number: number, updatedAt: string | null, askedAt: number, now: number = Date.now()): boolean {
  const said = pullRequests.get(keyOf(repository, number));
  const explains = said?.events.find((event) => event.updatedAt === updatedAt);
  if (!said || !explains || askedAt < said.since) return false;
  const unseen = said.events.filter(({ at }) => at > askedAt - SEEN_AFTER_MS);
  return now - Math.min(explains.at, unseen[0]?.at ?? Infinity) < ISSUE_CHECK_MS
    && !unseen.some(({ touchesVerdict, newHead }) => touchesVerdict || newHead !== undefined);
}

/**
 * Whether nobody can have judged this commit: its event came, none since then can carry a verdict, and the review
 * decision, which the pulse brings too, is still the same. So a lost approval shows with the next pulse.
 */
export function isUnjudged(repository: string, number: number, pr: { headSha: string | null; updatedAt: string | null; reviewDecision?: string | null | undefined }, now: number = Date.now()): boolean {
  const said = pullRequests.get(keyOf(repository, number));
  const came = said?.events.findLastIndex(({ newHead }) => newHead !== undefined) ?? -1;
  const head = said?.events[came];
  if (!said || !head || head.newHead !== pr.headSha || now - head.at >= ISSUE_CHECK_MS) return false;
  // GitHub does not order its deliveries, so a verdict that came before the commit's own event counts by its time.
  const later = said.events.filter((event, index) => index >= came || event.updatedAt >= head.updatedAt);
  if (head.decision === undefined) head.decision = pr.reviewDecision ?? null;
  return head.decision === (pr.reviewDecision ?? null) && later.some((event) => event.updatedAt === pr.updatedAt) && !later.some(({ touchesVerdict }) => touchesVerdict);
}

/** Whether an event said that this commit was approved, and none since then took it back. It proves nothing: it says that a merge may wait for a look. */
export function saidApproved(repository: string, number: number, headSha: string | null): boolean {
  const events = pullRequests.get(keyOf(repository, number))?.events ?? [];
  const approved = headSha === null ? -1 : events.findLastIndex(({ approves }) => approves !== undefined && headSha.startsWith(approves));
  return approved >= 0 && !events.slice(approved + 1).some(({ takesBack }) => takesBack);
}

export function resetPrEventsForTests(now: number = Date.now()): void {
  pullRequests.clear();
  listeningSince = now;
}
