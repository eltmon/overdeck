import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ForecastBar } from './ForecastBar';
import { HistorySection } from './HistorySection';
import { HistoryChart } from './history/HistoryChart';
import { normalizeHistory, type SeriesId } from './history/historyModel';
import type { ResourceHistoryAnnotation, ResourceHistorySnapshot } from '../../types';

describe('HistorySection', () => {
  it('renders CPU/memory chart and one marker per annotation', () => {
    render(<HistorySection history={historyFixture()} />);

    expect(screen.getByLabelText('Resource history chart')).toBeTruthy();
    expect(document.querySelectorAll('.history-marker')).toHaveLength(2);
  });

  it('scrolls and highlights a targeted agent annotation', () => {
    const onHighlightTarget = vi.fn();
    const target = document.createElement('div');
    target.dataset.resourceTarget = 'agent:agent-pan-1';
    target.scrollIntoView = vi.fn();
    document.body.appendChild(target);

    render(<HistorySection history={historyFixture()} onHighlightTarget={onHighlightTarget} />);
    fireEvent.click(screen.getByText('agent spike'));

    expect(target.scrollIntoView).toHaveBeenCalled();
    expect(onHighlightTarget).toHaveBeenCalledWith('agent:agent-pan-1');
    target.remove();
  });

  it('renders forecast RAM and load with approximate fits verdict', () => {
    render(
      <ForecastBar
        forecast={{
          stacks: [{ stackId: 'PAN-1', issueId: 'PAN-1', composeProject: 'feature-pan-1', predictedRamBytes: 2 * 1024 ** 3, predictedLoad: 12, approximate: true, source: 'last-run-peak' }],
          headroom: { freeRamBytes: 4 * 1024 ** 3, loadHeadroom: 40 },
        }}
      />,
    );

    expect(screen.getByText(/≈ \+2 GB RAM, \+12 load → fits/)).toBeTruthy();
  });

  it('renders no forecast block when there are no stopped stacks (PAN-5844)', () => {
    const { rerender } = render(
      <HistorySection
        history={historyFixture()}
        forecast={{ stacks: [], headroom: { freeRamBytes: 4 * 1024 ** 3, loadHeadroom: 40 } }}
      />,
    );
    expect(screen.queryByText(/stopped stack/)).toBeNull();

    rerender(<HistorySection history={historyFixture()} />);
    expect(screen.queryByText(/stopped stack/)).toBeNull();
  });
});

describe('HistoryChart', () => {
  const END = Date.parse('2026-12-03T12:00:00.000Z');
  const HOUR = 3_600_000;

  function points(value: (i: number) => number) {
    return Array.from({ length: 12 }, (_, i) => ({ ts: new Date(END - (11 - i) * HOUR).toISOString(), value: value(i), max: value(i) + 5 }));
  }

  function note(offsetMs: number, label: string): ResourceHistoryAnnotation {
    return { ts: new Date(END - offsetMs).toISOString(), label, targetKind: 'host-process', targetId: 'host' };
  }

  function chartHistory(annotations: ResourceHistoryAnnotation[] = []) {
    return normalizeHistory({
      range: '24h',
      resolutionMs: HOUR,
      startedAt: new Date(END - 11 * HOUR).toISOString(),
      endsAt: new Date(END).toISOString(),
      bootedAt: null,
      series: {
        cpu: points((i) => 10 + i),
        mem: points(() => 50),
        agents: points((i) => i % 4),
        cost: points(() => 1.25),
      },
      cpu: [],
      mem: [],
      annotations,
    }, '24h');
  }

  function renderChart(visible: SeriesId[], annotations: ResourceHistoryAnnotation[] = [], onMarkerActivate = vi.fn()) {
    return render(
      <HistoryChart history={chartHistory(annotations)} range="24h" visible={new Set(visible)} onMarkerActivate={onMarkerActivate} />,
    );
  }

  it('draws the percent axis, labeled UTC ticks and one path per visible series', () => {
    const { container } = renderChart(['cpu', 'mem']);

    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Resource history chart, 24h, ending 12:00 UTC');
    expect(screen.getByText('0%')).toBeTruthy();
    expect(screen.getByText('100%')).toBeTruthy();
    expect(screen.getByText('Percent of capacity')).toBeTruthy();
    expect(container.querySelectorAll('text[data-tick]').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('UTC')).toBeTruthy();
    expect(Array.from(container.querySelectorAll('path[data-series]')).map((path) => path.getAttribute('data-series')))
      .toEqual(['cpu', 'mem']);
  });

  it('adds the Count panel for agents and the Dollars per hour panel for cost, and neither otherwise', () => {
    const { unmount } = renderChart(['cpu', 'agents']);
    expect(screen.getByText('Count')).toBeTruthy();
    expect(screen.queryByText('Dollars per hour')).toBeNull();
    unmount();

    const cost = renderChart(['cost']);
    expect(screen.getByText('Dollars per hour')).toBeTruthy();
    expect(screen.getByText('$0.00')).toBeTruthy();
    expect(screen.queryByText('Count')).toBeNull();
    cost.unmount();

    renderChart(['cpu']);
    expect(screen.queryByText('Count')).toBeNull();
    expect(screen.queryByText('Dollars per hour')).toBeNull();
  });

  it('clusters markers within 16 px and activates every number in the cluster', () => {
    const onMarkerActivate = vi.fn();
    // 720 px fallback width: 544 px of plot for 24 h, so 16 px is about 42 minutes.
    const { container } = renderChart(['cpu'], [
      note(20 * HOUR, 'oldest'),
      note(8 * HOUR, 'spike A'),
      note(8 * HOUR - 20 * 60_000, 'spike B'),
      note(2 * HOUR, 'newest'),
    ], onMarkerActivate);

    const markers = Array.from(container.querySelectorAll<SVGGElement>('g.history-marker'));
    expect(markers.map((marker) => marker.getAttribute('data-annotation-numbers'))).toEqual(['1', '2,3', '4']);
    // The oldest falls before the first sample: a gap marker, drawn dashed.
    expect(markers[0]!.getAttribute('aria-label')).toBe('Annotation 1: oldest · from the process log; no samples then');
    expect(markers[0]!.querySelector('circle')!.getAttribute('stroke-dasharray')).toBe('2 2');
    expect(markers[2]!.getAttribute('aria-label')).toBe('Annotation 4: newest');
    expect(markers[1]!.getAttribute('aria-label')).toBe('Annotations 2–3: spike A; spike B');
    expect(markers[1]!.querySelector('rect')).not.toBeNull();

    fireEvent.click(markers[1]!);
    expect(onMarkerActivate).toHaveBeenLastCalledWith([2, 3]);
    fireEvent.keyDown(markers[2]!, { key: 'Enter' });
    expect(onMarkerActivate).toHaveBeenLastCalledWith([4]);
    fireEvent.keyDown(markers[0]!, { key: ' ' });
    expect(onMarkerActivate).toHaveBeenLastCalledWith([1]);
  });

  it('shows a readout row per visible series on pointer move and hides it on pointer leave', () => {
    const { container } = renderChart(['cpu', 'mem']);
    const layer = container.querySelector('[data-hover-layer]')!;

    fireEvent.pointerMove(layer, { clientX: 300, clientY: 100 });

    const readout = screen.getByTestId('history-readout');
    expect(Array.from(readout.querySelectorAll('[data-readout-series]')).map((row) => row.getAttribute('data-readout-series')))
      .toEqual(['cpu', 'mem']);
    expect(readout.textContent).toContain('CPU');
    expect(readout.textContent).toContain('Memory used');
    expect(readout.textContent).toContain('12:00 UTC');
    expect(readout.textContent).toContain('21.0% · peak 26.0%');

    fireEvent.pointerLeave(layer);
    expect(screen.queryByTestId('history-readout')).toBeNull();
  });
});

function historyFixture(): ResourceHistorySnapshot {
  return {
    startedAt: '2026-07-07T00:00:00.000Z',
    cpu: [
      { ts: '2026-07-07T00:00:00.000Z', value: 10 },
      { ts: '2026-07-07T01:00:00.000Z', value: 30 },
    ],
    mem: [
      { ts: '2026-07-07T00:00:00.000Z', value: 40 },
      { ts: '2026-07-07T01:00:00.000Z', value: 60 },
    ],
    annotations: [
      { ts: '2026-07-07T00:30:00.000Z', label: 'agent spike', targetKind: 'agent', targetId: 'agent-pan-1' },
      { ts: '2026-07-07T00:45:00.000Z', label: 'stack stopped', targetKind: 'stack', targetId: 'PAN-2' },
    ],
  };
}
