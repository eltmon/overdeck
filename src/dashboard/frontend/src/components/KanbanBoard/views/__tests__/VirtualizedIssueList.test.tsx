import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DialogProvider } from '../../../DialogProvider';
import type { Issue } from '../../../../types';
import { VirtualizedIssueList, type VirtualizedIssueGroup } from '../VirtualizedIssueList';

function issue(group: number, n: number): Issue {
  return {
    id: `issue-${group}-${n}`,
    identifier: `G${group}-${n}`,
    title: `Issue ${group}.${n}`,
    status: 'Todo',
    priority: 2,
    labels: [],
    url: `https://example.test/${group}/${n}`,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
  } as Issue;
}

function renderList(groups: VirtualizedIssueGroup[], emptyMessage?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DialogProvider>
        <VirtualizedIssueList
          groups={groups}
          emptyMessage={emptyMessage}
          issueWorkAgentsById={new Map()}
          agents={[]}
          specialists={[]}
          issueCosts={{}}
          selectedIssue={null}
          onSelectIssue={() => {}}
          onPlan={() => {}}
          isBulkSelected={() => false}
          onBulkToggle={() => {}}
        />
      </DialogProvider>
    </QueryClientProvider>,
  );
}

describe('VirtualizedIssueList (PAN-6446)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('mounts only the rows in view for 3 groups of 100 issues', () => {
    const groups = [0, 1, 2].map((g) => ({
      key: `group-${g}`,
      header: <span>Group {g}</span>,
      issues: Array.from({ length: 100 }, (_, n) => issue(g, n)),
    }));
    const { container } = renderList(groups);

    const rows = container.querySelectorAll('[data-testid^="list-issue-card-"]');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(40);
    const header = container.querySelector('[data-row-kind="header"]');
    expect(header).toHaveAttribute('data-group', 'group-0');
    expect(header).toHaveTextContent('Group 0');
    expect(header).toHaveClass('bg-card', 'px-4', 'py-3', 'border-b', 'border-border');
  });

  it('shows the empty message when there are no groups', () => {
    renderList([], 'No backlog items');
    expect(screen.getByText('No backlog items')).toBeInTheDocument();
  });
});
