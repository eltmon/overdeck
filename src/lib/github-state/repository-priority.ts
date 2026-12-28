/**
 * PAN-7680: how often a repository should be checked, and why. Pure: the facts
 * come from the server (`services/repository-facts.ts`).
 *
 * The details of a project and the CI runs of its main branch follow it
 * (`services/details-plan.ts`, PAN-7681). The pulse does not: it asks about all
 * repositories, and is the safety net of the quiet ones. The dashboard logs each
 * hour what was left out (`services/check-plan-log.ts`).
 */
import type { CheckPlan, KindReason, RepositoryKind } from '@overdeck/contracts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** No read is exactly on time. */
const EARLY_MS = 30_000;

/** Whether a read is due that ran last at `lastMs`. Also when that lies in the future, because the clock was set back. */
export function isPaceOver(lastMs: number, nowMs: number, everyMs: number): boolean {
  return lastMs > nowMs || nowMs - lastMs >= everyMs - EARLY_MS;
}

/** A project counts as used for this long after its last use. */
export const USED_LATELY_MS = 7 * 24 * HOUR;

export type WorkReason = 'agent' | 'merge' | 'batch' | 'watched' | 'waited-on';
const WORK_REASONS: readonly WorkReason[] = ['agent', 'merge', 'batch', 'watched', 'waited-on'];
const KINDS: readonly RepositoryKind[] = ['work', 'open', 'regular', 'quiet'];

export interface RepositoryFacts {
  work: ReadonlySet<WorkReason>;
  /** A source of `work` could not be read. */
  workNotKnown: boolean;
  hasOpenPullRequest: boolean;
  /** GitHub's webhooks for this repository reach this dashboard. */
  eventsArrive: boolean;
  onScreen: boolean;
  starred: boolean;
  lastUsedAtMs: number | null;
  lowData: boolean;
  lastSuccessAtMs: number | null;
}

function kindOf(facts: RepositoryFacts, nowMs: number): { kind: RepositoryKind; reason: KindReason } {
  const work = WORK_REASONS.find((reason) => facts.work.has(reason));
  if (work) return { kind: 'work', reason: work };
  if (facts.hasOpenPullRequest && !facts.eventsArrive) return { kind: 'work', reason: 'open-pull-request' };
  if (facts.workNotKnown) return { kind: 'work', reason: 'not-known' };
  if (facts.onScreen) return { kind: 'open', reason: 'on-screen' };
  if (facts.starred) return { kind: 'regular', reason: 'starred' };
  if (facts.lastUsedAtMs !== null && nowMs - facts.lastUsedAtMs < USED_LATELY_MS) return { kind: 'regular', reason: 'used' };
  if (!facts.eventsArrive) return { kind: 'regular', reason: 'no-events' };
  return { kind: 'quiet', reason: 'none' };
}

function paceOf(kind: RepositoryKind, { eventsArrive, lowData }: RepositoryFacts): number {
  switch (kind) {
    case 'work': return eventsArrive ? 15 * MINUTE : lowData ? 2 * MINUTE : MINUTE;
    case 'open': return eventsArrive || lowData ? 15 * MINUTE : 5 * MINUTE;
    case 'regular': return 30 * MINUTE;
    case 'quiet': return 6 * HOUR;
  }
}

export function decideRepository(facts: RepositoryFacts, nowMs: number): CheckPlan & { dueAtMs: number } {
  const { kind, reason } = kindOf(facts, nowMs);
  const everyMs = paceOf(kind, facts);
  return { kind, reason, everyMs, dueAtMs: facts.lastSuccessAtMs === null ? nowMs : facts.lastSuccessAtMs + everyMs };
}

/** The highest kind, and of the same kind the shorter pace. Null for none. */
export function highestPlan(plans: readonly CheckPlan[]): CheckPlan | null {
  let highest: CheckPlan | null = null;
  for (const plan of plans) {
    const order = highest === null ? -1 : KINDS.indexOf(plan.kind) - KINDS.indexOf(highest.kind) || plan.everyMs - highest.everyMs;
    if (order < 0) highest = plan;
  }
  return highest;
}
