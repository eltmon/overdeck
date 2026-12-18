/**
 * PAN-6517: a deferred planning hand-off whose retry is refused by a budget
 * hold stands down. Retrying cannot clear it: only an operator resume can.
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
const deferred = await import('../deferred-handoff.js');

const T0 = Date.parse('2026-12-14T10:00:00.000Z');
const MINUTE = 60_000;
const ISSUE = 'PAN-6517';

let workspace: string;
let spawn: ReturnType<typeof vi.fn>;

function deps(): Parameters<typeof deferred.retryDeferredHandoffs>[1] {
  return {
    listWorkspaces: () => [{ id: 'ws1', issueId: ISSUE, path: workspace }] as never,
    liveAgentInventory: vi.fn(async () => ({ backend: 'herdr', panes: [] })) as never,
    getAgentState: vi.fn(() => null) as never,
    readConsent: vi.fn(async () => true) as never,
    spawn: spawn as never,
    emitActivity: vi.fn() as never,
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
  deferred.recordHandoffDeferred({ workspacePath: workspace, issueId: ISSUE, error: 'Agent ceiling reached', httpStatus: 429 });
});

afterEach(() => {
  setCloisterEventStoreProvider(null);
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
});
