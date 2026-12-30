import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DndContext } from '@dnd-kit/core';
import { act, fireEvent, render } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../../DialogProvider';
import type { Issue } from '../../../../types';
import { ColumnContent } from '../ColumnContent';

const dnd = vi.hoisted(() => ({ activeId: null as string | null }));

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const real = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...real,
    useDndContext: () => {
      const ctx = real.useDndContext();
      return dnd.activeId ? { ...ctx, active: { id: dnd.activeId } } : ctx;
    },
  };
});

function issue(n: number): Issue {
  return {
    id: `issue-${n}`,
    identifier: `TEST-${n}`,
    title: `Issue ${n}`,
    status: 'Todo',
    priority: 2,
    labels: [],
    url: `https://example.test/TEST-${n}`,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
  } as Issue;
}

function renderColumn(count: number, focusedIssueId?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <DndContext>
          <ColumnContent
            issues={Array.from({ length: count }, (_, n) => issue(n))}
            standingOf={() => null}
            issueWorkAgentsById={new Map()}
            agents={[]}
            specialists={[]}
            issueCosts={{}}
            selectedIssue={null}
            focusedIssueId={focusedIssueId}
            onSelectIssue={() => {}}
            onOpenIssue={() => {}}
            onPlan={() => {}}
            onViewTasks={() => {}}
            collapsedFeatures={new Set()}
            onToggleFeature={() => {}}
          />
        </DndContext>
      </DialogProvider>
    </QueryClientProvider>,
  );
}

function cardIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('[data-testid^="issue-card-"]')).map((el) => el.getAttribute('data-testid')!);
}

describe('ColumnContent virtualization (PAN-6446)', () => {
  // Card background requests (settings, harness policy) run from effect
  // chains that outlive a test, so stub fetch for the whole file.
  beforeAll(() => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    dnd.activeId = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders every card at or under 25 cards', () => {
    const { container } = renderColumn(25);
    expect(cardIds(container)).toHaveLength(25);
  });

  it('renders only the cards in view for 100 cards', () => {
    const { container } = renderColumn(100);
    const ids = cardIds(container);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThan(40);
  });

  it('brings a focused card at index 80 into the window', () => {
    // happy-dom does no layout: give scrollers a browser-like scrollable height
    // so virtual-core does not clamp the target offset to 0.
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(100 * 176);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    const { container } = renderColumn(100, 'TEST-80');
    // scrollToIndex moved the scroller; happy-dom fires no scroll event for it.
    const scroller = container.querySelector('[data-component="virtualized-column"]')!;
    expect(scroller.scrollTop).toBeGreaterThan(0);
    act(() => {
      fireEvent.scroll(scroller);
    });
    expect(cardIds(container)).toContain('issue-card-TEST-80');
  });

  it('keeps the dragged card mounted when it is outside the window', () => {
    dnd.activeId = 'issue-90';
    const { container } = renderColumn(100);
    const ids = cardIds(container);
    expect(ids).toContain('issue-card-TEST-0');
    expect(ids).toContain('issue-card-TEST-90');
    expect(ids).not.toContain('issue-card-TEST-60');
  });
});
