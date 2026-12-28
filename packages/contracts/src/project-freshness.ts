/** PAN-7680: how often a repository should be checked, and why; and how old what is known about a project is. */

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

/** A fact older than this is too old for a total, whatever the pace of its project. */
export const OLD_FACT_MS = 60 * 60_000;

/** One fact of a project: when it was last known to be right (server time, ms; null: never), and why it cannot be checked now. */
export interface CheckedFact {
  at: number | null;
  failure: { reason: string; since: number | null } | null;
}

/** PAN-7684: what keeps a sleeping project checked, in the order in which it is shown. */
export const SLEEP_BLOCKERS = ['agent', 'merge', 'batch', 'pipeline', 'watched', 'waited-on', 'on-screen', 'not-known'] as const;
export type SleepBlocker = typeof SLEEP_BLOCKERS[number];

export interface ProjectFreshness {
  /** Registry key. */
  key: string;
  repositories: string[];
  /** A fact is too old for a total (`old`), or it is and cannot be checked (`failed`). */
  gap: 'old' | 'failed' | null;
  /** Null without a GitHub repository. Not used yet. */
  plan: CheckPlan | null;
  /** Null: awake. A sleeping project with an empty `stillRuns` is not checked. Absent from an older server. */
  sleep?: { sinceMs: number; stillRuns: SleepBlocker[] } | null;
  /** A fact that the server does not keep is absent, which differs from one that was never read. */
  facts: {
    issues?: CheckedFact;
    pullRequests?: CheckedFact;
    /** `changedAt`: the date of the newest commit. */
    main?: CheckedFact & { branch: string; changedAt: number | null };
  };
}

/** The body of `GET /api/registered-projects/freshness`. `asOf` is the server's clock. */
export interface ProjectFreshnessBody {
  asOf: number;
  projects: ProjectFreshness[];
}
