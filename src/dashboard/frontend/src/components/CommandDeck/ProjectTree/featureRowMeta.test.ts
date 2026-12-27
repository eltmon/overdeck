import { describe, it, expect } from 'vitest';

import { featureRowMetaParts } from './featureRowMeta';

describe('featureRowMetaParts (PAN-5293 F-D16)', () => {
  it('names the newest active model and the progress', () => {
    expect(featureRowMetaParts({
      sessions: [
        { presence: 'active', model: 'claude-sonnet-4-6', startedAt: '2026-12-08T00:00:00Z' },
        { presence: 'active', model: 'claude-opus-5-5', startedAt: '2026-12-09T00:00:00Z' },
        { presence: 'ended', model: 'claude-haiku-5-5', startedAt: '2026-12-10T00:00:00Z' },
      ],
      taskTotals: { total: 4, closed: 2 },
    })).toEqual(['opus-5-5', '2 of 4 items']);
  });

  it('says nothing without an active agent and without items', () => {
    expect(featureRowMetaParts({ sessions: [{ presence: 'ended', model: 'm', startedAt: '' }], taskTotals: { total: 0, closed: 0 } })).toEqual([]);
    expect(featureRowMetaParts({ taskTotals: null })).toEqual([]);
  });
});
