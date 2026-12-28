/** PAN-7177: the answers are checked only while a page holds the stream, and the stream names each new revision and what changed (PAN-7355). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => ({ hear: null as ((event: { type: string }) => void) | null }));
const answers = vi.hoisted(() => ({ paused: false, pauseReads: 0, listReads: 0, rows: [] as string[], listFails: false, speaking: false, queueDepth: 0, daemonReads: 0, health: 'healthy' }));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ subscribe: (fn: typeof events.hear) => { events.hear = fn; return () => {}; } }) }));
vi.mock('../../../../lib/overdeck/control-settings.js', () => ({ isDeaconGloballyPaused: () => { answers.pauseReads += 1; return answers.paused; } }));
vi.mock('../../routes/workspace-registry.js', () => ({ workspaceRegistryList: async () => { answers.listReads += 1; if (answers.listFails) throw new Error('busy'); return { workspaces: answers.rows }; } }));
vi.mock('../../../../lib/notifications/pause.js', () => ({ readNotificationPause: () => ({ paused: false, until: null }) }));
vi.mock('../../routes/tts.js', () => ({ getTtsControlState: async () => {
  answers.daemonReads += 1;
  return { muted: false, speaking: answers.speaking, daemon: { phase: 'healthy', queueDepth: answers.queueDepth } };
} }));
vi.mock('../../routes/linear-mcp-auth.js', () => ({ linearMcpAuthStatus: async () => ({ status: 'none' }) }));
vi.mock('../../routes/codex-auth.js', async () => ({ codexAuthStatus: (await import('effect')).Effect.succeed({ status: 'valid' }) }));
vi.mock('../../routes/deft.js', () => ({ deftIssueList: async () => ({ issues: [] }) }));
vi.mock('../../routes/cliproxy.js', () => ({ refreshStatus: async () => ({ running: true }) }));
vi.mock('../../routes/misc/trackers.js', () => ({ trackerStatus: () => ({ configured: [] }) }));
vi.mock('../claude-account-sessions.js', () => ({ listStrandedSessions: async () => ({ sessions: [] }) }));
vi.mock('../sync-auto-service.js', () => ({ getSyncStatus: () => ({ needed: false }) }));
vi.mock('../harness-auto-update-service.js', () => ({ getHarnessAutoUpdateSnapshot: () => ({ failures: [] }) }));
vi.mock('../system-health-service.js', () => ({ getDeployStaleness: async () => null }));

// The announced sources read the real machine; page-status-announced.test.ts covers them.
vi.mock('../page-status-announced.js', () => ({
  ANNOUNCED_ROUTES: { systemHealth: '/api/system/health' },
  announcedSources: { systemHealth: { everyMs: 15_000, large: true, read: () => answers.health } },
}));

import type { GitHubLooks } from '@overdeck/contracts';

import { networkChangeKey, type PageStatusChange, readPageStatus, subscribePageStatus } from '../page-status.js';
import { wakePageStatus } from '../page-status-wake.js';

// The module keeps the times of its reads from one test to the next, so the clock must not go back.
let clock = Date.now();
beforeEach(() => { vi.useFakeTimers({ now: clock }); });
afterEach(() => { clock = Date.now(); vi.useRealTimers(); });

it('checks for a page that holds the stream, and stops with the last one', async () => {
  const heard: number[] = [];
  const release = subscribePageStatus(({ revision }) => heard.push(revision));
  const second = subscribePageStatus(() => {});
  expect(heard).toHaveLength(1);
  await readPageStatus();
  await vi.advanceTimersByTimeAsync(1_000);

  answers.paused = true;
  wakePageStatus('deaconPause');
  await vi.advanceTimersByTimeAsync(1_000);
  const answer = await readPageStatus(heard.at(-1));
  expect(answer.feeds.deaconPause).toEqual({ paused: true });
  expect(answer.revision).toBe(heard.at(-1));

  await vi.advanceTimersByTimeAsync(20_000);
  const before = answers.listReads;
  events.hear!({ type: 'agent.activity_changed' });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(answers.listReads).toBe(before);
  events.hear!({ type: 'issue_state.changed' });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(answers.listReads).toBe(before + 1);

  release();
  second();
  answers.pauseReads = 0;
  answers.listReads = 0;
  await vi.advanceTimersByTimeAsync(600_000);
  expect([answers.pauseReads, answers.listReads]).toEqual([0, 0]);
});

it('names a changed answer, and sends no names when an answer came or went', async () => {
  const heard: PageStatusChange[] = [];
  const release = subscribePageStatus((change) => heard.push(change));
  expect(heard).toEqual([{ revision: expect.any(Number) }]);
  await readPageStatus();
  await vi.advanceTimersByTimeAsync(1_000);

  const change = async (next: Partial<typeof answers>) => {
    heard.length = 0;
    Object.assign(answers, next);
    wakePageStatus('workspaceRegistry');
    await vi.advanceTimersByTimeAsync(1_000);
    return heard;
  };
  expect(await change({ rows: ['a'] })).toEqual([{ revision: expect.any(Number), changed: ['workspaceRegistry'] }]);
  expect(await change({})).toEqual([]);
  // toStrictEqual: an old page ignores the field, but a present `changed: undefined` is not what the server means.
  expect(await change({ listFails: true })).toStrictEqual([{ revision: expect.any(Number) }]);
  expect(await change({ listFails: false })).toStrictEqual([{ revision: expect.any(Number) }]);
  release();
});

it('names the system health within 2 s of the event that its state changed', async () => {
  const heard: PageStatusChange[] = [];
  const release = subscribePageStatus((change) => heard.push(change));
  await readPageStatus();
  await vi.advanceTimersByTimeAsync(1_000);
  heard.length = 0;
  answers.health = 'critical';
  events.hear!({ type: 'system.health_severity_changed' });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(heard).toEqual([{ revision: expect.any(Number), changed: ['systemHealth'] }]);
  release();
});

describe('speech (PAN-7355)', () => {
  const readsIn = async (ms: number) => {
    answers.daemonReads = 0;
    await vi.advanceTimersByTimeAsync(ms);
    return answers.daemonReads;
  };
  const heard: PageStatusChange[] = [];
  let release = () => {};
  beforeEach(async () => {
    Object.assign(answers, { speaking: false, queueDepth: 0 });
    release = subscribePageStatus((change) => heard.push(change));
    await readPageStatus();
    // The burst of an earlier test has passed.
    await vi.advanceTimersByTimeAsync(30_000);
    heard.length = 0;
  });
  afterEach(() => release());

  it('sends the start and the end as values, with the same revision', async () => {
    const { revision } = await readPageStatus();
    wakePageStatus('ttsControl');
    answers.speaking = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(heard).toEqual([{ revision, changed: [], speaking: true }]);
    answers.queueDepth = 2;
    await vi.advanceTimersByTimeAsync(5_000);
    Object.assign(answers, { speaking: false, queueDepth: 0 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(heard).toEqual([{ revision, changed: [], speaking: true }, { revision, changed: [], speaking: false }]);
  });

  it('asks the daemon every second for 10 s after a spoken announcement, and while it speaks or has a queue', async () => {
    expect(await readsIn(60_000)).toBeLessThanOrEqual(6);
    wakePageStatus('ttsControl');
    expect(await readsIn(1_000)).toBe(1);
    expect(await readsIn(8_000)).toBe(8);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await readsIn(60_000)).toBeLessThanOrEqual(6);

    answers.speaking = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await readsIn(30_000)).toBe(30);
    Object.assign(answers, { speaking: false, queueDepth: 1 });
    expect(await readsIn(30_000)).toBe(30);
    answers.queueDepth = 0;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await readsIn(60_000)).toBeLessThanOrEqual(6);
  });

  it('tells a page that opens during speech, and still finds the end', async () => {
    answers.speaking = true;
    await vi.advanceTimersByTimeAsync(10_000);
    release();
    // Nobody watched since: what it knew says nothing about now.
    const later: PageStatusChange[] = [];
    release = subscribePageStatus((change) => later.push(change));
    expect(later[0]).not.toHaveProperty('speaking');
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    await readPageStatus();
    release = subscribePageStatus((change) => later.push(change));
    expect(later.at(-1)).toMatchObject({ speaking: true });
    answers.speaking = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(later.at(-1)).toMatchObject({ speaking: false });
  });

  it('asks nothing after the last page has gone', async () => {
    answers.speaking = true;
    await vi.advanceTimersByTimeAsync(10_000);
    release();
    expect(await readsIn(60_000)).toBe(0);
  });
});

it('tells a page when the next read of GitHub moves by minutes, not by seconds (PAN-7683)', () => {
  const NEXT = 1_000 * 5 * 60_000;
  const keyOf = (nextPulseAt: number | null) => networkChangeKey({
    dataMode: { setting: 'normal', low: false, reason: null }, outages: [], held: null, gitHubStart: null, gitHubHour: null,
    gitHub: { lastPulseAt: 1, nextPulseAt, failure: null, repositories: {} },
  });
  expect(keyOf(NEXT - 60_000)).toEqual(keyOf(NEXT));
  expect(keyOf(NEXT + 6 * 60 * 60_000)).not.toEqual(keyOf(NEXT));
  expect(keyOf(null)).not.toEqual(keyOf(NEXT));
});

it('tells a page of the hour of looks when it is over, and when one was missing for more than a minute (PAN-7648)', () => {
  const hour: GitHubLooks = { startedAt: 1, endedAt: null, wanted: 3, made: 3, refused: 0, longestGapMs: 0, longestGapCaller: null, callers: [] };
  const keyOf = (over: Partial<GitHubLooks>) => networkChangeKey({
    dataMode: { setting: 'normal', low: false, reason: null }, outages: [], gitHub: null, held: null, gitHubStart: null, gitHubHour: { ...hour, ...over },
  });
  expect(keyOf({ wanted: 40, refused: 1, longestGapMs: 60_000 })).toEqual(keyOf({}));
  expect(keyOf({ endedAt: 2 })).not.toEqual(keyOf({}));
  expect(keyOf({ longestGapMs: 60_001 })).not.toEqual(keyOf({}));
});
