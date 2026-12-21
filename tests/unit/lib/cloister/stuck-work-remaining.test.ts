import { Effect } from 'effect';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readWorkspacePlan: vi.fn(),
}));

vi.mock('../../../../src/lib/xbrief/io.js', () => ({
  readWorkspacePlan: mocks.readWorkspacePlan,
}));

const { readOpenPlanWork } = await import('../../../../src/lib/cloister/stuck-work-remaining.js');

type Item = { id: string; title: string; status: string };

function plan(items: Item[], edges: { from: string; to: string; type: string }[] = []) {
  return { xBRIEFInfo: { version: '0.8' }, plan: { id: 'PAN-1', title: 'Plan', status: 'running', items, edges } };
}

describe('readOpenPlanWork (PAN-6963)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('names the first dispatchable item and counts every open item', async () => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([
      { id: 'row-status', title: 'Row status', status: 'completed' },
      { id: 'list-model', title: 'List model', status: 'pending' },
      { id: 'list-view', title: 'List view', status: 'pending' },
      { id: 'docs', title: 'Docs', status: 'pending' },
    ], [{ from: 'list-model', to: 'list-view', type: 'blocks' }])));

    await expect(readOpenPlanWork('/ws')).resolves.toEqual({
      nextItem: { id: 'list-model', title: 'List model' },
      openCount: 3,
      inProgress: false,
    });
  });

  it.each(['in_progress', 'running'])('prefers the item the agent already claimed (%s)', async (status) => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([
      { id: 'a', title: 'A', status: 'pending' },
      { id: 'b', title: 'B', status },
    ])));

    await expect(readOpenPlanWork('/ws')).resolves.toEqual({ nextItem: { id: 'b', title: 'B' }, openCount: 2, inProgress: true });
  });

  it('answers null when every item is closed', async () => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([
      { id: 'a', title: 'A', status: 'completed' },
      { id: 'b', title: 'B', status: 'cancelled' },
    ])));

    await expect(readOpenPlanWork('/ws')).resolves.toBeNull();
  });

  it('answers null when only blocked items are left', async () => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([
      { id: 'a', title: 'A', status: 'completed' },
      { id: 'b', title: 'B', status: 'blocked' },
    ])));

    await expect(readOpenPlanWork('/ws')).resolves.toBeNull();
  });

  it('answers null when there is no plan or it cannot be read', async () => {
    mocks.readWorkspacePlan.mockReturnValueOnce(Effect.succeed(null));
    await expect(readOpenPlanWork('/ws')).resolves.toBeNull();

    mocks.readWorkspacePlan.mockReturnValueOnce(Effect.fail(new Error('merge conflict')));
    await expect(readOpenPlanWork('/ws')).resolves.toBeNull();
  });
});
