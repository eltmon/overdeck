/** PAN-7442: the first gathers after a start follow the first pulse. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createProjectResourceRefreshQueue, PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS } from '../../../../../src/dashboard/server/services/project-resource-refresh-queue.js';
import { FIRST_PULSE_WAIT_MS, startResourceWarmUp, type ResourceWarmUpDeps } from '../../../../../src/dashboard/server/services/resource-warm-up.js';
import type { DetailsRank } from '../../../../../src/dashboard/server/services/room-for-rest.js';
import type { ProjectConfig } from '../../../../../src/lib/projects.js';
import { NOTHING_RESTS, setResting } from '../../../../../src/lib/projects/resting.js';

const GATHER_MS = 3_000;
const project = (name: string): ProjectConfig => ({ name, path: `/${name}`, issue_prefix: name.toUpperCase(), github_repo: `Acme/${name}` });
const projects = ['a', 'b', 'c', 'd'].map(project);

/** The batches the queue gathered, with the time; the fake clock starts at 0. */
let gathered: Array<[string, number]>;
let queue: ReturnType<typeof createProjectResourceRefreshQueue>;
let confirmed: Set<string>;
let pulse: () => void;
let listeners: Set<(repositories: readonly string[]) => void>;
let withState: boolean;
const loadFirstList = vi.fn(async (): Promise<ReadonlySet<string>> => new Set(['/c', '/b']));
const start = (over: Partial<ResourceWarmUpDeps> = {}) => {
  const answered = new Promise<void>((resolve) => { pulse = resolve; });
  return startResourceWarmUp({
    loadFirstList, listProjects: () => projects.map((config) => ({ key: config.name, config })),
    localState: () => (withState ? {
      refresh: () => answered,
      openPullRequests: (repository) => (confirmed.has(repository.toLowerCase()) ? { value: [], confirmedAt: 1, restored: false } : null),
      onChange: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    } : null),
    rankOf: async () => () => 'rest', isWanted: async () => true,
    enqueue: (list, reason) => queue.enqueueProjects(list, reason), whenIdle: () => queue.whenIdle(), lastError: () => queue.getState().lastError,
    ...over,
  });
};
const confirm = (...repositories: string[]) => {
  for (const repository of repositories) confirmed.add(repository);
  for (const listener of listeners) listener(repositories);
};
const names = () => gathered.map(([batch]) => batch);

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  gathered = [];
  listeners = new Set();
  withState = true;
  confirmed = new Set(['acme/a', 'acme/b', 'acme/c', 'acme/d']);
  loadFirstList.mockClear();
  queue = createProjectResourceRefreshQueue({ refreshProjects: async (batch) => {
    gathered.push([batch.map(({ name }) => name).join('+'), Date.now()]);
    await new Promise((resolve) => { setTimeout(resolve, GATHER_MS); }); // wall-clock-ok: fake timers
  } });
});
afterEach(() => { queue.stop(); setResting(NOTHING_RESTS, 0); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('startResourceWarmUp', () => {
  it('gathers nothing before the first pulse', async () => {
    start();
    expect(loadFirstList).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FIRST_PULSE_WAIT_MS - 1);
    expect(names()).toEqual([]);
    pulse();
    await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    expect(names()).toEqual(['b+c']);
  });

  it('gathers once more when the tickets repository is confirmed later than the code repository (PAN-8020)', async () => {
    const split = { ...project('b'), issues_repo: 'Acme/tickets' };
    const { stop } = start({ listProjects: () => [{ key: 'b', config: split }] });
    pulse();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(names()).toEqual(['b']);
    confirm('acme/tickets');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(names()).toEqual(['b', 'b']);
    stop();
  });

  it('goes on after 10 s without one', async () => {
    start();
    await vi.advanceTimersByTimeAsync(FIRST_PULSE_WAIT_MS + PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    expect(gathered).toEqual([['b+c', FIRST_PULSE_WAIT_MS + PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS]]);
  });

  it('leaves out the projects that rest when the pulse has come (PAN-7684)', async () => {
    const { done } = start();
    setResting({ projects: ['a', 'd'], repositories: [], linear: false }, 60_000);
    pulse();
    await vi.advanceTimersByTimeAsync(30_000);
    await done;
    expect(names()).toEqual(['b+c']);
  });

  it('live projects first, then one by one', async () => {
    const { done } = start();
    pulse();
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    const step = PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS + GATHER_MS;
    expect(gathered).toEqual([['b+c', 1_000], ['a', 1_000 + step], ['d', 1_000 + 2 * step]]);
    expect(listeners.size).toBe(0);
  });

  it('of the projects without a live agent it gathers only those that are wanted, asks right before each, and says how many it left (PAN-7681)', async () => {
    const asked: Array<[string, number]> = [];
    const { done } = start({ isWanted: async ({ name }) => { asked.push([name, Date.now()]); return name === 'd'; } });
    pulse();
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    const step = PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS + GATHER_MS;
    expect(gathered).toEqual([['b+c', 1_000], ['d', 1_000 + step]]);
    expect(asked).toEqual([['a', step], ['d', step]]);
    expect(vi.mocked(console.log).mock.lastCall![0]).toMatch(/complete in 8s; 1 of 4 projects were left to their turn$/);
  });

  it('the project on a page first, then the one with a running agent, then the others in registry order (PAN-7682)', async () => {
    const five = ['a', 'b', 'c', 'd', 'e'].map(project);
    const ranks: Record<string, DetailsRank> = { d: 'open', e: 'work' };
    const over: Partial<ResourceWarmUpDeps> = {
      listProjects: () => five.map((config) => ({ key: config.name, config })), localState: () => null, rankOf: async () => ({ name }) => ranks[name] ?? 'rest',
    };
    // Its agent works on an issue, or is a conversation.
    for (const live of [['/e'], []]) {
      gathered = [];
      const { done } = start({ ...over, loadFirstList: async () => new Set(live) });
      await vi.advanceTimersByTimeAsync(30_000);
      await done;
      expect(names().join('+')).toBe('d+e+a+b+c');
    }
  });

  it('takes a project that a page opens meanwhile before the others that are left (PAN-7682)', async () => {
    let open = '';
    const { done } = start({ loadFirstList: async () => new Set(), rankOf: async () => ({ name }) => (name === open ? 'open' : 'rest') });
    pulse();
    await vi.advanceTimersByTimeAsync(PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS);
    expect(names()).toEqual(['a']);
    open = 'd';
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    expect(names()).toEqual(['a', 'd', 'b', 'c']);
  });

  it('a project that was unknown is gathered once when its repository is confirmed', async () => {
    confirmed.delete('acme/d');
    const { done } = start();
    pulse();
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    expect(names()).toEqual(['b+c', 'a', 'd']);
    // Something else changed, and then a change that does not confirm it yet.
    confirm('acme/a');
    for (const listener of listeners) listener(['acme/d']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(names()).toHaveLength(3);
    confirm('acme/d');
    confirm('acme/d');
    await vi.advanceTimersByTimeAsync(5_000);
    confirm('acme/d');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(names()).toEqual(['b+c', 'a', 'd', 'd']);
  });

  it('without a local state it does not wait', async () => {
    withState = false;
    start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(gathered[0]).toEqual(['b+c', PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS]);
    expect(names()).toEqual(['b+c', 'a', 'd']);
  });

  it('gathers every project also when the list of live agents fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    start({ loadFirstList: async () => { throw new Error('no panes'); } });
    pulse();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(names()).toEqual(['a', 'b', 'c', 'd']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('stops', async () => {
    confirmed.clear();
    const { done, stop } = start();
    pulse();
    await vi.advanceTimersByTimeAsync(2_000);
    stop();
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    expect(names()).toEqual(['b+c']);
    expect(listeners.size).toBe(0);
    const other = start();
    other.stop();
    await other.done;
    expect(names()).toEqual(['b+c']);
  });
});
