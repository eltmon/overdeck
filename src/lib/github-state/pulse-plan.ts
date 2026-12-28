/**
 * PAN-7683: when the reader's next request goes out, and which repositories it
 * holds. Pure: the reader (`reader.ts`) brings the facts and sends it.
 *
 * Each repository has its own pace. A required one, where work goes on or a page
 * shows it, starts a request as soon as its pace is over. All others are
 * background: they fill the free places, and start a request only when none went
 * out for a while. So many quiet repositories cost no more than a few; with very
 * many their turn only comes later.
 */
import type { SaidPlan } from './check-plans.js';

const MINUTE = 60_000;

/** The shortest pace, and how long the background waits for a request to ride along with. */
export const PULSE_MS = 5 * MINUTE;
export const LOW_DATA_PULSE_MS = 15 * MINUTE;
/** With no dashboard page open and nothing running. */
export const UNATTENDED_PULSE_MS = 30 * MINUTE;
/** Repositories in one request. GitHub answers 40 with difficulty, and refuses 60. */
export const PULSE_BATCH = 30;
export const MIN_PULSE_BATCH = 8;
/** So much of its pace is over when a repository takes a free place. */
const RIPE = 5 / 6;

export interface RepositoryPulseFacts {
  repository: string;
  plan: SaidPlan;
  /** When it was last asked about since the start (ms). */
  askedAt: number | null;
  /** Not answered since the start, and its saved list has an open pull request of the pipeline. */
  hasSavedWork: boolean;
  /** When it has to be asked whatever its pace is: somebody waits, or an event is followed up. Infinity for never. */
  urgentAt: number;
  /** Somebody who asked waits for it. */
  askedFor: boolean;
  /** Something changed that only the pulse says. */
  wantedAt: number | null;
  asleep: boolean;
}

export interface PulseFacts {
  /** In the order of the registry. */
  repositories: readonly RepositoryPulseFacts[];
  startedAt: number;
  /** The start of the last request that GitHub answered. */
  answeredAt: number | null;
  lowData: boolean;
  attended: boolean;
  /** The most repositories in one request. */
  size: number;
}

/** It is not left to its turn. */
export function isRequired({ plan, asleep, hasSavedWork }: RepositoryPulseFacts): boolean {
  if (asleep) return false;
  return hasSavedWork || plan === 'not-known' || (plan !== 'no-look-yet' && (plan.kind === 'work' || plan.kind === 'open'));
}

/** Its first turn since the start has not come. */
export function isDeferred(facts: RepositoryPulseFacts): boolean {
  return facts.askedAt === null && !facts.asleep && facts.plan !== 'no-look-yet' && !isRequired(facts);
}

const floorOf = ({ lowData, attended }: PulseFacts): number => Math.max(PULSE_MS, lowData ? LOW_DATA_PULSE_MS : 0, attended ? 0 : UNATTENDED_PULSE_MS);

const paceOf = ({ plan }: RepositoryPulseFacts, floorMs: number): number => (typeof plan === 'string' ? floorMs : Math.max(plan.everyMs, floorMs));

/** When a request goes out for the background alone. The first round after a start goes on also when nobody is there. */
function backgroundAt(facts: PulseFacts, floorMs: number): number {
  if (facts.answeredAt === null) return facts.startedAt;
  const spacing = facts.repositories.some(isDeferred) ? (facts.lowData ? LOW_DATA_PULSE_MS : PULSE_MS) : floorMs;
  return facts.answeredAt + spacing;
}

/** When the next request is due; Infinity for never. */
export function nextRequestAt(facts: PulseFacts): number {
  const floorMs = floorOf(facts);
  let [next, background] = [Infinity, Infinity];
  for (const repository of facts.repositories) {
    next = Math.min(next, repository.urgentAt);
    if (repository.asleep) continue;
    const dueAt = repository.askedAt === null ? facts.startedAt : repository.askedAt + paceOf(repository, floorMs);
    if (isRequired(repository)) next = Math.min(next, dueAt);
    else background = Math.min(background, dueAt);
  }
  return Math.min(next, Math.max(background, backgroundAt(facts, floorMs)));
}

/** The repositories of the request that is due now; none when nothing is. */
export function nextRequest(facts: PulseFacts, now: number): string[] {
  if (nextRequestAt(facts) > now) return [];
  const floorMs = floorOf(facts);
  const groups: Array<Array<{ repository: string; overdue: number }>> = [[], [], [], [], []];
  for (const one of facts.repositories) {
    const overdue = one.askedAt === null ? Infinity : (now - one.askedAt) / paceOf(one, floorMs);
    const group = one.urgentAt <= now ? (one.askedFor ? 0 : 1)
      : one.wantedAt !== null ? 2
      : one.asleep || overdue < RIPE ? null
      : isRequired(one) ? 3 : 4;
    if (group !== null) groups[group]!.push({ repository: one.repository, overdue });
  }
  // Two that were never asked are equal: `Infinity - Infinity` is no number.
  const byOverdue = groups.map((group) => group.sort((a, b) => (a.overdue === b.overdue ? 0 : b.overdue - a.overdue)));
  return byOverdue.flat().slice(0, facts.size).map(({ repository }) => repository);
}
