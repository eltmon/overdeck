/** PAN-8431 (WI-3) — a card moves one place in its column from its action menu. */
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DndContext } from '@dnd-kit/core';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { useMenuOpen } from '../../../lib/menuOpenState';
import type { WorkGroup } from '../../../lib/work/workIssues';
import type { Issue } from '../../../types';
import { DialogProvider } from '../../DialogProvider';
import { useDragDrop } from '../hooks/useDragDrop';
import { ColumnContent } from './ColumnContent';

const UP = 'Move up in this column';
const DOWN = 'Move down in this column';

function issue(n: number, overrides: Partial<Issue> = {}): Issue {
  return {
    id: `id-${n}`, identifier: `TEST-${n}`, title: `Issue ${n}`, status: 'Todo', priority: 2, labels: [],
    url: `https://example.test/TEST-${n}`, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z',
    ...overrides,
  } as Issue;
}

function Column({ issues, rollup }: { issues: Issue[]; rollup?: boolean }) {
  const [groups] = useState<WorkGroup[]>([{ id: 'not-started', title: 'Not started', phase: 'todo', issues, more: 0 }]);
  const { columns, moveCard } = useDragDrop(groups, null);
  return (
    <ColumnContent
      issues={columns[0]!.issues}
      rollup={rollup}
      standingOf={() => null}
      issueWorkAgentsById={new Map()}
      agents={[]}
      specialists={[]}
      issueCosts={{}}
      selectedIssue={null}
      onSelectIssue={() => {}}
      onOpenIssue={() => {}}
      onMoveCard={moveCard}
      onPlan={() => {}}
      onViewTasks={() => {}}
      collapsedFeatures={new Set()}
      onToggleFeature={() => {}}
    />
  );
}

function renderColumn(issues: Issue[], rollup?: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}><DialogProvider><DndContext><Column issues={issues} rollup={rollup} /></DndContext></DialogProvider></QueryClientProvider>,
  );
}

const cards = () => screen.getAllByTestId(/^issue-card-/).map((card) => card.dataset.testid!.replace('issue-card-TEST-', '')).join(' ');
const menuButton = (n: number) => {
  const card = screen.getByTestId(`issue-card-TEST-${n}`);
  fireEvent.pointerEnter(card);
  return within(card).getByTestId('issue-action-overflow-button');
};
function moves(n: number): string[] {
  fireEvent.click(menuButton(n));
  const shown = [UP, DOWN].filter((name) => screen.queryByRole('menuitem', { name }) !== null);
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  return shown;
}
function move(n: number, name: string) {
  fireEvent.click(menuButton(n));
  fireEvent.click(screen.getByRole('menuitem', { name }));
}

beforeAll(() => { vi.stubGlobal('fetch', vi.fn(async () => Response.json({}))); });
afterAll(() => { vi.unstubAllGlobals(); });
afterEach(() => {
  cleanup();
  useMenuOpen.setState({ openMenuKey: null });
});

describe('ColumnContent: move a card from its menu', () => {
  it('moves it past one card, and the focus is on its menu button again', () => {
    renderColumn([1, 2, 3].map((n) => issue(n)));
    move(1, DOWN);
    expect(cards()).toBe('2 1 3');
    expect(menuButton(1)).toHaveFocus();
    move(3, UP);
    expect(cards()).toBe('2 3 1');
    expect(menuButton(3)).toHaveFocus();
  });

  it('leaves out the way that a card at an end cannot go', () => {
    renderColumn([1, 2, 3].map((n) => issue(n)));
    expect([1, 2, 3].map(moves)).toEqual([[DOWN], [UP, DOWN], [UP]]);
  });

  it('takes the neighbors from the project group while the backlog is rolled up', () => {
    const project = (name: string) => ({ id: name, name, color: '#fff' });
    // Two projects by turns: the card of the other project between two cards is not in sight.
    renderColumn(Array.from({ length: 32 }, (_, n) => issue(n, { project: project(n % 2 ? 'Odd' : 'Even') })), true);
    fireEvent.click(document.querySelector('[data-rollup-toggle="Even"]')!);
    expect(moves(0)).toEqual([DOWN]);
    expect(moves(30)).toEqual([UP]);
    move(0, DOWN);
    expect(cards()).toMatch(/^2 0 4 /);
  });

  it('passes over the cards of a feature, which cannot be moved', () => {
    renderColumn([
      issue(1),
      issue(2, { artifactType: 'PortfolioItem/Feature' }),
      issue(3, { parentRef: 'TEST-2' }),
      issue(4),
    ]);
    expect([moves(1), moves(4)]).toEqual([[DOWN], [UP]]);
  });
});
