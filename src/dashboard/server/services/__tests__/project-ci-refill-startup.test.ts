import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/projects/project-key.js', () => ({ findProjectKeyByPath: (path: string) => path.slice(1) }));
vi.mock('../../../../lib/projects.js', async (original) => ({ ...await original<object>(), listProjectsSync: () => registered }));
const registered = ['a', 'b', 'c', 'd'].map((key) => ({ key, config: { name: key, path: `/${key}`, github_repo: `o/${key}` } }));

vi.mock('../../../../lib/activity-logger.js', async (original) => ({ ...await original<object>(), appendDomainEventAsync: (event: never) => appended(event) }));
let appended: (event: { payload: { projectKey: string; headSha: string } }) => Promise<boolean> = async () => true;

import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { GitHubBudget, setGitHubBudgetDoor } from '../../../../lib/github-quota/budget.js';
import { gitHubNetworkCall } from '../../../../lib/github-quota/github-door.js';
import { startProjectCiRefill } from '../../../../lib/overdeck/project-ci-fill.js';
import { currentNetworkLane, isDeliberate, withDeliberateLane } from '../../../../lib/network/network-call.js';
import { setDetailsPlan } from '../current-details-plan.js';
import type { DetailsPlan } from '../details-plan.js';
import { _resetOpenProjectsForTests, noteOpenProjects } from '../open-projects.js';
import { noteProjectScanEnded, noteProjectScanFailed, resetProjectScansForTests } from '../resource-first-list.js';
import { keepLastProjectCi, setProjectCiReader } from '../github-wait/project-ci-view.js';
import {
  markEventStoreProjectionReady,
  resetEventStoreProjectionReadyForTests,
  showLastProjectCi,
  startProjectCiRefillAfterProjectionReady,
  whenEventStoreProjectionReady,
} from '../project-ci-refill-startup.js';

describe('project CI refill startup', () => {
  beforeEach(() => {
    resetEventStoreProjectionReadyForTests();
  });

  it('waits for the event-store projection subscription before starting the refill', async () => {
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const start = vi.fn(() => ({ fillSoon: vi.fn(), stop: vi.fn() }));

    const result = startProjectCiRefillAfterProjectionReady(15 * 60 * 1000, {
      whenReady: () => ready,
      start,
      isPeer: () => false,
    });

    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();

    markReady();
    await expect(result).resolves.not.toBeNull();
    expect(start).toHaveBeenCalledOnce();
    // PAN-4264: the first fill waits 2 minutes, off the boot burst.
    expect(start).toHaveBeenCalledWith(15 * 60 * 1000, { initialDelayMs: 120_000, knownCi: expect.any(Function), ciHead: expect.any(Function), suitesFromEvents: expect.any(Function), mayAsk: expect.any(Function), isWaitedFor: expect.any(Function), onStored: expect.any(Function), projects: expect.any(Function) });
  });

  it('shows the last known CI before the refill starts, for projects that are still the same (PAN-7660)', async () => {
    const last = (projectKey: string, repo = 'o/r', branch = 'main') => ({ projectKey, repo, branch, headSha: 'sha-old', suites: { 1: { status: 'completed', conclusion: 'success' } }, updatedAt: '2026-12-27T12:00:00.000Z' });
    const kept = new Map(Object.entries({ same: last('same'), moved: last('moved', 'o/before'), renamed: last('renamed', 'o/r', 'master'), develop: last('develop', 'o/r', 'develop') }));
    keepLastProjectCi({ get: (key: string) => (kept.has(key.slice('last:'.length)) ? { value: kept.get(key.slice('last:'.length)), at: 0 } : null) as never, set: () => undefined });
    try {
      const append = vi.fn(async (_event: { type: string; payload: unknown }) => true);
      const project = (key: string, more: object = {}) => ({ key, config: { name: key, path: '/x', github_repo: 'o/r', ...more } });
      const projects = [project('same'), project('moved'), project('renamed'), project('develop', { workspace: { default_branch: 'develop' } }), project('new')];
      await showLastProjectCi(append as never, projects as never);
      expect(append.mock.calls.map(([event]) => event)).toEqual(['same', 'develop'].map((projectKey) => expect.objectContaining({
        type: 'project.ci_head_observed', payload: expect.objectContaining({ projectKey, headSha: 'sha-old', observedAt: '2026-12-27T12:00:00.000Z', lastKnown: true }),
      })));
    } finally {
      keepLastProjectCi(null);
    }
  });

  it('starts the refill also when the last known CI cannot be shown (PAN-7660)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const order: string[] = [];
    await startProjectCiRefillAfterProjectionReady(1, {
      whenReady: async () => { order.push('ready'); }, isPeer: () => false,
      showLast: async () => { order.push('last'); throw new Error('no log'); },
      start: vi.fn(() => { order.push('refill'); return { fillSoon: vi.fn(), stop: vi.fn() }; }),
    });
    expect(order).toEqual(['ready', 'last', 'refill']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  describe('with the plan of the details (PAN-7681)', () => {
    const refill = { fillSoon: vi.fn(), noteGathered: vi.fn(), stop: vi.fn() };
    const start = vi.fn((_ms: number, _deps?: { projects?: () => Array<{ key: string }>; mayAsk?: (key: string) => boolean; onStored?: (key: string) => void }) => refill);
    const begin = () => startProjectCiRefillAfterProjectionReady(1, { whenReady: async () => undefined, showLast: async () => undefined, isPeer: () => false, start });
    beforeEach(() => {
      _resetOpenProjectsForTests();
      for (const mock of [refill.fillSoon, refill.stop, start]) mock.mockClear();
    });
    afterEach(() => { setDetailsPlan(null); });

    it('asks the plan at each call, and may always ask without one', async () => {
      await begin();
      const { mayAsk, onStored } = start.mock.calls[0]![1]!;
      expect(mayAsk!('a')).toBe(true);
      onStored!('a');
      const plan = { mayAskCi: vi.fn(() => false), noteCiStored: vi.fn() };
      setDetailsPlan(plan as unknown as DetailsPlan);
      expect(mayAsk!('a')).toBe(false);
      onStored!('a');
      expect(plan.noteCiStored.mock.calls).toEqual([['a']]);
    });

    it('a quiet project that was green waits for the next pass, unless it is opened; a red one, and one with work, do not (PAN-7623)', async () => {
      vi.useFakeTimers();
      const shown = (conclusion: string, lastKnown = true) => ({ projectKey: 'x', repo: 'o/x', branch: 'main', headSha: 's', suites: { 1: { status: 'completed', conclusion } }, updatedAt: '2026-12-27T12:00:00.000Z', ...(lastKnown ? { lastKnown } : {}) });
      const records: Record<string, object> = { a: shown('success'), b: shown('failure'), c: shown('success'), d: shown('success', false) };
      setProjectCiReader((key) => (records[key] as never) ?? null);
      setDetailsPlan({ mayAskCi: (key: string) => key !== 'b', rankOfProject: ({ path }: { path: string }) => (path === '/c' ? 'work' : 'rest') } as unknown as DetailsPlan);
      try {
        await begin();
        const { mayAsk } = start.mock.calls[0]![1]!;
        const asked = () => ['a', 'b', 'c', 'd'].filter((key) => mayAsk!(key)).join('');
        vi.advanceTimersByTime(2 * 60_000);
        expect(asked()).toBe('bcd');
        expect(start.mock.calls[0]![1]!.projects!().map(({ key }) => key).join('')).toBe('bcad');
        // Once confirmed it waits for its turn like any other.
        records.b = shown('failure', false);
        expect(asked()).toBe('cd');
        records.b = shown('failure');
        delete records.a;
        expect(asked()).toBe('abcd');
        records.a = shown('success');
        withDeliberateLane(() => noteOpenProjects({ page: 'tab', seq: 1, projects: ['a'], used: ['a'] }, Date.now()));
        expect(asked()).toBe('abcd');

        await begin();
        const next = start.mock.calls[1]![1]!;
        expect(next.mayAsk!('a')).toBe(false);
        vi.advanceTimersByTime(15 * 60_000);
        expect(next.mayAsk!('a')).toBe(true);
      } finally {
        setProjectCiReader(() => null);
        vi.useRealTimers();
      }
    });

    // The start of 2026-12-28, 07:20: a CI read was refused at second 126 and made at second 318.
    it('at second 126, with only the places of the pulse left, a red one and an open one are read at once, and a quiet green one waits (PAN-7623)', async () => {
      vi.useFakeTimers();
      const known = (conclusion: string) => ({ repo: 'o/x', branch: 'main', headSha: 'old', suites: { 1: { status: 'completed', conclusion } }, updatedAt: '2026-12-27T12:00:00.000Z', lastKnown: true as const });
      const records: Record<string, object> = { a: known('success'), b: known('failure'), d: known('success') };
      setProjectCiReader((key) => (records[key] as never) ?? null);
      setDetailsPlan({ mayAskCi: () => true, noteCiStored: vi.fn(), rankOfProject: ({ path }: { path: string }) => (path === '/d' ? 'open' : 'rest') } as unknown as DetailsPlan);
      const budget = new GitHubBudget({ startedAt: Date.now() - 6_000, enforced: true, log: () => undefined });
      setGitHubBudgetDoor(budget);
      const unregister = setGitHubLocalState({ defaultBranch: () => ({ value: { sha: 'new', checks: 'success' }, confirmedAt: 1, restored: false }), refresh: async () => undefined } as unknown as GitHubLocalState);
      const stored: string[] = [];
      appended = async ({ payload }) => {
        records[payload.projectKey] = { ...payload, updatedAt: '2026-12-28T12:00:00.000Z' };
        stored.push(payload.projectKey);
        return true;
      };
      const run = { id: 7, head_sha: 'new', status: 'completed', conclusion: 'success', html_url: 'u', updated_at: '2026-12-28T12:00:00Z' };
      const ghApi = (path: string) => gitHubNetworkCall({ caller: 'ci-repair', write: false }, async () => (path.includes('/branches/') ? { commit: { sha: 'new' } } : { workflow_runs: [run] }));
      let refill: { stop: () => void } | null = null;
      try {
        refill = await startProjectCiRefillAfterProjectionReady(15 * 60_000, {
          whenReady: async () => undefined, showLast: async () => undefined, isPeer: () => false,
          start: (ms, deps) => startProjectCiRefill(ms, { ...deps, ghApi, projects: () => deps!.projects!().filter(({ key }) => key !== 'c') }),
        });
        await vi.advanceTimersByTimeAsync(115_000);
        let id = 0;
        while (budget.enter({ id: `1-${id += 1}`, caller: 'issue-poller', class: 'background', from: 'server' }) === null);
        expect(budget.report().automatic).toBe(17);

        await vi.advanceTimersByTimeAsync(6_000);
        expect(stored).toEqual(['b', 'd']);
        expect(records.a).toMatchObject({ lastKnown: true });
        expect(budget.report().automatic).toBe(17);
        expect(budget.report().callers.find(({ caller }) => caller === 'ci-repair')).toMatchObject({ automatic: 0, refused: 0 });

        // Not in the start at all, and in the next pass.
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        expect(stored).toEqual(['b', 'd']);
        await vi.advanceTimersByTimeAsync(12 * 60_000);
        expect(stored).toContain('a');
        // Once confirmed, a read of theirs is a look like any other.
        expect(records.b).not.toHaveProperty('lastKnown');
      } finally {
        refill?.stop();
        unregister();
        setGitHubBudgetDoor(null);
        setProjectCiReader(() => null);
        appended = async () => true;
        vi.useRealTimers();
      }
    });

    it('fills the projects on a page first, then those with work (PAN-7682)', async () => {
      await begin();
      const order = () => start.mock.calls[0]![1]!.projects!().map(({ key }) => key).join('');
      expect(order()).toBe('abcd');
      const ranks: Record<string, string> = { '/b': 'work', '/d': 'open' };
      setDetailsPlan({ rankOfProject: ({ path }: { path: string }) => ranks[path] ?? 'rest' } as unknown as DetailsPlan);
      expect(order()).toBe('dbac');
    });

    it('fills a project that opens, in the lane of the one who opened it, until the stop', async () => {
      const lanes: unknown[] = [];
      refill.fillSoon.mockImplementation((key: string) => { lanes.push([key, currentNetworkLane(), isDeliberate()]); });
      const started = await begin();
      const open = (seq: number, projects: string[], used: string[]) => withDeliberateLane(() => noteOpenProjects({ page: 'tab', seq, projects, used }, Date.now()));
      open(1, ['a', 'b'], ['b']);
      expect(lanes).toEqual([['a', undefined, false], ['b', 'foreground', true]]);
      started!.stop();
      open(2, ['c'], []);
      expect(lanes).toHaveLength(2);
      expect(refill.stop).toHaveBeenCalledTimes(1);
    });
  });

  // PAN-7682: of 5 free places its tickets and lists take 4, and its CI wants 3.
  describe('a project that was never read', () => {
    const refill = { fillSoon: vi.fn(), noteGathered: vi.fn(), stop: vi.fn() };
    beforeEach(async () => {
      _resetOpenProjectsForTests();
      resetProjectScansForTests();
      refill.fillSoon.mockReset();
      refill.noteGathered.mockReset();
      await startProjectCiRefillAfterProjectionReady(1, { whenReady: async () => undefined, showLast: async () => undefined, isPeer: () => false, start: () => refill });
      setDetailsPlan({ lastGoodMs: (path: string) => (path === '/b' ? 1 : null) } as unknown as DetailsPlan);
    });
    afterEach(() => { setDetailsPlan(null); });

    it('has its CI filled once after its first gather when a page opened it by itself, and no lane of another', () => {
      const asPerson: boolean[] = [];
      refill.fillSoon.mockImplementation(() => { asPerson.push(isDeliberate()); });
      noteOpenProjects({ page: 'tab', seq: 1, projects: ['a'] }, Date.now());
      noteProjectScanFailed('/a');
      expect(refill.fillSoon).not.toHaveBeenCalled();
      withDeliberateLane(() => { noteProjectScanEnded('/a'); });
      noteProjectScanEnded('/a');
      noteProjectScanEnded('/c');
      expect(refill.fillSoon.mock.calls).toEqual([['a']]);
      expect(asPerson).toEqual([false]);
      expect(refill.noteGathered.mock.calls).toEqual([['c']]);
    });

    it('has it filled at once when a person used it, as one that was read before always has', () => {
      noteOpenProjects({ page: 'tab', seq: 1, projects: ['a', 'b'], used: ['a'] }, Date.now());
      expect(refill.fillSoon.mock.calls).toEqual([['a'], ['b']]);
    });
  });

  // PAN-3931: a peer shares the primary's event log; the primary runs the refill.
  it('starts no refill in a peer dashboard', async () => {
    const whenReady = vi.fn(async () => undefined);
    const start = vi.fn(() => ({ fillSoon: vi.fn(), stop: vi.fn() }));

    await expect(startProjectCiRefillAfterProjectionReady(15 * 60 * 1000, {
      whenReady,
      start,
      isPeer: () => true,
    })).resolves.toBeNull();
    expect(whenReady).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('releases current and future waiters when the projection is marked ready', async () => {
    let settled = false;
    const waiting = whenEventStoreProjectionReady().then(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);

    markEventStoreProjectionReady();
    await waiting;
    await expect(whenEventStoreProjectionReady()).resolves.toBeUndefined();

    markEventStoreProjectionReady();
    await expect(whenEventStoreProjectionReady()).resolves.toBeUndefined();
  });
});
