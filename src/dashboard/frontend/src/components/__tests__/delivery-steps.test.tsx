/** PAN-7338: where the time of merged pull requests goes, per week. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { DeliveryAttempt, DeliveryTimeline } from '@overdeck/contracts';

import { useDashboardStore } from '../../lib/store';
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

describe('DeliverySteps by pull request', () => {
  const rows = () => screen.getAllByTestId('delivery-steps-pr');
  const texts = (row: HTMLElement) => within(row).getAllByRole('cell').map((cell) => cell.textContent);

  it('lists the pull requests of an issue, newest merge first', () => {
    const chat = timeline(11, { way: 'conversation', mergedAt: MERGED + DAY, startedAt: null });
    render(<DeliverySteps attempts={[attempt('STO-1', [timeline(10), chat])]} />);
    expect(rows().map(texts)).toEqual([
      ['STO-1', '#11', 'Conversation', '2026-12-17', 'Unknown', 'Show steps'],
      ['STO-1', '#10', 'Pipeline', '2026-12-16', '200.0', 'Show steps'],
    ]);
    expect(within(rows()[0]!).getByRole('link', { name: 'STO-1' })).toHaveAttribute('href', '/work/analytics?project=store&issue=STO-1');
  });

  it('shows the title and says that weeks are UTC', () => {
    // Late on Sunday, UTC: the browser may already call it Monday, so the date is the browser's.
    const mergedAt = Date.parse('2026-12-20T23:30:00.000Z');
    const at = new Date(mergedAt);
    const localDate = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
    useDashboardStore.setState({ issuesRaw: [{ id: 'x', identifier: 'STO-1', title: 'Restore the last tab' }] } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
    render(<DeliverySteps attempts={[attempt('STO-1', [timeline(10, { mergedAt })])]} />);
    expect(headers()[1]).toContain('2026-W51');
    expect(screen.getByText('Weeks begin on Monday, UTC.')).toBeInTheDocument();
    const link = within(rows()[0]!).getByRole('link', { name: /Restore the last tab/ });
    expect([...link.children].map((part) => part.textContent)).toEqual(['STO-1', 'Restore the last tab']);
    expect(texts(rows()[0]!)[3]).toBe(localDate);
    useDashboardStore.setState({ issuesRaw: [] } as unknown as Parameters<typeof useDashboardStore.setState>[0]);
  });

  it('shows the phases and steps of one pull request', () => {
    render(<DeliverySteps attempts={[attempt('STO-1', [timeline(10, { gateMs: 30 * MIN, steps: { gateRunning: null, gateWaiting: null } })])]} />);
    const button = screen.getByRole('button', { name: 'Show steps' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const steps = screen.getByTestId('delivery-steps-pr-steps');
    expect(button).toHaveAttribute('aria-controls', steps.id);
    expect(within(steps).getAllByRole('row').map((row) => [...row.children].map((cell) => cell.textContent).join(' '))).toEqual([
      'Planning 20.0', 'Building 120.0', 'Open until merged 60.0', 'Start to merge 200.0',
      'Reviewer working 5.0', 'Model 50.0', 'Tool 15.0', 'Local gates 30.0', 'Gate running Unknown', 'Gate waiting Unknown',
      'CI running 25.0', 'Waiting for a runner 0.0', 'Waiting for the review 20.0', 'Standing still 55.0',
    ]);
    fireEvent.click(button);
    expect(screen.queryByTestId('delivery-steps-pr-steps')).toBeNull();
  });

  it('lists 20 pull requests, and all of them on request', () => {
    render(<DeliverySteps attempts={[attempt('STO-1', Array.from({ length: 25 }, (_, i) => timeline(i + 1, { mergedAt: MERGED + i * MIN })))]} />);
    expect(rows()).toHaveLength(20);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 25' }));
    expect(rows()).toHaveLength(25);
    expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull();
  });
});
