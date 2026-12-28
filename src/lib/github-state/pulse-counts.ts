/** PAN-7683: what the reader asked since the last look at it, for the line that the log gets each hour (`services/check-plan-log.ts`). */
import type { PulseTarget } from './pulse.js';

export interface TakenPulseCounts {
  requests: number;
  /** Repositories with a whole and with a short question, summed over the requests. */
  whole: number;
  short: number;
  /** The longest that a repository waited after its pace was over. */
  lateMs: number;
}

const none = (): TakenPulseCounts => ({ requests: 0, whole: 0, short: 0, lateMs: 0 });

export class PulseCounts {
  /** When each was first seen as due. Its last answer says less: a page can give a quiet repository a pace of minutes. */
  readonly #dueSince = new Map<string, number>();
  #counts = none();

  /** All that are due now, seen each minute. */
  due(repositories: readonly string[], now: number): void {
    const due = new Set(repositories);
    for (const repository of this.#dueSince.keys()) if (!due.has(repository)) this.#dueSince.delete(repository);
    for (const repository of due) if (!this.#dueSince.has(repository)) this.#dueSince.set(repository, now);
  }

  /** One request that GitHub got. */
  asked(targets: readonly PulseTarget[], now: number): void {
    this.#counts.requests += 1;
    for (const { repository, short } of targets) {
      this.#counts[short ? 'short' : 'whole'] += 1;
      this.#counts.lateMs = Math.max(this.#counts.lateMs, now - (this.#dueSince.get(repository) ?? now));
      this.#dueSince.delete(repository);
    }
  }

  /** The counts start again. */
  take(): TakenPulseCounts {
    const counts = this.#counts;
    this.#counts = none();
    return counts;
  }
}
