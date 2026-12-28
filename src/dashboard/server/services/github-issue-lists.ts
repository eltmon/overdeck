/**
 * PAN-7656: the issue lists of the GitHub repositories: read them, keep them, and
 * see to it that they are complete.
 *
 * `read` asks for what changed, or for everything where nothing is known. Each
 * answer is kept before the next question, so what a refusal, a failure or a
 * restart cuts off goes on at the same place.
 *
 * `check` is the slow part, one turn at a time, and never right after a start. A
 * day after a list was last known to be complete, one question compares the
 * numbers of all repositories that are due. Where they differ twice, everything
 * is read again, one piece after the other with a pause, while the known rows
 * stay shown and changes go on coming in. A repository that rests has no turn (PAN-7684).
 *
 * `beingRead` says which lists are not read to their end, so that no page shows one as if it were all (PAN-7690).
 */
import type { TicketsBeingRead } from '@overdeck/contracts';

import { withNetworkLane } from '../../../lib/network/network-call.js';
import { isRepositoryResting } from '../../../lib/projects/resting.js';
import { askAgainAt, noAnswerBackoffMs, trackerGaveNoAnswer } from '../../../lib/tracker/missing-answer.js';
import type { createMeteredOctokit } from '../../../lib/github-quota/octokit-meter.js';
import { patRestPauseDelayMs } from '../../../lib/github-quota/rest-meter.js';
import { COMPLETE_FOR_MS, IssueCursors, mergeIssueChanges, numberOf, type KnownIssues, type SavedIssueCursors } from './github-issue-changes.js';
import { askIssueCounts, countedSince, countsFit } from './github-issue-counts.js';
import { fetchGitHubIssuePiece } from './github-issue-pages.js';
import type { KeptIssue, KeptIssueRows } from './kept-issue-rows.js';

const DAY_MS = 24 * 60 * 60_000;
/** A start has enough to ask. */
export const CHECK_AFTER_START_MS = 10 * 60_000;
/** Between two pieces of a read that nobody waits for. */
export const PIECE_PAUSE_MS = 20_000;
/** A read that may be stopped takes this many pieces at least: a list that is not long has two. */
const PIECES_OF_A_TURN = 2;
/** Those due within this time are asked for in the same question. */
const TOGETHER_MS = 60 * 60_000;
/** GitHub's numbers can lag behind a change, so a difference is looked at again after this long. */
export const COUNT_AGAIN_MS = 5 * 60_000;
const FAILED_CHECK_MS = 15 * 60_000;
/** GitHub does not know the repository, or does not let this account list it. A server error passes, so it is not one of these. */
const NEVER_LISTED: ReadonlySet<unknown> = new Set([403, 404, 410, 451]);
const REPOSITORY_FAILURE = { firstMs: FAILED_CHECK_MS, maxMs: DAY_MS };

export interface GitHubRepository { owner: string; repo: string; issuePrefix: string }

export interface GitHubIssueListsDeps {
  rows: Pick<KeptIssueRows, 'list' | 'save'>;
  windowDays: () => number;
  saveCursors: (cursors: SavedIssueCursors) => void;
  onRateLimit: (limit: { remaining: number; total: number; resetAt: string }) => void;
  counts?: typeof askIssueCounts;
}

type Octokit = ReturnType<typeof createMeteredOctokit>;
const nameOf = ({ owner, repo }: GitHubRepository): string => `${owner}/${repo}`;

/** Cached GitHub rows with their identifiers as the config writes them now. */
export function withIssuePrefix<T extends { id?: string; identifier?: string }>(rows: readonly T[], prefix: string): T[] {
  return rows.map((issue) => {
    const number = issue.id?.match(/-(\d+)$/)?.[1] || issue.identifier?.match(/-(\d+)$/)?.[1];
    const identifier = `${prefix}-${number}`;
    return !number || issue.identifier === identifier ? issue : { ...issue, identifier };
  });
}

export class GitHubIssueLists {
  readonly #cursors = new IssueCursors();
  readonly #deps: GitHubIssueListsDeps;
  #startedAt = 0;
  #checkNotBefore = 0;
  readonly #notBefore = new Map<string, number>();
  /** Failures in a row of one repository, in `check`. */
  readonly #failures = new Map<string, number>();
  /** Repositories whose numbers differed the last time. */
  readonly #differed = new Set<string>();
  /** Repositories whose last answer was that they cannot be listed. Their lists do not come, so no page waits for them. */
  readonly #unlisted = new Set<string>();
  /** How many issues GitHub has in a list that is being read. */
  readonly #totals = new Map<string, number>();

  constructor(deps: GitHubIssueListsDeps) {
    this.#deps = deps;
  }

  restore(saved: unknown): void {
    this.#cursors.restore(saved);
  }

  started(now: number): void {
    this.#startedAt = now;
  }

  /** A read of everything was cut off that somebody waits for. */
  isCutOff(repository: string): boolean {
    return this.#cursors.reading(repository) === 'fast';
  }

  #isKept(name: string): boolean {
    return (['open', 'closed'] as const).every((state) => this.#deps.rows.list(name, state)?.data);
  }

  /** The rows as they are kept, or null when the repository was never read. */
  known(repository: GitHubRepository): KnownIssues<KeptIssue> | null {
    const [open, closed] = (['open', 'closed'] as const).map((state) => this.#deps.rows.list(nameOf(repository), state)?.data);
    return open && closed ? { open: withIssuePrefix(open, repository.issuePrefix), closed: withIssuePrefix(closed, repository.issuePrefix) } : null;
  }

  /** Those of which not everything is there: never read, or cut off. */
  beingRead(repositories: Iterable<GitHubRepository>): Array<Omit<TicketsBeingRead, 'projectKeys'>> {
    return [...repositories].flatMap((repository) => {
      const name = nameOf(repository);
      const met = this.#cursors.metSoFar(name);
      if (this.#unlisted.has(name) || (met === null && this.#isKept(name))) return [];
      const read = met ?? 0;
      const total = this.#totals.get(name);
      // Both change while it is read, so the total can be the older one.
      return [{ repository: name, prefix: repository.issuePrefix, read, total: total === undefined ? null : Math.max(total, read) }];
    });
  }

  /**
   * What changed, or everything where nothing is known. `fresh`: everything, whatever is known. False when `mayGoOn`,
   * asked before each piece after the second, stopped it: the next read goes on there (PAN-7682).
   */
  async read(octokit: Octokit, repository: GitHubRepository, fresh = false, mayGoOn: () => boolean = () => true): Promise<boolean> {
    const name = nameOf(repository);
    const context = () => ({ windowStart: this.#windowStart(), now: Date.now() });
    const goesOn = !fresh && this.isCutOff(name);
    if (fresh) this.#cursors.beginFullRead(name, context(), false);
    let hasMore = true;
    let isTotalAsked = this.#totals.has(name);
    for (let pieces = 0; hasMore; pieces += 1) {
      if (pieces >= PIECES_OF_A_TURN && !mayGoOn()) return false;
      hasMore = await this.#ask(octokit, repository, this.#cursors.plan(name, this.known(repository), context()));
      if (hasMore && !isTotalAsked && this.#cursors.hasNewestOnly(name)) {
        isTotalAsked = true;
        await this.#askTotal(name);
      }
    }
    this.#totals.delete(name);
    // The caller knows of the changes since this call. Those since the read began, long ago, are asked for.
    hasMore = goesOn;
    while (hasMore) hasMore = await this.#ask(octokit, repository, this.#cursors.plan(name, this.known(repository), context()));
    return true;
  }

  /** When `check` has something to do next (ms). */
  checkDueAt(repositories: readonly string[], lowData: boolean): number {
    if (lowData) return Infinity;
    const next = Math.min(Infinity, ...repositories.map((name) => this.#dueAt(name)));
    return Math.max(next, this.#checkNotBefore, this.#startedAt + CHECK_AFTER_START_MS);
  }

  /**
   * One turn: the next piece of one read, or the question for the numbers. Never rejects.
   * Returns the repositories whose changes GitHub has and no read has met.
   */
  async check(octokit: Octokit, repositories: ReadonlyMap<string, GitHubRepository>, now: number, lowData: boolean): Promise<string[]> {
    const names = [...repositories.keys()];
    if (this.checkDueAt(names, lowData) > now) return [];
    try {
      return await withNetworkLane('background', async () => {
        const reading = names.find((name) => this.#isPieceDue(name, now));
        if (reading === undefined) return this.#compare(repositories, names.filter((name) => !isRepositoryResting(name) && (this.#cursors.completeAt(name) ?? now) + COMPLETE_FOR_MS <= now + TOGETHER_MS && (this.#notBefore.get(name) ?? 0) <= now), now);
        try {
          await this.#ask(octokit, repositories.get(reading)!, this.#cursors.piece(reading)!);
          this.#failures.delete(reading);
          this.#notBefore.set(reading, Date.now() + PIECE_PAUSE_MS);
        } catch (error) {
          // No answer at all, our own refusal, or a rate limit says nothing about this repository.
          if (trackerGaveNoAnswer(error) || patRestPauseDelayMs() > 0) throw error;
          this.#noteFailure(reading, now);
          console.warn(`[issue-lists] ${reading}: could not read on:`, error instanceof Error ? error.message : String(error));
        }
        return [];
      });
    } catch (error) {
      const pauseMs = patRestPauseDelayMs();
      this.#checkNotBefore = pauseMs > 0 ? Date.now() + pauseMs : askAgainAt(error) ?? now + FAILED_CHECK_MS;
      console.warn('[issue-lists] could not check whether the lists are complete:', error instanceof Error ? error.message : String(error));
      return [];
    }
  }

  /** An event said that the issue was deleted or moved away. False: it was not there. */
  drop(repository: GitHubRepository, number: number): boolean {
    const known = this.known(repository);
    if (!known) return false;
    return this.#keepOnly(repository, known, (row) => numberOf(row) !== number);
  }

  #windowStart(): string {
    // Whole days: the ETag belongs to the URL, and a moment would make a new URL of each poll (PAN-7396).
    return new Date((Math.floor(Date.now() / DAY_MS) - this.#deps.windowDays()) * DAY_MS).toISOString();
  }

  #dueAt(name: string): number {
    if (isRepositoryResting(name)) return Infinity;
    const completeAt = this.#cursors.completeAt(name);
    const due = this.#cursors.reading(name) === 'slow' ? 0 : completeAt === null ? Infinity : completeAt + COMPLETE_FOR_MS;
    return Math.max(due, this.#notBefore.get(name) ?? 0);
  }

  #isPieceDue(name: string, now: number): boolean {
    return this.#cursors.reading(name) === 'slow' && this.#dueAt(name) <= now;
  }

  /** The others must not wait for it. */
  #noteFailure(name: string, now: number): void {
    const failures = (this.#failures.get(name) ?? 0) + 1;
    this.#failures.set(name, failures);
    this.#notBefore.set(name, now + noAnswerBackoffMs(failures, REPOSITORY_FAILURE));
  }

  /** One question; its answer is kept at once. True when there is more to ask. */
  async #ask(octokit: Octokit, repository: GitHubRepository, question: ReturnType<IssueCursors['plan']>): Promise<boolean> {
    const name = nameOf(repository);
    const askedAt = Date.now();
    const answer = await fetchGitHubIssuePiece(octokit, { ...repository, onRateLimit: this.#deps.onRateLimit }, question).catch((error: unknown) => {
      if (patRestPauseDelayMs() === 0 && NEVER_LISTED.has((error as { status?: unknown }).status)) this.#unlisted.add(name);
      throw error;
    });
    this.#unlisted.delete(name);
    // Read again: events may have come in meanwhile.
    const known = this.known(repository) ?? { open: [], closed: [] };
    const rows = mergeIssueChanges<KeptIssue>(known, answer ?? { open: [], closed: [] }, this.#windowStart());
    this.#deps.rows.save(name, { open: { rows: rows.open }, closed: { rows: rows.closed } });
    const more = this.#cursors.took(name, question, answer, askedAt);
    if (typeof more === 'object') this.#keepOnly(repository, rows, (row) => !more.isGone(row));
    this.#deps.saveCursors(this.#cursors.save());
    return more === true;
  }

  /** For the page alone. Without an answer the read goes on, and the page says only how many are there. */
  async #askTotal(name: string): Promise<void> {
    const counts = (await (this.#deps.counts ?? askIssueCounts)([name], this.#windowStart()).catch(() => null))?.get(name);
    if (counts) this.#totals.set(name, counts.open + counts.closed);
  }

  #keepOnly(repository: GitHubRepository, { open, closed }: KnownIssues<KeptIssue>, stays: (row: KeptIssue) => boolean): boolean {
    const left = { open: open.filter(stays), closed: closed.filter(stays) };
    if (left.open.length === open.length && left.closed.length === closed.length) return false;
    this.#deps.rows.save(nameOf(repository), { open: { rows: left.open }, closed: { rows: left.closed } });
    return true;
  }

  async #compare(repositories: ReadonlyMap<string, GitHubRepository>, names: readonly string[], now: number): Promise<string[]> {
    if (names.length === 0) return [];
    const since = countedSince(this.#deps.windowDays(), now);
    const counts = await (this.#deps.counts ?? askIssueCounts)(names, since);
    const unread: string[] = [];
    for (const name of names) {
      const known = this.known(repositories.get(name)!);
      const answer = counts.get(name);
      if (answer) this.#failures.delete(name);
      if (!known || !answer) {
        this.#noteFailure(name, now);
      } else if (answer.newest !== null && !this.#cursors.hasRead(name, answer.newest)) {
        // A new issue that is not known here would hide one that was deleted.
        unread.push(name);
        this.#notBefore.set(name, now + COUNT_AGAIN_MS);
      } else if (countsFit(known, answer, since)) {
        this.#differed.delete(name);
        this.#cursors.noteComplete(name, now);
      } else if (this.#differed.delete(name)) {
        console.log(`[issue-lists] ${name}: GitHub has ${answer.open} open issues and ${answer.closed} recently closed ones, Overdeck another number. Reading them again.`);
        this.#cursors.beginFullRead(name, { windowStart: this.#windowStart(), now }, true);
      } else {
        this.#differed.add(name);
        this.#notBefore.set(name, now + COUNT_AGAIN_MS);
      }
    }
    this.#deps.saveCursors(this.#cursors.save());
    return unread;
  }
}
