/**
 * PAN-6523: contract-only tests for the pilot harness. Stub slices only — the
 * real provider slices land in later items. See docs/PIPELINE-GATES.md,
 * "Software factory pilot (PAN-6523)".
 */
import { describe, expect, it } from 'vitest';

import { formatPilotReport, redactionSentinel, runFactoryPilot, type PilotSlice, type SliceOutcome } from '../factory-pilot.js';

const HEAD = 'cccc333300000000000000000000000000000000';

function stubSlice(name: string, outcome: SliceOutcome): PilotSlice {
  return { name, run: async () => outcome };
}

describe('runFactoryPilot', () => {
  it('stub slice that throws is recorded as slice-threw', async () => {
    const throwing: PilotSlice = {
      name: 'throws',
      run: async () => {
        throw new TypeError('synthetic failure');
      },
    };
    const clean = stubSlice('clean', {
      slice: 'clean',
      enabled: [{ name: 'runs-fine', status: 'pass' }],
      disabled: [],
      sideEffects: {},
    });

    const report = await runFactoryPilot([throwing, clean], { head: HEAD, now: 0 });

    expect(report.slices).toHaveLength(2);
    expect(report.slices[0]).toEqual({
      slice: 'throws',
      enabled: [{ name: 'slice-threw', status: 'fail', detail: 'TypeError' }],
      disabled: [],
      sideEffects: {},
    });
    expect(report.slices[1]?.enabled).toEqual([{ name: 'runs-fine', status: 'pass' }]);
    expect(report.observed).toEqual({ pass: 1, fail: 1 });
  });

  it('pending checks are listed apart from observed counts', async () => {
    const slices = [
      stubSlice('alpha', {
        slice: 'alpha',
        enabled: [
          { name: 'ok-check', status: 'pass' },
          { name: 'broken-check', status: 'fail' },
        ],
        disabled: [{ name: 'alpha-pending', status: 'pending' }],
        sideEffects: {},
      }),
      stubSlice('beta', {
        slice: 'beta',
        enabled: [{ name: 'beta-pending', status: 'pending' }],
        disabled: [{ name: 'beta-ok', status: 'pass' }],
        sideEffects: {},
      }),
    ];

    const report = await runFactoryPilot(slices, { head: HEAD, now: 0 });

    expect(report.observed).toEqual({ pass: 2, fail: 1 });
    expect(report.pending).toEqual([
      { slice: 'alpha', check: 'alpha-pending' },
      { slice: 'beta', check: 'beta-pending' },
    ]);
  });

  it('report never contains the sentinel', async () => {
    const sentinel = redactionSentinel();
    const slice = stubSlice('leaky', {
      slice: 'leaky',
      enabled: [{ name: 'has-secret-detail', status: 'fail', detail: `body contained ${sentinel}` }],
      disabled: [],
      sideEffects: {},
    });

    const report = await runFactoryPilot([slice], { head: HEAD, now: 0 });
    const formatted = formatPilotReport(report);

    expect(formatted).toContain(`Head: ${HEAD}`);
    expect(formatted).toContain('leaky enabled has-secret-detail fail');
    expect(formatted).not.toContain(sentinel);
  });
});
