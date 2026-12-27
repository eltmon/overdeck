/**
 * PAN-7437: the CI record of each project over restarts, and what a start reads
 * for it. The real reader over a simulated GitHub, the real CI fill and red-main
 * look, the real kept file, and the record as the real event reducer builds it.
 * Record and event log start empty in each life, as in the dashboard.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEvent, INITIAL_READ_MODEL_STATE, type DomainEvent, type ProjectCiSnapshot, type ReadModelState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keepWatchedCi, resetRedMainWatchForTests, watchCi, watchedCiHead } from '../../../dashboard/server/services/red-main-watch.js';
import { keepMissingWorkflows } from '../../ci/project-ci-github.js';
import { readMainCiState } from '../../ci/red-main.js';
import { KeptAnswers } from '../../kept-answers.js';
import { createProjectCiFillState, fillAllProjectCi } from '../../overdeck/project-ci-fill.js';
import { startLocalReader } from './local-reader-world.js';
import { SimulatedGitHub } from './simulated-github.js';

const MINUTE = 60_000;
const OLD = '2026-12-01T09:00:00Z';

interface Run { id: number; sha: string; status: string; conclusion: string | null; created?: string }
interface Ci {
  /** Whether the repository has a `ci.yml`. */
  workflow: boolean;
  /** Runs of the default branch, newest first. */
  runs: Run[];
}
const run = (id: number, sha: string, conclusion: string | null = 'success', status = 'completed'): Run => ({ id, sha, status, conclusion });

let dir: string;
let github: SimulatedGitHub;
let ci: Map<string, Ci>;
/** Makes a read of the Actions API fail, or changes the world while it is on its way. */
let onRead: ((path: string, repository: string) => void) | null;

/** 11 projects that nobody pushes to: r1 to r4 green, r5 red, r6 to r10 without `ci.yml` and checks, r11 without `ci.yml` but green. */
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-26T00:30:00Z') });
  dir = mkdtempSync(join(tmpdir(), 'main-ci-restart-'));
  github = new SimulatedGitHub();
  ci = new Map();
  onRead = null;
  for (let i = 1; i <= 11; i += 1) {
    const rollup = i === 5 ? 'FAILURE' : i >= 6 && i <= 10 ? null : 'SUCCESS';
    github.add(`acme/r${i}`, { head: { sha: 'main-1', rollup } });
    ci.set(`acme/r${i}`, { workflow: i <= 5, runs: i <= 5 ? [run(i, 'main-1', i === 5 ? 'failure' : 'success')] : [] });
  }
});
afterEach(() => {
  keepWatchedCi(null);
  keepMissingWorkflows(null);
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const notFound = () => Object.assign(new Error('Command failed: gh api'), { stderr: 'gh: Not Found (HTTP 404)' });

function answer(path: string): unknown {
  const repository = path.split('/').slice(1, 3).join('/');
  onRead?.(path, repository);
  const { workflow, runs } = ci.get(repository)!;
  if (path.includes('/pulls?')) return [];
  if (path.includes('/branches/')) return { commit: { sha: github.repositories.get(repository)!.head.sha } };
  if (path.includes('/workflows/ci.yml/') && !workflow) throw notFound();
  const head = /head_sha=([^&]+)/.exec(path)?.[1];
  return {
    workflow_runs: runs.filter(({ sha }) => head === undefined || sha === head).map(({ id, sha, status, conclusion, created = OLD }) => ({
      id, head_sha: sha, check_suite_id: id, status, conclusion, run_attempt: 1, html_url: `https://github.com/${repository}/actions/runs/${id}`, created_at: created, updated_at: created,
    })),
  };
}

interface Life {
  /** The reads of the fill, and those of the look. */
  fill: string[];
  look: string[];
  record: (project: string) => ProjectCiSnapshot | null;
  events: DomainEvent[];
}

/** One life of the dashboard: the look each minute, the fill at minute 2 and then every 15 minutes. */
async function live(minutes = 20, options: { eachMinute?: (minute: number, life: Life & { append: (event: Omit<DomainEvent, 'sequence'>) => Promise<boolean> }) => void } = {}): Promise<Life> {
  resetRedMainWatchForTests();
  const kept = new KeptAnswers<unknown>('ci', { path: join(dir, 'ci.json') });
  keepWatchedCi(kept);
  keepMissingWorkflows(kept);
  const world = startLocalReader(github);
  let model: ReadModelState = INITIAL_READ_MODEL_STATE;
  const life: Life = { fill: [], look: [], events: [], record: (project) => model.ciByProjectKey[project] ?? null };
  const append = async (event: Omit<DomainEvent, 'sequence'>): Promise<boolean> => {
    const stored = { ...event, sequence: life.events.length + 1 } as DomainEvent;
    life.events.push(stored);
    model = applyEvent(model, stored);
    return true;
  };
  const reader = (reads: string[]) => async (path: string): Promise<unknown> => {
    reads.push(path);
    return answer(path);
  };
  const [fillApi, lookApi] = [reader(life.fill), reader(life.look)];
  const state = createProjectCiFillState(kept);
  const projects = [...ci.keys()].map((repo) => ({ key: repo.split('/')[1]!, config: { name: repo, path: `/repos/${repo}`, github_repo: repo } }));

  for (let minute = 1; minute <= minutes; minute += 1) {
    await vi.advanceTimersByTimeAsync(MINUTE);
    options.eachMinute?.(minute, { ...life, append });
    for (const { key, config } of projects) {
      await watchCi({ key, repo: config.github_repo }, life.record(key), async () => {
        try {
          return { state: await readMainCiState(config.github_repo, 'main', lookApi) };
        } catch (error) {
          return { state: { verdict: { kind: 'unknown' }, recovered: [], settled: [] }, error };
        }
      });
    }
    if (minute % 15 === 2) await fillAllProjectCi({ projects, ghApi: fillApi, append: append as never, state, knownCi: life.record, ciHead: watchedCiHead, now: () => new Date().toISOString() });
  }
  world.stop();
  await kept.flush();
  return life;
}

const down = (hours: number) => vi.advanceTimersByTimeAsync(hours * 60 * MINUTE);
const repositoriesOf = (reads: string[]) => [...new Set(reads.map((path) => path.split('/')[2]))];
const recorded = (life: Life) => [...ci.keys()].map((repo) => repo.split('/')[1]!).filter((key) => life.record(key) !== null);
const conclusions = (record: ProjectCiSnapshot | null) => Object.values(record?.suites ?? {}).map((suite) => suite.conclusion);
const workflowReads = (reads: string[], repository: string) => reads.filter((path) => path.startsWith(`repos/${repository}/actions/workflows/`));

function push(repository: string, sha: string, conclusion: string, runs = [run(90, sha, conclusion)]): void {
  github.repositories.get(repository)!.head = { sha, rollup: conclusion.toUpperCase() };
  ci.get(repository)!.runs.unshift(...runs);
}

describe('the CI record after a restart (PAN-7437)', () => {
  it('comes back for all 11 projects in every life, without a read of the fill or the look', async () => {
    const first = await live();
    expect(recorded(first)).toHaveLength(11);
    for (const hours of [3, 3]) {
      await down(hours);
      const next = await live();
      expect([...next.look, ...next.fill]).toEqual([]);
      expect(recorded(next)).toHaveLength(11);
      for (const repo of ci.keys()) expect(next.record(repo.split('/')[1]!)).toEqual(first.record(repo.split('/')[1]!));
    }
    expect(conclusions(first.record('r5'))).toEqual(['failure']);
    expect(first.record('r6')).toMatchObject({ headSha: 'main-1', suites: {} });
  });

  it('says when the record was restored, and keeps when GitHub was asked', async () => {
    const first = await live();
    await down(3);
    const from = Date.now();
    const [event] = (await live()).events;
    expect(Date.parse(event!.timestamp)).toBeGreaterThan(from);
    expect((event!.payload as { observedAt: string }).observedAt).toBe((first.events[0]!.payload as { observedAt: string }).observedAt);
  });

  it('is read once for a project that got a push while Overdeck was down', async () => {
    await live();
    await down(3);
    push('acme/r2', 'main-2', 'failure');
    const next = await live();
    expect(repositoriesOf(next.fill)).toEqual(['r2']);
    expect(repositoriesOf(next.look)).toEqual(['r2']);
    expect(next.record('r2')!.headSha).toBe('main-2');
    expect(conclusions(next.record('r2'))).toEqual(['failure']);
    expect(recorded(next)).toHaveLength(11);
  });

  it('costs two reads for a green push: the look lists the runs, the fill takes the CI head from it', async () => {
    await live();
    await down(3);
    push('acme/r2', 'main-2', 'success');
    const next = await live();
    expect(next.look).toEqual([expect.stringMatching(/^repos\/acme\/r2\/actions\/workflows\/ci\.yml\/runs\?/)]);
    expect(next.fill).toEqual([expect.stringMatching(/^repos\/acme\/r2\/actions\/runs\?.*head_sha=main-2/)]);
    expect(conclusions(next.record('r2'))).toEqual(['success']);
  });

  it('reads a red that holds merges after every start, and nothing else', async () => {
    ci.get('acme/r5')!.runs = [{ ...run(5, 'main-1', 'failure'), created: '2026-12-25T20:00:00Z' }];
    await live();
    for (const hours of [3, 3]) {
      await down(hours);
      const next = await live();
      expect(repositoriesOf(next.look)).toEqual(['r5']);
      expect(next.fill).toEqual([]);
    }
  });

  it('is read for a push whose webhook was lost', async () => {
    await live();
    await down(3);
    const next = await live(35, { eachMinute: (minute) => { if (minute === 5) push('acme/r3', 'main-2', 'failure'); } });
    expect(repositoriesOf(next.fill)).toEqual(['r3']);
    expect(next.record('r3')!.headSha).toBe('main-2');
    expect(conclusions(next.record('r3'))).toEqual(['failure']);
  });

  it.each([
    ['another commit', { sha: 'main-2', rollup: 'SUCCESS' }], ['failure', { sha: 'main-1', rollup: 'FAILURE' }], ['pending', { sha: 'main-1', rollup: 'PENDING' }],
  ])('does not bring a green back when the pulse now says %s', async (_, head) => {
    await live();
    await down(3);
    github.repositories.get('acme/r1')!.head = head;
    // GitHub refuses the read too, so whatever stands in the record can only come from the kept file.
    onRead = (_path, repository) => { if (repository === 'acme/r1') throw new Error('gh: Forbidden (HTTP 403)'); };
    const next = await live();
    expect(next.record('r1')).toBeNull();
    expect(next.fill.length).toBeGreaterThan(0);
  });

  it('reads nothing and shows nothing while the pulse does not answer, and restores once it does', async () => {
    await live();
    await down(3);
    github.down = true;
    const offline = await live();
    expect(offline.fill).toEqual([]);
    expect(recorded(offline)).toEqual([]);
    const back = await live(50, { eachMinute: (minute) => { if (minute === 10) github.down = false; } });
    expect(back.fill).toEqual([]);
    expect(recorded(back)).toHaveLength(11);
  });

  it('keeps a finished red for one day only', async () => {
    await live();
    await down(24);
    const next = await live();
    expect(repositoriesOf(next.fill)).toEqual(['r5']);
    expect(recorded(next)).toHaveLength(11);
  });

  it('does not keep an answer that the pulse does not confirm', async () => {
    // r1: green, but another check is red. r2: a bookkeeping push without a run. r3: not finished.
    github.repositories.get('acme/r1')!.head = { sha: 'main-1', rollup: 'FAILURE' };
    github.repositories.get('acme/r2')!.head = { sha: 'notes-1', rollup: null };
    github.repositories.get('acme/r3')!.head = { sha: 'main-1', rollup: 'PENDING' };
    ci.get('acme/r3')!.runs = [run(3, 'main-1', null, 'in_progress')];
    await live();
    await down(3);
    const next = await live();
    expect(repositoriesOf(next.fill)).toEqual(['r1', 'r2', 'r3']);
    expect(next.record('r2')!.headSha).toBe('main-1');
  });

  it('forgets a green when the same commit is read again and is no longer settled', async () => {
    await live();
    // A run of the same commit starts again while the pulse still says success, and a webhook tells the record.
    const running = () => ({ type: 'project.ci_suite_observed', timestamp: '', payload: { projectKey: 'r1', repo: 'acme/r1', branch: 'main', headSha: 'main-1', suiteId: '1', status: 'in_progress', conclusion: null, observedAt: new Date().toISOString() } }) as unknown as Omit<DomainEvent, 'sequence'>;
    const second = await live(20, {
      eachMinute: (minute, { append }) => {
        if (minute !== 5) return;
        ci.get('acme/r1')!.runs = [run(1, 'main-1', null, 'in_progress')];
        void append(running());
      },
    });
    expect(repositoriesOf(second.fill)).toEqual(['r1']);
    const third = await live();
    expect(repositoriesOf(third.fill)).toEqual(['r1']);
  });

  it('lets a webhook that came before the first fill win, and reads when it says something else', async () => {
    await live();
    await down(3);
    push('acme/r4', 'main-1', 'success', []);
    const next = await live(20, {
      eachMinute: (minute, { append }) => {
        if (minute !== 1) return;
        void append({ type: 'project.ci_suite_observed', timestamp: '', payload: { projectKey: 'r4', repo: 'acme/r4', branch: 'main', headSha: 'main-1', suiteId: '77', status: 'completed', conclusion: 'success', authoritativeHead: true, observedAt: new Date().toISOString() } } as unknown as Omit<DomainEvent, 'sequence'>);
      },
    });
    expect(repositoriesOf(next.fill)).toEqual(['r4']);
    expect(Object.keys(next.record('r4')!.suites)).toEqual(['4']);
  });

  // `pending` keeps no observation, so each start fills the project, and only the memory of the workflow saves the read.
  describe('a repository without ci.yml whose main moves (PAN-7477)', () => {
    const asked = (life: Life) => workflowReads([...life.look, ...life.fill], 'acme/r6');
    const moves = (minute: number) => { github.repositories.get('acme/r6')!.head = { sha: `main-${Date.now()}-${minute}`, rollup: 'PENDING' }; };
    /** A pulse reaches back that far, so it sees each move. */
    const eachPulse = (minute: number) => { if (minute % 6 === 0) moves(minute); };

    it.each(['workflows-1', null])('is asked once for it while the workflows stay %s, also over a restart', async (workflows) => {
      github.repositories.get('acme/r6')!.workflows = workflows;
      expect(asked(await live(120, { eachMinute: eachPulse }))).toHaveLength(1);
      const second = await live(120, { eachMinute: eachPulse });
      expect(asked(second)).toEqual([]);
      expect(second.fill.filter((path) => path.startsWith('repos/acme/r6/')).length).toBeGreaterThan(2);
    });

    it('is asked again once the workflows change, and its runs are read from then on', async () => {
      await live();
      Object.assign(github.repositories.get('acme/r6')!, { head: { sha: 'main-2', rollup: 'SUCCESS' }, workflows: 'workflows-2' });
      ci.set('acme/r6', { workflow: true, runs: [run(60, 'main-2')] });
      const life = await live();
      expect(asked(life).length).toBeGreaterThan(0);
      expect(conclusions(life.record('r6'))).toEqual(['success']);
    });

    it('is asked at every commit while GitHub does not say the workflows', async () => {
      github.repositories.get('acme/r6')!.workflows = 'unsaid';
      expect(asked(await live(30, { eachMinute: eachPulse })).length).toBeGreaterThan(2);
    });
  });
});
