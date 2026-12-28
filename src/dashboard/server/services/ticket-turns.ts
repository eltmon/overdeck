/**
 * PAN-7682: in which order the ticket lists of GitHub are read, and which of those that were never read wait for their
 * turn. Bookkeeping only: no request and no timer. docs/GITHUB-STATE.md, "The check plan".
 *
 * A list is cold until it was read to its end once in this home. With more than a few cold ones, one of a project that
 * no page shows and in which no work goes on begins only while there is room (`room-for-rest.ts`).
 */
import { isRepositoryResting } from '../../../lib/projects/resting.js';
import { bestFirst, FEW_COLD, hasRoom, mayBegin, type DetailsRank } from './room-for-rest.js';

/** While lists wait, it is looked this often whether there is room for one. */
export const LOOK_FOR_ROOM_MS = 10_000;

export interface TicketTurnsDeps {
  /** By the check plan; `rest` also without one. */
  rankOf: (repository: string) => DetailsRank;
  /** The places for looks that are free now. Null without a limit: then no list waits. */
  freePlaces: () => number | null;
  /** How often in a row its read failed. */
  failures: (repository: string) => number;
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

  /** A poll looks now which lists may begin. */
  looked(): void {
    this.#lookedAt = Date.now();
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
}
