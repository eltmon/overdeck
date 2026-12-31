/**
 * PAN-6732 (WI-3): a work start whose automatic stack rebuilds are spent is a
 * final failure, one pinned feed row under a deterministic id. The start that
 * next gets past the gate re-emits the id as timeline success. An ordinary
 * start, and a rebuild that will be retried, write no feed row.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActivityFeedFold, type FeedSourceEvent } from '@overdeck/contracts';

const mocks = vi.hoisted(() => ({
  healthy: false,
  changesRequested: false,
  events: [] as string[],
  appendOnce: vi.fn(),
}));

vi.mock('../../workspace/stack-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/stack-health.js')>()),
  getWorkspaceStackHealth: vi.fn(() => Effect.succeed({
    healthy: mocks.healthy,
    reasons: mocks.healthy ? [] : ['api exited (1)'],
    lastObserved: '2026-12-19T00:00:00.000Z',
  })),
}));
vi.mock('../../workspace/stack-restore.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/stack-restore.js')>()),
  restoreReclaimedStackForSpawn: vi.fn(async () => undefined),
}));
vi.mock('../../workspace/disk-cost.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace/disk-cost.js')>()),
  resolveIssueStackDiskHold: vi.fn(async () => null),
}));
vi.mock('../../workspace/rebuild-stack.js', () => ({
  rebuildWorkspaceStack: vi.fn(() => Effect.succeed({ success: false, error: 'compose up failed' })),
}));
vi.mock('../../cloister/pr-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../cloister/pr-facts.js')>()),
  getPrFacts: vi.fn(async () => {
    const { currentGitHubEvent } = await import('../../github-quota/event.js');
    mocks.events.push(`${currentGitHubEvent()?.kind} ${currentGitHubEvent()?.subject}`);
    return { changesRequested: mocks.changesRequested };
  }),
}));
// No event store is wired, as in the `pan start` CLI, so rows go out through this client.
vi.mock('../../cloister/deacon-event-client.js', () => ({
  createDeaconEventClient: () => ({ appendOnce: mocks.appendOnce }),
}));

import { appendPipelineEntry } from '../../cloister/pipeline-journal.js';
import { assertWorkspaceStackHealthyForSpawn } from '../workspace-stack-spawn-gate.js';

const MINUTE = 60_000;
let events: FeedSourceEvent[];

function rows(): Array<Record<string, unknown>> {
  return events.map((event) => event.payload as Record<string, unknown>);
}

/** Three failed rebuilds, each past the cooldown. The next start finds them spent. */
async function spendRebuilds(issueId: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(assertWorkspaceStackHealthyForSpawn(issueId, 'work')).rejects.toThrow('Automatic rebuild failed');
    await vi.advanceTimersByTimeAsync(16 * MINUTE);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-19T00:00:00.000Z'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  mocks.healthy = false;
  mocks.changesRequested = false;
  events = [];
  mocks.appendOnce.mockReset();
  mocks.appendOnce.mockImplementation(async (event: FeedSourceEvent) => {
    events.push(event);
    return 'appended';
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('final failure of a work start with a broken stack (PAN-6732)', () => {
  it('exhausted rebuilds emit one feed error through the portable path; a later successful start re-emits the same id as timeline success', async () => {
    await spendRebuilds('PAN-67321');
    expect(rows()).toEqual([]); // a rebuild that will be retried is no feed row

    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67321', 'work')).rejects.toThrow('Automatic rebuilds failed 3 times');
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67321', 'work')).rejects.toThrow('Automatic rebuilds failed 3 times');
    expect(rows()).toEqual([expect.objectContaining({
      id: 'final-failure:agent-start:PAN-67321',
      audience: 'feed',
      level: 'error',
      needsYou: true,
      issueId: 'PAN-67321',
      message: expect.stringContaining('pan workspace rebuild PAN-67321'),
      details: expect.stringContaining('api exited (1)'),
    })]);

    mocks.healthy = true;
    await assertWorkspaceStackHealthyForSpawn('PAN-67321', 'work');
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toMatchObject({ id: 'final-failure:agent-start:PAN-67321', audience: 'timeline', level: 'success', issueId: 'PAN-67321' });

    await assertWorkspaceStackHealthyForSpawn('PAN-67321', 'work'); // an ordinary start writes nothing
    expect(rows()).toHaveLength(2);
  });

  it('writes no second row for a hand-off that has one already (PAN-8174)', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-8174-gate-'));
    try {
      appendPipelineEntry(workspace, { type: 'handoff.retried', issueId: 'PAN-67327', data: { attempt: 2, announced: true } });
      await spendRebuilds('PAN-67327');
      await expect(assertWorkspaceStackHealthyForSpawn('PAN-67327', 'work', false, workspace)).rejects.toThrow('Automatic rebuilds failed 3 times');
      expect(rows()).toEqual([]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('clears the pinned row of an issue that was already past its first start', async () => {
    const fold = createActivityFeedFold();
    const feed = () => fold.rows().map((row) => row.kind === 'issue' && [row.stage, row.needsYou]);
    const at = '2026-12-18T00:00:00.000Z';
    fold.apply({ type: 'pipeline.journal', timestamp: at, payload: { issueId: 'PAN-67322', entry: { type: 'verification.failed', at, data: {} } } });

    await spendRebuilds('PAN-67322');
    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67322', 'work')).rejects.toThrow();
    events.splice(0).forEach((event) => fold.apply(event));
    expect(feed()).toEqual([['could-not-start', true]]);

    mocks.healthy = true;
    await assertWorkspaceStackHealthyForSpawn('PAN-67322', 'work');
    events.splice(0).forEach((event) => fold.apply(event));
    expect(feed()).toEqual([['fixing-checks', false]]);
  });

  it('reads the verdict of the pull request for the work that starts (PAN-7552)', async () => {
    mocks.events.length = 0;
    mocks.changesRequested = true;
    await assertWorkspaceStackHealthyForSpawn('pan-67326', 'work');
    expect(mocks.events).toEqual(['review-remarks PAN-67326']);
  });

  it.each([
    ['the operator overrides to the host', 'PAN-67323', () => true],
    ['a rework start falls back to the host', 'PAN-67324', () => { mocks.changesRequested = true; return false; }],
  ])('clears the failure when %s', async (_name, issueId, arrange) => {
    await spendRebuilds(issueId);
    await expect(assertWorkspaceStackHealthyForSpawn(issueId, 'work')).rejects.toThrow();

    await assertWorkspaceStackHealthyForSpawn(issueId, 'work', arrange());

    expect(rows().map((row) => row['audience'])).toEqual(['feed', 'timeline']);
  });

  it('refuses the start within seconds when the dashboard never answers, and sends the row on the next refusal', async () => {
    await spendRebuilds('PAN-67325');
    mocks.appendOnce.mockReturnValueOnce(new Promise(() => {}));

    const refusal = expect(assertWorkspaceStackHealthyForSpawn('PAN-67325', 'work')).rejects.toThrow('Automatic rebuilds failed 3 times');
    await vi.advanceTimersByTimeAsync(3_000);
    await refusal;
    expect(rows()).toEqual([]);

    await expect(assertWorkspaceStackHealthyForSpawn('PAN-67325', 'work')).rejects.toThrow();
    expect(rows()).toHaveLength(1);
  });
});
