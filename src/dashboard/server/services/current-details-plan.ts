/**
 * The check plan of this server (`details-plan.ts`, PAN-7681), for those that only
 * ask it. A leaf, so any module can read it: the import guard counts type imports too.
 */
import type { ProjectConfig } from '../../../lib/projects.js';
import type { DetailsRank } from './room-for-rest.js';

export type DetailsGroup = 'round' | 'pace';

/** What the plan answers. What it is given comes with the imports of `details-plan.ts`. */
export interface PlanAnswers {
  groupOf(project: ProjectConfig): DetailsGroup;
  /** The best rank of the repository's projects. `rest` also while there are no decisions. */
  rankOf(repository: string): DetailsRank;
  rankOfProject(project: Pick<ProjectConfig, 'path'>): DetailsRank;
  /** Never read, nothing goes on in it, no page shows it, and there is no room for it now. */
  waitsForTurn(project: Pick<ProjectConfig, 'path'>): boolean;
  /** Whether the project gets the next turn that is free. For both groups. */
  isDue(project: ProjectConfig): boolean;
  noteTurn(project: ProjectConfig): void;
  /** A turn came round, and no project was due. */
  noteNothingDue(): void;
  /** When everything about the project was last read, also before the start. */
  lastGoodMs(projectPath: string): number | null;
  /** Whether the warm-up gathers it, although no agent runs in it. */
  wantedAtStart(project: ProjectConfig): boolean;
  /** Not gathered since the start, on purpose. */
  isDeferred(project: Pick<ProjectConfig, 'path'>): boolean;
  /** Whether GitHub may be asked for the CI runs of its main branch: for a `pace` project once after each gather. */
  mayAskCi(projectKey: string): boolean;
  noteCiStored(projectKey: string): void;
  /** Whether a question about other repositories always takes this one along. */
  asksAlong(repository: string): boolean;
  /** What happened since the last call. `ciLeft`: the CI reads that wait now. */
  takeCounts(): { turns: number; nothingDue: number; ciLeft: number };
}

let current: PlanAnswers | null = null;
let look: (() => Promise<unknown>) | null = null;

/** Null while the details are not started, and in a peer dashboard. */
export function detailsPlan(): PlanAnswers | null {
  return current;
}

/** `lookNow` gives the plan the decisions of now. */
export function setDetailsPlan(plan: PlanAnswers | null, lookNow: (() => Promise<unknown>) | null = null): void {
  current = plan;
  look = lookNow;
}

/** Resolves when the plan has the decisions of now, or could not get them. At once without a plan. */
export async function lookAtPlan(): Promise<void> {
  await look?.();
}
