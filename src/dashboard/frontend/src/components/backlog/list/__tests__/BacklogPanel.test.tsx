import type { ReactNode } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

// Every item renders: the list renders the rows inside useVirtualList's 800 px initial rect.
vi.mock('../../../../lib/useVirtualList', () => ({
  useVirtualList: ({ count, estimateSize }: { count: number; estimateSize: (index: number) => number }) => ({
    virtualItems: Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 37, size: estimateSize(index), end: 0, lane: 0 })),
    totalSize: count * 37,
    rangeStart: 0,
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}));
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })),
}));
// Like the real menu (useIssueActions), the mock keeps its dialog flag in local
// state set from an item's onSelect, and renders the dialog outside the menu.
vi.mock('../../BacklogRowContextMenu', async () => {
  const { useState } = await import('react');
  const { ContextMenuContent, ContextMenuItem } = await import('../../../shared/ContextMenu');
  return {
    BacklogRowContextMenu: ({ issueId, leading }: { issueId: string; leading?: ReactNode }) => {
      const [dialogOpen, setDialogOpen] = useState(false);
      return (
        <>
          <ContextMenuContent>
            {leading}
            <div data-testid="shared-issue-menu">{issueId}</div>
            <ContextMenuItem onSelect={() => setDialogOpen(true)}>Plan and start…</ContextMenuItem>
          </ContextMenuContent>
          {dialogOpen && <div data-testid="mock-issue-dialog">dialog for {issueId}</div>}
        </>
      );
    },
  };
});

import { BacklogPanel, type BacklogPanelProps } from '../BacklogPanel';
import { PICKUP_ORDER, buildBacklogRows } from '../backlogRows';
import type { PipelineState, SequenceNode } from '../../sequence';

const PICKABLE: PipelineState = {
  ready: true, planned: true, parked: false, vetoed: false, blocksMain: false,
  inPipeline: false, released: true, objection: false, gate: 'auto',
};

function node(issueId: string, rank: number, title: string, state: Partial<PipelineState> = {}): SequenceNode {
  return {
    issueId, title, rank, size: 'S', importance: 'medium', score: 0, condition: '', dependsOn: [], why: '',
    gate: 'auto', planning: '', inPipeline: false, state: { ...PICKABLE, ...state },
  };
}

const ROWS = buildBacklogRows({
  nodes: [
    node('PAN-1', 1, 'Zone lock reader'),
    node('PAN-2', 2, 'Release the train', { released: false }),
    node('PAN-3', 3, 'Phone reconnect', { released: false }),
    node('PAN-4', 4, 'Old idea', { parked: true }),
  ],
  belongs: () => true,
  exclude: new Set(),
  stageOf: () => 'open',
  momentsOf: (issueId) => ({ issueId, stateSince: null, openSince: null }),
  wordsOf: () => ({ text: 'Planned, not started' }),
  autoPickupBacklog: false,
  activeBook: null,
});

function renderPanel(over: Partial<BacklogPanelProps> = {}) {
  const props: BacklogPanelProps = {
    rows: ROWS,
    filter: '',
    onClearFilter: vi.fn(),
    sort: PICKUP_ORDER,
    onOpenIssue: vi.fn(),
    onRowAction: vi.fn(),
    onOpenBacklogPage: vi.fn(),
    ...over,
  };
  const client = new QueryClient();
  const result = render(<QueryClientProvider client={client}><BacklogPanel {...props} /></QueryClientProvider>);
  return { props, ...result };
}

const rowIds = () => screen.queryAllByTestId('backlog-row').map((row) => row.getAttribute('data-issue-id'));

describe('BacklogPanel', () => {
  it('shows a chip per group plus All, with counts, and the needs-you dot on Not released', () => {
    renderPanel();
    expect(screen.getByTestId('backlog-chip-all')).toHaveTextContent('All4');
    expect(screen.getByTestId('backlog-chip-next')).toHaveTextContent('Starts next1');
    expect(screen.getByTestId('backlog-chip-notReleased')).toHaveTextContent('Not released2');
    expect(screen.getByTestId('backlog-chip-held')).toHaveTextContent('Held1');
    expect(screen.getByTestId('backlog-chip-queued')).toHaveTextContent('Queued0');
    expect(within(screen.getByTestId('backlog-chip-notReleased')).getByTestId('backlog-chip-needs-you')).toBeInTheDocument();
  });

  it('counts only the rows that pass the filter', () => {
    renderPanel({ filter: 'reader' });
    expect(screen.getByTestId('backlog-chip-all')).toHaveTextContent('All1');
    expect(screen.getByTestId('backlog-chip-notReleased')).toHaveTextContent('Not released0');
    expect(rowIds()).toEqual(['PAN-1']);
  });

  it('a chip limits the rows to its group', () => {
    renderPanel();
    fireEvent.click(screen.getByTestId('backlog-chip-notReleased'));
    expect(screen.getByTestId('backlog-chip-notReleased')).toHaveAttribute('aria-pressed', 'true');
    expect(rowIds()).toEqual(['PAN-2', 'PAN-3']);
    expect(screen.queryAllByTestId('backlog-group')).toHaveLength(0);
  });

  it('shows group headers in pickup order with All', () => {
    renderPanel();
    expect(screen.getAllByTestId('backlog-group').map((g) => g.textContent)).toEqual([
      'Starts next · 1', 'Not released · 2', 'Held · 1',
    ]);
  });

  it('shows no group headers for a column sort', () => {
    renderPanel({ sort: { key: 'id', desc: true } });
    expect(screen.queryAllByTestId('backlog-group')).toHaveLength(0);
    expect(rowIds()).toEqual(['PAN-4', 'PAN-3', 'PAN-2', 'PAN-1']);
  });

  it('shows the will-not-start note, and Show the <n> selects Not released', () => {
    renderPanel();
    const note = screen.getByTestId('backlog-will-not-start');
    expect(note).toHaveTextContent('2 planned issues will not start. Nobody has released them, and they are in no active order book.');
    fireEvent.click(within(note).getByRole('button', { name: 'Show the 2' }));
    expect(screen.getByTestId('backlog-chip-notReleased')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('backlog-will-not-start')).toBeNull();
  });

  it('hides the note while a filter is typed', () => {
    renderPanel({ filter: 'phone' });
    expect(screen.queryByTestId('backlog-will-not-start')).toBeNull();
  });

  it('says no backlog issue matches, and Clear the filter clears it and selects All', () => {
    const { props } = renderPanel({ filter: 'nothing like this' });
    expect(screen.getByTestId('backlog-no-match')).toHaveTextContent('No backlog issue matches “nothing like this”.');
    fireEvent.click(screen.getByRole('button', { name: 'Clear the filter' }));
    expect(props.onClearFilter).toHaveBeenCalled();
    expect(screen.getByTestId('backlog-chip-all')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a row click and Enter on its title call onOpenIssue with the id', async () => {
    const { props } = renderPanel();
    const row = screen.getAllByTestId('backlog-row')[0]!;
    fireEvent.click(row);
    row.querySelector<HTMLElement>('[data-cell="title"] a')!.focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(props.onOpenIssue).toHaveBeenCalledTimes(2);
    expect(props.onOpenIssue).toHaveBeenCalledWith('PAN-1');
  });

  it('the Start button calls onRowAction(row, "start")', () => {
    const { props } = renderPanel();
    const row = screen.getAllByTestId('backlog-row').find((r) => r.getAttribute('data-issue-id') === 'PAN-2')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Start' }));
    expect(props.onRowAction).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'PAN-2' }), 'start');
    expect(props.onOpenIssue).not.toHaveBeenCalled();
  });

  it('Taller list toggles the region class', () => {
    renderPanel();
    const region = screen.getByTestId('backlog-region');
    expect(region).toHaveAttribute('data-tall', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Taller list' }));
    expect(screen.getByTestId('backlog-region')).toHaveAttribute('data-tall', 'true');
    expect(screen.getByRole('button', { name: 'Shorter list' })).toBeInTheDocument();
  });

  it('Backlog page calls onOpenBacklogPage', () => {
    const { props } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Backlog page' }));
    expect(props.onOpenBacklogPage).toHaveBeenCalled();
  });

  it('a right-click opens the Pickup items above the shared issue menu', () => {
    renderPanel();
    const row = screen.getAllByTestId('backlog-row').find((r) => r.getAttribute('data-issue-id') === 'PAN-2')!;
    fireEvent.contextMenu(row);
    expect(screen.getByText('Pickup')).toBeInTheDocument();
    expect(screen.getByTestId('pickup-release')).toBeInTheDocument();
    expect(screen.getByTestId('shared-issue-menu')).toHaveTextContent('PAN-2');
  });

  it('a dialog-backed menu item opens its dialog after the menu closes', () => {
    renderPanel();
    const row = screen.getAllByTestId('backlog-row').find((r) => r.getAttribute('data-issue-id') === 'PAN-2')!;
    fireEvent.contextMenu(row);
    expect(row).toHaveAttribute('data-menu-open', 'true');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Plan and start…' }));
    expect(screen.queryByTestId('shared-issue-menu')).toBeNull();
    expect(screen.getByTestId('mock-issue-dialog')).toHaveTextContent('dialog for PAN-2');
    expect(screen.getAllByTestId('backlog-row').find((r) => r.getAttribute('data-issue-id') === 'PAN-2')).toHaveAttribute('data-menu-open', 'false');
  });

  it('the dialog survives the row leaving the list', () => {
    const { props, rerender } = renderPanelWithRerender();
    const row = screen.getAllByTestId('backlog-row').find((r) => r.getAttribute('data-issue-id') === 'PAN-2')!;
    fireEvent.contextMenu(row);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Plan and start…' }));
    rerender({ ...props, filter: 'nothing like this' });
    expect(screen.getByTestId('backlog-no-match')).toBeInTheDocument();
    expect(screen.getByTestId('mock-issue-dialog')).toHaveTextContent('dialog for PAN-2');
  });
});

function renderPanelWithRerender() {
  const props: BacklogPanelProps = {
    rows: ROWS, filter: '', onClearFilter: vi.fn(), sort: PICKUP_ORDER,
    onOpenIssue: vi.fn(), onRowAction: vi.fn(), onOpenBacklogPage: vi.fn(),
  };
  const client = new QueryClient();
  const view = render(<QueryClientProvider client={client}><BacklogPanel {...props} /></QueryClientProvider>);
  return {
    props,
    rerender: (next: BacklogPanelProps) => view.rerender(<QueryClientProvider client={client}><BacklogPanel {...next} /></QueryClientProvider>),
  };
}
