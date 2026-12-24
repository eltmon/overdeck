/** PAN-7338: where the time of merged pull requests goes, per week. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { DeliveryAttempt, DeliveryTimeline } from '@overdeck/contracts';

import { DeliverySteps } from '../delivery-steps';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** A Wednesday, in 2026-W51. */
const MERGED = Date.parse('2026-12-16T12:00:00.000Z');

type TimelinePatch = Partial<Omit<DeliveryTimeline, 'steps'>> & { steps?: Partial<DeliveryTimeline['steps']> };
function timeline(prNumber: number, { steps, ...patch }: TimelinePatch = {}): DeliveryTimeline {
  const mergedAt = patch.mergedAt ?? MERGED;
  return {
    prNumber, way: 'pipeline', startedAt: mergedAt - 200 * MIN, workStartedAt: mergedAt - 180 * MIN, openedAt: mergedAt - 60 * MIN, mergedAt,
    gateMs: 30 * MIN,
    ...patch,
    steps: {
      reviewer: 5 * MIN, model: 50 * MIN, tool: 15 * MIN, gateRunning: 18 * MIN, gateWaiting: 12 * MIN,
      ciRunning: 25 * MIN, runnerWait: 0, reviewWait: 20 * MIN, still: 55 * MIN, ...steps,
    },
  };
}
function attempt(issueId: string, timelines?: DeliveryTimeline[]): DeliveryAttempt {
  return {
    issueId, projectKey: 'store', workflow: 'feature', environment: null, requestedAt: null, firstActivityAt: MERGED, lastActivityAt: MERGED,
    mergedAt: null, outcome: 'in-flight', firstVerdict: null, reviewRuns: 0, interventions: null, reviewMinutes: null,
    reopensAfterMerge: null, regressions: null, rollbacks: null,
    cost: { cashUsd: 0, planUsd: 0, unknownUsd: 0, unpricedEvents: 0 },
    ...(timelines ? { timelines } : {}),
  };
}
const model = (prNumber: number, minutes: number | null) => timeline(prNumber, { steps: { model: minutes === null ? null : minutes * MIN } });

afterEach(cleanup);

const weeks = () => screen.getByTestId('delivery-steps-weeks');
const cells = (key: string) => within(within(weeks()).getByTestId(`delivery-step-${key}`)).getAllByRole('cell').map((cell) => cell.textContent);
const headers = () => within(weeks()).getAllByRole('columnheader').map((header) => header.textContent);

describe('DeliverySteps by week', () => {
  it('shows the median of a week, in minutes with one decimal', () => {
    render(<DeliverySteps attempts={[attempt('STO-1', [model(1, 30), model(2, 10)]), attempt('STO-2', [model(3, 20)])]} />);
    expect(cells('model')).toEqual(['20.0']);
    expect(cells('runnerWait')).toEqual(['0.0']);
    expect(['planning', 'building', 'open', 'total', 'gates'].flatMap(cells)).toEqual(['20.0', '120.0', '60.0', '200.0', '30.0']);
    expect(screen.queryByTestId('delivery-steps-footnote')).toBeNull();
  });

  it('says how many values are known when some are not', () => {
    render(<DeliverySteps attempts={[attempt('STO-1', [model(1, 10), model(2, 30), model(3, null)])]} />);
    expect(cells('model')).toEqual(['10.0 (2 of 3)']);
    expect(screen.getByTestId('delivery-steps-footnote')).toHaveTextContent('(2 of 3): known for 2 of 3 pull requests.');
  });

  it('shows one column per week, newest first, and Unknown where nothing is known', () => {
    render(<DeliverySteps attempts={[attempt('STO-1', [
      timeline(1, { mergedAt: MERGED - 7 * DAY, startedAt: null, workStartedAt: null, gateMs: null, steps: { model: null } }),
      timeline(2), timeline(3, { openedAt: MERGED - 190 * MIN }),
    ])]} />);
    expect(headers()).toEqual(['Step', '2026-W512 pull requests', '2026-W501 pull request']);
    expect(cells('model')).toEqual(['50.0', 'Unknown']);
    expect(cells('gates')).toEqual(['30.0', 'Unknown']);
    expect(cells('total')).toEqual(['200.0', 'Unknown']);
    // Opened before the work started: a negative length is not known.
    expect(cells('building')).toEqual(['120.0 (1 of 2)', 'Unknown']);
  });

  it('has no planning for conversations, and leaves them out of the median', () => {
    const chat = (prNumber: number, mergedAt = MERGED) => timeline(prNumber, { way: 'conversation', workStartedAt: null, mergedAt });
    render(<DeliverySteps attempts={[attempt('STO-1', [timeline(1), chat(2), chat(3, MERGED - 7 * DAY)])]} />);
    expect(cells('planning')).toEqual(['20.0', 'None']);
  });

  it('counts only the chosen way', () => {
    render(<DeliverySteps attempts={[attempt('STO-1', [model(1, 10), { ...model(2, 40), way: 'conversation' }])]} />);
    fireEvent.change(screen.getByTestId('delivery-steps-way'), { target: { value: 'conversation' } });
    expect(headers()).toEqual(['Step', '2026-W511 pull request']);
    expect(cells('model')).toEqual(['40.0']);
  });

  it('keeps the select when no pull request was built the chosen way', () => {
    render(<DeliverySteps attempts={[attempt('STO-1', [timeline(1)])]} />);
    fireEvent.change(screen.getByTestId('delivery-steps-way'), { target: { value: 'conversation' } });
    expect(screen.queryByTestId('delivery-steps-weeks')).toBeNull();
    expect(screen.getByTestId('delivery-steps')).toHaveTextContent('No pull request in this window was built this way.');
    expect(screen.getByTestId('delivery-steps-way')).toBeInTheDocument();
  });

  it('says so when nothing was measured, also for an older server', () => {
    render(<DeliverySteps attempts={[attempt('STO-1'), attempt('STO-2', [])]} />);
    expect(screen.getByTestId('delivery-steps')).toHaveTextContent('No merged pull request has been measured yet.');
  });
});
