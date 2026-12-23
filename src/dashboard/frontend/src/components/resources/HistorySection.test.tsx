import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  HeldResources,
  ResourceHistoryAnnotation,
  ResourceHistoryAnnotationTarget,
  ResourceHistorySnapshot,
} from '../../types';

const navigateToIssue = vi.hoisted(() => vi.fn());
const openConversationRoute = vi.hoisted(() => vi.fn());
vi.mock('../AgentPillPopoverRow', async (importOriginal) => ({
  ...await importOriginal<typeof import('../AgentPillPopoverRow')>(),
  navigateToIssue,
}));
vi.mock('../chat/ConversationMachineBanner', () => ({ openConversationRoute }));

const { ForecastBar } = await import('./ForecastBar');
const { HistorySection } = await import('./HistorySection');
import { HistoryChart } from './history/HistoryChart';
import { normalizeHistory, type SeriesId } from './history/historyModel';

describe('HistorySection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('toggles a series on and off from the legend', () => {
    const { container } = render(<HistorySection history={historyFixture()} />);
    const agents = screen.getByRole('button', { name: 'Running agents' });
    expect(agents.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'CPU %' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(agents);
    expect(agents.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('path[data-series="agents"]')).not.toBeNull();
    expect(screen.getByText('Count')).toBeTruthy();

    fireEvent.click(agents);
    expect(agents.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector('path[data-series="agents"]')).toBeNull();
    expect(screen.queryByText('Count')).toBeNull();
  });

  it('marks a series with no data in this range', () => {
    render(<HistorySection history={historyFixture()} />);

    expect(screen.getByRole('button', { name: 'Disk used %' }).getAttribute('title')).toBe('No data in this range');
    expect(screen.getByRole('button', { name: 'CPU %' }).getAttribute('title')).toBeNull();
  });

  it('fetches 24h first and the chosen range after a range click', async () => {
    const fetchMock = vi.fn(async (url: string) => Response.json({ ...historyFixture(), range: url.endsWith('7d') ? '7d' : '24h' }));
    vi.stubGlobal('fetch', fetchMock);

    render(<HistorySection />);
    expect(screen.getByRole('heading', { name: 'Last 24h' })).toBeTruthy();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/resources/history/24h'));
    expect(screen.getByRole('button', { name: '24h' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '7d' }));

    expect(screen.getByRole('heading', { name: 'Last 7 days' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '7d' }).getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/resources/history/7d'));
    expect(screen.getByRole('img').getAttribute('aria-label')).toMatch(/^Resource history chart, 7d, ending /);
  });

  it('keeps the last data when a refetch fails', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      if (calls > 1) throw new Error('offline');
      return Response.json(historyFixture());
    }));

    // Only the refresh interval is faked; fetch and its promises stay real.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const { container } = render(<HistorySection />);
      await waitFor(() => expect(container.querySelector('path[data-series="cpu"]')).not.toBeNull());

      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });

      await waitFor(() => expect(calls).toBe(2));
      expect(container.querySelector('path[data-series="cpu"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders from the history prop without fetching', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(<HistorySection history={historyFixture()} />);

    expect(container.querySelector('path[data-series="cpu"]')).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists at most the last 12 points as a table, one column per visible series', () => {
    const { container } = render(<HistorySection history={historyFixture()} />);

    fireEvent.click(screen.getByText('Show the last 12 points as a table'));

    const rows = container.querySelectorAll('tr[data-history-row]');
    expect(rows).toHaveLength(12);
    expect(Array.from(container.querySelectorAll('thead th')).map((th) => th.textContent)).toEqual(['Time (UTC)', 'CPU', 'Memory used']);
    expect(rows[11]!.textContent).toBe('11:4029.0%59.0%');
  });

  it('draws host memory in its own GiB panel and reads out the low, not the peak (PAN-7055)', () => {
    const history = historyFixture();
    history.endsAt = '2026-07-07T11:40:00.000Z'; // an unmeasured hover snaps to the end; put a point there
    history.series = {
      ...history.series,
      memAvailable: history.cpu.map(({ ts }) => ({ ts, value: 9, max: 12, min: 0.7 })),
    };
    const { container } = render(<HistorySection history={history} />);
    expect(screen.queryByText('GiB, whole host')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Memory available GiB' }));
    expect(screen.getByText('GiB, whole host')).toBeTruthy();
    expect(container.querySelector('path[data-series="memAvailable"]')).not.toBeNull();

    fireEvent.pointerMove(container.querySelector('[data-hover-layer]')!);
    expect(container.querySelector('[data-readout-series="memAvailable"]')!.textContent).toBe('Memory available9.0 GiB · low 0.7 GiB');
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

describe('HistorySection annotations', () => {
  function target(overrides: Partial<ResourceHistoryAnnotationTarget>): ResourceHistoryAnnotationTarget {
    return { issueId: null, agentId: null, conversationName: null, processLabel: null, pids: [], ...overrides };
  }

  function withNotes(annotations: ResourceHistoryAnnotation[]): ResourceHistorySnapshot {
    return { ...historyFixture(), annotations };
  }

  function note(minute: number, label: string, t: Partial<ResourceHistoryAnnotationTarget> = {}): ResourceHistoryAnnotation {
    return {
      ts: new Date(Date.parse('2026-07-07T10:10:00.000Z') + minute * 60_000).toISOString(),
      label,
      targetKind: 'host-process',
      targetId: 'host',
      target: target(t),
    };
  }

  const heldPan1 = {
    issues: [{ issueId: 'PAN-1', liveAgents: [{ agentId: 'agent-pan-1', paneId: 'w1:p1' }] }],
    conversations: [],
    finished: [],
    unmanagedPanes: [],
    liveAgentCount: 1,
  } as unknown as HeldResources;

  afterEach(() => {
    document.body.innerHTML = '';
    navigateToIssue.mockClear();
    openConversationRoute.mockClear();
  });

  it('clicking a marker scrolls to and flashes the row it names', () => {
    const row = document.createElement('tr');
    row.dataset['rowId'] = 'issue:PAN-1';
    row.scrollIntoView = vi.fn();
    document.body.appendChild(row);
    const { container } = render(
      <HistorySection history={withNotes([note(0, 'CPU 84% spike', { agentId: 'agent-pan-1', issueId: 'PAN-1' })])} held={heldPan1} />,
    );

    fireEvent.click(container.querySelector('g.history-marker')!);

    expect(row.scrollIntoView).toHaveBeenCalled();
    expect(row.classList.contains('anim-row-flash')).toBe(true);
    expect(container.querySelector('li[data-annotation-number="1"]')!.getAttribute('aria-current')).toBe('true');
    expect(screen.queryByText('Not on this page now')).toBeNull();
  });

  it('opens the issue or the conversation from the list entry', () => {
    render(
      <HistorySection
        history={withNotes([
          note(0, 'agent spike', { agentId: 'agent-pan-1', issueId: 'PAN-1' }),
          note(10, 'conversation spike', { agentId: 'conv-20261203-3743', conversationName: 'release-notes' }),
          note(20, 'chrome spike', { processLabel: 'chrome-headless', pids: [11] }),
        ])}
        held={heldPan1}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open PAN-1' }));
    expect(navigateToIssue).toHaveBeenCalledWith('PAN-1');
    fireEvent.click(screen.getByRole('button', { name: 'Open conversation' }));
    expect(openConversationRoute).toHaveBeenCalledWith('release-notes');
    expect(screen.getAllByRole('button', { name: /^Open / })).toHaveLength(2);
  });

  it('says "Not on this page now" when no row matches', () => {
    const { container } = render(<HistorySection history={withNotes([note(0, 'gone spike', { agentId: 'agent-pan-404' })])} held={heldPan1} />);

    fireEvent.click(screen.getByRole('button', { name: 'Show on page' }));

    expect(container.querySelector('li[data-annotation-number="1"]')!.textContent).toContain('Not on this page now');
  });

  it('lists the newest 3 first, then all on request', () => {
    const { container } = render(
      <HistorySection history={withNotes([0, 10, 20, 30, 40].map((minute, i) => note(minute, `spike ${i + 1}`)))} />,
    );
    const numbers = () => Array.from(container.querySelectorAll('li[data-annotation-number]')).map((li) => li.getAttribute('data-annotation-number'));

    expect(screen.getByText('Annotations · 5')).toBeTruthy();
    expect(numbers()).toEqual(['5', '4', '3']);

    fireEvent.click(screen.getByRole('button', { name: 'Show all 5 annotations' }));
    expect(numbers()).toEqual(['5', '4', '3', '2', '1']);
    fireEvent.click(screen.getByRole('button', { name: 'Show the newest 3' }));
    expect(numbers()).toEqual(['5', '4', '3']);
  });

  it('activating an older marker shows the whole list', () => {
    const { container } = render(
      <HistorySection history={withNotes([0, 30, 60, 90, 95].map((minute, i) => note(minute, `spike ${i + 1}`)))} />,
    );

    fireEvent.click(container.querySelector('g.history-marker[data-annotation-numbers^="1"]')!);

    expect(container.querySelectorAll('li[data-annotation-number]')).toHaveLength(5);
  });

  it('says so when the range has no annotations', () => {
    render(<HistorySection history={withNotes([])} />);

    expect(screen.getByText('No annotations in this range')).toBeTruthy();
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

  it('adds the Count panel for agents and the Cost per hour panel for cost, and neither otherwise', () => {
    const { unmount } = renderChart(['cpu', 'agents']);
    expect(screen.getByText('Count')).toBeTruthy();
    expect(screen.queryByText('Cost per hour')).toBeNull();
    unmount();

    const cost = renderChart(['cost']);
    expect(screen.getByText('Cost per hour')).toBeTruthy();
    expect(screen.getByText('$0.00')).toBeTruthy();
    expect(screen.queryByText('Count')).toBeNull();
    cost.unmount();

    renderChart(['cpu']);
    expect(screen.queryByText('Count')).toBeNull();
    expect(screen.queryByText('Cost per hour')).toBeNull();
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

/** 20 five-minute points ending 2026-07-07T11:40Z. */
function historyFixture(): ResourceHistorySnapshot {
  const ts = (i: number) => new Date(Date.parse('2026-07-07T10:05:00.000Z') + i * 300_000).toISOString();
  const series = (value: (i: number) => number) => Array.from({ length: 20 }, (_, i) => ({ ts: ts(i), value: value(i), max: value(i) }));
  const cpu = series((i) => 10 + i);
  const mem = series((i) => 40 + i);
  return {
    range: '24h',
    resolutionMs: 300_000,
    startedAt: ts(0),
    endsAt: '2026-07-07T12:00:00.000Z',
    bootedAt: null,
    series: { cpu, mem, swap: series(() => 3), disk: [], agents: series((i) => i % 5), containers: [], cpuPsi: [], cost: [] },
    cpu,
    mem,
    annotations: [
      { ts: '2026-07-07T10:30:00.000Z', label: 'agent spike', targetKind: 'host-process', targetId: 'host' },
      { ts: '2026-07-07T10:45:00.000Z', label: 'stack stopped', targetKind: 'stack', targetId: 'PAN-2' },
    ],
  };
}
