/** PAN-8072: the number and the title of every Board card are links to the issue. */
import { DndContext, useDraggable } from '@dnd-kit/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardStore } from '../../../../lib/store';
import type { Issue } from '../../../../types';
import { DialogProvider } from '../../../DialogProvider';
import { CompactChildCard, DraggableCardWrapper, FeatureCard, IssueCard } from '../KanbanCards';

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const real = await importOriginal<typeof import('@dnd-kit/core')>();
  return { ...real, useDraggable: vi.fn(real.useDraggable) };
});

// The Start chip reads the model settings, which these tests are not about.
vi.mock('../../../issue-view', async (importOriginal) => ({ ...(await importOriginal<object>()), StartAgentCta: () => null }));

const ISSUE = {
  id: 'issue-1', identifier: 'TEST-1', title: 'The title', status: 'Todo', priority: 2, labels: [], url: 'https://example.test/TEST-1',
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', project: { id: 'p', name: 'Test', color: '#888888' },
} as unknown as Issue;

const open = vi.fn();
const CARDS: Record<string, ReactElement> = {
  IssueCard: <IssueCard issue={ISSUE} standing={null} isSelected={false} onSelect={open} onPlan={vi.fn()} />,
  FeatureCard: <FeatureCard feature={ISSUE} childCount={0} isExpanded={false} onToggle={vi.fn()} onSelect={open} />,
  CompactChildCard: <CompactChildCard issue={ISSUE} agents={[]} onSelect={open} />,
};

function show(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={client}><DialogProvider>{ui}</DialogProvider></QueryClientProvider>);
}

beforeEach(() => {
  open.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => Response.json(String(input).includes('/api/orders') ? [] : {})));
  useDashboardStore.setState({ issuesRaw: [ISSUE], agentsById: {}, derivedIssueStateByIssueId: {}, backendPanesById: {} } as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('links of the Board', () => {
  it.each(Object.keys(CARDS))('%s: number and title lead to Overdeck and open once', (name) => {
    show(CARDS[name]!);
    const links = ['TEST-1', 'The title'].map((text) => screen.getByRole('link', { name: text }));
    for (const link of links) {
      expect(link).toHaveAttribute('href', '/issues/TEST-1');
      fireEvent.click(link, { ctrlKey: true });
    }
    expect(open).not.toHaveBeenCalled();
    links.forEach((link) => fireEvent.click(link));
    expect(open).toHaveBeenCalledTimes(2);
    expect(fireEvent.contextMenu(links[0]!)).toBe(true);
  });

  it.each(['FeatureCard', 'CompactChildCard'])('%s: the tracker has a button beside the number', (name) => {
    show(CARDS[name]!);
    expect(screen.getByRole('link', { name: 'Open TEST-1 on its tracker' })).toHaveAttribute('href', 'https://example.test/TEST-1');
  });

  it('a Board card: the title is a tab stop and the number is none, and the row menu opens on the title only', () => {
    show(CARDS.IssueCard!);
    const card = within(screen.getByTestId('issue-card-TEST-1'));
    const [number, title] = ['TEST-1', 'The title'].map((text) => card.getByRole('link', { name: text }));
    expect(number).toHaveAttribute('tabindex', '-1');
    expect(title).not.toHaveAttribute('tabindex');
    fireEvent.contextMenu(number!);
    expect(screen.queryByTestId('issue-action-overflow-menu')).toBeNull();
    expect(fireEvent.contextMenu(title!)).toBe(false);
    expect(screen.getByTestId('issue-action-overflow-menu')).toBeInTheDocument();
  });

  it('the box that is dragged is a focusable group named with the number and the title (PAN-8429)', () => {
    render(<DndContext><DraggableCardWrapper issue={ISSUE}><p>card</p></DraggableCardWrapper></DndContext>);
    const group = screen.getByRole('group', { name: 'TEST-1 The title' });
    expect(group).toHaveAttribute('tabindex', '0');
    expect(group).toHaveAttribute('aria-roledescription', 'draggable card');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a card takes no pointer events while it is dragged, so the drop on its title clicks no link', () => {
    const ui = <DndContext><DraggableCardWrapper issue={ISSUE}><p>card</p></DraggableCardWrapper></DndContext>;
    const { unmount } = render(ui);
    expect(screen.getByText('card').parentElement).not.toHaveClass('pointer-events-none');
    unmount();
    const resting = vi.mocked(useDraggable).mock.results[0]!.value as ReturnType<typeof useDraggable>;
    vi.mocked(useDraggable).mockReturnValueOnce({ ...resting, isDragging: true });
    render(ui);
    expect(screen.getByText('card').parentElement).toHaveClass('pointer-events-none');
  });
});
