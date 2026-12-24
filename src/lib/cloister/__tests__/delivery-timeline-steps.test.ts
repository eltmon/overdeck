/** PAN-7338: the split of one pull request into nine steps that never overlap, and what an unknown source hides. */
import { DELIVERY_STEPS, type DeliveryStep } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';

import { journalIntervals, splitSteps, type StepSources } from '../delivery-timeline-steps.js';

/** A window of 0 to 100 in which every source overlaps the ones before it. */
const sources = (patch: Partial<StepSources> = {}): StepSources => ({
  reviewer: [[0, 10]],
  author: { model: [[5, 20], [18, 22]], tool: [[20, 30]], gateCommand: [[28, 50]] },
  gateLog: { ran: [[35, 45]], waited: [[25, 38]] },
  journal: { verification: [[45, 55]], reviewWait: [[60, 90]] },
  ci: { running: [[50, 65]], queued: [[62, 70]] },
  ...patch,
});
const sum = (steps: Record<DeliveryStep, number | null>) => DELIVERY_STEPS.reduce((total, step) => total + (steps[step] ?? 0), 0);
const unknownSteps = (patch: Partial<StepSources>) => {
  const { steps } = splitSteps(0, 100, sources(patch));
  return DELIVERY_STEPS.filter((step) => steps[step] === null);
};

describe('splitSteps', () => {
  it('gives each moment to the first step that covers it, and the steps add up to the window', () => {
    const { steps, gateMs } = splitSteps(0, 100, sources());
    expect(steps).toEqual({
      reviewer: 10, // 0-10
      model: 12, // 10-22
      tool: 8, // 22-30
      gateRunning: 20, // 35-45 from the log, 45-55 from the command and the verification
      gateWaiting: 5, // 30-35
      ciRunning: 10, // 55-65
      runnerWait: 5, // 65-70
      reviewWait: 20, // 70-90
      still: 10, // 90-100
    });
    expect(gateMs).toBe(25);
    expect(sum(steps)).toBe(100);
  });

  it('keeps the gate sum and everything below it when only the gate log is unknown', () => {
    const { steps, gateMs } = splitSteps(0, 100, sources({ gateLog: null }));
    expect(steps).toEqual({
      reviewer: 10, model: 12, tool: 8, gateRunning: null, gateWaiting: null, ciRunning: 10, runnerWait: 5, reviewWait: 20, still: 10,
    });
    expect(gateMs).toBe(25);
  });

  it('makes a step unknown when its source or a source above it is unknown', () => {
    expect(unknownSteps({})).toEqual([]);
    expect(unknownSteps({ reviewer: null })).toEqual([...DELIVERY_STEPS]);
    expect(unknownSteps({ author: null })).toEqual(DELIVERY_STEPS.slice(1));
    expect(unknownSteps({ journal: null })).toEqual(DELIVERY_STEPS.slice(3));
    expect(unknownSteps({ ci: null })).toEqual(DELIVERY_STEPS.slice(5));

    expect(splitSteps(0, 100, sources({ journal: null })).gateMs).toBeNull();
    expect(splitSteps(0, 100, sources({ author: null })).gateMs).toBeNull();
    expect(splitSteps(0, 100, sources({ ci: null })).gateMs).toBe(25);
  });

  it('counts only the part of an interval inside the window', () => {
    const { steps } = splitSteps(100, 200, {
      reviewer: [[0, 90]],
      author: { model: [[50, 110]], tool: [[190, 500]], gateCommand: [[300, 400]] },
      gateLog: { ran: [], waited: [] },
      journal: { verification: [], reviewWait: [] },
      ci: { running: [], queued: [] },
    });
    expect(steps).toMatchObject({ reviewer: 0, model: 10, tool: 10, gateRunning: 0, still: 80 });
    expect(sum(steps)).toBe(100);
  });
});

describe('journalIntervals', () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const entries = (...list: Array<[number, string]>) => list.map(([ms, type]) => ({ at: at(ms), type }));

  it.each(['review.verdict', 'verification.failed', 'review.aborted'])('ends a review wait at %s', (type) => {
    expect(journalIntervals(entries([10, 'review.requested'], [20, 'review.requested'], [30, 'agent.started'], [40, type], [50, type]), 100).reviewWait)
      .toEqual([[10, 40]]);
  });

  it('ends an open interval at the merge and ignores what comes after it', () => {
    expect(journalIntervals(entries([10, 'review.requested'], [20, 'verification.started'], [150, 'review.verdict'], [160, 'verification.started']), 100))
      .toEqual({ verification: [[20, 100]], reviewWait: [[10, 100]] });
  });

  it('keeps the first start of a verification that started twice', () => {
    expect(journalIntervals(
      entries([10, 'verification.started'], [20, 'verification.started'], [30, 'verification.passed'], [40, 'verification.started'], [50, 'verification.failed']),
      100,
    ).verification).toEqual([[10, 30], [40, 50]]);
  });
});
