/** PAN-7177: the answers are checked only while a page holds the stream, and the stream names each new revision and what changed (PAN-7355). */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => ({ hear: null as ((event: { type: string }) => void) | null }));
const answers = vi.hoisted(() => ({ paused: false, pauseReads: 0, listReads: 0, rows: [] as string[], listFails: false }));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ subscribe: (fn: typeof events.hear) => { events.hear = fn; return () => {}; } }) }));
vi.mock('../../../../lib/overdeck/control-settings.js', () => ({ isDeaconGloballyPaused: () => { answers.pauseReads += 1; return answers.paused; } }));
vi.mock('../../routes/workspace-registry.js', () => ({ workspaceRegistryList: async () => { answers.listReads += 1; if (answers.listFails) throw new Error('busy'); return { workspaces: answers.rows }; } }));
vi.mock('../../../../lib/notifications/pause.js', () => ({ readNotificationPause: () => ({ paused: false, until: null }) }));
vi.mock('../../routes/tts.js', () => ({ getTtsControlState: async () => ({ muted: false, daemon: { phase: 'stopped' } }) }));
vi.mock('../../routes/linear-mcp-auth.js', () => ({ linearMcpAuthStatus: async () => ({ status: 'none' }) }));
vi.mock('../../routes/codex-auth.js', async () => ({ codexAuthStatus: (await import('effect')).Effect.succeed({ status: 'valid' }) }));
vi.mock('../../routes/deft.js', () => ({ deftIssueList: async () => ({ issues: [] }) }));
vi.mock('../../routes/cliproxy.js', () => ({ refreshStatus: async () => ({ running: true }) }));
vi.mock('../../routes/misc/trackers.js', () => ({ trackerStatus: () => ({ configured: [] }) }));
vi.mock('../claude-account-sessions.js', () => ({ listStrandedSessions: async () => ({ sessions: [] }) }));
vi.mock('../sync-auto-service.js', () => ({ getSyncStatus: () => ({ needed: false }) }));
vi.mock('../harness-auto-update-service.js', () => ({ getHarnessAutoUpdateSnapshot: () => ({ failures: [] }) }));
vi.mock('../system-health-service.js', () => ({ getDeployStaleness: async () => null }));

import { type PageStatusChange, readPageStatus, subscribePageStatus } from '../page-status.js';
import { wakePageStatus } from '../page-status-wake.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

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
