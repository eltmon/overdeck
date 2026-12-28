/**
 * PAN-7681, PAN-7682: 500 projects through the real queue, rotation, check plan and plan of the details. Only the
 * gathers and the sources of the facts are made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDetailsPlan } from '../../../src/dashboard/server/services/details-plan.js';
import {
  createProjectResourceRefreshQueue,
  PROJECT_RESOURCE_CONVERGENCE_INTERVAL_MS as ROUND_MS,
  PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS as DEBOUNCE_MS,
  startProjectResourceConvergence,
} from '../../../src/dashboard/server/services/project-resource-refresh-queue.js';
import { readRepositoryDecisions } from '../../../src/dashboard/server/services/repository-facts.js';
import type { LocalPullRequest } from '../../../src/lib/github-state/local-state.js';
import type { ProjectConfig } from '../../../src/lib/projects.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-28T12:00:00Z');
/** With so many projects a turn comes round every 2 seconds. */
const STEP_MS = DEBOUNCE_MS + SECOND;
const projectsOf = (length: number) => Array.from({ length }, (_, i): ProjectConfig => ({ name: `p${i}`, path: `/p${i}`, github_repo: `o/p${i}` }));
const PROJECTS = projectsOf(500);
const [LAST, QUIET] = [PROJECTS[499]!, PROJECTS[250]!];

const answer = <T>(value: T) => ({ value, confirmedAt: Date.now(), restored: false });
let stops: Array<() => void>;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  stops = [];
});
afterEach(() => {
  for (const stop of stops) stop();
  vi.useRealTimers();
});

/** A dashboard that has just started. `keptAgo`: how long before it a project was last read; null for never. `refused`: no gather brings a good read. */
async function start({ keptAgo, withPlan = true, projects: all = PROJECTS, agents = [LAST.name], freePlaces = null, refused = false }: {
  keptAgo: (index: number) => number | null; withPlan?: boolean; projects?: ProjectConfig[]; agents?: string[]; freePlaces?: number | null; refused?: boolean;
}) {
  const gathers: Array<{ at: number; path: string; reasons: string[] }> = [];
  const read = new Map<string, number>();
  const kept = new Map(all.map(({ path }, index) => [path, keptAgo(index) === null ? null : new Date(NOW - keptAgo(index)!).toISOString()]));
  const facts = { agents, merges: [] as string[], finished: new Map<string, LocalPullRequest[]>() };
  const localState = () => ({
    openPullRequests: () => answer([]),
    finishedPullRequests: (repository: string) => answer(facts.finished.get(repository) ?? []),
    issuesChangedAt: () => answer('none'),
  });
  const queue = createProjectResourceRefreshQueue({ refreshProjects: async (projects, { reasonsByProjectPath }) => {
    for (const { path } of projects) {
      gathers.push({ at: Date.now(), path, reasons: [...reasonsByProjectPath.get(path)!] });
      if (!refused) read.set(path, Date.now());
    }
  } });
  const readAt = (path: string) => read.get(path) ?? null;
  const plan = createDetailsPlan({
    freePlaces: () => freePlaces,
    listProjects: () => all.map((config) => ({ key: config.name, config })),
    openProjects: () => [], localState, scanEndedAtMs: readAt, scanTriedAtMs: readAt, membershipReadAtMs: readAt,
    keptAt: (path) => kept.get(path)!, isQueued: (path) => queue.getState().pendingProjectPaths.includes(path),
  });
  const look = async () => plan.take(await readRepositoryDecisions(Date.now(), {
    projectRepositories: () => new Map(all.map(({ name, github_repo }) => [name, [github_repo!]])),
    projectsWithAgents: () => facts.agents, projectsWithMerges: () => facts.merges, projectsWithBatches: () => [],
    watchedRepositories: () => [], repositoriesWaitedOn: () => [], followedRepositories: () => [],
    eventsArrive: async () => true, openProjects: () => [], personal: () => [], localState, lowData: () => false,
  }));
  if (withPlan) {
    await look();
    const looks = setInterval(() => void look(), MINUTE);
    stops.push(() => { clearInterval(looks); });
  }
  const stopRotation = startProjectResourceConvergence(queue, () => all, (path) => kept.get(path)!, withPlan ? plan : null);
  stops.push(stopRotation, () => { queue.stop(); });
  const of = ({ path }: ProjectConfig) => gathers.filter((gather) => gather.path === path);
  return { gathers, facts, queue, of };
}

describe('500 projects, an agent in the last one', () => {
  it('499 overdue ones do not delay it: it has a turn in each round, after at most one other', async () => {
    const { gathers, of } = await start({ keptAgo: () => 48 * HOUR });
    await vi.advanceTimersByTimeAsync(6 * ROUND_MS);

    const turns = of(LAST).map(({ at }) => at - NOW);
    expect(turns.length).toBeGreaterThanOrEqual(5);
    expect(gathers.findIndex(({ path }) => path === LAST.path)).toBeLessThanOrEqual(1);
    const gaps = turns.slice(1).map((at, i) => at - turns[i]!);
    // Due 4.5 minutes after its last turn, and then behind one other turn at most.
    expect(Math.max(...gaps)).toBeLessThanOrEqual(ROUND_MS - 30 * SECOND + 2 * STEP_MS);
    expect(new Set(gathers.map(({ path }) => path)).size).toBe(500);
  });

  it('a lost pull request event wakes a quiet project after a restart, and it alone', async () => {
    const { gathers, facts } = await start({ keptAgo: () => HOUR });
    facts.finished.set(QUIET.github_repo!, [{ headBranch: 'feature/pan-1', fromFork: false, updatedAt: new Date(NOW - 50 * MINUTE).toISOString() } as LocalPullRequest]);
    await vi.advanceTimersByTimeAsync(2 * ROUND_MS);

    expect(gathers.filter(({ path }) => path !== LAST.path)).toEqual([
      { at: expect.any(Number), path: QUIET.path, reasons: ['periodic-convergence', 'details-due'] },
    ]);
  });

  it.each(['pull_request:opened', 'tracker:issues-changed'])('%s gathers a quiet project at once, without a turn', async (reason) => {
    const { queue, of } = await start({ keptAgo: () => HOUR });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    queue.enqueueProject(QUIET, reason);
    const at = Date.now();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);

    expect(of(QUIET)).toEqual([{ at: at + DEBOUNCE_MS, path: QUIET.path, reasons: [reason] }]);
  });

  it('a promised merge gives a quiet project a turn in each round, from the next look on', async () => {
    const { facts, of } = await start({ keptAgo: () => HOUR });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(of(QUIET)).toEqual([]);
    facts.merges = [QUIET.name];
    const at = Date.now();
    await vi.advanceTimersByTimeAsync(3 * ROUND_MS);

    const turns = of(QUIET);
    expect(turns[0]!.at - at).toBeLessThanOrEqual(MINUTE + 3 * STEP_MS);
    expect(turns.length).toBeGreaterThanOrEqual(3);
    expect(turns[0]!.reasons).toEqual(['periodic-convergence']);
  });

  it('over 6 hours gathers each quiet project once instead of in each round', async () => {
    const keptAgo = (index: number) => (index / PROJECTS.length) * 6 * HOUR;
    const count = async (withPlan: boolean) => {
      const { gathers, of } = await start({ keptAgo, withPlan });
      await vi.advanceTimersByTimeAsync(6 * HOUR);
      for (const stop of stops.splice(0)) stop();
      vi.setSystemTime(NOW);
      return { all: gathers.length, last: of(LAST).length };
    };
    const [without, planned] = [await count(false), await count(true)];
    console.log(`[PAN-7681] gathers of 500 projects in 6 hours: ${without.all} without the plan, ${planned.all} with it; of the project with an agent: ${without.last} and ${planned.last}`);

    expect(without.all).toBeGreaterThan(10_000);
    expect(planned.all).toBeLessThan(600);
    // A round of all takes 17 minutes, one of those that need it 5.
    expect(planned.last).toBeGreaterThan(3 * without.last);
  }, 30_000);
});

describe('100 projects that were never read, and never more than 7 free places (PAN-7682)', () => {
  const never = { keptAgo: () => null, projects: projectsOf(100), agents: [], freePlaces: 7 };

  // Limits of their own: they go through hours of rounds, which takes 1 second alone, and 4 and over 5 on a busy CI machine.
  it('one has a turn every 5 minutes, and none a second one before every other had one', { timeout: 30_000 }, async () => {
    const { gathers } = await start({ ...never, refused: true });
    await vi.advanceTimersByTimeAsync(110 * ROUND_MS);

    expect(gathers.length).toBeGreaterThanOrEqual(109);
    expect(new Set(gathers.slice(0, 100).map(({ path }) => path)).size).toBe(100);
    const gaps = gathers.slice(1).map(({ at }, i) => at - gathers[i]!.at);
    expect([Math.min(...gaps), Math.max(...gaps)]).toEqual([ROUND_MS, ROUND_MS]);
  });

  it('each is read in the end, and the last few of them together', { timeout: 30_000 }, async () => {
    const { of } = await start(never);
    await vi.advanceTimersByTimeAsync(98 * ROUND_MS);

    expect(never.projects.filter((project) => of(project).length === 0)).toEqual([]);
  });
});
