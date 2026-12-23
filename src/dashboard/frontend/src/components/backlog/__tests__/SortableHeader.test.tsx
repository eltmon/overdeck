import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SortableHeader } from '../SortableHeader';

function renderHeader(sortKey: Parameters<typeof SortableHeader>[0]['sortKey'], sort: Parameters<typeof SortableHeader>[0]['sort'], onSort = vi.fn()) {
  render(
    <table>
      <thead>
        <tr>
          <SortableHeader label={sortKey} sortKey={sortKey} sort={sort} onSort={onSort} />
        </tr>
      </thead>
    </table>,
  );
  return onSort;
}

describe('SortableHeader (PAN-6981)', () => {
  it('renders the idle icon and aria-sort="none" when inactive (ac1)', () => {
    renderHeader('size', { key: 'rank', direction: 'asc' });
    expect(screen.getByTestId('backlog-sort-size-idle')).toBeInTheDocument();
    expect(screen.getByRole('columnheader')).toHaveAttribute('aria-sort', 'none');
  });

  it('renders the active direction icon and aria-sort, and calls onSort with the column key on click (ac2)', () => {
    const onSort = renderHeader('issue', { key: 'issue', direction: 'desc' });
    expect(screen.getByTestId('backlog-sort-issue-desc')).toBeInTheDocument();
    expect(screen.getByRole('columnheader')).toHaveAttribute('aria-sort', 'descending');

    fireEvent.click(screen.getByTestId('backlog-sort-issue'));
    expect(onSort).toHaveBeenCalledWith('issue');
  });
});
