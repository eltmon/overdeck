import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitHubQuotaPausedError } from '../../github-quota/pause-gate.js';
import { resetSecondTriesForTests } from '../../github-quota/second-try.js';
import { NetworkPausedError } from '../../network/network-call.js';
import { ciWorkflowMissingAt, keepMissingWorkflows } from '../../ci/project-ci-github.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../github-state/local-state.js';
import type { ProjectConfig } from '../../projects.js';
import { NOTHING_RESTS, setResting } from '../../projects/resting.js';
import {
  createProjectCiFillState,
  fillAllProjectCi,
  fillProjectCiObservation,
  startProjectCiRefill,
} from '../project-ci-fill.js';

type Project = { key: string; config: ProjectConfig };

const project: Project = {
  key: 'overdeck',
  config: {
    name: 'Overdeck',
    path: '/tmp/overdeck',
    github_repo: 'eltmon/overdeck',
    workspace: { default_branch: 'main' },
  },
};

function run(id: number, overrides: Record<string, unknown> = {}) {
  return {
    head_sha: 'sha-current',
    check_suite_id: id,
    status: 'completed',
    conclusion: 'success',
    html_url: `https://github.com/eltmon/overdeck/actions/runs/${id}`,
    updated_at: '2026-08-04T08:10:00.000Z',
    ...overrides,
  };
}

const CI_HEAD_PATH = 'repos/eltmon/overdeck/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=30';

function ghApiWithRuns(pages: unknown[][], heads = ['sha-current', 'sha-current']) {
  let headCall = 0;
  return vi.fn(async (path: string) => {
    if (path === CI_HEAD_PATH) {
      const sha = heads[Math.min(headCall, heads.length - 1)]!;
      headCall += 1;
      return { workflow_runs: [{ head_sha: sha }] };
    }
    const page = Number(new URL(`https://example.test/?${path.split('?')[1]}`).searchParams.get('page'));
    return { workflow_runs: pages[page - 1] ?? [] };
  });
}

describe('fillProjectCiObservation', () => {
  it('anchors the projection to the independently-resolved CI head', async () => {
    const ghApi = ghApiWithRuns([[
      run(101),
      run(99, { head_sha: 'sha-old', conclusion: 'failure' }),
    ]]);

    const observation = await fillProjectCiObservation(project, {
      ghApi,
      now: () => '2026-08-04T08:12:00.000Z',
    });

    expect(ghApi).toHaveBeenNthCalledWith(1, CI_HEAD_PATH);
    expect(ghApi).toHaveBeenNthCalledWith(
      2,
      'repos/eltmon/overdeck/actions/runs?branch=main&head_sha=sha-current&per_page=100&page=1',
    );
    expect(ghApi).toHaveBeenNthCalledWith(3, CI_HEAD_PATH);
    expect(observation).toEqual({
      projectKey: 'overdeck',
      repo: 'eltmon/overdeck',
      branch: 'main',
      headSha: 'sha-current',
      suites: {
        '101': {
          status: 'completed',
          conclusion: 'success',
          htmlUrl: 'https://github.com/eltmon/overdeck/actions/runs/101',
          observedAt: '2026-08-04T08:10:00.000Z',
        },
      },
      observedAt: '2026-08-04T08:12:00.000Z',
    });
  });

  it('paginates until every workflow run for the head has been collected', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => run(index + 1));
    const secondPage = [run(101), run(102)];
    const ghApi = ghApiWithRuns([firstPage, secondPage]);

    const observation = await fillProjectCiObservation(project, { ghApi });

    expect(Object.keys(observation?.suites ?? {})).toHaveLength(102);
    expect(ghApi).toHaveBeenCalledWith(
      'repos/eltmon/overdeck/actions/runs?branch=main&head_sha=sha-current&per_page=100&page=2',
    );
  });

  it('represents a current head with no Actions runs as an empty suite set', async () => {
    const ghApi = ghApiWithRuns([[]]);

    const observation = await fillProjectCiObservation(project, { ghApi });

    expect(observation).toMatchObject({ headSha: 'sha-current', suites: {} });
  });

  it('drops a projection when the CI head advances during pagination', async () => {
    const ghApi = ghApiWithRuns([[run(101)]], ['sha-current', 'sha-new']);

    await expect(fillProjectCiObservation(project, { ghApi })).resolves.toBeNull();
  });

  it("projects the CI head's suites when the branch head is a bookkeeping commit", async () => {
    const ghApi = ghApiWithRuns([[run(101, { head_sha: 'sha-code' })]], ['sha-code', 'sha-code']);

    const observation = await fillProjectCiObservation(project, { ghApi });

    expect(observation).toMatchObject({
      headSha: 'sha-code',
      suites: { '101': expect.objectContaining({ status: 'completed', conclusion: 'success' }) },
    });
  });

  it('returns null when gh api rejects', async () => {
    const ghApi = vi.fn(async () => { throw new Error('not authenticated'); });

    await expect(fillProjectCiObservation(project, { ghApi })).resolves.toBeNull();
  });

  it('returns null without calling gh api when github_repo is unset', async () => {
    const ghApi = ghApiWithRuns([[run(101)]]);
    const projectWithoutRepo: Project = {
      ...project,
      config: { ...project.config, github_repo: undefined },
    };

    await expect(fillProjectCiObservation(projectWithoutRepo, { ghApi })).resolves.toBeNull();
    expect(ghApi).not.toHaveBeenCalled();
  });
});

describe('fillAllProjectCi', () => {
  it('appends one complete head projection per project', async () => {
    const append = vi.fn(async () => true);
    const ghApi = ghApiWithRuns([[run(101), run(102)]]);

    await expect(fillAllProjectCi({ projects: [project], ghApi, append })).resolves.toBe(1);
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      type: 'project.ci_head_observed',
      payload: expect.objectContaining({
        headSha: 'sha-current',
        suites: expect.objectContaining({ '101': expect.any(Object), '102': expect.any(Object) }),
      }),
    }));
  });

  it('emits zero events on a second identical refill', async () => {
    const append = vi.fn(async () => true);
    const state = createProjectCiFillState();
    const now = () => '2026-08-04T08:12:00.000Z';

    await expect(fillAllProjectCi({
      projects: [project],
      ghApi: ghApiWithRuns([[run(101)]]),
      append,
      state,
      now,
    })).resolves.toBe(1);
    await expect(fillAllProjectCi({
      projects: [project],
      ghApi: ghApiWithRuns([[run(101)]]),
      append,
      state,
      now,
    })).resolves.toBe(0);

    expect(append).toHaveBeenCalledTimes(1);
  });

  it('emits a new projection when a suite state changes', async () => {
    const append = vi.fn(async () => true);
    const state = createProjectCiFillState();
    const now = () => '2026-08-04T08:12:00.000Z';

    await fillAllProjectCi({
      projects: [project], ghApi: ghApiWithRuns([[run(101)]]), append, state, now,
    });
    await fillAllProjectCi({
      projects: [project],
      ghApi: ghApiWithRuns([[run(101, { status: 'in_progress', conclusion: null })]]),
      append,
      state,
      now,
    });

    expect(append).toHaveBeenCalledTimes(2);
  });
});

describe('startProjectCiRefill', () => {
  it.each([[1, false, 'once more at the named time'], [2, false, 'after a second refusal only with the next fill'], [2, true, 'until its CI is there, when nobody knows it (PAN-7499)']])('refused %i times by the limit for looks (new: %s), a project is asked about %s, and the others are not (PAN-7668)', async (refusals, isNew) => {
    vi.useFakeTimers();
    const asked: string[] = [];
    let left = refusals;
    const ghApi = vi.fn(async (path: string) => {
      const repo = path.split('/').slice(1, 3).join('/');
      asked.push(repo);
      if (repo === 'o/refused' && left > 0) { left -= 1; throw new NetworkPausedError('api.github.com', 'budget', Date.now() + 50_000); }
      return { workflow_runs: [] };
    });
    const of = (key: string): Project => ({ key, config: { ...project.config, name: key, github_repo: `o/${key}` } });
    const known = { observedAt: '2026-12-27T00:00:00Z' } as never;
    startProjectCiRefill(15 * 60_000, { ghApi, projects: () => [of('refused'), of('other')], ...(isNew ? {} : { knownCi: () => known }) });
    await vi.advanceTimersByTimeAsync(49_000);
    expect(asked.filter((repo) => repo === 'o/refused')).toHaveLength(1);
    const others = asked.filter((repo) => repo === 'o/other').length;
    await vi.advanceTimersByTimeAsync(7_000);
    const second = asked.filter((repo) => repo === 'o/refused').length;
    expect(second).toBeGreaterThan(1);
    if (refusals === 2) expect(second).toBe(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    if (isNew) { expect(asked.filter((repo) => repo === 'o/refused').length).toBeGreaterThan(second); return; }
    expect(asked.filter((repo) => repo === 'o/refused')).toHaveLength(second);
    expect(asked.filter((repo) => repo === 'o/other')).toHaveLength(others);
  });

  it('a project that was gathered for the first time is filled after the first pass, and not before it (PAN-7499)', async () => {
    vi.useFakeTimers();
    const fill = vi.fn(async () => 0);
    const refill = startProjectCiRefill(15 * 60_000, { fill, projects: () => [project], initialDelayMs: 120_000 });
    refill.noteGathered(project.key);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(fill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fill).toHaveBeenCalledTimes(1);
    refill.noteGathered(project.key);
    await vi.advanceTimersByTimeAsync(1);
    expect(fill.mock.calls.at(-1)).toEqual([[project]]);
    refill.stop();
  });

  afterEach(() => {
    resetSecondTriesForTests();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('runs immediately and again after the configured interval', async () => {
    vi.useFakeTimers();
    const fill = vi.fn(async () => 0);
    startProjectCiRefill(15 * 60 * 1000, { fill });

    expect(fill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(fill).toHaveBeenCalledTimes(2);
  });

  it('PAN-4264: delays the first fill by initialDelayMs', async () => {
    vi.useFakeTimers();
    const fill = vi.fn(async () => 0);
    startProjectCiRefill(15 * 60 * 1000, { fill, initialDelayMs: 120_000 });

    expect(fill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(119_999);
    expect(fill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fill).toHaveBeenCalledTimes(1);
  });

  it('contains rejected fills and continues scheduling later ticks', async () => {
    vi.useFakeTimers();
    const fill = vi.fn(async () => { throw new Error('gh unavailable'); });
    const warn = vi.fn();
    startProjectCiRefill(15 * 60 * 1000, { fill, warn });

    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('[overdeck] Project CI fill failed: gh unavailable');
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(fill).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('does not overlap refill sweeps', async () => {
    vi.useFakeTimers();
    let resolveFill!: (value: number) => void;
    const fill = vi.fn(() => new Promise<number>((resolve) => {
      resolveFill = resolve;
    }));
    startProjectCiRefill(15 * 60 * 1000, { fill });

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(fill).toHaveBeenCalledTimes(1);

    resolveFill(0);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(fill).toHaveBeenCalledTimes(2);
  });

  describe('fillSoon (PAN-7681)', () => {
    const of = (key: string): Project => ({ key, config: { ...project.config, name: key, github_repo: `o/${key}` } });
    const projects = () => ['a', 'b', 'c'].map(of);

    it('fills projects that opened during a pass right after it, and drops none', async () => {
      vi.useFakeTimers();
      const passes: Array<string[] | 'all'> = [];
      let end!: (count: number) => void;
      const fill = vi.fn((some?: Project[]) => {
        passes.push(some?.map(({ key }) => key) ?? 'all');
        return new Promise<number>((resolve) => { end = resolve; });
      });
      const refill = startProjectCiRefill(15 * 60_000, { fill, projects });
      refill.fillSoon('a');
      refill.fillSoon('b');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(passes).toEqual(['all']);
      end(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(passes).toEqual(['all', ['a', 'b']]);
      refill.fillSoon('c');
      end(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(passes).toEqual(['all', ['a', 'b'], ['c']]);
      refill.stop();
    });

    it('also not beside those that the limit refused', async () => {
      vi.useFakeTimers();
      const asked: string[] = [];
      let isRefused = true;
      let hold = Promise.resolve();
      const ghApi = vi.fn(async (path: string) => {
        const repo = path.split('/')[2]!;
        asked.push(repo);
        if (repo === 'a' && isRefused) { isRefused = false; throw new NetworkPausedError('api.github.com', 'budget', Date.now() + 50_000); }
        await hold;
        return { workflow_runs: [] };
      });
      const refill = startProjectCiRefill(15 * 60_000, { ghApi, projects });
      await vi.advanceTimersByTimeAsync(40_000);
      asked.length = 0;
      let go!: () => void;
      hold = new Promise((resolve) => { go = resolve; });
      refill.fillSoon('b');
      await vi.advanceTimersByTimeAsync(20_000);
      refill.fillSoon('c');
      go();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(new Set(asked)).toEqual(new Set(['a', 'b', 'c']));
      refill.stop();
    });

    it('nothing runs after the stop, the first pass included', async () => {
      vi.useFakeTimers();
      const fill = vi.fn(async () => 0);
      startProjectCiRefill(15 * 60_000, { fill, initialDelayMs: 120_000 }).stop();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(fill).not.toHaveBeenCalled();
    });
  });

  it('unrefs the interval so it does not keep the process alive', () => {
    const unref = vi.fn();
    const setIntervalFn = vi.fn(() => ({ unref }) as unknown as ReturnType<typeof setInterval>);
    const fill = vi.fn(async () => 0);

    startProjectCiRefill(15 * 60 * 1000, {
      fill,
      setIntervalFn: setIntervalFn as unknown as typeof setInterval,
    });

    expect(unref).toHaveBeenCalledTimes(1);
  });
});

describe('the refill over the local GitHub state (PAN-7396)', () => {
  const branch = { sha: 'sha-current', checks: 'success' };
  const refresh = vi.fn(async () => undefined);
  let known = true;
  let unregister: () => void;
  beforeEach(() => {
    known = true;
    Object.assign(branch, { sha: 'sha-current', checks: 'success', workflows: undefined });
    unregister = setGitHubLocalState({
      defaultBranch: () => (known ? { value: { ...branch }, confirmedAt: 1, restored: false } : null), refresh,
    } as unknown as GitHubLocalState);
  });
  afterEach(() => unregister());

  it('fills once, then only after the branch, its checks or its record moved', async () => {
    const ghApi = ghApiWithRuns([[run(101)]]);
    const append = vi.fn(async () => true);
    const state = createProjectCiFillState();
    let record: { repo: string; branch: string; headSha: string; suites: Record<string, { status: string; conclusion: string | null }> } | null = null;
    const look = () => fillAllProjectCi({ ghApi, append, projects: [project], state, knownCi: () => record });
    await look();
    const once = ghApi.mock.calls.length;
    for (let quarter = 0; quarter < 4; quarter += 1) await look();
    expect(ghApi.mock.calls.length).toBe(once);

    branch.checks = 'failure';
    await look();
    expect(ghApi.mock.calls.length).toBe(2 * once);
    record = { repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-next', suites: { 5: { status: 'queued', conclusion: null } } };
    await look();
    await look();
    expect(ghApi.mock.calls.length).toBe(3 * once);
  });

  describe('while a project may not be asked about (PAN-7681)', () => {
    const stored = vi.fn();
    beforeEach(() => stored.mockReset());

    it('sends nothing when the branch moved, and reads it once in the pass after it may', async () => {
      const ghApi = ghApiWithRuns([[run(101)]]);
      const state = createProjectCiFillState();
      let may = true;
      const look = () => fillAllProjectCi({ ghApi, append: async () => true, projects: [project], state, mayAsk: () => may, onStored: stored });
      await look();
      const once = ghApi.mock.calls.length;
      expect(stored.mock.calls).toEqual([['overdeck']]);
      may = false;
      branch.checks = 'failure';
      await look();
      await look();
      expect(ghApi).toHaveBeenCalledTimes(once);
      may = true;
      await look();
      await look();
      expect(ghApi).toHaveBeenCalledTimes(2 * once);
      expect(stored).toHaveBeenCalledTimes(2);
    });

    it('asks again in the next pass after a read that failed, was refused or could not be stored', async () => {
      const state = createProjectCiFillState();
      const asked = vi.fn();
      const look = (answer: () => Promise<unknown>, append = async () => true) => fillAllProjectCi({
        ghApi: async () => { asked(); return answer(); }, append, projects: [project], state, mayAsk: () => stored.mock.calls.length === 0, onStored: stored,
      });
      await look(async () => { throw new Error('offline'); });
      await look(async () => { throw new NetworkPausedError('api.github.com', 'budget', Date.now()); });
      await look(async () => ({ workflow_runs: [run(101)] }), async () => false);
      expect(stored).not.toHaveBeenCalled();
      asked.mockReset();
      await look(async () => ({ workflow_runs: [run(101)] }));
      expect(asked).toHaveBeenCalled();
      expect(stored).toHaveBeenCalledTimes(1);
    });

    it('shows what events told all the same, which is no read of GitHub', async () => {
      const ghApi = ghApiWithRuns([[run(101)]]);
      const append = vi.fn(async () => true);
      const suitesFromEvents = () => [{ id: '7', status: 'completed', conclusion: 'success', htmlUrl: null, updatedAt: '2026-12-28T12:00:00Z' }];
      await fillAllProjectCi({ ghApi, append, projects: [project], state: createProjectCiFillState(), suitesFromEvents, mayAsk: () => false, onStored: stored });
      expect(append).toHaveBeenCalledTimes(1);
      expect(ghApi).not.toHaveBeenCalled();
      expect(stored).not.toHaveBeenCalled();
    });
  });

  describe('after a restart (PAN-7419)', () => {
    const entries = new Map<string, { mark: string; value: unknown; at: number }>();
    const kept = {
      get: (key: string, mark: string) => (entries.get(key)?.mark === mark ? entries.get(key)! : null),
      set: (key: string, mark: string, value: unknown) => void entries.set(key, { mark, value: JSON.parse(JSON.stringify(value)), at: 0 }),
      delete: (key: string) => void entries.delete(key),
    };
    beforeEach(() => entries.clear());
    it('fills nothing whose branch did not move', async () => {
      expect(await callsAfterRestart({})).toBe(0);
      entries.clear();
      expect(await callsAfterRestart({}, { meanwhile: () => { branch.sha = 'sha-new'; } })).toBeGreaterThan(0);
    });

    async function callsAfterRestart(runs: Parameters<typeof run>[1], options: { stored?: boolean; meanwhile?: () => void } = {}): Promise<number> {
      const fill = (ghApi: ReturnType<typeof ghApiWithRuns>, stored: boolean) =>
        fillAllProjectCi({ ghApi, append: async () => stored, projects: [project], state: createProjectCiFillState(kept) });
      await fill(ghApiWithRuns([[run(101, runs)]]), options.stored ?? true);
      options.meanwhile?.();
      const ghApi = ghApiWithRuns([[run(101, runs)]]);
      await fill(ghApi, true);
      return ghApi.mock.calls.length;
    }

    it('fills again what was unfinished, and what the dashboard could not store', async () => {
      expect(await callsAfterRestart({ status: 'in_progress', conclusion: null })).toBeGreaterThan(0);
      expect(await callsAfterRestart({}, { stored: false })).toBeGreaterThan(0);
    });

    it('fills a red again only when the checks of the commit do not say failure too (PAN-7437)', async () => {
      expect(await callsAfterRestart({ conclusion: 'failure' })).toBeGreaterThan(0);
      branch.checks = 'failure';
      expect(await callsAfterRestart({ conclusion: 'failure' })).toBe(0);
    });

    it('restores a kept record also while the project may not be asked about (PAN-7681)', async () => {
      await fillAllProjectCi({ ghApi: ghApiWithRuns([[run(101)]]), append: async () => true, projects: [project], state: createProjectCiFillState(kept) });
      const ghApi = ghApiWithRuns([[run(101)]]);
      const append = vi.fn(async () => true);
      await fillAllProjectCi({ ghApi, append, projects: [project], state: createProjectCiFillState(kept), mayAsk: () => false });
      expect(append).toHaveBeenCalledTimes(1);
      expect(ghApi).not.toHaveBeenCalled();
    });

    it('reads again what the dashboard could not store, also without a restart (PAN-7437)', async () => {
      const append = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
      const state = createProjectCiFillState(kept);
      const look = () => fillAllProjectCi({ ghApi: ghApiWithRuns([[run(101)]]), append, projects: [project], state });
      expect([await look(), await look(), await look()]).toEqual([0, 1, 0]);
    });

    it('appends the kept observation until the dashboard has stored it (PAN-7437)', async () => {
      await fillAllProjectCi({ ghApi: ghApiWithRuns([[run(101)]]), append: async () => true, projects: [project], state: createProjectCiFillState(kept) });
      const ghApi = ghApiWithRuns([[run(101)]]);
      const append = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
      const state = createProjectCiFillState(kept);
      const look = () => fillAllProjectCi({ ghApi, append, projects: [project], state });
      expect([await look(), await look(), await look()]).toEqual([0, 1, 0]);
      expect(append).toHaveBeenCalledTimes(2);
      expect(ghApi).not.toHaveBeenCalled();
    });

    it.each([
      ['repository', { github_repo: 'eltmon/other' }], ['default branch', { workspace: { default_branch: 'trunk' } }],
    ])('ignores what was kept for another %s (PAN-7437)', async (_, config) => {
      await fillAllProjectCi({ ghApi: ghApiWithRuns([[run(101)]]), append: async () => true, projects: [project], state: createProjectCiFillState(kept) });
      const append = vi.fn(async () => true);
      const ghApi = vi.fn(async () => { throw new Error('offline'); });
      await fillAllProjectCi({ ghApi, append, projects: [{ ...project, config: { ...project.config, ...config } }], state: createProjectCiFillState(kept) });
      expect(append).not.toHaveBeenCalled();
      expect(ghApi).toHaveBeenCalled();
    });

    it.each(['the checks', 'the record'])('appends and keeps nothing when %s changed while it was read (PAN-7437)', async (what) => {
      let record: { repo: string; branch: string; headSha: string; suites: Record<string, { status: string; conclusion: string | null }> } | null = null;
      const answers = ghApiWithRuns([[run(101)]]);
      const ghApi = vi.fn(async (path: string) => {
        if (what === 'the checks') branch.checks = 'pending';
        else record = { repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-next', suites: {} };
        return answers(path);
      });
      const append = vi.fn(async () => true);
      await fillAllProjectCi({ ghApi, append, projects: [project], state: createProjectCiFillState(kept), knownCi: () => record });
      expect(ghApi).toHaveBeenCalledTimes(2);
      expect(append).not.toHaveBeenCalled();
      expect(entries.size).toBe(0);
    });

    it('keeps nothing without a local state, and looks up the CI head a second time (PAN-7437)', async () => {
      unregister();
      const ghApi = ghApiWithRuns([[run(101)]]);
      const append = vi.fn(async () => true);
      await fillAllProjectCi({ ghApi, append, projects: [project], state: createProjectCiFillState(kept) });
      expect(ghApi.mock.calls.filter(([path]) => path === CI_HEAD_PATH)).toHaveLength(2);
      expect(append).toHaveBeenCalledTimes(1);
      expect(entries.size).toBe(0);
    });

    describe('a missing workflow (PAN-7437)', () => {
      beforeEach(() => keepMissingWorkflows(kept));
      afterEach(() => keepMissingWorkflows(null));
      const failing = (error: Error) => fillAllProjectCi({ ghApi: async () => { throw error; }, append: async () => true, projects: [project] });

      it('takes the head of the branch from the pulse when that one names the workflows (PAN-7546)', async () => {
        const asked = async (local: object, knownCi?: () => never) => {
          Object.assign(branch, { sha: 'sha-moved', workflows: undefined }, local);
          const paths: string[] = [];
          const ghApi = async (path: string) => {
            paths.push(path.includes('/branches/') ? 'branch' : path.includes('/workflows/') ? 'workflow' : new URL(`x:${path}`).searchParams.get('head_sha')!);
            return path.includes('/branches/') ? { commit: { sha: 'sha-moved' } } : { workflow_runs: [] };
          };
          const append = vi.fn(async (_event: unknown) => true);
          await fillAllProjectCi({ ghApi, append, projects: [project], state: createProjectCiFillState(kept), ...(knownCi ? { knownCi } : {}) });
          expect(append).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ headSha: 'sha-moved', suites: {} }) }));
          return paths;
        };
        Object.assign(branch, { workflows: null });
        await failing(Object.assign(new Error('Command failed: gh api'), { stderr: 'gh: Not Found (HTTP 404)' }));
        expect(await asked({ workflows: null })).toEqual(['sha-moved']);
        // A webhook wrote a record: it may know a newer head.
        const record = { repo: 'eltmon/overdeck', branch: 'main', headSha: 'sha-older', suites: {} };
        expect(await asked({ workflows: null }, () => record as never)).toEqual(['branch', 'sha-moved']);
        // The pulse does not say whose head it is: the CI of the project may run on another branch.
        entries.clear();
        Object.assign(branch, { workflows: undefined });
        await failing(Object.assign(new Error('Command failed: gh api'), { stderr: 'gh: Not Found (HTTP 404)' }));
        expect(await asked({})).toEqual(['branch', 'sha-moved']);
      });

      it('takes it also when the record is the one that it wrote itself, and not when a message brought another (PAN-7623)', async () => {
        await failing(Object.assign(new Error('Command failed: gh api'), { stderr: 'gh: Not Found (HTTP 404)' }));
        Object.assign(branch, { sha: 'sha-1', workflows: null });
        await failing(Object.assign(new Error('Command failed: gh api'), { stderr: 'gh: Not Found (HTTP 404)' }));
        let record: { headSha: string } | null = null;
        const paths: string[] = [];
        const ghApi = async (path: string) => {
          paths.push(path.includes('/branches/') ? 'branch' : new URL(`x:${path}`).searchParams.get('head_sha')!);
          return path.includes('/branches/') ? { commit: { sha: branch.sha } } : { workflow_runs: [] };
        };
        const state = createProjectCiFillState(kept);
        const look = async () => {
          paths.length = 0;
          await fillAllProjectCi({ ghApi, projects: [project], state, knownCi: () => record as never, append: (async ({ payload }: { payload: { headSha: string } }) => { record = payload; return true; }) as never });
          return [...paths];
        };
        expect(await look()).toEqual(['sha-1']);
        branch.sha = 'sha-2';
        expect(await look()).toEqual(['sha-2']);
        record = { ...record!, headSha: 'from-a-message' };
        branch.sha = 'sha-3';
        expect(await look()).toEqual(['branch', 'sha-3']);
      });

      it('is remembered for the commit after a 404', async () => {
        await failing(Object.assign(new Error('Command failed: gh api'), { stderr: 'gh: Not Found (HTTP 404)' }));
        expect(ciWorkflowMissingAt('Eltmon/Overdeck', 'sha-current')).toBe(true);
        expect(ciWorkflowMissingAt('eltmon/overdeck', 'sha-new')).toBe(false);
      });

      it.each([
        ['HTTP 403', new Error('gh: Forbidden (HTTP 403)')],
        // Its text may name an earlier answer.
        ['a quota refusal', Object.assign(new GitHubQuotaPausedError({ pool: 'user', bucket: 'core', kind: 'primary', until: '2026-12-26T13:00:00Z' } as ConstructorParameters<typeof GitHubQuotaPausedError>[0]), { stderr: 'gh: Not Found (HTTP 404)' })],
        ['a lost connection', Object.assign(new Error('Command failed: gh'), { stderr: 'error connecting to api.github.com\ncheck your internet connection' })],
      ])('is not remembered after %s', async (_, error) => {
        await failing(error);
        expect(entries.size).toBe(0);
      });
    });
  });

  it('fills again while a suite is unfinished', async () => {
    const ghApi = ghApiWithRuns([[run(101, { status: 'in_progress', conclusion: null })]]);
    const state = createProjectCiFillState();
    for (let quarter = 0; quarter < 3; quarter += 1) await fillAllProjectCi({ ghApi, append: async () => true, projects: [project], state });
    // Two reads each: the local state says whether the CI head moved meanwhile (PAN-7437).
    expect(ghApi.mock.calls.length).toBe(6);
  });

  it('asks for a pulse and reads nothing while the branch is not known', async () => {
    known = false;
    const ghApi = ghApiWithRuns([[run(101)]]);
    expect(await fillAllProjectCi({ ghApi, append: async () => true, projects: [project] })).toBe(0);
    expect(ghApi).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledWith({ repository: 'eltmon/overdeck' });
  });
});

it('the refill leaves out the projects that rest (PAN-7684)', async () => {
  vi.useFakeTimers();
  setResting({ projects: ['resting'], repositories: [], linear: false }, 24 * 60 * 60_000);
  try {
    const asked = new Set<string>();
    const ghApi = vi.fn(async (path: string) => {
      asked.add(path.split('/').slice(1, 3).join('/'));
      return { workflow_runs: [] };
    });
    const of = (key: string): Project => ({ key, config: { ...project.config, name: key, github_repo: `o/${key}` } });
    startProjectCiRefill(15 * 60_000, { ghApi, projects: () => [of('resting'), of('awake')] });
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect([...asked]).toEqual(['o/awake']);
    setResting(NOTHING_RESTS, 0);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect([...asked]).toEqual(['o/awake', 'o/resting']);
  } finally {
    setResting(NOTHING_RESTS, 0);
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

describe('red ones that nobody confirmed since the start (PAN-7623)', () => {
  const of = (key: string): Project => ({ key, config: { name: key, path: `/tmp/${key}`, github_repo: `o/${key}` } });
  const failed = (id: number) => ({ [id]: { status: 'completed', conclusion: 'failure', htmlUrl: 'u', observedAt: '2026-12-28T00:00:00Z' } });
  let heads: Record<string, string>;
  let unregister: () => void;
  beforeEach(() => {
    heads = { a: 'a1', b: 'b1' };
    unregister = setGitHubLocalState({
      defaultBranch: (repo: string) => ({ value: { sha: heads[repo.slice(2)], checks: 'failure' }, confirmedAt: 1, restored: false }), refresh: async () => undefined,
    } as unknown as GitHubLocalState);
  });
  afterEach(() => unregister());

  const single = () => vi.fn(async (path: string) => {
    const sha = heads[path.split('/')[2]!]!;
    return { workflow_runs: [run(1, { head_sha: sha, conclusion: 'failure' })] };
  });
  const fill = (over: Partial<Parameters<typeof fillAllProjectCi>[0]>) => {
    const stored: Array<[string, string]> = [];
    const append = async ({ payload }: { payload: { projectKey: string; headSha: string } }) => { stored.push([payload.projectKey, payload.headSha]); return true; };
    return fillAllProjectCi({ projects: [of('a'), of('b')], waitsFor: () => 'red', append: append as never, ...over }).then(() => stored);
  };

  it('are asked about together, and a project of the answer needs no request of its own', async () => {
    const ghApi = single();
    const askTogether = vi.fn(async () => [{ headSha: 'a1', suites: failed(1) }, { headSha: 'b1', suites: failed(2) }]);
    expect(await fill({ ghApi, askTogether })).toEqual([['a', 'a1'], ['b', 'b1']]);
    expect(askTogether).toHaveBeenCalledTimes(1);
    expect(ghApi).not.toHaveBeenCalled();
  });

  it('a project whose main moved after the question is read by itself', async () => {
    const ghApi = single();
    const stored: string[] = [];
    await fill({
      ghApi, askTogether: async () => [{ headSha: 'a1', suites: failed(1) }, { headSha: 'b1', suites: failed(2) }],
      append: (async ({ payload }: { payload: { headSha: string } }) => { stored.push(payload.headSha); heads.b = 'b2'; return true; }) as never,
    });
    expect(stored).toEqual(['a1', 'b2']);
  });

  it('one that the question does not answer is read by itself, and is not put into the next question', async () => {
    const [ghApi, state] = [single(), createProjectCiFillState()];
    const askTogether = vi.fn(async (branches: readonly unknown[]) => branches.map((_, index) => (index === 0 ? null : { headSha: 'b1', suites: failed(2) })));
    expect(await fill({ ghApi, askTogether, state })).toEqual([['a', 'a1'], ['b', 'b1']]);
    heads.a = 'a2';
    expect(await fill({ ghApi, askTogether, state })).toEqual([['a', 'a2']]);
    expect(askTogether).toHaveBeenCalledTimes(1);
  });

  it('when the question was not sent, nobody is read one by one, and the next pass asks together again', async () => {
    const [ghApi, state, onError] = [single(), createProjectCiFillState(), vi.fn()];
    const offline = new NetworkPausedError('api.github.com', 'offline', Date.now() + 60_000);
    expect(await fill({ ghApi, state, onError, askTogether: async () => { throw offline; } })).toEqual([]);
    expect(onError.mock.calls).toEqual([['a', offline], ['b', offline]]);
    expect(ghApi).not.toHaveBeenCalled();
    expect(await fill({ ghApi, state, askTogether: async () => [{ headSha: 'a1', suites: failed(1) }, { headSha: 'b1', suites: failed(2) }] })).toHaveLength(2);
    expect(ghApi).not.toHaveBeenCalled();
  });
});
