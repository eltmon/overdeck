import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { emitOnly, observer, listWatches } = vi.hoisted(() => ({
  emitOnly: vi.fn(),
  observer: { current: null as ((listing: { projectPath: string; rows: unknown[]; startedAt: number }) => void) | null },
  listWatches: vi.fn(async () => [] as unknown[]),
}));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly }) }));
vi.mock('../system-health-service.js', () => ({ isWebhookRelayRunningInLastSample: () => true }));
vi.mock('../../../../lib/overdeck/pull-request-watches.js', () => ({ listPullRequestWatches: listWatches }));
vi.mock('../../../../lib/ci/project-ci-observation.js', () => ({ resolveProjectForRepo: () => ({ projectKey: 'r', repo: 'o/r', branch: 'main' }) }));
vi.mock('../../../../lib/overdeck/github-listing-repos.js', () => ({
  gitHubRepoForListing: async () => 'O/R', gitHubListingPaths: () => [], polyrepoMemberPathsForRepo: async () => [],
}));
vi.mock('../../../../lib/overdeck/pr-listing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/pr-listing.js')>()),
  setOpenListingObserver: (next: typeof observer.current) => { observer.current = next; },
}));

import { flushLedgerWrites, readLedgerWindow } from '../../../../lib/github-quota/ledger.js';
import { noteGitHubWebhook } from '../../../../lib/github-state/active.js';
import type { GitHubReaderMode } from '../../../../lib/github-state/config.js';
import { pruneSoakLog, readSoakLog, type SoakHeartbeat } from '../../../../lib/github-state/soak-log.js';
import { liveRing, resetCommitRingForTests, shadowRing } from '../github-wait/commit-ring.js';
import { githubStateSource } from '../github-wait/sources.js';
import { READER_START_DELAY_MS, startGitHubStateService, STORE_WEBHOOK_EVENTS, type GitHubStateServiceDeps } from '../github-state-service.js';

const SHA = 'a'.repeat(40);
const repository = { full_name: 'O/R' };
const pullRequest = { number: 7, state: 'open', head: { ref: 'feature/pan-7', sha: SHA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } }, updated_at: '2026-12-19T12:00:00Z', mergeable: true };
const checkSuite = { id: 5, status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: SHA, app: { slug: 'github-actions' } };

let home: string;
let stop: () => void = () => undefined;
const previousHome = process.env.OVERDECK_HOME;
const rest = vi.fn(async ({ path }: { path: string }) => {
  if (path.includes('/actions/')) return { status: 200, body: { workflow_runs: [] }, nextPath: null };
  return { status: 200, body: path.includes('pulls?') ? [] : {}, nextPath: null };
});
const deps = {
  rest, readReviews: async () => new Map(), listRepositories: async () => ['O/R'], coversRepo: async () => true,
  installationEvents: async () => ['pull_request', 'pull_request_review', 'check_run', 'check_suite', 'status'],
} as unknown as GitHubStateServiceDeps;
const started = async (mode: GitHubReaderMode, options = { isPeerDashboard: false }) => {
  stop = startGitHubStateService(options, { ...deps, readMode: async () => mode });
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-state-'));
  process.env.OVERDECK_HOME = home;
  vi.useFakeTimers({ now: Date.parse('2026-12-19T12:00:00Z') });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  resetCommitRingForTests();
  emitOnly.mockClear();
  rest.mockClear();
});
afterEach(async () => {
  stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await flushLedgerWrites();
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe('STORE_WEBHOOK_EVENTS', () => {
  it('is the eight events the store reads', () => {
    expect(STORE_WEBHOOK_EVENTS).toEqual([
      'pull_request', 'pull_request_review', 'check_run', 'check_suite', 'status', 'workflow_run', 'push', 'issues',
    ]);
  });
});

describe('startGitHubStateService (PAN-6698 WI-14)', () => {
  it.each([['mode off', 'off', false], ['a peer dashboard', 'shadow', true]] as const)('%s: runs nothing and leaves no ledger line', async (_name, mode, isPeerDashboard) => {
    await started(mode, { isPeerDashboard });
    noteGitHubWebhook('pull_request', { action: 'opened', repository, pull_request: pullRequest });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(rest).not.toHaveBeenCalled();
    expect(emitOnly).not.toHaveBeenCalled();
    expect(observer.current).toBeNull();
    await flushLedgerWrites();
    expect(readLedgerWindow(Date.now()).filter((entry) => entry.caller === 'github-state')).toEqual([]);
    expect(readSoakLog()).toEqual([]);
  });

  it('shadow: publishes webhook state, and changes nothing that waits read', async () => {
    const before = githubStateSource();
    await started('shadow');
    noteGitHubWebhook('pull_request', { action: 'opened', repository, pull_request: pullRequest });
    noteGitHubWebhook('check_suite', { action: 'completed', repository, check_suite: checkSuite });
    expect(emitOnly.mock.calls.map(([event]) => event.type)).toEqual(['github.pr_state_changed', 'github.ci_state_changed']);
    expect(emitOnly.mock.calls[0]![0].payload).toMatchObject({ key: { repository: 'o/r', number: 7 }, headSha: SHA, snapshot: { state: 'open', mergeable: true } });
    expect([shadowRing.size, liveRing.size]).toEqual([1, 0]);
    expect(githubStateSource()).toBe(before);
  });

  it('shadow: the reader starts after the boot traffic, and records heartbeats with the missing App events', async () => {
    await started('shadow');
    await vi.advanceTimersByTimeAsync(READER_START_DELAY_MS - 1);
    expect(rest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(101);
    expect(rest).toHaveBeenCalled();
    // Exactly to the first heartbeat.
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 100);
    // Pruning waits for the writes queued before it.
    await pruneSoakLog();
    expect(readSoakLog()).toHaveLength(1);
    const beat = readSoakLog()[0] as SoakHeartbeat;
    expect(beat).toMatchObject({
      mode: 'shadow', coversMs: 10 * 60_000, repositories: { tracked: 1, seeded: 1 }, missingEvents: { 'o/r': ['workflow_run', 'push', 'issues'] },
    });
    expect(beat.requests.app).toBe(rest.mock.calls.length);
  });

  it('PAN-6900: an event the App starts to send leaves the heartbeat list within an hour', async () => {
    const before = ['pull_request', 'pull_request_review', 'check_run', 'check_suite', 'status'];
    const installationEvents = vi.fn(async () => before);
    stop = startGitHubStateService({ isPeerDashboard: false }, { ...deps, installationEvents, readMode: async () => 'shadow' });
    await vi.advanceTimersByTimeAsync(READER_START_DELAY_MS + 10 * 60_000);
    installationEvents.mockResolvedValue([...before, 'workflow_run', 'push']);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await pruneSoakLog();
    const beats = readSoakLog() as SoakHeartbeat[];
    expect(beats[0]!.missingEvents).toEqual({ 'o/r': ['workflow_run', 'push', 'issues'] });
    expect(beats.at(-1)!.missingEvents).toEqual({ 'o/r': ['issues'] });
  });

  it('serve: waits read the store, and CI goes to the ring they read', async () => {
    await started('serve');
    noteGitHubWebhook('pull_request', { action: 'opened', repository, pull_request: pullRequest });
    noteGitHubWebhook('check_suite', { action: 'completed', repository, check_suite: checkSuite });
    expect([shadowRing.size, liveRing.size]).toEqual([0, 1]);
    const heard = vi.fn();
    const unsubscribe = githubStateSource().onChange('github:o/r', heard);
    noteGitHubWebhook('pull_request', { action: 'closed', repository, pull_request: { ...pullRequest, state: 'closed', updated_at: '2026-12-19T12:01:00Z' } });
    unsubscribe();
    expect(heard).toHaveBeenCalled();
    const serving = githubStateSource();
    stop();
    expect(githubStateSource()).not.toBe(serving);
  });
});
