/**
 * PAN-6517: a deferred planning hand-off whose retry is refused by a budget
 * hold stands down. Retrying cannot clear it: only an operator resume can.
 * PAN-6732: a give-up is one pinned feed error; a stand-down is timeline history.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  notifyPipeline: vi.fn(),
  getInternalToken: vi.fn(() => 'test-internal-token'),
}));

vi.mock('../../pipeline-notifier.js', () => ({ notifyPipeline: mocks.notifyPipeline }));
vi.mock('../../internal-token.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../internal-token.js')>()),
  getInternalToken: mocks.getInternalToken,
}));

const { readPipelineJournal } = await import('../pipeline-journal.js');
const { setCloisterEventStoreProvider } = await import('../event-store-provider.js');
const { setActivityEventStoreProvider } = await import('../../activity-logger.js');
const deferred = await import('../deferred-handoff.js');

const T0 = Date.parse('2026-12-14T10:00:00.000Z');
const MINUTE = 60_000;
const ISSUE = 'PAN-6517';

let workspace: string;
let spawn: ReturnType<typeof vi.fn>;
let activity: Array<Record<string, unknown>>;

function deps(): Parameters<typeof deferred.retryDeferredHandoffs>[1] {
  return {
    listWorkspaces: () => [{ id: 'ws1', issueId: ISSUE, path: workspace }] as never,
    liveAgentInventory: vi.fn(async () => ({ backend: 'herdr', panes: [] })) as never,
    getAgentState: vi.fn(() => null) as never,
    readConsent: vi.fn(async () => true) as never,
    spawn: spawn as never,
  };
}

async function tick(minutes = 1): Promise<string[]> {
  await vi.advanceTimersByTimeAsync(minutes * MINUTE);
  return deferred.retryDeferredHandoffs(Date.now(), deps());
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  workspace = mkdtempSync(join(tmpdir(), 'pan-6517-deferred-'));
  spawn = vi.fn(async () => ({
    spawned: false,
    skippedReason: 'budget-paused',
    error: 'PAN-6517 is paused by its book budget (spent $8.00 plus $2.00 in flight of $10.00).',
  }));
  setCloisterEventStoreProvider(() => ({ append: () => 1 }));
  activity = [];
  setActivityEventStoreProvider(() => ({
    append: () => 1,
    appendAsync: async (event) => activity.push(event.payload as unknown as Record<string, unknown>),
  }));
  deferred.recordHandoffDeferred({ workspacePath: workspace, issueId: ISSUE, error: 'Agent ceiling reached', httpStatus: 429 });
});

afterEach(() => {
  setCloisterEventStoreProvider(null);
  setActivityEventStoreProvider(null);
  vi.useRealTimers();
  rmSync(workspace, { recursive: true, force: true });
});

describe('retryDeferredHandoffs on a budget refusal', () => {
  it('journals a stand-down and sends no further spawn request', async () => {
    await tick(2); // first retry, refused by the budget
    expect(spawn).toHaveBeenCalledTimes(1);
    const entries = readPipelineJournal(workspace).filter((entry) => entry.type.startsWith('handoff.') || entry.type === 'planning.failed');
    expect(entries.at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'stood-down' } });
    expect(entries.some((entry) => entry.type === 'planning.failed')).toBe(false);

    await tick(30);
    await tick(120);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('giving up emits one feed error with the final-failure id; standing down emits a timeline row', async () => {
    await tick(2); // refused by the budget: stood down
    expect(activity).toEqual([expect.objectContaining({
      audience: 'timeline', level: 'info', issueId: ISSUE, message: expect.stringContaining('no longer retried'),
    })]);

    activity.length = 0;
    spawn.mockResolvedValue({ spawned: false, skippedReason: 'guardrails', error: 'Agent ceiling reached' });
    deferred.recordHandoffDeferred({ workspacePath: workspace, issueId: ISSUE, error: 'Agent ceiling reached', httpStatus: 429 });
    for (let pass = 0; pass < 13; pass += 1) await tick(10);

    expect(readPipelineJournal(workspace).at(-1)).toMatchObject({ type: 'handoff.abandoned', data: { outcome: 'gave-up' } });
    expect(activity).toEqual([expect.objectContaining({
      id: `final-failure:agent-start:${ISSUE}`,
      audience: 'feed',
      level: 'error',
      needsYou: true,
      issueId: ISSUE,
      message: expect.stringContaining(`Run pan start ${ISSUE}`),
    })]);
  });
});
