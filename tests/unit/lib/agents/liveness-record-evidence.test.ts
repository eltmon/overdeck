import { describe, expect, it } from 'vitest';

import { isLiveOnRecordEvidence } from '../../../../src/lib/agents/liveness.js';

// PAN-6320: the start-path reading of a liveness verdict.
describe('isLiveOnRecordEvidence', () => {
  const indeterminate = { alive: false, reason: 'runtime-indeterminate' } as const;

  it('reads an alive verdict as live whatever the record says', () => {
    expect(isLiveOnRecordEvidence({ alive: true, paneAlive: true }, undefined)).toBe(true);
    expect(isLiveOnRecordEvidence({ alive: true, paneAlive: true }, 'stopped')).toBe(true);
  });

  it('reads a confirmed death as not live even for a running record', () => {
    expect(isLiveOnRecordEvidence({ alive: false, reason: 'no-session' }, 'running')).toBe(false);
    expect(isLiveOnRecordEvidence({ alive: false, reason: 'pane-dead' }, 'starting')).toBe(false);
    expect(isLiveOnRecordEvidence({ alive: false, reason: 'runtime-missing' }, 'running')).toBe(false);
  });

  it('reads an indeterminate probe as live only on a starting or running record', () => {
    expect(isLiveOnRecordEvidence(indeterminate, 'running')).toBe(true);
    expect(isLiveOnRecordEvidence(indeterminate, 'starting')).toBe(true);
    expect(isLiveOnRecordEvidence(indeterminate, 'stopped')).toBe(false);
    expect(isLiveOnRecordEvidence(indeterminate, undefined)).toBe(false);
  });
});
