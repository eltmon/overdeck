/**
 * PAN-7680: says once an hour, in the log, what the reader asked GitHub, how
 * late a repository was, and what the plan of `repository-facts.ts` left out of
 * the details. docs/GITHUB-STATE.md, "The check plan".
 *
 * Its look each minute gives the decisions to the plan of the details
 * (`details-plan.ts`, PAN-7681) and to the reader (`check-plans.ts`, PAN-7683),
 * and tells the totals which projects were not checked lately (`noteCheckedProjects`).
 */
import type { CheckPlan } from '@overdeck/contracts';

import { setCheckPlans } from '../../../lib/github-state/check-plans.js';
import type { TakenPulseCounts } from '../../../lib/github-state/pulse-counts.js';
import { currentResting, isRepositoryResting, withoutResting } from '../../../lib/projects/resting.js';
import type { DetailsPlan } from './details-plan.js';
import { takeGitHubPulseCounts } from './github-state-service.js';
import { noteCheckedProjects } from './issue-states-known.js';
import { sharedProjectLook, type ProjectLook } from './project-freshness.js';
import type { RepositoryDecisions } from './repository-facts.js';

const MINUTE = 60_000;
export const LOOK_MS = MINUTE;
export const LINE_MS = 60 * MINUTE;
/** Several looks: one that fails changes nothing, and when all do the reader asks about every repository. */
const PLAN_VALID_MS = 5 * MINUTE;

/** The line of the time since the last one, or null when nothing was asked and no turn came round. `resting`: how many projects rest. */
export function checkPlanLine(plans: readonly CheckPlan[], { requests, whole, short, lateMs }: TakenPulseCounts, { turns, nothingDue, ciLeft }: ReturnType<DetailsPlan['takeCounts']>, resting = 0): string | null {
  if (requests + turns + nothingDue === 0) return null;
  const asked = requests === 0 ? 'no question to GitHub'
    : `${requests} questions to GitHub about ${whole + short} repositories (${whole} whole, ${short} short), at most ${Math.round(lateMs / MINUTE)} min late`;
  const count = (kind: CheckPlan['kind']) => plans.filter((plan) => plan.kind === kind).length;
  const withoutEvents = plans.filter((plan) => plan.reason === 'no-events').length;
  const asleep = resting === 0 ? '' : resting === 1 ? ' 1 project is asleep and was not checked.' : ` ${resting} projects are asleep and were not checked.`;
  return `[check-plan] last hour: ${asked}; details: ${turns + nothingDue} turns came round, ${turns} were used, ${nothingDue} had nothing due; `
    + `CI of main: ${ciLeft} reads wait for their project's turn. `
    + `Now: work ${count('work')}, open ${count('open')}, regular ${count('regular')} (${withoutEvents} only because no events arrive), `
    + `quiet ${count('quiet')}.${asleep}`;
}

const defaultDeps = { lookAtProjects: (nowMs: number): Promise<ProjectLook> => sharedProjectLook(nowMs), takePulseCounts: takeGitHubPulseCounts };

function givePlans({ repositories }: RepositoryDecisions): void {
  setCheckPlans(new Map([...repositories].map(([repository, { plan }]) => [repository, plan])), PLAN_VALID_MS);
}

/** One look before the reader starts, so that its first request holds the right ones. Never rejects: the look each minute says what is wrong. */
export async function lookAtCheckPlans(over: Partial<Pick<typeof defaultDeps, 'lookAtProjects'>> = {}): Promise<void> {
  const look = await (over.lookAtProjects ?? defaultDeps.lookAtProjects)(Date.now()).catch(() => null);
  if (look) givePlans(look.decisions);
}

/** Returns the function that stops it. */
export function startCheckPlanLog(details: Pick<DetailsPlan, 'take' | 'takeCounts'>, over: Partial<typeof defaultDeps> = {}): () => void {
  const deps = { ...defaultDeps, ...over };
  let decisions: RepositoryDecisions | null = null;
  let looking = false;
  let failure: string | null = null;

  const look = async (): Promise<void> => {
    if (looking) return;
    looking = true;
    try {
      const { decisions: decided, projects } = await deps.lookAtProjects(Date.now());
      decisions = decided;
      givePlans(decided);
      const withGap = (gap: string) => withoutResting(projects).flatMap((project) => (project.gap === gap ? [project.key] : []));
      noteCheckedProjects({ old: withGap('old'), unreadable: withGap('failed') });
      details.take(decisions);
      failure = null;
    } catch (error) {
      details.take(null);
      const reason = error instanceof Error ? error.message : String(error);
      if (reason !== failure) console.warn(`[check-plan] the plan could not be made: ${reason}`);
      failure = reason;
    } finally {
      looking = false;
    }
  };

  const looks = setInterval(() => void look(), LOOK_MS);
  const lines = setInterval(() => {
    const awake = [...decisions?.repositories ?? []].filter(([repository]) => !isRepositoryResting(repository));
    const line = checkPlanLine(awake.map(([, { plan }]) => plan), deps.takePulseCounts(), details.takeCounts(), currentResting().projects.length);
    if (line) console.log(line);
  }, LINE_MS);
  looks.unref();
  lines.unref();
  return () => {
    clearInterval(looks);
    clearInterval(lines);
  };
}
