/**
 * PAN-7624: when a watcher hears of a change, behind the real GitHub state service. Only the watch store is in memory:
 * reads of a real file do not settle under fake timers.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PullRequestSnapshot } from '@overdeck/contracts';
import type { PullRequestWatch } from '../../../../lib/overdeck/pull-request-watches.js';

const { committed, store } = vi.hoisted(() => ({ committed: new Map<string, string>(), store: { watches: [] as unknown[] } }));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly: vi.fn(), subscribe: () => () => undefined }) }));
vi.mock('../system-health-service.js', () => ({ isWebhookRelayRunningInLastSample: () => true }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', async (original) => ({
  ...(await original<object>()),
  listPullRequestWatches: async () => store.watches,
  updatePullRequestWatches: async (change: (watches: unknown[]) => { watches: unknown[]; result: unknown }) => {
    const { watches, result } = change(store.watches);
    store.watches = watches;
    return result;
  },
}));
vi.mock('../../../../lib/ci/project-ci-observation.js', () => ({ resolveProjectForRepo: () => ({ projectKey: 'r', repo: 'o/r', branch: 'main' }) }));
vi.mock('../../../../lib/github-quota/github-rest.js', () => ({
  githubRest: () => { throw new Error('the test injects it'); },
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => committed.delete(key)),
}));

import { flushLedgerWrites } from '../../../../lib/github-quota/ledger.js';
import { SimulatedGitHub, type SimulatedCheck, type SimulatedPr } from '../../../../lib/github-state/__tests__/simulated-github.js';
import { noteGitHubWebhook } from '../../../../lib/github-state/active.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { FIRST_ANSWER_WAIT_MS, holdForFirstAnswer } from '../../../../lib/network/first-answer.js';
import { isDeliberate, resetNetworkCallsForTests } from '../../../../lib/network/network-call.js';
import { startGitHubStateService, type GitHubStateServiceDeps } from '../github-state-service.js';
import { githubStateSource } from '../github-wait/sources.js';
import { createChecksConfirmer } from '../pr-checks-confirm.js';
import { lookAtWatchesSoon, startPullRequestWatchLooks, WATCH_GREEN_SETTLE_MS, WATCH_RETRY_MS, WATCH_SETTLE_MS, WATCH_SLOW_LOOK_MS, type WatchLookDeps } from '../pull-request-watch-looks.js';
import { notifyPullRequestWatches } from '../pull-request-watch-notifier.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HEAD = 'sha-42';
let home: string;
let github: SimulatedGitHub;
let pr: SimulatedPr;
let checks: SimulatedCheck[];
let stops: Array<() => void>;
let owners: Set<string>;
const previousHome = process.env.OVERDECK_HOME;
const deliver = vi.fn(async (_agentId: string, _text: string, _dedupKey: string) => true);
const listActiveOwners = vi.fn(async () => owners);
const told = () => deliver.mock.calls.map(([, text]) => text.replace('[Overdeck] o/r#42: ', '').replace(/ https:.*/, ''));
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const iso = () => new Date(Date.now()).toISOString();

function watch(last: Partial<PullRequestWatch['last']> = {}): PullRequestWatch {
  return {
    id: 'watch-1', agentId: 'agent-pan-1', agentKind: 'agent', host: 'github.com', repository: 'o/r', number: 42, url: 'https://github.com/o/r/pull/42',
    createdAt: iso(), wakes: 0, quietWakes: 0, last: { state: 'open', checks: 'pending', reviewState: 'none', mergeable: true, ...last },
  };
}
function startState(over: Partial<GitHubStateServiceDeps> = {}): void {
  stops.push(startGitHubStateService({ isPeerDashboard: false }, {
    graphql: github.graphql, rest: github.rest as unknown as NonNullable<GitHubStateServiceDeps['rest']>, readMode: async () => 'serve', readSaved: async () => ({}), writeSaved: async () => undefined,
    listRepositories: async () => ['O/R'], coversRepo: async () => true, attended: async () => true, relayRunning: () => true, ...over,
  }));
}
function startLooks(over: WatchLookDeps = {}): void {
  stops.push(startPullRequestWatchLooks({
    notify: (snapshots) => notifyPullRequestWatches(snapshots, { listActiveOwners, deliverToAgent: deliver, deliverToConversation: async () => true }),
    confirmChecks: async (_key, _row, snapshot) => snapshot,
    ...over,
  }));
}
/** A dashboard that has known GitHub for a while. */
async function startAll(looks: WatchLookDeps = {}): Promise<void> {
  startState();
  startLooks(looks);
  await pass(40 * SECOND);
  expect(gitHubLocalState()!.pullRequest('o/r', 42)?.value.checksRead).toBe(true);
}
/** A check gets this result on GitHub, and its webhook arrives unless it is lost. */
function check(name: string, conclusion: string | null, { lost = false } = {}): void {
  const known = checks.find((one) => one.name === name);
  const next = { id: known?.id ?? checks.length + 1, name, status: conclusion === null ? 'in_progress' : 'completed', conclusion };
  if (known) Object.assign(known, next);
  else checks.push(next);
  const check_run = { ...next, head_sha: pr.sha, app: { slug: 'github-actions' }, check_suite: { id: 1, head_branch: 'feature/pan-42' } };
  if (!lost) noteGitHubWebhook('check_run', { action: 'completed', repository: { full_name: 'O/R' }, check_run });
}
/** The pull request itself changes, and its webhook arrives. */
function edit({ title = 'PR 42', mergeable = true }: { title?: string; mergeable?: boolean }): void {
  Object.assign(pr, { mergeable, updatedAt: iso() });
  const pull_request = { number: 42, title, state: 'open', mergeable, updated_at: pr.updatedAt, head: { ref: 'feature/pan-42', sha: pr.sha, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } };
  noteGitHubWebhook('pull_request', { action: 'edited', repository: { full_name: 'O/R' }, pull_request });
}
const conflict = () => edit({ mergeable: false });
/** A new commit, with one running check unless others are given. */
function push(sha: string, itsChecks: SimulatedCheck[] = [{ id: 100, name: 'test', status: 'in_progress', conclusion: null }]): void {
  checks = itsChecks;
  github.repositories.get('o/r')!.checks[sha] = checks;
  Object.assign(pr, { sha, updatedAt: iso() });
  const pull_request = { number: 42, title: 'PR 42', state: 'open', mergeable: true, updated_at: pr.updatedAt, head: { ref: 'feature/pan-42', sha, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } };
  noteGitHubWebhook('pull_request', { action: 'synchronize', repository: { full_name: 'O/R' }, pull_request });
  if (checks[0]!.status !== 'completed') check('test', null);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'watch-looks-'));
  process.env.OVERDECK_HOME = home;
  vi.useFakeTimers({ now: Date.parse('2026-12-27T12:00:00Z') });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  committed.clear();
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  deliver.mockClear();
  listActiveOwners.mockReset().mockImplementation(async () => owners);
  owners = new Set(['agent:agent-pan-1']);
  stops = [];
  checks = [{ id: 1, name: 'test', status: 'in_progress', conclusion: null }];
  github = new SimulatedGitHub(committed);
  github.add('o/r', { prs: [{ number: 42, sha: HEAD, branch: 'feature/pan-42', updatedAt: iso() }], checks: { [HEAD]: checks } });
  pr = github.pr('o/r', 42);
  store.watches = [watch()];
});
afterEach(async () => {
  for (const stop of stops) stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await flushLedgerWrites();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe('a change of a watched pull request', () => {
  it('a failing check is told within a second, and GitHub is not asked', async () => {
    await startAll();
    const asked = github.requests.length;
    check('test', 'failure');
    await pass(WATCH_SETTLE_MS);
    expect(told()).toEqual(['checks failed (was pending).']);
    expect(github.requests).toHaveLength(asked);
  });

  it('a change whose announcement was lost is told by the slow look', async () => {
    const deaf = { ...githubStateSource(), onChange: () => () => undefined };
    await startAll({ source: () => deaf });
    check('test', 'failure');
    await pass(10 * SECOND);
    expect(told()).toEqual([]);
    await pass(WATCH_SLOW_LOOK_MS);
    expect(told()).toEqual(['checks failed (was pending).']);
  });

  it('a lost webhook is told right after the pulse that found it', async () => {
    await startAll();
    check('test', 'failure', { lost: true });
    const known = () => gitHubLocalState()!.pullRequest('o/r', 42)?.value.checks === 'red';
    for (let waited = 0; !known() && waited < 5 * MINUTE; waited += 100) await pass(100);
    expect(known()).toBe(true);
    expect(told()).toEqual([]);
    await pass(WATCH_SETTLE_MS);
    expect(told()).toEqual(['checks failed (was pending).']);
  });

  it('three failed checks and a conflict in one second give one message', async () => {
    await startAll();
    for (const name of ['test', 'lint', 'build']) {
      check(name, 'failure');
      await pass(250);
    }
    conflict();
    await pass(10 * SECOND);
    expect(told()).toEqual(['checks failed (was pending); has merge conflicts.']);
  });

  it('a change during a look is looked at after it, and nothing is told twice', async () => {
    await startAll();
    let goOn: () => void = () => undefined;
    let inside = 0;
    let most = 0;
    listActiveOwners.mockImplementation(async () => {
      most = Math.max(most, inside += 1);
      await new Promise<void>((resolve) => { goOn = resolve; });
      inside -= 1;
      return owners;
    });
    check('test', 'failure');
    await pass(WATCH_SETTLE_MS);
    expect(inside).toBe(1);
    conflict();
    await pass(3 * SECOND);
    expect(told()).toEqual([]);
    goOn();
    await pass(0);
    expect(told()).toEqual(['checks failed (was pending).']);
    goOn();
    await pass(0);
    expect(told()).toEqual(['checks failed (was pending).', 'has merge conflicts.']);
    listActiveOwners.mockImplementation(async () => owners);
    await pass(2 * WATCH_SLOW_LOOK_MS);
    expect(told()).toHaveLength(2);
    expect(most).toBe(1);
  });

  it('a watch whose agent is gone goes without a message', async () => {
    await startAll();
    owners = new Set();
    check('test', 'failure');
    await pass(WATCH_SETTLE_MS);
    expect(store.watches).toEqual([]);
    expect(told()).toEqual([]);
  });
});

describe('the last check before "checks passed"', () => {
  /** Whether each last check was asked for. */
  let asked: boolean[];
  let answer: 'green' | 'pending' | 'red';
  const confirmChecks: NonNullable<WatchLookDeps['confirmChecks']> = async (_key, _row, snapshot) => {
    asked.push(isDeliberate());
    return { ...snapshot, checks: answer };
  };
  beforeEach(() => {
    asked = [];
    answer = 'green';
  });

  it('checks that pass for two seconds between two jobs are not asked about', async () => {
    await startAll({ confirmChecks });
    check('test', 'success');
    await pass(2 * SECOND);
    check('build', null);
    await pass(MINUTE);
    expect(asked).toEqual([]);
    // The wait starts again when they all pass again.
    check('build', 'success');
    await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS - 1);
    expect(asked).toEqual([]);
    await pass(1);
    expect(asked).toHaveLength(1);
  });

  it('passed checks are asked about once after five seconds, as asked for, and told', async () => {
    await startAll({ confirmChecks });
    check('test', 'success');
    await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS - 1);
    expect(asked).toEqual([]);
    await pass(1);
    expect(told()).toEqual(['checks passed (was pending).']);
    check('lint', 'success');
    await pass(2 * MINUTE);
    expect(asked).toEqual([true]);
    expect(told()).toHaveLength(1);
  });

  it('a last check that says pending is made again after a minute without an event, not earlier when other events come', async () => {
    answer = 'pending';
    await startAll({ confirmChecks });
    check('test', 'success');
    await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS);
    expect(asked).toHaveLength(1);
    answer = 'green';
    for (const title of ['one', 'two', 'three']) {
      await pass(10 * SECOND);
      edit({ title });
    }
    await pass(30 * SECOND - 1);
    expect(asked).toHaveLength(1);
    expect(told()).toEqual([]);
    await pass(1);
    expect(asked).toHaveLength(2);
    expect(told()).toEqual(['checks passed (was pending).']);
  });

  it('a last check that is cut off is made again after a minute', async () => {
    const confirm = vi.fn(async (_key: unknown, _row: unknown, snapshot: never) => (confirm.mock.calls.length === 1 ? new Promise<never>(() => undefined) : snapshot));
    await startAll({ confirmChecks: confirm });
    check('test', 'success');
    await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS);
    expect(confirm).toHaveBeenCalledTimes(1);
    await pass(WATCH_RETRY_MS + 6 * SECOND);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(told()).toEqual(['checks passed (was pending).']);
  });

  describe('for a watch that was told (PAN-7641)', () => {
    beforeEach(() => {
      store.watches = [watch({ checks: 'green', headSha: HEAD })];
      Object.assign(checks[0]!, { status: 'completed', conclusion: 'success' });
    });

    it('is not made: not after a start, not after an edit, and not when another check passes', async () => {
      await startAll({ confirmChecks });
      edit({ title: 'another title' });
      await pass(2 * MINUTE);
      check('lint', 'success');
      await pass(2 * WATCH_SLOW_LOOK_MS);
      expect(asked).toEqual([]);
      expect(told()).toEqual([]);
      expect((store.watches as PullRequestWatch[])[0]!.last.checks).toBe('green');
    });

    it('a new commit that turns red and then green gives a message for each', async () => {
      await startAll({ confirmChecks });
      push('sha-43');
      await pass(WATCH_SETTLE_MS);
      check('test', 'failure');
      await pass(WATCH_SETTLE_MS);
      expect(told()).toEqual(['checks failed (was pending).']);
      check('test', 'success');
      await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS);
      expect(told()).toEqual(['checks failed (was pending).', 'checks passed (was red).']);
      await pass(2 * WATCH_SLOW_LOOK_MS);
      expect(asked).toEqual([true]);
      expect(told()).toHaveLength(2);
    });

    describe('and a new commit whose visible checks pass at once (PAN-7643)', () => {
      const last = () => (store.watches as PullRequestWatch[]).map((one) => one.last);
      /** An app's check that is done when GitHub tells of the commit. */
      function pushPassed(sha: string): void {
        checks = [{ id: 100, name: 'app', status: 'completed', conclusion: 'success' }];
        github.repositories.get('o/r')!.checks[sha] = checks;
        noteGitHubWebhook('check_run', { action: 'completed', repository: { full_name: 'O/R' }, check_run: { ...checks[0], head_sha: sha, app: { slug: 'some-app' }, check_suite: { id: 2, head_branch: 'feature/pan-42' } } });
        push(sha, checks);
      }

      it('is confirmed once: a run that failed without a job is told', async () => {
        await startAll({ confirmChecks });
        answer = 'red';
        pushPassed('sha-43');
        await pass(2 * WATCH_SLOW_LOOK_MS);
        expect(told()).toEqual(['checks failed (was green).']);
      });

      /** Something happens to another pull request of the repository. */
      function editAnother(): void {
        const pull_request = { number: 43, title: `at ${iso()}`, state: 'open', mergeable: true, updated_at: iso(), head: { ref: 'feature/pan-43', sha: 'sha-other', repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } };
        noteGitHubWebhook('pull_request', { action: 'edited', repository: { full_name: 'O/R' }, pull_request });
      }

      it.each([['this pull request', () => edit({ title: `at ${iso()}` })], ['another one', editAnother]])('a failure is told once, whatever happens to %s after it', async (_which, happen) => {
        await startAll({ confirmChecks });
        answer = 'red';
        pushPassed('sha-43');
        await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS);
        for (let event = 0; event < 30; event += 1) {
          await pass(20 * SECOND);
          happen();
        }
        expect(told()).toEqual(['checks failed (was green).']);
        expect(last()).toMatchObject([{ checks: 'red', headSha: 'sha-43' }]);
      });

      it('the next commit that fails the same way is told too, and one that passes as well', async () => {
        await startAll({ confirmChecks });
        answer = 'red';
        for (const sha of ['sha-43', 'sha-44']) {
          pushPassed(sha);
          await pass(3 * MINUTE);
        }
        expect(told()).toEqual(['checks failed (was green).', 'checks failed (was red).']);
        answer = 'green';
        pushPassed('sha-45');
        await pass(3 * MINUTE);
        expect(told().at(-1)).toBe('checks passed (was red).');
        expect(told()).toHaveLength(3);
      });

      it('is confirmed once, as a look and without a message, also over a restart', async () => {
        await startAll({ confirmChecks });
        pushPassed('sha-43');
        await pass(2 * WATCH_SLOW_LOOK_MS);
        expect(asked).toEqual([false]);
        expect(last()).toMatchObject([{ checks: 'green', headSha: 'sha-43' }]);
        for (const stop of stops.splice(0)) stop();
        await startAll({ confirmChecks });
        await pass(2 * WATCH_SLOW_LOOK_MS);
        expect(asked).toHaveLength(1);
        expect(told()).toEqual([]);
      });

      it('is asked about again after a minute when the answer was cut off, and nothing is told twice', async () => {
        const confirm = vi.fn(async (_key: unknown, _row: unknown, snapshot: never) => (confirm.mock.calls.length === 1 ? new Promise<never>(() => undefined) : snapshot));
        await startAll({ confirmChecks: confirm });
        pushPassed('sha-43');
        await pass(3 * MINUTE);
        expect(confirm).toHaveBeenCalledTimes(2);
        expect(last()).toMatchObject([{ checks: 'green', headSha: 'sha-43' }]);
        expect(told()).toEqual([]);
      });

      it('is asked about again when GitHub did not answer, and only an answer makes it told', async () => {
        let isAnswered = false;
        const confirm = vi.fn<NonNullable<WatchLookDeps['confirmChecks']>>(async (_key, _row, snapshot, onUnread) => {
          if (isAnswered) return { ...snapshot, checks: 'red' };
          onUnread?.();
          return { ...snapshot, checks: 'pending' };
        });
        await startAll({ confirmChecks: confirm });
        pushPassed('sha-43');
        await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS);
        expect(confirm).toHaveBeenCalledTimes(1);
        expect(last()).toMatchObject([{ checks: 'green', headSha: HEAD }]);
        isAnswered = true;
        await pass(2 * MINUTE);
        expect(told()).toEqual(['checks failed (was green).']);
      });
    });

    it('a watch from before the commit was stored is confirmed once', async () => {
      store.watches = [watch({ checks: 'green' })];
      await startAll({ confirmChecks });
      await pass(2 * WATCH_SLOW_LOOK_MS);
      expect(asked).toEqual([false]);
      expect((store.watches as PullRequestWatch[])[0]!.last).toMatchObject({ checks: 'green', headSha: HEAD });
      expect(told()).toEqual([]);
    });

    it('one who begins to watch during a look hears nothing that nobody confirmed (PAN-7643)', async () => {
      await startAll({ confirmChecks });
      owners.add('agent:agent-pan-2');
      listActiveOwners.mockImplementationOnce(async () => {
        store.watches = [...store.watches, { ...watch(), id: 'watch-2', agentId: 'agent-pan-2' }];
        return owners;
      });
      answer = 'pending';
      lookAtWatchesSoon();
      await pass(SECOND);
      expect((store.watches as PullRequestWatch[]).map(({ last }) => last.checks)).toEqual(['green', 'pending']);
      expect(told()).toEqual([]);
      answer = 'green';
      // The route that adds a watch wants a look.
      lookAtWatchesSoon();
      await pass(WATCH_GREEN_SETTLE_MS + SECOND);
      expect(deliver.mock.calls.map(([agentId]) => agentId)).toEqual(['agent-pan-2']);
    });

    it('the same commit that turns red and green again gives a message for each', async () => {
      await startAll({ confirmChecks });
      check('test', 'failure');
      await pass(WATCH_SETTLE_MS);
      check('test', 'success');
      await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS);
      expect(told()).toEqual(['checks failed (was green).', 'checks passed (was red).']);
      expect(asked).toEqual([true]);
    });

    it('a new commit that passes at once gives one message', async () => {
      await startAll({ confirmChecks });
      push('sha-43');
      await pass(WATCH_SETTLE_MS);
      check('test', 'success');
      await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS);
      expect(told()).toEqual(['checks passed (was pending).']);
      expect(asked).toEqual([true]);
    });
  });

  it('a red check that passes says (was red)', async () => {
    await startAll({ confirmChecks });
    check('test', 'failure');
    await pass(WATCH_SETTLE_MS);
    check('test', 'success');
    await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS);
    expect(told()).toEqual(['checks failed (was pending).', 'checks passed (was red).']);
  });
});

describe('a pending that GitHub did not say', () => {
  /** What GitHub answers to the last check; it counts the reads of the runs. */
  let reads: number;
  const confirmChecks = () => createChecksConfirmer(() => async (path) => {
    if (path.includes('/pulls/')) return { head: { sha: HEAD } };
    reads += 1;
    return { workflow_runs: [{ id: 1, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success' }] };
  });
  beforeEach(() => {
    reads = 0;
  });

  it('is not stored for a new watch on a PR whose checks passed already', async () => {
    store.watches = [];
    const confirm = confirmChecks();
    await startAll({ confirmChecks: confirm });
    check('test', 'success');
    await pass(MINUTE);
    // The route reads the PR with `gh pr view`, whose rows have other fields than the local ones.
    const key = { host: 'github.com', repository: 'o/r', number: 42 };
    const row = { number: 42, headRefOid: HEAD, statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }] };
    const created = await confirm(key, row, { state: 'open', checks: 'green', mergeable: true } as PullRequestSnapshot);
    expect(created.checks).toBe('green');
    store.watches = [watch({ checks: 'green' })];
    lookAtWatchesSoon();
    await pass(WATCH_GREEN_SETTLE_MS);
    expect(reads).toBe(1);
    expect((store.watches as PullRequestWatch[])[0]!.last.checks).toBe('green');
    await pass(3 * MINUTE);
    expect(told()).toEqual([]);
  });

  it('reaches a second watcher who was not told, and not the first one', async () => {
    await startAll({ confirmChecks: confirmChecks() });
    check('test', 'success');
    await pass(WATCH_SETTLE_MS + WATCH_GREEN_SETTLE_MS);
    expect(told()).toHaveLength(1);
    owners.add('agent:agent-pan-2');
    store.watches = [...store.watches, { ...watch({ checks: 'red' }), id: 'watch-2', agentId: 'agent-pan-2' }];
    lookAtWatchesSoon();
    await pass(SECOND);
    expect((store.watches as PullRequestWatch[]).map(({ last }) => last.checks)).toEqual(['green', 'red']);
    await pass(3 * MINUTE);
    expect(deliver.mock.calls.map(([agentId]) => agentId)).toEqual(['agent-pan-1', 'agent-pan-2']);
    // Its checks were confirmed for the first one, and did not change since.
    expect(reads).toBe(1);
  });
});

describe('after a start', () => {
  /** The looks start first, and the state service only answers once the config was read. GitHub answers after `ms`. */
  function startLooksFirst(ms: number): void {
    holdForFirstAnswer('api.github.com');
    startLooks();
    startState({
      readMode: () => new Promise((resolve) => { setTimeout(() => resolve('serve'), 100); }), // wall-clock-ok: fake timers
      graphql: async (...question) => {
        await new Promise((resolve) => { setTimeout(resolve, ms); }); // wall-clock-ok: fake timers
        return github.graphql(...question);
      },
    });
  }
  async function startWhileMerged(ms: number): Promise<void> {
    Object.assign(pr, { state: 'merged', updatedAt: iso() });
    startLooksFirst(ms);
    await pass(ms);
    expect(told()).toEqual([]);
  }

  it('the looks hear the state service, though they started before it', async () => {
    startLooksFirst(SECOND);
    await pass(40 * SECOND);
    check('test', 'failure');
    await pass(WATCH_SETTLE_MS);
    expect(told()).toEqual(['checks failed (was pending).']);
  });

  it('a merge while the dashboard was down is told once, within a second of the first answer', async () => {
    await startWhileMerged(5 * SECOND);
    await pass(100 + SECOND);
    expect(told()).toEqual(['merged.']);
    expect(store.watches).toEqual([]);
    await pass(WATCH_SLOW_LOOK_MS);
    expect(told()).toHaveLength(1);
  });

  it('a first answer after more than FIRST_ANSWER_WAIT_MS is noticed within a minute', async () => {
    await startWhileMerged(FIRST_ANSWER_WAIT_MS + 5 * SECOND);
    await pass(WATCH_RETRY_MS);
    expect(told()).toEqual(['merged.']);
    expect(store.watches).toEqual([]);
  });
});
