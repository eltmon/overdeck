import { describe, it, expect } from 'vitest';

import { featureRowMetaParts } from './featureRowMeta';

describe('featureRowMetaParts (PAN-6349 ship wording)', () => {
  it('ship phase with shipStatus ready-to-merge reads "Ready to merge"', () => {
    expect(featureRowMetaParts({ phase: 'ship', needsYou: false, shipStatus: 'ready-to-merge' })[0]).toBe('Ready to merge');
  });

  it('ship phase with shipStatus merged reads "Merged", and what happens next when that is known', () => {
    const row = { phase: 'ship', needsYou: false, shipStatus: 'merged' } as const;
    expect(featureRowMetaParts(row)[0]).toBe('Merged');
    expect(featureRowMetaParts({ ...row, merged: { text: 'Merged · close it yourself' } })[0]).toBe('Merged · close it yourself');
    // The words of a merged issue never stand on a row that is not merged.
    expect(featureRowMetaParts({ ...row, shipStatus: 'closed', merged: { text: 'Merged' } })[0]).toBe('Closed');
  });

  it('ship phase with shipStatus closed reads "Closed"', () => {
    expect(featureRowMetaParts({ phase: 'ship', needsYou: false, shipStatus: 'closed' })[0]).toBe('Closed');
  });

  it('needsYou wins over the ship wording', () => {
    expect(featureRowMetaParts({ phase: 'ship', needsYou: true, shipStatus: 'ready-to-merge' })[0]).toBe('Needs you');
  });

  it('a non-ship phase reads its STAGE_WORDS entry regardless of shipStatus', () => {
    expect(featureRowMetaParts({ phase: 'work', needsYou: false, shipStatus: 'closed' })[0]).toBe('Building');
  });

  it.each(['Building: Fix login', 'Waiting: Fix login', 'Stalled: no agent since Dec 25'])('says "%s" in place of the stage word, unless it needs you (PAN-7562)', (standing) => {
    const row = { phase: 'work', shipStatus: 'closed', standing, taskTotals: { total: 7, closed: 3 } } as const;
    expect(featureRowMetaParts({ ...row, needsYou: false })).toEqual([standing, '3 of 7 items']);
    expect(featureRowMetaParts({ ...row, needsYou: true })).toEqual(['Needs you', '3 of 7 items']);
  });

  it('model and task-total parts still follow the stage word', () => {
    const parts = featureRowMetaParts({
      phase: 'ship',
      needsYou: false,
      shipStatus: 'ready-to-merge',
      sessions: [{ presence: 'active', model: 'claude-opus-5-5', startedAt: '2026-12-09T00:00:00Z' }],
      taskTotals: { total: 4, closed: 2 },
    });
    expect(parts).toEqual(['Ready to merge', 'opus-5-5', '2 of 4 items']);
  });
});
