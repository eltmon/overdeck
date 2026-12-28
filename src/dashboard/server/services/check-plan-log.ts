/**
 * PAN-7680: says once an hour, in the log, what the plan of
 * `repository-facts.ts` left out, and what it would leave out of the pulse. The
 * pulse asks about every repository all the same: it is seen by the time of the
 * main branch's fact, which only a pulse moves. What rests is left out of both
 * (PAN-7684), so it is in no count but its own. docs/GITHUB-STATE.md, "The check
 * plan".
 *
 * Its look each minute gives the decisions to the plan of the details
 * (`details-plan.ts`, PAN-7681) and to the reader (`check-plans.ts`, PAN-7683),
 * and tells the totals which projects were not checked lately (`noteCheckedProjects`).
 */
import type { CheckPlan } from '@overdeck/contracts';

import { setCheckPlans } from '../../../lib/github-state/check-plans.js';
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { isPaceOver } from '../../../lib/github-state/repository-priority.js';
import { currentResting, isRepositoryResting, withoutResting } from '../../../lib/projects/resting.js';
import type { DetailsPlan } from './details-plan.js';
import { noteCheckedProjects } from './issue-states-known.js';
import { sharedProjectLook, type ProjectLook } from './project-freshness.js';
import type { RepositoryDecisions } from './repository-facts.js';

const MINUTE = 60_000;
export const LOOK_MS = MINUTE;
export const LINE_MS = 60 * MINUTE;
/** Several looks: one that fails changes nothing, and when all do the reader asks about every repository. */
const PLAN_VALID_MS = 5 * MINUTE;
const MAX_NAMES = 3;

interface RepositoryLook {
  repository: string;
  /** When the pulse last read it. */
  readAtMs: number;
  everyMs: number;
  eventsArrive: boolean;
  /** Differs when a read found something new. */
  content: string;
}

export class CheckComparison {
  /** `ranAtMs`: the last read that would have run by the plan. */
  readonly #repositories = new Map<string, { readAtMs: number; ranAtMs: number; content: string }>();
  #pulse = { asked: 0, leftOut: 0, withNews: 0 };
  #news = new Set<string>();

  repository({ repository, readAtMs, everyMs, eventsArrive, content }: RepositoryLook): void {
    const last = this.#repositories.get(repository);
    if (last?.readAtMs === readAtMs) return;
    this.#pulse.asked += 1;
    // Never with the last real read: at a short pace nothing would ever become due.
    const runs = !last || isPaceOver(last.ranAtMs, readAtMs, everyMs);
    if (!runs) {
      this.#pulse.leftOut += 1;
      // With events the news would have come by itself.
      if (!eventsArrive && content !== last.content) {
        this.#pulse.withNews += 1;
        this.#news.add(repository);
      }
    }
    this.#repositories.set(repository, { readAtMs, ranAtMs: runs ? readAtMs : last.ranAtMs, content });
  }

  /** The line of the time since the last one, or null when nothing came round. The counts of the pulse start again. `resting`: how many projects rest. */
  takeLine(plans: readonly CheckPlan[], { turns, nothingDue, ciLeft }: ReturnType<DetailsPlan['takeCounts']>, resting = 0): string | null {
    const [pulse, news] = [this.#pulse, [...this.#news]];
    this.#pulse = { asked: 0, leftOut: 0, withNews: 0 };
    this.#news = new Set();
    if (pulse.asked + turns + nothingDue === 0) return null;
    const more = news.length > MAX_NAMES ? ` and ${news.length - MAX_NAMES} more` : '';
    const names = news.length > 0 ? `: ${news.slice(0, MAX_NAMES).join(', ')}${more}` : '';
    const count = (kind: CheckPlan['kind']) => plans.filter((plan) => plan.kind === kind).length;
    const withoutEvents = plans.filter((plan) => plan.reason === 'no-events').length;
    const leftOut = resting === 0 ? 'The pulse left nothing out.'
      : resting === 1 ? '1 project is asleep and was not checked.' : `${resting} projects are asleep and were not checked.`;
    return `[check-plan] last hour: the pulse asked ${pulse.asked} times about a repository, ${pulse.leftOut} would be left out `
      + `(${pulse.withNews} had news${names}); details: ${turns + nothingDue} turns came round, ${turns} were used, ${nothingDue} had nothing due; `
      + `CI of main: ${ciLeft} reads wait for their project's turn. `
      + `Now: work ${count('work')}, open ${count('open')}, regular ${count('regular')} (${withoutEvents} only because no events arrive), `
      + `quiet ${count('quiet')}. ${leftOut}`;
  }
}

const defaultDeps = { lookAtProjects: (nowMs: number): Promise<ProjectLook> => sharedProjectLook(nowMs), localState: gitHubLocalState };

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
  const comparison = new CheckComparison();
  let decisions: RepositoryDecisions | null = null;
  let looking = false;
  let failure: string | null = null;

  const compare = ({ repositories }: RepositoryDecisions): void => {
    const local = deps.localState();
    for (const [repository, { facts, plan }] of repositories) {
      if (isRepositoryResting(repository)) continue;
      const main = local?.defaultBranch(repository);
      if (!main) continue;
      const open = local?.openPullRequests(repository)?.value ?? [];
      const content = JSON.stringify([main.value.sha, local?.issuesChangedAt(repository)?.value, ...open.map((pr) => `${pr.key.number} ${pr.updatedAt}`).sort()]);
      comparison.repository({ repository, readAtMs: main.confirmedAt, everyMs: plan.everyMs, eventsArrive: facts.eventsArrive, content });
    }
  };

  const look = async (): Promise<void> => {
    if (looking) return;
    looking = true;
    try {
      const { decisions: decided, projects } = await deps.lookAtProjects(Date.now());
      decisions = decided;
      givePlans(decided);
      const withGap = (gap: string) => withoutResting(projects).flatMap((project) => (project.gap === gap ? [project.key] : []));
      noteCheckedProjects({ old: withGap('old'), unreadable: withGap('failed') });
      compare(decisions);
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
    const line = comparison.takeLine(awake.map(([, { plan }]) => plan), details.takeCounts(), currentResting().projects.length);
    if (line) console.log(line);
  }, LINE_MS);
  looks.unref();
  lines.unref();
  return () => {
    clearInterval(looks);
    clearInterval(lines);
  };
}
