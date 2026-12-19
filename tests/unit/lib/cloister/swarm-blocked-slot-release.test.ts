/**
 * PAN-6788: a typed `SlotArchiveRefusedError` from `archiveBlockedSwarmSlot` means the archive
 * moved nothing, so `releaseBlockedSlots` reports it as a needs-you action and keeps the slot's
 * assignment, instead of failing the whole swarm tick the way an untyped failure (fetch, push,
 * rename) still does.
 */
import { describe, expect, it, vi } from 'vitest';

const releaseBlockedSwarmSlot = vi.fn(async () => undefined);
vi.mock('../../../../src/lib/cloister/deacon-swarm-record.js', () => ({ releaseBlockedSwarmSlot }));

const { releaseBlockedSlots, SlotArchiveRefusedError } = await import('../../../../src/lib/cloister/swarm-blocked-slot.js');
import type { SlotReconcileResult } from '../../../../src/lib/cloister/swarm-slot-reconcile.js';
import type { XBriefDocument, XBriefItem } from '../../../../src/lib/xbrief/types.js';

function planItem(id: string, status: XBriefItem['status']): XBriefItem {
  return { id, title: id, status };
}

function plan(items: XBriefItem[]): XBriefDocument {
  return {
    xBRIEFInfo: {
      version: '0.6',
      created: '2026-12-19T00:00:00.000Z',
      updated: '2026-12-19T00:00:00.000Z',
      author: 'test',
      description: 'blocked slot archive refusal',
    },
    plan: {
      id: 'pan-6788',
      title: 'blocked slot archive refusal',
      status: 'active',
      created: '2026-12-19T00:00:00.000Z',
      updated: '2026-12-19T00:00:00.000Z',
      items,
      edges: [],
    },
  };
}

function inFlightSlot(slotIndex: number, itemId: string): SlotReconcileResult['inFlight'][number] {
  return {
    itemId,
    slotIndex,
    status: 'in_flight',
    branch: `feature/pan-1-slot-${slotIndex}`,
    agentId: `agent-pan-1-slot-${slotIndex}`,
  };
}

function reconciled(inFlight: SlotReconcileResult['inFlight']): SlotReconcileResult {
  return { issueId: 'PAN-1', merged: [], pending: [], inFlight, branches: [], agents: [] };
}

function baseDeps(archiveBlockedSlot: (issueId: string, workspacePath: string, slotIndex: number, branch: string) => Promise<never | Awaited<ReturnType<typeof releaseBlockedSwarmSlot>>>) {
  return {
    listSessionNames: async () => [],
    isPaneDead: async () => true,
    isSlotWorktreeClean: async () => true,
    isSlotBranchPushed: async () => true,
    archiveBlockedSlot,
    prepareReleasedSlot: vi.fn(async () => undefined),
  };
}

describe('releaseBlockedSlots archive refusal (PAN-6788)', () => {
  it('reports a typed refusal as a needs-you action and preserves the slot', async () => {
    const archiveBlockedSlot = vi.fn(async () => { throw new SlotArchiveRefusedError(1, 'refused.'); });
    const deps = baseDeps(archiveBlockedSlot);

    const actions = await releaseBlockedSlots('PAN-1', '/w/feature-pan-1', plan([planItem('wi-1', 'blocked')]), reconciled([inFlightSlot(1, 'wi-1')]), deps);

    expect(actions).toContain('[swarm] needs-you PAN-1: blocked slot 1 could not be archived (Cannot archive blocked slot 1: refused.); preserving assignment');
    expect(releaseBlockedSwarmSlot).not.toHaveBeenCalled();
    expect(deps.prepareReleasedSlot).not.toHaveBeenCalled();
  });

  it('still releases a later slot after an earlier one refuses', async () => {
    const archiveBlockedSlot = vi.fn(async (_issueId: string, _workspacePath: string, slotIndex: number) => {
      if (slotIndex === 1) throw new SlotArchiveRefusedError(1, 'refused.');
      return { archivedBranch: 'a', archivedWorktree: '/w', replacementBranch: 'r', releasedAt: 't' };
    });
    const deps = baseDeps(archiveBlockedSlot);

    const actions = await releaseBlockedSlots(
      'PAN-1',
      '/w/feature-pan-1',
      plan([planItem('wi-1', 'blocked'), planItem('wi-2', 'blocked')]),
      reconciled([inFlightSlot(1, 'wi-1'), inFlightSlot(2, 'wi-2')]),
      deps,
    );

    expect(actions.some(action => action.includes('released blocked slot 2'))).toBe(true);
  });

  it('still fails the tick for an untyped failure', async () => {
    const archiveBlockedSlot = vi.fn(async () => { throw new Error('push failed'); });
    const deps = baseDeps(archiveBlockedSlot);

    await expect(releaseBlockedSlots('PAN-1', '/w/feature-pan-1', plan([planItem('wi-1', 'blocked')]), reconciled([inFlightSlot(1, 'wi-1')]), deps))
      .rejects.toThrow(/push failed/);
  });
});
