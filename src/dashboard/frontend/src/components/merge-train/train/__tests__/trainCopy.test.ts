import { describe, expect, it } from 'vitest';
import { masterOffBanner, modeChip, trainOffBanner } from '../trainCopy';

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

describe('trainOffBanner / masterOffBanner (PAN-5965)', () => {
  it('say nothing merges on its own for a manual-merge auto project, with the reason', () => {
    expect(trainOffBanner({ mode: 'auto', manualMerge: 'polyrepo' })).toBe(
      'Train off. No batches assemble and nothing merges on its own. Merge each ready PR with the Merge button on its issue page. Overdeck does not merge a change that spans several repos automatically.',
    );
    expect(masterOffBanner({ mode: 'auto', manualMerge: 'polyrepo' })).toBe(
      'Merge train is off for all projects. No batches assemble and nothing merges on its own. Merge each ready PR with the Merge button on its issue page. Overdeck does not merge a change that spans several repos automatically.',
    );
  });

  it('keep today\'s copy for a non-manual auto project and a hold project', () => {
    expect(trainOffBanner({ mode: 'auto', manualMerge: null })).toContain('each ready PR merges on its own after the cooldown');
    expect(trainOffBanner({ mode: 'hold', manualMerge: 'gitlab' })).toContain('features held for UAT wait until the train is on again');
  });
});
