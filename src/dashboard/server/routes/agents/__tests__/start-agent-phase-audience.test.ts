import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createActivityFeedFold } from '@overdeck/contracts';

const { emitActivityEntry } = vi.hoisted(() => ({ emitActivityEntry: vi.fn() }));

vi.mock('../../../../../lib/activity-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/activity-logger.js')>()),
  emitActivityEntry,
}));

import { emitStartAgentPhase } from '../shared.js';

describe('start-agent phase rows (PAN-6732)', () => {
  beforeEach(() => {
    emitActivityEntry.mockClear();
  });

  it('every start-agent phase row is diagnostic', () => {
    const fold = createActivityFeedFold();
    for (const phase of ['guardrails', 'stackHealthGate', 'spawn'] as const) {
      for (const status of ['start', 'success', 'skipped', 'failure'] as const) {
        emitStartAgentPhase('pan-1', phase, status, 'why');
      }
    }
    const rows = emitActivityEntry.mock.calls.map(([entry]) => entry);
    expect(rows).toHaveLength(12);
    expect(rows.every((row) => row.audience === 'diagnostic')).toBe(true);

    rows.forEach((row, i) => fold.apply({ type: 'activity.entry', timestamp: '2026-12-19T10:00:00.000Z', payload: { ...row, id: `row-${i}` } }));
    expect(fold.rows()).toEqual([]);
  });
});
