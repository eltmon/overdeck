/** PAN-7681: what starts the gathers of project details, and what the warm-up wants. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const stops: string[] = [];
  return {
    look: vi.fn(), warmUp: vi.fn(), rotation: vi.fn(), log: vi.fn(), stops, stopping: (name: string) => () => { stops.push(name); },
    projects: [] as Array<{ key: string; config: { name: string; path: string } }>,
  };
});

vi.mock('../../../../lib/github-state/local-state.js', () => ({
  gitHubLocalState: () => ({ openPullRequests: () => ({ value: [] }), finishedPullRequests: () => ({ value: [] }) }),
}));
vi.mock('../../../../lib/projects.js', () => ({ listProjectsSync: () => h.projects }));
vi.mock('../../../../lib/project-repos.js', () => ({ getRepoForge: () => 'github' }));
vi.mock('../check-plan-log.js', () => ({ startCheckPlanLog: h.log }));
vi.mock('../pipeline-membership.js', () => ({ membershipSnapshotAgeMs: () => null }));
vi.mock('../project-freshness.js', () => ({ sharedProjectLook: h.look }));
vi.mock('../project-resource-refresh-queue.js', () => ({
  enqueueProjectsResourceRefresh: vi.fn(),
  getProjectResourceRefreshQueueState: () => ({ activeProjectPaths: [], pendingProjectPaths: [], lastError: null }),
  startProjectResourceConvergence: h.rotation, stopProjectResourceRefreshQueue: h.stopping('queue'), whenProjectResourceRefreshIdle: vi.fn(),
}));
vi.mock('../repository-facts.js', () => ({ projectPlan: (decisions: { kinds: Record<string, string> }, key: string) => ({ kind: decisions.kinds[key], everyMs: 60_000 }) }));
vi.mock('../resource-discovery.js', () => ({ loadFirstResourceList: vi.fn() }));
vi.mock('../resource-kept-list.js', () => ({ keptProjectList: () => ({ at: new Date().toISOString(), rows: [] }) }));
vi.mock('../resource-refresh-triggers.js', () => ({ startResourceRefreshTriggers: () => h.stopping('triggers') }));
vi.mock('../resource-warm-up.js', () => ({ startResourceWarmUp: h.warmUp }));

import type { ProjectConfig } from '../../../../lib/projects.js';
import { detailsPlan } from '../details-plan.js';
import { startProjectDetails } from '../project-details.js';

const project = (name: string) => ({ name, path: `/${name}`, github_repo: `o/${name}` }) as ProjectConfig;
const [busy, quiet] = [project('busy'), project('quiet')];
const decisions = { projects: new Map([['busy', ['o/busy']], ['quiet', ['o/quiet']]]), kinds: { busy: 'work', quiet: 'quiet' } };
let stop: () => void;
const start = (isPeerDashboard = false) => { stop = startProjectDetails({ isPeerDashboard }).stop; };
const wanted = () => h.warmUp.mock.calls[0]![0].isWanted as (config: ProjectConfig) => Promise<boolean>;

beforeEach(() => {
  h.projects = [busy, quiet].map((config) => ({ key: config.name, config }));
  h.stops.length = 0;
  h.look.mockReset().mockResolvedValue({ decisions });
  h.warmUp.mockReset().mockReturnValue({ done: Promise.resolve(), stop: h.stopping('warm-up') });
  h.rotation.mockReset().mockReturnValue(h.stopping('rotation'));
  h.log.mockReset().mockReturnValue(h.stopping('log'));
});
afterEach(() => { stop(); });

describe('startProjectDetails', () => {
  it('gives the rotation and the log one plan, and takes it back at the stop', () => {
    start();
    const plan = detailsPlan();
    expect(plan).not.toBeNull();
    expect(h.rotation.mock.calls[0]![3]).toBe(plan);
    expect(h.log.mock.calls[0]![0]).toBe(plan);
    stop();
    expect(h.stops).toEqual(['warm-up', 'triggers', 'log', 'rotation', 'queue']);
    expect(detailsPlan()).toBeNull();
  });

  it('has no plan in a peer dashboard, so everything is gathered in turn and no look is taken', async () => {
    start(true);
    expect(detailsPlan()).toBeNull();
    expect(h.rotation.mock.calls[0]![3]).toBeNull();
    expect(h.log).not.toHaveBeenCalled();
    expect(await wanted()(quiet)).toBe(true);
    expect(h.look).not.toHaveBeenCalled();
  });
});

describe('what the warm-up wants', () => {
  it('looks again before each project, because a repository is not quiet in the first seconds', async () => {
    start();
    expect([await wanted()(busy), await wanted()(quiet)]).toEqual([true, false]);
    h.look.mockResolvedValue({ decisions: { ...decisions, kinds: { busy: 'work', quiet: 'open' } } });
    expect(await wanted()(quiet)).toBe(true);
  });

  it('is every project while the look or the project list fails', async () => {
    start();
    h.look.mockRejectedValueOnce(new Error('no project list'));
    expect(await wanted()(quiet)).toBe(true);
    expect(await wanted()(quiet)).toBe(false);
  });
});
