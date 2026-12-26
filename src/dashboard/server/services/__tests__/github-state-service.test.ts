import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { emitOnly, listWatches, committed } = vi.hoisted(() => ({
  emitOnly: vi.fn(), listWatches: vi.fn(async () => [] as unknown[]), committed: new Map<string, string>(),
}));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly, subscribe: () => () => undefined }) }));
vi.mock('../system-health-service.js', () => ({ isWebhookRelayRunningInLastSample: () => true }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', () => ({ listPullRequestWatches: listWatches }));
vi.mock('../../../../lib/ci/project-ci-observation.js', () => ({ resolveProjectForRepo: () => ({ projectKey: 'r', repo: 'o/r', branch: 'main' }) }));
vi.mock('../../../../lib/github-quota/github-rest.js', () => ({
  githubRest: () => { throw new Error('the test injects it'); },
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => committed.delete(key)),
}));

import { SimulatedGitHub } from '../../../../lib/github-state/__tests__/simulated-github.js';
import { noteGitHubWebhook } from '../../../../lib/github-state/active.js';
import type { GitHubReaderMode } from '../../../../lib/github-state/config.js';
import { gitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { FIRST_PULSE_DELAY_MS } from '../../../../lib/github-state/reader.js';
import { readSavedState } from '../../../../lib/github-state/saved.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { resetNetworkCallsForTests } from '../../../../lib/network/network-call.js';
import { liveRing, resetCommitRingForTests } from '../github-wait/commit-ring.js';
import { githubStateSource } from '../github-wait/sources.js';
import { gitHubLocalStateSnapshot, REMOTE_HOLD_MS, startGitHubStateService, type GitHubStateServiceDeps } from '../github-state-service.js';

const MINUTE = 60_000;
const SHA = 'a'.repeat(40);
const repository = { full_name: 'O/R' };
const pullRequest = { number: 8, state: 'open', head: { ref: 'feature/pan-8', sha: SHA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } }, updated_at: '2026-12-19T12:00:00Z', mergeable: true };
const checkSuite = { id: 5, status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: SHA, app: { slug: 'github-actions' } };

let home: string;
let github: SimulatedGitHub;
let stop: () => void = () => undefined;
const previousHome = process.env.OVERDECK_HOME;
const deps = (over: Partial<GitHubStateServiceDeps> = {}): GitHubStateServiceDeps => ({
  graphql: github.graphql, rest: github.rest as unknown as NonNullable<GitHubStateServiceDeps['rest']>, readMode: async () => 'serve', readSaved: async () => ({}),
  listRepositories: async () => ['O/R'], coversRepo: async () => true, attended: async () => true, relayRunning: () => true, ...over,
});
const started = async (over: Partial<GitHubStateServiceDeps> = {}, isPeerDashboard = false) => {
  stop = startGitHubStateService({ isPeerDashboard }, deps(over));
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-state-'));
  process.env.OVERDECK_HOME = home;
  vi.useFakeTimers({ now: Date.parse('2026-12-19T12:00:00Z') });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  committed.clear();
  resetBreakersForTests(() => 0.5);
  resetNetworkCallsForTests();
  resetCommitRingForTests();
  emitOnly.mockClear();
  github = new SimulatedGitHub(committed);
  github.add('o/r', { prs: [{ number: 7 }] });
});
afterEach(async () => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  // A save that the stop started must find its directory.
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe('startGitHubStateService (PAN-6698 WI-14, PAN-7396)', () => {
  it.each([['mode off', 'off', false, 'off'], ['a peer dashboard', 'serve', true, null]] as const)('%s: runs nothing and provides nothing', async (_name, mode, peer, snapshot) => {
    await started({ readMode: async () => mode as GitHubReaderMode }, peer);
    noteGitHubWebhook('pull_request', { action: 'opened', repository, pull_request: pullRequest });
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(github.requests).toEqual([]);
    expect(emitOnly).not.toHaveBeenCalled();
    expect(gitHubLocalState()).toBeNull();
    if (!peer) expect(await gitHubLocalStateSnapshot()).toBe(snapshot);
  });

  it('provides a state that knows nothing before the config is read, and none after the stop', async () => {
    stop = startGitHubStateService({ isPeerDashboard: false }, deps());
    expect(gitHubLocalState()!.openPullRequests('o/r')).toBeNull();
    await vi.advanceTimersByTimeAsync(FIRST_PULSE_DELAY_MS + 1_000);
    expect(gitHubLocalState()!.openPullRequests('O/R')?.value).toHaveLength(1);
    stop();
    expect(gitHubLocalState()).toBeNull();
  });

  it('serves when the config cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await started({ readMode: async () => { throw new Error('bad yaml'); } });
    await vi.advanceTimersByTimeAsync(FIRST_PULSE_DELAY_MS + 1_000);
    expect(github.count(0, Infinity, 'graphql')).toBe(1);
  });

  it('a webhook reaches waits, readers and events, and CI goes to the ring', async () => {
    await started();
    await vi.advanceTimersByTimeAsync(FIRST_PULSE_DELAY_MS + 1_000);
    emitOnly.mockClear();
    const heard = vi.fn();
    const unsubscribe = githubStateSource().onChange('github:o/r', heard);
    noteGitHubWebhook('pull_request', { action: 'opened', repository, pull_request: pullRequest });
    noteGitHubWebhook('check_suite', { action: 'completed', repository, check_suite: checkSuite });
    unsubscribe();
    expect(heard).toHaveBeenCalled();
    expect(emitOnly.mock.calls.map(([event]) => event.type)).toEqual(['github.pr_state_changed', 'github.ci_state_changed']);
    expect(emitOnly.mock.calls[0]![0].payload).toMatchObject({ key: { repository: 'o/r', number: 8 }, headSha: SHA, snapshot: { state: 'open', mergeable: true } });
    expect(liveRing.size).toBe(1);
    expect(gitHubLocalState()!.pullRequest('o/r', 8)?.value.headBranch).toBe('feature/pan-8');
    const serving = githubStateSource();
    stop();
    expect(githubStateSource()).not.toBe(serving);
  });

  it('webhooks for the active repository make the pulse rarer', async () => {
    await started();
    await vi.advanceTimersByTimeAsync(MINUTE);
    noteGitHubWebhook('issues', { action: 'edited', repository, issue: { updated_at: '2026-12-26T13:00:00Z' } } as never);
    expect(gitHubLocalState()!.issuesChangedAt('o/r')?.value).toBe('2026-12-26T13:00:00Z');
    await vi.advanceTimersByTimeAsync(4 * MINUTE + 10_000);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(github.count(from, Infinity, 'graphql')).toBe(4);
  });

  it('saves what it knows, and the next start shows it before GitHub answers', async () => {
    await started();
    await vi.advanceTimersByTimeAsync(FIRST_PULSE_DELAY_MS + 1_000);
    vi.useRealTimers();
    stop();
    await vi.waitFor(async () => expect(Object.keys(await readSavedState())).toEqual(['o/r']));
    const saved = await readSavedState();
    vi.useFakeTimers({ now: Date.parse('2026-12-19T12:10:00Z') });
    github.down = true;
    await started({ readSaved: async () => saved });
    const snapshot = await gitHubLocalStateSnapshot();
    expect(snapshot).toMatchObject({ repositories: { 'o/r': { open: { restored: true, value: [{ key: { number: 7 } }] } } } });
    expect(gitHubLocalState()!.openPullRequests('o/r')).toBeNull();
  });

  it('the snapshot changes its version with each pulse, and its hold ends unless renewed', async () => {
    await started();
    await vi.advanceTimersByTimeAsync(FIRST_PULSE_DELAY_MS + 1_000);
    const first = await gitHubLocalStateSnapshot({ hold: ['O/R', 'o/unknown'] });
    expect(await gitHubLocalStateSnapshot()).toEqual(first);
    const from = Date.now();
    await vi.advanceTimersByTimeAsync(REMOTE_HOLD_MS + 1_000);
    expect(github.count(from, Infinity, 'graphql')).toBe(1);
    expect(await gitHubLocalStateSnapshot()).not.toMatchObject({ version: (first as { version: string }).version });
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(github.count(from, Infinity, 'graphql')).toBe(1);
  });
});
