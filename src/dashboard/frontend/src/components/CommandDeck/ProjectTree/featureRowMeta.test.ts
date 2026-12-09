import { describe, it, expect } from 'vitest';

import { featureRowMetaParts } from './featureRowMeta';

describe('featureRowMetaParts (PAN-6349 ship wording)', () => {
  it('ship phase with shipStatus ready-to-merge reads "Ready to merge"', () => {
    expect(featureRowMetaParts({ phase: 'ship', needsYou: false, shipStatus: 'ready-to-merge' })[0]).toBe('Ready to merge');
  });

  it('ship phase with shipStatus needs-close-out reads "Merged · needs close-out"', () => {
    expect(featureRowMetaParts({ phase: 'ship', needsYou: false, shipStatus: 'needs-close-out' })[0]).toBe('Merged · needs close-out');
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
