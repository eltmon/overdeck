import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OrderBookItem } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import type { DerivedIssueState, Issue } from '../../../types';
import { BookIssueList } from '../BookIssueList';
import { buildPrereqReasoner } from '../../../../../../lib/orders/prereq-reason.js';
import type { OrderBookProgressItemView, OrderBookView } from '../types';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'content-type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

// The project list and the conversations are not the subject here.
vi.mock('../../issue-times/useWordsOf', async () => {
  const { issueStateWords } = await import('../../../lib/issueStateWords');
  const { useDashboardStore } = await import('../../../lib/store');
  return {
    useWordsOf: () => (issueId: string, listed?: DerivedIssueState['state']) => issueStateWords({
      derived: useDashboardStore.getState().derivedIssueStateByIssueId[issueId] ?? (listed && { issueId, state: listed }), standing: null, now: 0,
    }),
  };
});

const at = '2026-11-22T12:00:00.000Z';

function issue(identifier: string, title: string): Issue {
  return {
    id: identifier, identifier, title, status: 'Open', stateType: 'unstarted', priority: 2, labels: [],
    url: `https://example.test/${identifier}`, createdAt: at, updatedAt: at,
  };
}

function item(issueId: string, lane: 'A' | 'B', order: number, overrides: Partial<OrderBookItem> = {}): OrderBookItem {
  return { issue: issueId, lane, order, prereqs: [], reVerify: false, addedAt: at, addedBy: 'operator', ...overrides };
}

const landedIds = ['PAN-11', 'PAN-12', 'PAN-13', 'PAN-14', 'PAN-15'];
const longTitle = 'Workflow redesign E: ship step shows merge readiness in one line, even when the title is long';

function book(): OrderBookView {
  const items = [
    item('PAN-1', 'A', 1),
    item('PAN-2', 'A', 2, { prereqs: ['PAN-1'] }),
    ...landedIds.map((id, index) => item(id, 'A', index + 3)),
    item('PAN-3', 'B', 1),
  ];
  const progress: OrderBookProgressItemView[] = items.map((entry) => {
    const closed = landedIds.includes(entry.issue);
    return { issue: entry.issue, closed, parked: false, terminal: closed };
  });
  return {
    id: 'book-1', name: 'Book', status: 'ready', phase: 'active', queuePosition: 1, finished: false,
    settings: { laneAConcurrency: 2, posture: 'open' }, items, createdAt: at, updatedAt: at,
    progress: { total: items.length, landed: 5, drained: false, items: progress },
    prerequisiteTerminal: { 'PAN-1': false },
  };
}

function seedStore() {
  useDashboardStore.setState({
    issuesRaw: [issue('PAN-1', longTitle), issue('PAN-2', 'Second issue'), issue('PAN-3', 'Serial issue')],
    derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'working' } as DerivedIssueState },
  } as never);
}

function okFetch() {
  const fetchMock = vi.fn(async () => Response.json(book()));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const originalOpenIssue = useDashboardStore.getState().openIssue;
const openIssueMock = vi.fn();

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
beforeEach(seedStore);

describe('BookIssueList', () => {
  it('shows the full title and one status tag per row', () => {
    render(<BookIssueList book={book()} flywheelRunning />);
    const row = document.querySelector('[data-issue="PAN-1"]') as HTMLElement;
    expect(within(row).getByTitle(longTitle)).toHaveTextContent(longTitle);
    expect(within(row).getByText('Building')).toHaveClass('text-info-foreground');
    const second = within(document.querySelector('[data-issue="PAN-2"]') as HTMLElement);
    expect(second.getByText('Not started')).toBeInTheDocument();
    expect(second.getByText('Waiting for PAN-1')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('· book');
    expect(document.body).not.toHaveTextContent('PRD ✓');
  });

  it('names the reason of an unmet prereq in the row note (PAN-6398)', () => {
    const note = () => (document.querySelector('[data-issue="PAN-2"]') as HTMLElement).textContent ?? '';
    const dependency = buildPrereqReasoner({
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }],
      zones: [],
      effectiveZones: () => [],
    });
    const { unmount } = render(<BookIssueList book={book()} prereqReasoner={dependency} />);
    expect(note()).toContain('Waiting for PAN-1 (dependency)');
    expect(note()).not.toContain('after PAN-1');
    unmount();

    const zone = buildPrereqReasoner({
      edges: [],
      zones: [{ id: 'connect-worker', title: 'Connect Worker' }],
      effectiveZones: () => ['connect-worker'],
    });
    const second = render(<BookIssueList book={book()} prereqReasoner={zone} />);
    expect(note()).toContain('Waiting for PAN-1 (same area: Connect Worker)');
    second.unmount();

    render(<BookIssueList book={book()} />);
    expect(note()).toContain('Waiting for PAN-1');
    expect(note()).not.toContain('(dependency)');
  });

  it('says once how far a merged prereq is, and that it was taken back after the start (PAN-8314)', () => {
    const note = (id: string) => (document.querySelector(`[data-issue="${id}"]`) as HTMLElement).textContent ?? '';
    const dependency = buildPrereqReasoner({
      edges: [{ from: 'PAN-1', to: 'PAN-2', type: 'unblocks', source: 'operator', confidence: 1 }], zones: [], effectiveZones: () => [],
    });
    const waiting = render(<BookIssueList book={{ ...book(), prerequisiteLandings: { 'PAN-1': { state: 'main-checking' } } }} prereqReasoner={dependency} />);
    expect(note('PAN-2').split('PAN-1')).toHaveLength(2);
    expect(note('PAN-2')).toContain('Waiting for PAN-1 (merged, main is being checked)');
    waiting.unmount();

    const takenBack = { ...book(), prerequisiteLandings: { 'PAN-1': { state: 'taken-back' as const } } };
    const before = render(<BookIssueList book={takenBack} />);
    expect(note('PAN-2')).toContain('Waiting for PAN-1 (taken back)');
    before.unmount();
    useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-2': { issueId: 'PAN-2', state: 'working' } as DerivedIssueState } } as never);
    render(<BookIssueList book={takenBack} />);
    expect(note('PAN-2')).toContain('PAN-1, which came before it, was taken back');
    expect(note('PAN-2').split('PAN-1')).toHaveLength(2);
  });

  it('keeps an issue closed without its work outside the landed group (PAN-7627)', () => {
    const value = book();
    const progress = value.progress.items!.map((entry) => (entry.issue === 'PAN-11' ? { ...entry, abandoned: true } : entry));
    render(<BookIssueList book={{ ...value, progress: { ...value.progress, items: progress } }} />);
    const row = document.querySelector('[data-issue="PAN-11"]') as HTMLElement;
    expect(within(row).getByText('Closed')).toHaveClass('text-warning-foreground');
    expect(within(row).getByText('not done')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '▸ Show 4 landed' })).toBeInTheDocument();
  });

  it('keeps the note of a prerequisite while the book itself is the reason', () => {
    render(<BookIssueList book={{ ...book(), phase: 'queued' }} />);
    expect(within(document.querySelector('[data-issue="PAN-2"]') as HTMLElement).getByText('Book is not active yet · after PAN-1')).toBeInTheDocument();
  });

  it('collapses landed rows behind Show n landed', () => {
    render(<BookIssueList book={book()} />);
    expect(document.querySelector('[data-issue="PAN-11"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '▸ Show 5 landed' }));
    expect(document.querySelectorAll('[data-status="landed"]')).toHaveLength(5);
    expect(screen.getByRole('button', { name: '▾ Hide 5 landed' })).toBeInTheDocument();
  });

  it('moves an issue to the other lane', async () => {
    const fetchMock = okFetch();
    const onBookChange = vi.fn();
    render(<BookIssueList book={book()} project="overdeck" onBookChange={onBookChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run one at a time: PAN-2' }));
    await waitFor(() => expect(onBookChange).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/api/orders/book-1/items/PAN-2?project=overdeck', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ lane: 'B', order: 2 }),
    }));
  });

  it('saves options for an issue', async () => {
    const fetchMock = okFetch();
    render(<BookIssueList book={book()} onBookChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Options: PAN-3' }));
    const options = screen.getByLabelText('Options for PAN-3');
    fireEvent.change(within(options).getByLabelText(/Start only after these issues land/), { target: { value: 'pan-1, PAN-2' } });
    fireEvent.click(within(options).getByLabelText('Re-check the PRD against main before starting'));
    fireEvent.click(within(options).getByLabelText('Write the plan when it starts'));
    fireEvent.click(within(options).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByLabelText('Options for PAN-3')).toBeNull());
    expect(fetchMock).toHaveBeenCalledWith('/api/orders/book-1/items/PAN-3', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ prereqs: ['PAN-1', 'PAN-2'], reVerify: true, planAtPickup: true }),
    }));
  });

  it('removes an issue', async () => {
    const fetchMock = okFetch();
    const onBookChange = vi.fn();
    render(<BookIssueList book={book()} onBookChange={onBookChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove: PAN-3' }));
    await waitFor(() => expect(onBookChange).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/api/orders/book-1/items/PAN-3', expect.objectContaining({ method: 'DELETE' }));
  });

  it('adds an issue dropped from the Add issues panel to that lane', async () => {
    const fetchMock = okFetch();
    render(<BookIssueList book={book()} onBookChange={vi.fn()} />);
    fireEvent.drop(screen.getByRole('region', { name: 'One-at-a-time lane' }), {
      dataTransfer: { types: ['application/x-overdeck-order-issue'], getData: () => 'pan-77' },
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/api/orders/book-1/items', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ item: { issue: 'PAN-77', lane: 'B' } }),
    }));
  });

  it('debounces the parallel limit save', async () => {
    vi.useFakeTimers();
    const fetchMock = okFetch();
    render(<BookIssueList book={book()} onBookChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'More parallel issues' }));
    fireEvent.click(screen.getByRole('button', { name: 'More parallel issues' }));
    expect(screen.getByTestId('parallel-limit')).toHaveTextContent('4');
    await act(async () => { await vi.advanceTimersByTimeAsync(499); });
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/orders/book-1', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ settings: { laneAConcurrency: 4 } }),
    }));
  });

  it('keeps the actions before the status tag, outside the title', () => {
    const { unmount } = render(<BookIssueList book={book()} flywheelRunning />);
    const row = document.querySelector('[data-issue="PAN-1"]') as HTMLElement;
    const optionsButton = within(row).getByRole('button', { name: 'Options: PAN-1' });
    const status = within(row).getByText('Building');
    expect(optionsButton.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const title = within(row).getByTitle(longTitle);
    expect(title.parentElement!.contains(optionsButton)).toBe(false);
    unmount();

    render(<BookIssueList book={book()} readOnly />);
    expect(screen.queryByRole('button', { name: /Options/ })).toBeNull();
  });

  it('readOnly renders no actions and no stepper buttons', () => {
    render(<BookIssueList book={book()} readOnly />);
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Options/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /parallel issues/ })).toBeNull();
    expect(document.querySelector('[draggable="true"]')).toBeNull();
    expect(document.body).not.toHaveTextContent('· book');
  });

  describe('opening the issue drawer', () => {
    beforeEach(() => {
      openIssueMock.mockReset();
      useDashboardStore.setState({ openIssue: openIssueMock });
      vi.spyOn(window, 'open').mockReturnValue(null);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      useDashboardStore.setState({ openIssue: originalOpenIssue });
    });

    it('opens the drawer from the issue ID', () => {
      render(<BookIssueList book={book()} />);
      const row = document.querySelector('[data-issue="PAN-1"]') as HTMLElement;
      const link = within(row).getByRole('link', { name: 'PAN-1' });
      expect(fireEvent.click(link)).toBe(false);
      expect(openIssueMock).toHaveBeenCalledOnce();
      expect(openIssueMock).toHaveBeenCalledWith('PAN-1');
    });

    it('opens the drawer from the title', () => {
      render(<BookIssueList book={book()} />);
      const row = document.querySelector('[data-issue="PAN-1"]') as HTMLElement;
      const titleLink = within(row).getByRole('link', { name: longTitle });
      fireEvent.click(titleLink);
      expect(openIssueMock).toHaveBeenCalledOnce();
      expect(openIssueMock).toHaveBeenCalledWith('PAN-1');
    });

    it('leaves a modified or middle click on the ID to the browser, which opens the issue in Overdeck (PAN-8072)', () => {
      render(<BookIssueList book={book()} />);
      const row = document.querySelector('[data-issue="PAN-1"]') as HTMLElement;
      const link = within(row).getByRole('link', { name: 'PAN-1' });
      expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
      expect(fireEvent.click(link, { metaKey: true })).toBe(true);
      expect(fireEvent.click(link, { shiftKey: true })).toBe(true);
      expect(fireEvent.click(link, { altKey: true })).toBe(true);
      expect(fireEvent(link, new MouseEvent('auxclick', { bubbles: true, button: 1 }))).toBe(true);
      expect(openIssueMock).not.toHaveBeenCalled();
      expect(link).toHaveAttribute('href', '/issues/PAN-1');
    });

    it('row controls do not open the drawer', () => {
      okFetch();
      render(<BookIssueList book={book()} onBookChange={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'Remove: PAN-1' }));
      fireEvent.click(screen.getByRole('button', { name: 'Options: PAN-1' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(screen.getByRole('button', { name: 'Run one at a time: PAN-1' }));
      expect(openIssueMock).not.toHaveBeenCalled();
    });

    it('opens the drawer in readOnly and from a landed row', () => {
      const readOnlyRender = render(<BookIssueList book={book()} readOnly />);
      const readOnlyRow = document.querySelector('[data-issue="PAN-3"]') as HTMLElement;
      fireEvent.click(within(readOnlyRow).getByRole('link', { name: 'Serial issue' }));
      expect(openIssueMock).toHaveBeenCalledWith('PAN-3');
      readOnlyRender.unmount();

      render(<BookIssueList book={book()} />);
      fireEvent.click(screen.getByRole('button', { name: '▸ Show 5 landed' }));
      const landedRow = document.querySelector('[data-issue="PAN-11"]') as HTMLElement;
      fireEvent.click(within(landedRow).getAllByRole('link', { name: 'PAN-11' })[0]!);
      expect(openIssueMock).toHaveBeenCalledWith('PAN-11');
    });

    it('an ID with no tracker URL is a link that opens the drawer', () => {
      const bookWithoutTracker: OrderBookView = { ...book(), items: [...book().items, item('MIN-7', 'A', 99)] };
      render(<BookIssueList book={bookWithoutTracker} />);
      const row = document.querySelector('[data-issue="MIN-7"]') as HTMLElement;
      const link = within(row).getAllByRole('link', { name: 'MIN-7' })[0]!;
      expect(link).toHaveAttribute('href', '/issues/MIN-7');
      fireEvent.click(link);
      expect(openIssueMock).toHaveBeenCalledWith('MIN-7');
    });
  });
});
