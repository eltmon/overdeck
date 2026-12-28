/** PAN-7680: how often a repository should be checked, and why. */

/** From the most to the least urgent. */
export type RepositoryKind = 'work' | 'open' | 'regular' | 'quiet';

/** Why a repository has its kind, in the order in which the reasons count. */
export type KindReason = 'agent' | 'merge' | 'batch' | 'watched' | 'waited-on' | 'open-pull-request' | 'not-known'
  | 'on-screen' | 'starred' | 'used' | 'no-events' | 'none';

export interface CheckPlan {
  kind: RepositoryKind;
  reason: KindReason;
  everyMs: number;
}
