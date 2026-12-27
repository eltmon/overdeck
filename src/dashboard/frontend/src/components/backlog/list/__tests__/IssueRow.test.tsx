import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { IssueRow, type IssueRowProps } from '../IssueRow';
import { IssueTableHead } from '../IssueTableHead';
import { PICKUP_ORDER } from '../backlogRows';

function renderRow(over: Partial<IssueRowProps> = {}) {
  const props: IssueRowProps = {
    issueId: 'PAN-42',
    title: 'Zone lock reader',
    rank: 3,
    size: 'M',
    age: '4 d',
    ageTitle: 'Opened 4 days ago',
    status: { tone: 'need', headline: 'Not released', rest: ': nobody has told it to start', action: 'start' },
    filter: '',
    testId: 'backlog-row',
    onOpen: vi.fn(),
    onAction: vi.fn(),
    onContextMenuOpen: vi.fn(),
    ...over,
  };
  render(<IssueRow {...props} />);
  return { props, row: screen.getByTestId(props.testId) };
}

describe('IssueRow', () => {
  it('shows every column, with – for a missing rank and size', () => {
    const { row } = renderRow({ rank: null, size: null });
    expect(row.querySelector('[data-cell="rank"]')).toHaveTextContent('–');
    expect(row.querySelector('[data-cell="size"]')).toHaveTextContent('–');
    expect(row.querySelector('[data-cell="id"]')).toHaveTextContent('PAN-42');
    expect(row.querySelector('[data-cell="title"]')).toHaveTextContent('Zone lock reader');
    expect(row.querySelector('[data-cell="status"]')).toHaveTextContent('Not released: nobody has told it to start');
    expect(row.querySelector('[data-cell="age"]')).toHaveAttribute('title', 'Opened 4 days ago');
  });

  it('wraps the first case-insensitive filter match in the id and the title in <mark>', () => {
    const { row } = renderRow({ filter: 'pan-4', title: 'Reader for PAN-4x' });
    const marks = row.querySelectorAll('mark');
    expect([...marks].map((m) => m.textContent)).toEqual(['PAN-4', 'PAN-4']);

    const second = renderRowAgain({ filter: 'READER', title: 'Zone lock reader and reader' });
    const titleMarks = second.querySelector('[data-cell="title"]')!.querySelectorAll('mark');
    expect(titleMarks).toHaveLength(1);
    expect(titleMarks[0]!.textContent).toBe('reader');
  });

  it('Enter and Space call onOpen with the id', () => {
    const { props, row } = renderRow();
    fireEvent.keyDown(row, { key: 'Enter' });
    fireEvent.keyDown(row, { key: ' ' });
    expect(props.onOpen).toHaveBeenCalledTimes(2);
    expect(props.onOpen).toHaveBeenCalledWith('PAN-42');
  });

  it('a click on the row opens the issue', () => {
    const { props, row } = renderRow();
    fireEvent.click(row);
    expect(props.onOpen).toHaveBeenCalledWith('PAN-42');
  });

  it('a click on ⋯ dispatches a contextmenu event that reaches a listener on the row', () => {
    const { props, row } = renderRow();
    const listener = vi.fn();
    row.addEventListener('contextmenu', listener);
    fireEvent.click(screen.getByTestId('row-menu-button'));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(props.onContextMenuOpen).toHaveBeenCalledWith('PAN-42');
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it('the action button calls onAction and not onOpen', () => {
    const { props } = renderRow();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(props.onAction).toHaveBeenCalledWith('start');
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it('draws the conversation that builds the issue as a link that does not open the issue (PAN-7562)', () => {
    const { props, row } = renderRow({
      status: { tone: 'live', headline: 'Building', rest: ': Fix login', link: { text: 'Fix login', href: '/conv/41' } },
    });
    expect(row.querySelector('[data-cell="status"]')).toHaveTextContent('Building: Fix login');
    expect(row).toHaveAccessibleName('PAN-42 Zone lock reader: Building: Fix login');
    const link = screen.getByRole('link', { name: 'Fix login' });
    expect(link).toHaveAttribute('href', '/conv/41');
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);
    fireEvent.keyDown(link, { key: 'Enter' });
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it('shows no action button without onAction', () => {
    renderRow({ onAction: undefined });
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
  });
});

function renderRowAgain(over: Partial<IssueRowProps>) {
  const { container } = render(
    <IssueRow
      issueId="PAN-9"
      title=""
      rank={1}
      size="S"
      age="today"
      ageTitle="Opened 0 days ago"
      status={{ tone: 'wait', headline: 'Starts next', rest: ': first in line' }}
      filter=""
      testId="pipeline-row"
      onOpen={vi.fn()}
      onContextMenuOpen={vi.fn()}
      {...over}
    />,
  );
  return container.querySelector('[data-testid="pipeline-row"]')!;
}

describe('IssueTableHead', () => {
  it('column buttons carry aria-sort and call onSort with their key', () => {
    const onSort = vi.fn();
    render(
      <IssueTableHead filter="" onFilter={vi.fn()} placeholder="Filter the pipeline" sort={{ key: 'title', desc: true }} onSort={onSort} onResetSort={vi.fn()} />,
    );
    const header = (key: string) => screen.getByTestId(`issue-sort-${key}`).closest('[role="columnheader"]')!;
    expect(header('title')).toHaveAttribute('aria-sort', 'descending');
    expect(header('rank')).toHaveAttribute('aria-sort', 'none');
    expect(header('age')).toHaveAttribute('aria-sort', 'none');
    fireEvent.click(screen.getByTestId('issue-sort-size'));
    expect(onSort).toHaveBeenCalledWith('size');
  });

  it('marks the active column ascending, and shows Back to pickup order only for a custom sort', () => {
    const onResetSort = vi.fn();
    const { rerender } = render(
      <IssueTableHead filter="" onFilter={vi.fn()} placeholder="Filter" sort={PICKUP_ORDER} onSort={vi.fn()} onResetSort={onResetSort} />,
    );
    expect(screen.getByTestId('issue-sort-rank').closest('[role="columnheader"]')).toHaveAttribute('aria-sort', 'ascending');
    expect(screen.queryByText('Back to pickup order')).toBeNull();
    rerender(<IssueTableHead filter="" onFilter={vi.fn()} placeholder="Filter" sort={{ key: 'id', desc: false }} onSort={vi.fn()} onResetSort={onResetSort} />);
    fireEvent.click(screen.getByText('Back to pickup order'));
    expect(onResetSort).toHaveBeenCalled();
  });

  it('the filter input reports its text', () => {
    const onFilter = vi.fn();
    render(<IssueTableHead filter="" onFilter={onFilter} placeholder="Filter" sort={PICKUP_ORDER} onSort={vi.fn()} onResetSort={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Filter issues by id or title'), { target: { value: 'zone' } });
    expect(onFilter).toHaveBeenCalledWith('zone');
  });
});
