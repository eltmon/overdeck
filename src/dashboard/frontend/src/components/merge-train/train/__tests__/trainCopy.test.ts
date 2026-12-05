import { describe, expect, it } from 'vitest';
import { introLine, MANUAL_MERGE_REASON, masterOffBanner, modeChip, trainOffBanner } from '../trainCopy';

describe('modeChip (PAN-5965)', () => {
  it('returns Auto-merge for an auto project with no manual-merge reason', () => {
    expect(modeChip({ mode: 'auto', manualMerge: null })).toBe('Auto-merge');
  });

  it('returns Holds for UAT for a hold project, regardless of manualMerge', () => {
    expect(modeChip({ mode: 'hold', manualMerge: null })).toBe('Holds for UAT');
    expect(modeChip({ mode: 'hold', manualMerge: 'gitlab' })).toBe('Holds for UAT');
  });

  it('returns Merges by hand for an auto project with a manual-merge reason', () => {
    expect(modeChip({ mode: 'auto', manualMerge: 'gitlab' })).toBe('Merges by hand');
  });
});

describe('trainOffBanner / masterOffBanner (PAN-5965)', () => {
  it('say nothing merges on its own for a manual-merge auto project, with the reason', () => {
    expect(trainOffBanner({ mode: 'auto', manualMerge: 'gitlab' })).toBe(
      'Train off. No batches assemble and nothing merges on its own. Merge each ready PR with the Merge button on its issue page. Overdeck does not merge GitLab merge requests automatically.',
    );
    expect(masterOffBanner({ mode: 'auto', manualMerge: 'gitlab' })).toBe(
      'Merge train is off for all projects. No batches assemble and nothing merges on its own. Merge each ready PR with the Merge button on its issue page. Overdeck does not merge GitLab merge requests automatically.',
    );
  });

  it('keep today\'s copy for a non-manual auto project and a hold project', () => {
    expect(trainOffBanner({ mode: 'auto', manualMerge: null })).toContain('each ready PR merges on its own after the cooldown');
    expect(trainOffBanner({ mode: 'hold', manualMerge: 'gitlab' })).toContain('features held for UAT wait until the train is on again');
  });
});

describe('MANUAL_MERGE_REASON (PAN-6070 review)', () => {
  it('names the opt-in setting for a polyrepo project that has not opted in', () => {
    expect(MANUAL_MERGE_REASON.polyrepo).toBe('Automatic merging is off for this multi-repo project until its projects.yaml entry sets auto_merge_polyrepo: true.');
    expect(modeChip({ mode: 'auto', manualMerge: 'polyrepo' })).toBe('Merges by hand');
  });
});

describe('introLine (PAN-5965)', () => {
  it('gives the manual-merge reason and how batches and single features merge', () => {
    expect(introLine({ mode: 'auto', manualMerge: 'gitlab', polyrepo: null, window: null, cooldownMinutes: 5, enabled: true })).toBe(
      'Overdeck does not merge GitLab merge requests automatically. With the train on, two or more ready features are tested together in a batch that you merge. A single ready feature waits for the Merge button on its issue page.',
    );
  });

  it('precedes the window branch: a disabled project with a window never mentions batches of', () => {
    const line = introLine({ mode: 'auto', manualMerge: 'disabled', polyrepo: null, window: { size: 3, waitMinutes: 10, waiting: 0, nextBatchAt: null }, cooldownMinutes: 5, enabled: true });
    expect(line.startsWith('Automatic merging is turned off on this server')).toBe(true);
    expect(line).not.toContain('merge together in batches of');
  });

  it('keeps today\'s ending for a non-manual project with no window', () => {
    expect(introLine({ mode: 'auto', manualMerge: null, polyrepo: null, window: null, cooldownMinutes: 5, enabled: true })).toMatch(/Cancel stops it\.$/);
  });

  it('a polyrepo auto project with the train on says its batch waits for you (PAN-6070)', () => {
    expect(modeChip({ mode: 'auto', manualMerge: null })).toBe('Auto-merge');
    const line = introLine({ mode: 'auto', manualMerge: null, polyrepo: ['fe', 'api'], window: null, cooldownMinutes: 5, enabled: true });
    expect(line).toContain('two or more ready features');
    expect(line).toContain('Turn the train off for this project to merge each ready feature on its own.');
  });

  it('a polyrepo project with one configured member gets the train-on line too (CodeRabbit 4812282279)', () => {
    expect(introLine({ mode: 'auto', manualMerge: null, polyrepo: ['api'], window: null, cooldownMinutes: 5, enabled: true }))
      .toContain('two or more ready features');
  });

  it('a polyrepo auto project with the train off merges each feature on its own (PAN-6070)', () => {
    expect(introLine({ mode: 'auto', manualMerge: null, polyrepo: ['fe', 'api'], window: null, cooldownMinutes: 5, enabled: false })).toMatch(/Cancel stops it\.$/);
  });
});
