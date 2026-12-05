/** PAN-6057 WI-30 (CP-3): no harness reports an auto-compact threshold yet. */
import { describe, expect, it } from 'vitest';
import { autoCompactThresholdTokens } from '../contextWindow';

describe('autoCompactThresholdTokens (PAN-6057)', () => {
  it('returns null for every harness until the threshold formula is confirmed', () => {
    expect(autoCompactThresholdTokens(200_000, 'claude-code')).toBeNull();
    expect(autoCompactThresholdTokens(1_000_000, 'codex')).toBeNull();
    expect(autoCompactThresholdTokens(null, null)).toBeNull();
  });
});
