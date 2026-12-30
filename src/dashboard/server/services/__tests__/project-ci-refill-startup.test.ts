import { mainRunsChanged } from '../../../../lib/ci/main-runs.js';
import { addToWireTally } from '../../../../lib/network/wire-count.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/projects/project-key.js', () => ({ findProjectKeyByPath: (path: string) => path.slice(1) }));
const github = vi.hoisted(() => ({ answer: null as ((path: string) => Promise<unknown>) | null }));
vi.mock('../../../../lib/ci/project-ci-github.js', async (original) => {
  const real = await original<typeof import('../../../../lib/ci/project-ci-github.js')>();
  return { ...real, projectCiGhApi: (path: string) => (github.answer ?? real.projectCiGhApi)(path) };
});
vi.mock('../../../../lib/overdeck/project-personal.js', () => ({
  listProjectPersonal: () => {
    if (personal.isUnreadable) throw new Error('database is locked');
    return personal.rows;
  },
  onProjectsStarred: (listener: (keys: readonly string[]) => void) => {
    personal.listeners.add(listener);
    return () => { personal.listeners.delete(listener); };
  },
}));
const personal = vi.hoisted(() => ({
  rows: [] as Array<{ key: string; lastUsedAtMs: number; starredAtMs?: number | null }>,
  isUnreadable: false,
  listeners: new Set<(keys: readonly string[]) => void>(),
}));
const ofOthers = vi.hoisted(() => new Set<string>());
vi.mock('../project-repositories.js', async (original) => ({ ...await original<object>(), isProjectOfOthers: (key: string) => ofOthers.has(key) }));
vi.mock('../../../../lib/projects.js', async (original) => ({ ...await original<object>(), listProjectsSync: () => registered }));
const registered = ['a', 'b', 'c', 'd'].map((key) => ({ key, config: { name: key, path: `/${key}`, github_repo: `o/${key}` } }));

vi.mock('../../../../lib/activity-logger.js', async (original) => ({ ...await original<object>(), appendDomainEventAsync: (event: never) => appended(event) }));
let appended: (event: { payload: { projectKey: string; headSha: string } }) => Promise<boolean> = async () => true;

import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { GitHubBudget, setGitHubBudgetDoor } from '../../../../lib/github-quota/budget.js';
import { withGitHubEvent } from '../../../../lib/github-quota/event.js';
import { resetSecondTriesForTests } from '../../../../lib/github-quota/second-try.js';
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
    expect(start).toHaveBeenCalledWith(15 * 60 * 1000, { initialDelayMs: 120_000, knownCi: expect.any(Function), ciHead: expect.any(Function), suitesFromEvents: expect.any(Function), mayAsk: expect.any(Function), waitsFor: expect.any(Function), onStored: expect.any(Function), projects: expect.any(Function) });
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
      // The refills of earlier tests were not stopped.
      personal.listeners.clear();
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

    describe('at second 126, with only the places of the pulse left (PAN-7623)', () => {
      const known = (conclusion: string) => ({ repo: 'o/x', branch: 'main', headSha: 'old', suites: { 1: { status: 'completed', conclusion } }, updatedAt: '2026-12-27T12:00:00.000Z', lastKnown: true as const });
      const before = [...registered];
      let records: Record<string, object>;
      let stored: string[];
      /** Every request about the CI of a project that went out. */
      let sent: string[];
      /** Those of them in the lane of a person, which have no limit. */
      let askedFor: string[];
      let budget: GitHubBudget;
      let refill: { stop: () => void } | null;
      let unregister: () => void;
      /** Gathered since their CI was read, so they may be asked about. */
      let gathered: Set<string>;
      /** Whose main the pulse has not named yet. */
      let unnamed: Set<string>;
      let listeners: Set<(repositories: readonly string[]) => void>;
      const tell = (repositories: string[]) => { for (const listener of listeners) listener(repositories); };
      /** One answer of the pulse. */
      const name = (...keys: string[]) => {
        for (const project of keys) unnamed.delete(`o/${project}`);
        tell(keys.map((project) => `o/${project}`));
      };
      beforeEach(() => {
        vi.useFakeTimers();
        [gathered, unnamed, listeners] = [new Set(), new Set(), new Set()];
        [stored, sent, askedFor, refill] = [[], [], [], null];
        setProjectCiReader((key) => (records[key] as never) ?? null);
        budget = new GitHubBudget({ startedAt: Date.now() - 6_000, enforced: true, log: () => undefined });
        setGitHubBudgetDoor(budget);
        unregister = setGitHubLocalState({
          defaultBranch: (repo: string) => (unnamed.has(repo) ? null : { value: { sha: 'new', checks: 'failure' }, confirmedAt: 1, restored: false }), refresh: async () => undefined,
          onChange: (listener: (repositories: readonly string[]) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
        } as unknown as GitHubLocalState);
        appended = async ({ payload }) => {
          records[payload.projectKey] = { ...payload, updatedAt: '2026-12-28T12:00:00.000Z' };
          stored.push(payload.projectKey);
          return true;
        };
      });
      afterEach(() => {
        refill?.stop();
        unregister();
        resetSecondTriesForTests();
        setGitHubBudgetDoor(null);
        setProjectCiReader(() => null);
        appended = async () => true;
        for (const { config } of registered) mainRunsChanged(config.github_repo!, 'main');
        registered.splice(0, registered.length, ...before);
        personal.rows = [];
        ofOthers.clear();
        github.answer = null;
        vi.useRealTimers();
      });

      /** Until second 121 of the server's process; the last places for looks went at 121 to others. */
      const startWith = async ({ open, isQuestionAnswered = true, work = null }: { open: string; isQuestionAnswered?: boolean; work?: string | null }) => {
        setDetailsPlan({ mayAskCi: (key: string) => key === work || gathered.has(key), noteCiStored: vi.fn(), rankOfProject: ({ path }: { path: string }) => (path === `/${open}` ? 'open' : path === `/${work}` ? 'work' : 'rest') } as unknown as DetailsPlan);
        const ask = <T>(what: string, answer: () => T) => gitHubNetworkCall({ caller: 'ci-repair', write: false }, async () => {
          sent.push(what);
          if (isDeliberate()) askedFor.push(what);
          // As the transport does it: without this the limit gives the place back.
          addToWireTally({ requests: 1, connections: 0, estimated: false });
          return answer();
        });
        const run = { id: 7, check_suite_id: 7, head_sha: 'new', status: 'completed', conclusion: 'failure', html_url: 'u', updated_at: '2026-12-28T12:00:00Z' };
        // Under the real reader, which keeps the CI commit of a project for the next try.
        github.answer = (path) => ask(path.split('/')[2]!, () => ({ workflow_runs: [run] }));
        refill = await startProjectCiRefillAfterProjectionReady(15 * 60_000, {
          whenReady: async () => undefined, showLast: async () => undefined, isPeer: () => false,
          start: (ms, deps) => startProjectCiRefill(ms, {
            ...deps,
            mayAsk: (key) => key === open || deps!.mayAsk!(key),
            askTogether: (branches) => ask(`${branches.length} together`, () => {
              if (!isQuestionAnswered) throw new Error('Resource limits for this query exceeded.');
              return branches.map(() => ({ headSha: 'new', suites: { 7: { status: 'completed', conclusion: 'failure', htmlUrl: 'u', observedAt: run.updated_at } } }));
            }),
          }),
        });
        await vi.advanceTimersByTimeAsync(115_000);
        let id = 0;
        while (budget.enter({ id: `1-${id += 1}`, caller: 'issue-poller', class: 'background', from: 'server' }) === null);
        expect(budget.report().automatic).toBe(17);
        await vi.advanceTimersByTimeAsync(6_000);
      };
      const refused = () => budget.report().callers.find(({ caller }) => caller === 'ci-repair')?.refused ?? 0;

      // The start of 2026-12-28, 07:20: a CI read was refused at second 126 and made at second 318.
      it('a red one and an open one are read at once, and a quiet green one is not asked about in the start', async () => {
        records = { a: known('success'), b: known('failure'), d: known('success') };
        registered.splice(0, registered.length, ...before.filter(({ key }) => key !== 'c'));
        await startWith({ open: 'd' });
        expect(stored.sort()).toEqual(['b', 'd']);
        expect(records.a).toMatchObject({ lastKnown: true });
        expect([budget.report().automatic, refused()]).toEqual([17, 0]);
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        expect(stored).toEqual(['b', 'd']);
      });

      it('a last known red of a project of others brings no question in the start (PAN-8099)', async () => {
        records = { a: known('success'), b: known('failure'), d: known('success') };
        registered.splice(0, registered.length, ...before.filter(({ key }) => key !== 'c'));
        ofOthers.add('b');
        await startWith({ open: 'd' });
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        expect(sent.filter((what) => what !== 'd')).toEqual([]);
        expect(stored).toEqual(['d']);
        expect(records.b).toMatchObject({ lastKnown: true });
      });

      describe('when the pulse names main only after the pass (PAN-7800)', () => {
        /** `a` has work and passes, so it may be asked about, but nobody waits for it. */
        const start = async () => {
          registered.splice(0, registered.length, ...['a', 'b', 'c', 'd', 'e'].map((project) => ({ key: project, config: { name: project, path: `/${project}`, github_repo: `o/${project}` } })));
          records = { a: known('success'), b: known('failure'), c: known('failure'), d: known('success'), e: known('failure') };
          unnamed = new Set(['o/a', 'o/b', 'o/c', 'o/d']);
          await startWith({ open: 'd', work: 'a' });
          expect(stored).toEqual(['e']);
        };

        it("asks at once about the red ones and the open one, the red ones together, and not about a green one, also when a person's action brings the names", async () => {
          await start();
          sent = [];
          withDeliberateLane(() => name('a', 'b', 'c', 'd'));
          await vi.advanceTimersByTimeAsync(0);
          expect([...stored].sort()).toEqual(['b', 'c', 'd', 'e']);
          expect(sent.filter((what) => what !== 'd')).toEqual(['2 together']);
          expect(askedFor).toEqual([]);
          expect([budget.report().automatic, refused()]).toEqual([17, 0]);
        });

        it('is a look also when the work of a ticket brings the names', async () => {
          await start();
          const { work } = budget.report();
          let isDone!: () => void;
          const ended = withGitHubEvent('issue-write', 'PAN-1', async () => {
            name('b', 'c');
            await new Promise<void>((resolve) => { isDone = resolve; });
          });
          await vi.advanceTimersByTimeAsync(0);
          expect(stored).toEqual(['e', 'b', 'c']);
          expect(budget.report().work).toBe(work);
          isDone();
          await ended;
        });

        it('waits for the main of each, and a later change of the repository brings no question', async () => {
          await start();
          tell(['o/b', 'o/c']);
          name('b');
          await vi.advanceTimersByTimeAsync(0);
          expect(stored).toEqual(['e', 'b']);
          sent = [];
          // Confirmed, it is a look like any other: the next pass takes it along.
          records.b = known('failure');
          tell(['o/b']);
          await vi.advanceTimersByTimeAsync(60_000);
          expect(sent).toEqual([]);
          name('c');
          await vi.advanceTimersByTimeAsync(0);
          expect(stored).toEqual(['e', 'b', 'c']);
        });

        it('listens only while a project is missing, and not after the stop', async () => {
          await start();
          expect(listeners.size).toBe(1);
          name('a', 'b', 'c', 'd');
          expect(listeners.size).toBe(0);
          await vi.advanceTimersByTimeAsync(0);
          unnamed = new Set(['o/b']);
          await vi.advanceTimersByTimeAsync(16 * 60_000);
          expect(listeners.size).toBe(1);
          refill!.stop();
          expect(listeners.size).toBe(0);
        });
      });

      describe('with 100 projects, 40 of them red after a night', () => {
        const key = (index: number) => `p${String(index).padStart(2, '0')}`;
        const reds = Array.from({ length: 40 }, (_, index) => key(index * 2));
        /** The red one with the highest number was used last. */
        const lastUsedFirst = [...reds].reverse();
        beforeEach(() => {
          registered.splice(0, registered.length, ...Array.from({ length: 100 }, (_, index) => ({ key: key(index), config: { name: key(index), path: `/${key(index)}`, github_repo: `o/${key(index)}` } })));
          records = Object.fromEntries(registered.map((project) => [project.key, known(reds.includes(project.key) ? 'failure' : 'success')]));
          personal.rows = reds.map((red, index) => ({ key: red, lastUsedAtMs: index + 1 }));
        });

        it('three questions pass, for the 30 that were used last, and the open project; the other 10 come together when a place is free', async () => {
          await startWith({ open: 'p99' });
          expect(sent.filter((what) => what.endsWith('together'))).toEqual(['10 together', '10 together', '10 together']);
          expect(sent.filter((what) => !what.endsWith('together') && what !== 'p99')).toEqual([]);
          expect(stored.filter((project) => project !== 'p99')).toEqual(lastUsedFirst.slice(0, 30));
          expect(stored).toContain('p99');
          expect(records[lastUsedFirst[30]!]).toMatchObject({ lastKnown: true });
          expect([budget.report().automatic, refused()]).toEqual([17, 1]);

          // The start ends at second 300, and the first place after it is for the pulse.
          await vi.advanceTimersByTimeAsync(200_000);
          expect(sent.filter((what) => what.endsWith('together'))).toHaveLength(4);
          expect(new Set(stored)).toEqual(new Set([...reds, 'p99']));
        });

        it('no more than three questions pass when all are named late (PAN-7800)', async () => {
          unnamed = new Set(reds.map((red) => `o/${red}`));
          await startWith({ open: 'p99' });
          expect(stored).toEqual(['p99']);
          name(...reds);
          await vi.advanceTimersByTimeAsync(0);
          expect(sent.filter((what) => what.endsWith('together'))).toEqual(['10 together', '10 together', '10 together']);
          expect(stored).toEqual(['p99', ...lastUsedFirst.slice(0, 30)]);
          expect([budget.report().automatic, refused()]).toEqual([17, 1]);
        });

        it('they stay looks when a person opens a project in the same moment, and that one is asked for (PAN-7800)', async () => {
          unnamed = new Set(reds.map((red) => `o/${red}`));
          await startWith({ open: 'p99' });
          // A pass runs, so all that follows waits for it.
          let isRead: (() => void) | undefined;
          const answer = github.answer!;
          github.answer = async (path) => {
            if (!isRead) await new Promise<void>((resolve) => { isRead = resolve; });
            return answer(path);
          };
          const open = (project: string) => withDeliberateLane(() => noteOpenProjects({ page: 'tab', seq: Date.now(), projects: [project], used: [project] }, Date.now()));
          gathered = new Set(['p97', 'p01']);
          open('p97');
          await vi.advanceTimersByTimeAsync(1);
          open('p01');
          name(...reds);
          [sent, askedFor] = [[], []];
          isRead!();
          await vi.advanceTimersByTimeAsync(0);
          expect(sent.filter((what) => what.endsWith('together'))).toEqual(['10 together', '10 together', '10 together']);
          expect(new Set(askedFor)).toEqual(new Set(['p97', 'p01']));
        });

        it('when GitHub does not answer the question for many, one question together and two projects alone pass, and nobody storms the limit', async () => {
          await startWith({ open: 'p99', isQuestionAnswered: false });
          const red = sent.filter((what) => what !== 'p99');
          expect(red[0]).toBe('10 together');
          expect(new Set(red.slice(1))).toEqual(new Set(lastUsedFirst.slice(0, 2)));
          expect(stored.sort()).toEqual([...lastUsedFirst.slice(0, 2), 'p99'].sort());
          expect(refused()).toBe(1);

          // Afterwards they take the places that come free, and then it is quiet.
          await vi.advanceTimersByTimeAsync(11 * 60_000);
          expect(new Set(stored)).toEqual(new Set([...reds, 'p99']));
          const all = sent.length;
          // Four questions together, and two requests for each project.
          expect(all).toBe(4 + 2 * 41);
          await vi.advanceTimersByTimeAsync(3 * 60_000);
          expect(sent).toHaveLength(all);
        });
      });
    });

    it('reads the CI of main of a project of others only with a star or on a page, and at once when that begins (PAN-8099)', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      personal.rows = [{ key: 'c', lastUsedAtMs: 1, starredAtMs: 5 }, { key: 'b', lastUsedAtMs: 2, starredAtMs: null }];
      for (const key of ['b', 'c', 'd']) ofOthers.add(key);
      try {
        const started = await begin();
        const passes = () => start.mock.calls[0]![1]!.projects!().map(({ key }) => key).sort().join('');
        expect(passes()).toBe('ac');

        withDeliberateLane(() => noteOpenProjects({ page: 'tab', seq: 1, projects: ['d'], used: ['d'] }, Date.now()));
        expect(refill.fillSoon.mock.calls).toEqual([['d']]);
        expect(passes()).toBe('acd');

        refill.fillSoon.mockClear();
        personal.rows = [...personal.rows.slice(0, 1), { key: 'b', lastUsedAtMs: 2, starredAtMs: 9 }];
        for (const listener of personal.listeners) listener(['a', 'b']);
        // A star on an own project changes nothing: it is read anyway.
        expect(refill.fillSoon.mock.calls).toEqual([['b']]);
        expect(passes()).toBe('abcd');

        personal.rows = [];
        personal.isUnreadable = true;
        expect(passes()).toBe('abcd');

        started!.stop();
        expect(personal.listeners.size).toBe(0);
      } finally {
        personal.rows = [];
        personal.isUnreadable = false;
        ofOthers.clear();
        warn.mockRestore();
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
