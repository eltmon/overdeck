/**
 * PAN-7680: says once an hour, in the log, what the plan of
 * `repository-facts.ts` would leave out and what really ran. Nothing is left
 * out because of it: the line shows whether the plan can be trusted to. What
 * rests is left out (PAN-7684), so it is in no count but its own.
 *
 * It compares the two reads that visit every project: the pulse, seen by the
 * time of the main branch's fact, which only a pulse moves, and the periodic
 * details of a project. docs/GITHUB-STATE.md, "The check plan".
 *
 * Its look each minute also tells the totals which projects were not checked
 * lately (`noteCheckedProjects`).
 */
import type { CheckPlan } from '@overdeck/contracts';

import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { findProjectKeyByPath } from '../../../lib/projects/project-key.js';
import { currentResting, isProjectResting, isRepositoryResting, withoutResting } from '../../../lib/projects/resting.js';
import { noteCheckedProjects } from './issue-states-known.js';
import { sharedProjectLook, type ProjectLook } from './project-freshness.js';
import { projectPlan, type RepositoryDecisions } from './repository-facts.js';

const MINUTE = 60_000;
export const LOOK_MS = MINUTE;
export const LINE_MS = 60 * MINUTE;
/** No read is exactly on time. */
const EARLY_MS = 30_000;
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
  readonly #projects = new Map<string, number>();
  #pulse = { asked: 0, leftOut: 0, withNews: 0 };
  #news = new Set<string>();
  #details = { asked: 0, leftOut: 0 };

  /** Never compares with the last real read: at a short pace nothing would ever become due. */
  #isDue(ranAtMs: number, atMs: number, everyMs: number): boolean {
    return atMs - ranAtMs >= everyMs - EARLY_MS;
  }

  repository({ repository, readAtMs, everyMs, eventsArrive, content }: RepositoryLook): void {
    const last = this.#repositories.get(repository);
    if (last?.readAtMs === readAtMs) return;
    this.#pulse.asked += 1;
    const runs = !last || this.#isDue(last.ranAtMs, readAtMs, everyMs);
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

  /** One periodic turn of a project. Without a plan, nothing would be left out. */
  details(projectPath: string, everyMs: number | null, atMs: number): void {
    this.#details.asked += 1;
    const ranAtMs = this.#projects.get(projectPath);
    if (everyMs === null || ranAtMs === undefined || this.#isDue(ranAtMs, atMs, everyMs)) this.#projects.set(projectPath, atMs);
    else this.#details.leftOut += 1;
  }

  /** The line of the time since the last one, or null when nothing was read. The counts start again. `resting`: how many projects rest. */
  takeLine(plans: readonly CheckPlan[], resting = 0): string | null {
    const [pulse, details, news] = [this.#pulse, this.#details, [...this.#news]];
    this.#pulse = { asked: 0, leftOut: 0, withNews: 0 };
    this.#details = { asked: 0, leftOut: 0 };
    this.#news = new Set();
    if (pulse.asked + details.asked === 0) return null;
    const more = news.length > MAX_NAMES ? ` and ${news.length - MAX_NAMES} more` : '';
    const names = news.length > 0 ? `: ${news.slice(0, MAX_NAMES).join(', ')}${more}` : '';
    const count = (kind: CheckPlan['kind']) => plans.filter((plan) => plan.kind === kind).length;
    const withoutEvents = plans.filter((plan) => plan.reason === 'no-events').length;
    const leftOut = resting === 0 ? 'Nothing was left out.'
      : resting === 1 ? '1 project is asleep and was not checked.' : `${resting} projects are asleep and were not checked.`;
    return `[check-plan] last hour: the pulse asked ${pulse.asked} times about a repository, ${pulse.leftOut} would be left out `
      + `(${pulse.withNews} had news${names}); details read ${details.asked} times, ${details.leftOut} would be left out. `
      + `Now: work ${count('work')}, open ${count('open')}, regular ${count('regular')} (${withoutEvents} only because no events arrive), `
      + `quiet ${count('quiet')}. ${leftOut}`;
  }
}

export interface CheckPlanLog {
  /** For `startProjectResourceConvergence`: a project got its periodic turn. */
  onTurn: (project: ProjectConfig) => void;
  stop: () => void;
}

const defaultDeps = { lookAtProjects: (nowMs: number): Promise<ProjectLook> => sharedProjectLook(nowMs), localState: gitHubLocalState, keyOf: findProjectKeyByPath };

export function startCheckPlanLog(over: Partial<typeof defaultDeps> = {}): CheckPlanLog {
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
      const withGap = (gap: string) => withoutResting(projects).flatMap((project) => (project.gap === gap ? [project.key] : []));
      noteCheckedProjects({ old: withGap('old'), unreadable: withGap('failed') });
      compare(decisions);
      failure = null;
    } catch (error) {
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
    const line = comparison.takeLine(awake.map(([, { plan }]) => plan), currentResting().projects.length);
    if (line) console.log(line);
  }, LINE_MS);
  looks.unref();
  lines.unref();
  return {
    onTurn: (project) => {
      const key = deps.keyOf(project.path);
      if (key !== null && isProjectResting(key)) return;
      comparison.details(project.path, (decisions && key !== null ? projectPlan(decisions, key) : null)?.everyMs ?? null, Date.now());
    },
    stop: () => {
      clearInterval(looks);
      clearInterval(lines);
    },
  };
}
