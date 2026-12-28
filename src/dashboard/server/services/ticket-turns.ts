/**
 * PAN-7682: in which order the ticket lists of GitHub are read, and which of those that were never read wait for their
 * turn. Bookkeeping only: no request and no timer. docs/GITHUB-STATE.md, "The check plan".
 *
 * A list is cold until it was read to its end once in this home. With more than a few cold ones, one of a project that
 * no page shows and in which no work goes on begins only while there is room (`room-for-rest.ts`).
 */
import { serverGitHubBudget } from '../../../lib/github-quota/budget-link.js';
import { isRepositoryResting } from '../../../lib/projects/resting.js';
import { settleWithin } from '../../../lib/time-limit.js';
import { detailsPlan, lookAtPlan } from './current-details-plan.js';
import { bestFirst, FEW_COLD, hasRoom, mayBegin, type DetailsRank } from './room-for-rest.js';

/** While lists wait, it is looked this often whether there is room for one. */
export const LOOK_FOR_ROOM_MS = 10_000;
/** Longest wait for the check plan, which says whose tickets come first. */
const PLAN_WAIT_MS = 2_000;

export interface TicketTurnsDeps {
  /** By the check plan; `rest` also without one. */
  rankOf: (repository: string) => DetailsRank;
  /** The places for looks that are free now. Null without a limit: then no list waits. */
  freePlaces: () => number | null;
  /** How often in a row its read failed. */
  failures: (repository: string) => number;
  /** Has the check plan look again. By default there is none to wait for. */
  lookAtPlan?: () => Promise<void>;
}

/** With the check plan and the limit for looks of this server. */
export function ticketTurnsOfThisServer(failures: TicketTurnsDeps['failures']): TicketTurns {
  // Both are read at each call: a poll may run before the plan is started.
  return new TicketTurns({ rankOf: (repository) => detailsPlan()?.rankOf(repository) ?? 'rest', freePlaces: () => serverGitHubBudget()?.freePlaces() ?? null, failures, lookAtPlan });
}

export class TicketTurns {
  readonly #deps: TicketTurnsDeps;
  #cold: ReadonlySet<string> = new Set();
  #lookedAt = 0;
  /** The last turn of the rest; at first the start. */
  #turnAt = Date.now();
  /** How many turns each of the rest had. A long list needs many, and the others get theirs in between. */
  readonly #turns = new Map<string, number>();

  constructor(deps: TicketTurnsDeps) {
    this.#deps = deps;
  }

  /** The cold lists as they are now, without those that GitHub does not show. */
  tell(cold: readonly string[]): void {
    this.#cold = new Set(cold);
  }

  /** A poll looks now which lists may begin. With many cold ones it waits a moment until the plan knows their ranks. */
  async look(cold: readonly string[]): Promise<void> {
    this.tell(cold);
    this.#lookedAt = Date.now();
    if (!this.isFew()) await settleWithin(this.#deps.lookAtPlan?.() ?? Promise.resolve(), PLAN_WAIT_MS, () => new Error('the check plan did not answer')).catch(() => undefined);
  }

  /** The next look, for those that wait. */
  nextLookAt(): number {
    // Not later than that from now: the clock can be set back.
    return Math.min(this.#lookedAt, Date.now()) + LOOK_FOR_ROOM_MS;
  }

  /** There is room for all cold lists together, or no limit. One that is asleep does not count. */
  isFew(): boolean {
    return this.#deps.freePlaces() === null || [...this.#cold].filter((repository) => !isRepositoryResting(repository)).length <= FEW_COLD;
  }

  /** Cold, one of many, and nobody looks at it. */
  isOfRest(repository: string): boolean {
    return this.#cold.has(repository) && this.#deps.rankOf(repository) === 'rest' && !this.isFew();
  }

  waits(repository: string): boolean {
    return !mayBegin(this.#deps.freePlaces(), this.#turnAt, Date.now()) && this.isOfRest(repository);
  }

  /** Whether a list of the rest may be read on after its first pieces. */
  readonly mayGoOn = (): boolean => hasRoom(this.#deps.freePlaces());

  /**
   * The one to read next. What was read before and changed goes with the work. Within a rank the one that failed the least
   * goes first, then the one with the fewest turns, then the order of the registry.
   */
  best(due: readonly string[]): string {
    const turnsOf = (repository: string): number => this.#turns.get(repository) ?? 0;
    const { failures, rankOf } = this.#deps;
    const fair = [...due].sort((a, b) => failures(a) - failures(b) || turnsOf(a) - turnsOf(b));
    return bestFirst(fair, (repository) => {
      const rank = rankOf(repository);
      return rank === 'rest' && !this.#cold.has(repository) ? 'work' : rank;
    })[0]!;
  }

  /** A list of the rest has its turn. */
  began(repository: string): void {
    this.#turnAt = Date.now();
    this.#turns.set(repository, (this.#turns.get(repository) ?? 0) + 1);
  }

  /**
   * Those to read now, each picked when the one before it is read, because a page may have opened a project and places
   * were taken meanwhile. `isOfRest`: it had to wait for this turn. `isEvery`: all of them were asked for, so none waits.
   */
  * inOrder(due: readonly string[], isEvery: boolean): Generator<{ repository: string; isOfRest: boolean }> {
    for (let left = due; left.length > 0;) {
      const repository = this.best(left);
      left = left.filter((other) => other !== repository);
      const isOfRest = !isEvery && this.isOfRest(repository);
      if (isOfRest && this.waits(repository)) continue;
      if (isOfRest) this.began(repository);
      yield { repository, isOfRest };
    }
  }
}
