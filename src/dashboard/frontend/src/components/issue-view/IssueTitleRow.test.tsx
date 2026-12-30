import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./IssueHeaderFacts', () => ({
  IssueStateBadge: () => <span data-testid="mock-badge" />,
  IssueCostChip: () => <span data-testid="mock-cost" />,
}));

import { IssueTitleRow } from './IssueTitleRow';

function renderRow(props: Partial<Parameters<typeof IssueTitleRow>[0]> = {}) {
  return render(
    <IssueTitleRow
      issueId="PAN-1"
      title="A real title"
      titleStatus="ready"
      agents={[]}
      leading={<span data-testid="slot-leading" />}
      actions={<span data-testid="slot-actions" />}
      trailing={<span data-testid="slot-trailing" />}
      {...props}
    />,
  );
}

function root(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>('[data-component="issue-title-row"]');
  if (!el) throw new Error('issue-title-row root missing');
  return el;
}

describe('IssueTitleRow (PAN-5246)', () => {
  it('renders the id, the state badge, the cost, the actions and the trailing chrome in the meta row', () => {
    const { container } = renderRow();

    const meta = root(container).querySelector<HTMLElement>('[data-row="meta"]');
    if (!meta) throw new Error('meta row missing');
    const order = [
      screen.getByTestId('slot-leading'),
      screen.getByText('PAN-1'),
      screen.getByTestId('mock-badge'),
      screen.getByTestId('mock-cost'),
      screen.getByTestId('slot-actions'),
      screen.getByTestId('slot-trailing'),
    ];
    for (const el of order) expect(meta.contains(el)).toBe(true);
    for (let i = 1; i < order.length; i += 1) {
      // DOCUMENT_POSITION_FOLLOWING: order[i] comes after order[i - 1].
      expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(meta.contains(screen.getByRole('heading', { name: 'A real title' }))).toBe(false);
  });

  it('puts the title on its own row after the meta row', () => {
    const { container } = renderRow();

    const meta = root(container).querySelector<HTMLElement>('[data-row="meta"]');
    const heading = screen.getByRole('heading', { name: 'A real title' });
    expect(meta?.parentElement).toBe(root(container));
    expect(heading.parentElement).toBe(root(container));
    expect(meta?.nextElementSibling).toBe(heading);
  });

  it('uses an h2 by default and an h1 when asked', () => {
    const { container, unmount } = renderRow();
    expect(root(container).querySelector('h2')).not.toBeNull();
    expect(root(container).querySelector('h1')).toBeNull();
    unmount();

    const h1 = renderRow({ heading: 'h1' });
    expect(root(h1.container).querySelector('h1')).not.toBeNull();
    expect(root(h1.container).querySelector('h2')).toBeNull();
  });

  it('shows the title skeleton while the record loads', () => {
    renderRow({ title: null, titleStatus: 'loading' });

    expect(screen.getByTestId('issue-title-skeleton')).toBeInTheDocument();
  });

  // PAN-5279 / PAN-6327: both shells clamp the title at two lines; the full title is in its title attribute.
  const LONG = 'Merge trains restored: one MergeTrain component on the Flywheel page, the Command Deck and the issue view';

  it('clamps the title to two lines and keeps the full title in the title attribute', () => {
    for (const heading of ['h1', 'h2'] as const) {
      const { unmount } = renderRow({ heading, title: LONG });
      const el = screen.getByRole('heading', { name: LONG });
      expect(el).toHaveClass('line-clamp-2');
      expect(el).toHaveClass('break-words');
      expect(el).not.toHaveClass('truncate');
      expect(el).toHaveAttribute('title', LONG);
      unmount();
    }
  });

  // PAN-8029: a gathered ticket that no tracker answers for still has the title its workspace keeps.
  describe('without a title from the tracker', () => {
    const fetchMock = vi.fn();
    const open = (titleStatus: 'loading' | 'not-found' | 'unavailable', title: string | null) => {
      fetchMock.mockReset().mockImplementation(async () => Response.json({ workspaces: [{ id: 'w', kind: 'issue', issueId: 'pan-1', title }] }));
      vi.stubGlobal('fetch', fetchMock);
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <IssueTitleRow issueId="PAN-1" title={null} titleStatus={titleStatus} agents={[]} actions={null} />
        </QueryClientProvider>,
      );
    };
    afterEach(() => vi.unstubAllGlobals());

    it.each(['not-found', 'unavailable'] as const)('shows the title of its workspace when the record is %s', async (status) => {
      open(status, 'Kept title');
      expect(await screen.findByRole('heading', { name: 'Kept title' })).toBeInTheDocument();
    });

    it('shows the hint when its workspace has no title either', async () => {
      open('not-found', null);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(screen.getByTestId('issue-title-hint')).toHaveTextContent('not found on tracker');
    });

    it('does not read the workspaces while the record loads', () => {
      open('loading', 'Kept title');
      expect(screen.getByTestId('issue-title-skeleton')).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
