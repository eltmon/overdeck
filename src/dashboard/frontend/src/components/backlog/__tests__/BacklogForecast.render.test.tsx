import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BacklogForecast, forecastReason, type ForecastResponse } from '../BacklogForecast';
import type { RowStatus } from '../list/rowStatus';

const zoneWait = { kind: 'zone-busy' as const, zone: 'map', zoneTitle: 'Map drawing', holder: 'A-1' };
const FORECAST: ForecastResponse = {
  n: 2,
  inFlight: [{ issue: 'A-1', title: 'Running one', size: 'M' }],
  waves: [[{ issue: 'A-2', title: 'Free one', size: 'S' }], [{ issue: 'A-3', title: 'Late one', size: 'S', waitReason: { kind: 'blocked-by', blockers: ['A-2'] } }]],
  lanes: {
    makespan: 5,
    blocks: [
      { issue: 'A-2', title: 'Free one', size: 'S', lane: 0, start: 0, end: 2 },
      { issue: 'A-4', title: 'Area one', size: 'M', lane: 1, start: 2, end: 5, waitReason: zoneWait },
    ],
  },
};

const RUNS: RowStatus = { tone: 'live', headline: 'Building', rest: ': tests' };

function show(data: unknown, notReleased = 0, status = RUNS) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(data)));
  const onSelectIssue = vi.fn();
  const onShowNotReleased = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BacklogForecast onSelectIssue={onSelectIssue} statusOf={() => status} notReleased={notReleased} onShowNotReleased={onShowNotReleased} />
    </QueryClientProvider>,
  );
  return { onSelectIssue, onShowNotReleased };
}

afterEach(() => vi.unstubAllGlobals());

describe('BacklogForecast (PAN-6396)', () => {
  it('Waves: shows what runs now, then each wave, and why a delayed issue waits', async () => {
    const { onSelectIssue } = show(FORECAST);
    expect(await screen.findByRole('region', { name: 'Running now' })).toHaveTextContent('Building: tests');
    expect(screen.getByRole('region', { name: 'Wave 1' })).toHaveTextContent('Nothing holds it back');
    const second = screen.getByRole('region', { name: 'Wave 2' });
    expect(second).toHaveTextContent('After A-2 lands');
    const box = within(second).getByRole('link');
    expect(box).toHaveAttribute('href', '/issues/A-3');
    fireEvent.click(box);
    expect(onSelectIssue).toHaveBeenCalledWith('A-3');
  });

  it('Lanes: a delayed block names the holder and the code area', async () => {
    show(FORECAST);
    fireEvent.click(await screen.findByRole('button', { name: 'Lanes' }));
    const lanes = screen.getByTestId('forecast-lanes');
    expect(lanes).toHaveTextContent('After A-1, same area: Map drawing');
    expect(lanes).toHaveTextContent('When a slot opens');
  });

  it.each([
    [': waits for A-1 (Building)', 'Waits for A-1 (Building)'],
    [': A-1 comes first in Map drawing (Building)', 'A-1 comes first in Map drawing (Building)'],
  ])('Lanes: an issue that waits for running work says so: %s', async (rest, text) => {
    show(FORECAST, 0, { tone: 'wait', headline: 'Planned, not started', rest, waits: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Lanes' }));
    expect(screen.getByTestId('forecast-lanes')).toHaveTextContent(text);
    expect(screen.getByTestId('forecast-lanes')).not.toHaveTextContent('When a slot opens');
  });

  it('says how many issues wait for a release when nothing is due, and shows them on request', async () => {
    const { onShowNotReleased } = show({ ...FORECAST, waves: [], lanes: { blocks: [], makespan: 0 } }, 2);
    expect(await screen.findByTestId('forecast-empty')).toHaveTextContent('Nothing is due to start. 2 planned issues wait for your release.');
    fireEvent.click(screen.getByRole('button', { name: 'Show them' }));
    expect(onShowNotReleased).toHaveBeenCalled();
  });

  it('words each reason, and none for a missing slot', () => {
    expect(forecastReason({ kind: 'blocked-by', blockers: ['A-9'] })).toBe('After A-9 lands');
    expect(forecastReason({ kind: 'blocked-by', blockers: ['A-9'], landings: { 'A-9': { state: 'main-red' } } })).toBe('After main is green for A-9');
    expect(forecastReason({ kind: 'blocked-by', blockers: ['A-9'], landings: { 'A-9': { state: 'taken-back' } } })).toBe('After A-9 lands');
    expect(forecastReason(zoneWait)).toBe('After A-1, same area: Map drawing');
    expect(forecastReason({ kind: 'no-slot' })).toBeNull();
    expect(forecastReason(undefined)).toBeNull();
  });
});
