/**
 * PAN-7396: which GitHub repositories the issue poller has to read, and when.
 *
 * The local GitHub state says when a repository's issues last changed. A
 * repository is read when that moment moved since its last good read. When the
 * local state does not know the repository, it is read every 15 minutes, with
 * ETags. Whether a list is complete is not decided here (`github-issue-lists.ts`). A change that an event brought is in the rows at once, and the
 * read behind it can wait 15 minutes (`issue-events.ts`). Pure bookkeeping: no requests and no timers.
 *
 * PAN-7684: a repository that rests is read only when an event says that something changed. Its rows stay.
 *
 * PAN-7683: nor is one whose first turn in the local state has not come: that it is not known there is no reason to read
 * it. One that was never read still has its turn here.
 *
 * PAN-7682: one that was never read can wait for its turn (`ticket-turns.ts`), also when an event names it.
 */
import { isRepositoryDeferred } from '../../../lib/github-state/deferred.js';
import type { LocalAnswer } from '../../../lib/github-state/local-state.js';
import { isRepositoryResting } from '../../../lib/projects/resting.js';
import { noAnswerBackoffMs } from '../../../lib/tracker/missing-answer.js';

/** Reads of a repository whose changes nobody announces. Also the least time between reads in low-data mode. */
export const UNANNOUNCED_POLL_MS = 15 * 60_000;
/** A burst of changes in one repository is one read. */
export const MIN_REPOSITORY_GAP_MS = 60_000;
/** The clocks of this machine and GitHub may differ. */
const CLOCK_MARGIN_MS = 2 * 60_000;
const REPOSITORY_FAILURE = { firstMs: 60_000, maxMs: 30 * 60_000 };

interface RepositoryPoll {
  /** When its issues were last read, or confirmed unchanged by a 304 (ms). */
  polledAt: number | null;
  /** The local state's change moment that read covered. */
  changedAt: string | null;
  failures: number;
  /** Why the last read failed. */
  failure: string | null;
  notBefore: number;
  /** A webhook announced a change that no read has covered yet. */
  noted: boolean;
}

/** What is kept over a restart, so a start does not read every repository again. */
export type SavedRepositoryPolls = Record<string, { polledAt: number; changedAt: string | null }>;

export type ChangeAnswer = (repository: string) => LocalAnswer<string> | null;
/** `unknown`: also those the local state cannot vouch for. `all`: every one. */
export type ForceRead = 'unknown' | 'all';

const keyOf = (repository: string) => repository.toLowerCase();

const isLeftAlone = (repository: string, { noted, polledAt }: RepositoryPoll): boolean =>
  !noted && (isRepositoryResting(repository) || (polledAt !== null && isRepositoryDeferred(repository)));

export class GitHubIssueSchedule {
  private readonly polls = new Map<string, RepositoryPoll>();

  /**
   * `checkDueAt`: when events brought every change that is known of since that moment, the time of the read behind them (PAN-7574).
   * `waitsUntil`: when it is looked again whether a repository that was never read may begin; null when it does not wait.
   */
  constructor(
    private readonly checkDueAt: (repository: string, mark: string, since: number) => number | null = () => null,
    private readonly waitsUntil: (repository: string) => number | null = () => null,
  ) {}

  private entry(repository: string): RepositoryPoll {
    const key = keyOf(repository);
    let entry = this.polls.get(key);
    if (!entry) {
      entry = { polledAt: null, changedAt: null, failures: 0, failure: null, notBefore: 0, noted: false };
      this.polls.set(key, entry);
    }
    return entry;
  }

  restore(saved: unknown): void {
    if (!saved || typeof saved !== 'object') return;
    for (const [repository, poll] of Object.entries(saved as SavedRepositoryPolls)) {
      if (!Number.isFinite(poll?.polledAt)) continue;
      Object.assign(this.entry(repository), { polledAt: poll.polledAt, changedAt: typeof poll.changedAt === 'string' ? poll.changedAt : null });
    }
  }

  save(): SavedRepositoryPolls {
    return Object.fromEntries([...this.polls].flatMap(([key, { polledAt, changedAt }]) => (polledAt === null ? [] : [[key, { polledAt, changedAt }]])));
  }

  /** It was never read to its end. */
  isCold(repository: string): boolean {
    return this.entry(repository).polledAt === null;
  }

  failuresOf(repository: string): number {
    return this.entry(repository).failures;
  }

  noteChanged(repository: string): void {
    this.entry(repository).noted = true;
  }

  private changed(entry: RepositoryPoll, answer: LocalAnswer<string> | null): boolean {
    if (entry.noted || entry.polledAt === null) return true;
    if (answer === null) return false;
    if (entry.changedAt !== null) return answer.value !== entry.changedAt;
    // The last read had nothing to compare with: it covered every change before it.
    return !(Date.parse(answer.value) < entry.polledAt - CLOCK_MARGIN_MS);
  }

  /** When the repository is to be read next (ms). Infinity: not until its issues change. */
  private dueAt(repository: string, entry: RepositoryPoll, answer: LocalAnswer<string> | null, lowData: boolean): number {
    if (isLeftAlone(repository, entry)) return Infinity;
    if (entry.polledAt === null) return Math.max(entry.notBefore, this.waitsUntil(repository) ?? 0);
    if (this.changed(entry, answer)) {
      // The rows are right already, but an event may have got lost before the newest one: so only later, not never.
      const checkAt = entry.noted || answer === null ? null : this.checkDueAt(repository, answer.value, entry.polledAt);
      return Math.max(entry.notBefore, entry.polledAt + (lowData ? UNANNOUNCED_POLL_MS : MIN_REPOSITORY_GAP_MS), checkAt ?? 0);
    }
    if (answer === null) return Math.max(entry.notBefore, entry.polledAt + UNANNOUNCED_POLL_MS);
    return Infinity;
  }

  nextDueAt(repositories: readonly string[], answers: ChangeAnswer, lowData: boolean): number {
    return Math.min(Infinity, ...repositories.map((repository) => this.dueAt(repository, this.entry(repository), answers(repository), lowData)));
  }

  due(repositories: readonly string[], answers: ChangeAnswer, options: { now: number; lowData: boolean; force?: ForceRead }): string[] {
    return repositories.filter((repository) => {
      if (options.force === 'all') return true;
      const entry = this.entry(repository);
      if (entry.polledAt === null && this.waitsUntil(repository) !== null) return false;
      const answer = answers(repository);
      if (options.force === 'unknown' && isLeftAlone(repository, entry)) return false;
      if (options.force === 'unknown') return answer === null || this.changed(entry, answer);
      return this.dueAt(repository, entry, answer, options.lowData) <= options.now;
    });
  }

  /** Why the last read of its issues failed; null when none has failed since the last good one. */
  failureOf(repository: string): string | null {
    return this.entry(repository).failure;
  }

  /** `changedAt` is the local answer from before the read: a change during it is read again. */
  beginRead(repository: string, answer: LocalAnswer<string> | null): { done: (now: number) => void; failed: (now: number, reason: string) => void; unanswered: () => void; postponed: (until: number) => void } {
    const entry = this.entry(repository);
    const noted = entry.noted;
    entry.noted = false;
    return {
      done: (now) => { Object.assign(entry, { polledAt: now, changedAt: answer?.value ?? null, failures: 0, failure: null, notBefore: 0 }); },
      unanswered: () => { entry.noted ||= noted; },
      postponed: (until) => { entry.noted ||= noted; entry.notBefore = until; },
      failed: (now, reason) => {
        entry.failures += 1;
        entry.failure = reason;
        entry.noted ||= noted;
        entry.notBefore = now + noAnswerBackoffMs(entry.failures, REPOSITORY_FAILURE);
      },
    };
  }

  /**
   * The moment up to which the rows of every repository are known to be right (ms), or null when one was never read.
   * Resting ones do not count, unless there are no others.
   */
  asOf(repositories: readonly string[], answers: ChangeAnswer): number | null {
    let oldest = Infinity;
    const awake = repositories.filter((repository) => !isRepositoryResting(repository));
    for (const repository of awake.length > 0 ? awake : repositories) {
      const entry = this.entry(repository);
      if (entry.polledAt === null) return null;
      const answer = answers(repository);
      const confirmed = answer !== null && !this.changed(entry, answer) ? Math.max(entry.polledAt, answer.confirmedAt) : entry.polledAt;
      oldest = Math.min(oldest, confirmed);
    }
    return Number.isFinite(oldest) ? oldest : null;
  }
}
