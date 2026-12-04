import { describe, expect, it } from 'vitest';
import { modeChip } from '../trainCopy';

describe('modeChip (PAN-5965)', () => {
  it('returns Auto-merge for an auto project with no manual-merge reason', () => {
    expect(modeChip({ mode: 'auto', manualMerge: null })).toBe('Auto-merge');
  });

  it('returns Holds for UAT for a hold project, regardless of manualMerge', () => {
    expect(modeChip({ mode: 'hold', manualMerge: null })).toBe('Holds for UAT');
    expect(modeChip({ mode: 'hold', manualMerge: 'polyrepo' })).toBe('Holds for UAT');
  });

  it('returns Merges by hand for an auto project with a manual-merge reason', () => {
    expect(modeChip({ mode: 'auto', manualMerge: 'gitlab' })).toBe('Merges by hand');
  });
});
