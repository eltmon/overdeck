/**
 * PAN-7683: how often each repository should be checked, for the reader. The
 * dashboard's look each minute sets it (`services/check-plan-log.ts`), because
 * the facts behind it (`services/repository-facts.ts`) come from modules that
 * import the reader's.
 *
 * What is not known is never quiet: a plan that is too old, or does not name a
 * repository, says so, and the reader then asks as if work went on there.
 *
 * A leaf: it imports only types.
 */
import type { CheckPlan } from '@overdeck/contracts';

/** `no-look-yet`: nothing was ever set, so it is only a matter of time. */
export type SaidPlan = CheckPlan | 'no-look-yet' | 'not-known';

let plans: ReadonlyMap<string, CheckPlan> | null = null;
let validUntilMs = 0;

/** Takes the newest plan, by `owner/name` in any case. After `validMs` without another one, nothing is known. */
export function setCheckPlans(next: ReadonlyMap<string, CheckPlan>, validMs: number): void {
  plans = new Map([...next].map(([repository, plan]) => [repository.toLowerCase(), plan]));
  validUntilMs = Date.now() + validMs;
}

export function checkPlanOf(repository: string): SaidPlan {
  if (plans === null) return 'no-look-yet';
  return (Date.now() < validUntilMs ? plans.get(repository.toLowerCase()) : undefined) ?? 'not-known';
}

export function resetCheckPlansForTests(): void {
  plans = null;
  validUntilMs = 0;
}
