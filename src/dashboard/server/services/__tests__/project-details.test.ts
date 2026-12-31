/** PAN-7681: what starts the gathers of project details, what the warm-up wants, and what a page that opens a project does. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const stops: string[] = [];
  return {
    look: vi.fn(), warmUp: vi.fn(), rotation: vi.fn(), log: vi.fn(), stops, stopping: (name: string) => () => { stops.push(name); },
    projects: [] as Array<{ key: string; config: { name: string; path: string } }>,
    readCold: vi.fn(), enqueue: vi.fn(), firstLists: vi.fn(), queue: { activeProjectPaths: [] as string[], pendingProjectPaths: [] as string[], lastError: null },
  };
});

vi.mock('../../../../lib/github-state/local-state.js', () => ({
  gitHubLocalState: () => ({ openPullRequests: () => ({ value: [] }), finishedPullRequests: () => ({ value: [] }) }),
}));
vi.mock('../../../../lib/projects.js', () => ({
  listProjectsSync: () => h.projects, getProjectSync: (key: string) => h.projects.find((project) => project.key === key)?.config ?? null,
}));
vi.mock('../../../../lib/project-repos.js', () => ({ getRepoForge: () => 'github' }));
vi.mock('../check-plan-log.js', () => ({ startCheckPlanLog: h.log }));
vi.mock('../pipeline-membership.js', () => ({ membershipSnapshotAgeMs: () => null, setFirstListsListener: h.firstLists }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ readCold: h.readCold }) }));
vi.mock('../project-repositories.js', () => ({ projectRepositories: async () => new Map([['quiet', ['o/quiet', 'o/docs']]]) }));
vi.mock('../project-freshness.js', () => ({ sharedProjectLook: h.look }));
vi.mock('../project-resource-refresh-queue.js', () => ({
  enqueueProjectResourceRefresh: h.enqueue, enqueueProjectsResourceRefresh: vi.fn(), getProjectResourceRefreshQueueState: () => h.queue,
  startProjectResourceConvergence: h.rotation, stopProjectResourceRefreshQueue: h.stopping('queue'), whenProjectResourceRefreshIdle: vi.fn(),
}));
vi.mock('../repository-facts.js', () => ({ projectPlan: (decisions: { kinds: Record<string, string> }, key: string) => ({ kind: decisions.kinds[key], everyMs: 60_000 }), codeRepositoriesIn: ({ projects }: { projects: Map<string, string[]> }, key: string) => projects.get(key) ?? [] }));
vi.mock('../resource-discovery.js', () => ({ loadFirstResourceList: vi.fn() }));
vi.mock('../resource-kept-list.js', () => ({ keptProjectList: () => ({ at: new Date().toISOString(), rows: [] }) }));
vi.mock('../resource-refresh-triggers.js', () => ({ startResourceRefreshTriggers: () => h.stopping('triggers') }));
vi.mock('../resource-warm-up.js', () => ({ startResourceWarmUp: h.warmUp }));

import { currentNetworkLane, isDeliberate, withDeliberateLane } from '../../../../lib/network/network-call.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { detailsPlan } from '../current-details-plan.js';
import { _resetOpenProjectsForTests, noteOpenProjects } from '../open-projects.js';
import { READ_LATELY_MS, startProjectDetails } from '../project-details.js';
import { noteProjectScanEnded, resetProjectScansForTests } from '../resource-first-list.js';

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
  it('gathers a project again when its first lists are there, with a reason that does not read them again (PAN-7499)', () => {
    start();
    const arrived = h.firstLists.mock.calls.at(-1)![0] as (path: string) => void;
    arrived(quiet.path);
    arrived('/not-registered');
    expect(h.enqueue.mock.calls).toEqual([[quiet, 'first-lists']]);
    stop();
    expect(h.firstLists.mock.calls.at(-1)).toEqual([null]);
  });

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

describe('a page that opens a project', () => {
  let seq = 0;
  /** As the route does it: each POST runs in the lane of a person's action. */
  const open = (used: string[] = [], page = 'tab') => withDeliberateLane(() => noteOpenProjects({ page, seq: seq += 1, projects: ['quiet'], used }, Date.now()));

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-28T12:00:00Z') });
    _resetOpenProjectsForTests();
    resetProjectScansForTests();
    h.enqueue.mockReset();
    h.readCold.mockReset().mockResolvedValue(undefined);
    Object.assign(h.queue, { activeProjectPaths: [], pendingProjectPaths: [] });
    start();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('gathers it at once, also when only the list from before the start is young', () => {
    open();
    expect(h.enqueue.mock.calls).toEqual([[quiet, 'project-opened']]);
  });

  it('does nothing for a renewal, a second page, or after the stop', () => {
    open();
    open();
    open([], 'other');
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    _resetOpenProjectsForTests();
    start();
    stop();
    open();
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each([[READ_LATELY_MS - 1_000, 0], [READ_LATELY_MS, 1]])('that was read %i ms ago: %i gathers', (ago, count) => {
    noteProjectScanEnded('/quiet');
    vi.advanceTimersByTime(ago);
    open();
    expect(h.enqueue).toHaveBeenCalledTimes(count);
  });

  it.each(['activeProjectPaths', 'pendingProjectPaths'] as const)('does nothing while it is among the %s, unless a person used it (PAN-7682)', (list) => {
    h.queue[list] = ['/quiet'];
    open();
    expect(h.enqueue).not.toHaveBeenCalled();
    _resetOpenProjectsForTests();
    stop();
    start();
    open(['quiet']);
    expect(h.enqueue.mock.calls).toEqual([[quiet, 'project-opened']]);
  });

  it.each([[['quiet'], true], [[], false]] as const)('used %j: reads its tickets too, deliberate %s, also when its details are young (PAN-7682)', async (used, deliberate) => {
    const asked: boolean[] = [];
    h.readCold.mockImplementation(async () => { asked.push(isDeliberate()); });
    noteProjectScanEnded('/quiet');
    open([...used]);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.readCold.mock.calls).toEqual([[['o/quiet', 'o/docs']]]);
    expect(asked).toEqual([deliberate]);
  });

  it('says so when its tickets could not be read, and gathers it all the same (PAN-7682)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.readCold.mockRejectedValue(new Error('no config'));
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(warn.mock.calls[0]!.join(' ')).toMatch(/quiet.*no config/);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it.each([[['quiet'], 'foreground', true], [[], undefined, false]] as const)('used %j: lane %s, deliberate %s', (used, lane, deliberate) => {
    h.enqueue.mockImplementation(() => { expect([currentNetworkLane(), isDeliberate()]).toEqual([lane, deliberate]); });
    open([...used]);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });
});
